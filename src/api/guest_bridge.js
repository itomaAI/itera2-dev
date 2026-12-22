(function (global) {
  const PROTOCOL_VERSION = 'itera:ipc:v2';

  const generateId = () => {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    return Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
  };

  class IpcMessage {
    static createRequest(source, target, action, payload = {}) {
      return {
        protocol: PROTOCOL_VERSION,
        type: 'req',
        id: generateId(),
        source,
        target,
        action,
        payload,
        error: null,
      };
    }
    static createResponse(reqMessage, result, error = null, errorCode = null) {
      const res = {
        protocol: PROTOCOL_VERSION,
        type: 'res',
        id: reqMessage.id,
        source: reqMessage.target,
        target: reqMessage.source,
        action: reqMessage.action,
        payload: result,
        error: error ? String(error) : null,
      };
      if (error && errorCode) res.errorCode = String(errorCode);
      return res;
    }
    static createEvent(source, target, action, payload = {}) {
      return {
        protocol: PROTOCOL_VERSION,
        type: 'event',
        id: generateId(),
        source,
        target,
        action,
        payload,
        error: null,
      };
    }
    static isValid(msg) {
      return msg && msg.protocol === PROTOCOL_VERSION && msg.type && msg.source && msg.target;
    }
  }

  class RpcManager {
    constructor(timeoutMs = 150000) {
      this.pendingRequests = new Map();
      this.timeoutMs = timeoutMs;
    }
    waitFor(id) {
      return new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          if (this.pendingRequests.has(id)) {
            this.pendingRequests.delete(id);
            reject(new Error('RPC Timeout: Request ' + id + ' exceeded ' + this.timeoutMs + 'ms'));
          }
        }, this.timeoutMs);
        this.pendingRequests.set(id, { resolve, reject, timeoutId });
      });
    }
    resolve(id, result, error = null, errorCode = null) {
      if (this.pendingRequests.has(id)) {
        const pending = this.pendingRequests.get(id);
        clearTimeout(pending.timeoutId);
        this.pendingRequests.delete(id);
        if (error) {
          const err = new Error(error);
          // ホストが添えた短い名前（VfsError.code など）。err.code で見分けられる（T-0715）
          if (errorCode) err.code = String(errorCode);
          pending.reject(err);
        } else pending.resolve(result);
      }
    }
  }

  class GuestTransport {
    constructor(pid) {
      this.pid = pid;
      this.rpc = new RpcManager();
      this.handlers = new Map();
      this.eventListeners = new Map();
      this._initListener();
    }
    registerHandler(action, handler) {
      this.handlers.set(action, handler);
    }
    on(action, callback) {
      if (!this.eventListeners.has(action)) this.eventListeners.set(action, []);
      this.eventListeners.get(action).push(callback);
    }
    off(action, callback) {
      if (this.eventListeners.has(action)) {
        const filtered = this.eventListeners.get(action).filter((cb) => cb !== callback);
        if (filtered.length === 0) this.eventListeners.delete(action);
        else this.eventListeners.set(action, filtered);
      }
    }
    async requestHost(action, payload) {
      const req = IpcMessage.createRequest(this.pid, 'host', action, payload);
      const promise = this.rpc.waitFor(req.id);
      window.parent.postMessage(req, '*');
      return promise;
    }
    _initListener() {
      window.addEventListener('message', async (e) => {
        const msg = e.data;
        if (!IpcMessage.isValid(msg)) return;
        if (msg.target !== this.pid && msg.target !== 'broadcast') return;

        if (msg.type === 'req') {
          const handler = this.handlers.get(msg.action);
          let result = null,
            error = null,
            errorCode = null;
          if (handler) {
            try {
              result = await handler(msg.payload);
            } catch (err) {
              error = err.message || String(err);
              errorCode = err && typeof err.code === 'string' ? err.code : null;
            }
          } else {
            error = 'No handler registered for action: ' + msg.action;
          }
          if (e.source) e.source.postMessage(IpcMessage.createResponse(msg, result, error, errorCode), '*');
        } else if (msg.type === 'res') {
          this.rpc.resolve(msg.id, msg.payload, msg.error, msg.errorCode || null);
        } else if (msg.type === 'event') {
          const listeners = this.eventListeners.get(msg.action);
          if (listeners) listeners.forEach((cb) => cb(msg.payload));
        }
      });
    }
  }

  const MY_PID = window.__ITERA_PID__ || window.name || 'unknown';

  // このプロセスの入口の文書の VFS のパス（GuestCompiler が差し込む。T-0822）。
  // アプリが「自分のフォルダの中のファイル」を、置き場所を決め打ちせずに指すための出どころ。
  const MY_PATH = typeof window.__ITERA_PATH__ === 'string' ? window.__ITERA_PATH__ : '';
  const MY_DIR = MY_PATH.includes('/') ? MY_PATH.slice(0, MY_PATH.lastIndexOf('/')) : '';

  // 相対パス → VFS のパス。規則はコンパイラが静的な参照を解決するときと同じ（src/utils/path.ts の resolveRelativePath）:
  // './' '../' と裸の名前は自分のフォルダから、先頭の '/' は VFS の根から。根より上には出ない。
  // 🔴 同じ規則の 2 つ目の置き場（ゲストは TS を import できない）。guest_bridge.test.ts が 2 つを同じ表で突き合わせる。
  function resolveAppPath(relPath) {
    let base = MY_DIR;
    let rel = String(relPath === undefined || relPath === null ? '' : relPath);
    if (rel.startsWith('/')) {
      base = '';
      rel = rel.substring(1);
    }
    const stack = base ? base.split('/') : [];
    for (const part of rel.split('/')) {
      if (part === '.' || part === '') continue;
      if (part === '..') {
        if (stack.length > 0) stack.pop();
      } else {
        stack.push(part);
      }
    }
    return stack.join('/');
  }
  const transport = new GuestTransport(MY_PID);

  // resolveUrl が作った object URL → その実体の保持を手放すための券（T-0798）。
  // ホストは、渡した handle の実体を「URL が revoke されるか、このプロセスが終わるまで」消さずに持つ。
  // revoke はこの文書の中の出来事でホストからは見えないので、ここで包んで知らせる。他の URL には何もしない。
  const urlHolds = new Map();
  const revokeObjectURL = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = function (url) {
    revokeObjectURL(url);
    const hold = urlHolds.get(url);
    if (hold === undefined) return;
    urlHolds.delete(url);
    // 届かなくても困らない（プロセスが終わるときに全部手放される）
    transport.requestHost('fs:release_blob', { hold }).catch(() => {});
  };
  // LLM を 1 回呼ぶ（MetaOS.llm。T-0807）。開始の RPC はすぐ返り、文字・終了・失敗はこのプロセス宛ての通知で届く
  // （RPC は 150 秒で切れるが、生成は何分も黙ることがある）。id はこちらで採る —— 開始の応答より先に通知が来ても取りこぼさない。
  const llmCalls = new Map();
  let llmSeq = 0;
  const llmAbortError = () => {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    err.code = 'aborted';
    return err;
  };
  const llmGenerate = (request, opts) =>
    new Promise((resolve, reject) => {
      const o = opts || {};
      const signal = o.signal || null;
      if (signal && signal.aborted) return reject(llmAbortError());
      llmSeq += 1;
      const id =
        'llm_' + Date.now().toString(36) + '_' + llmSeq.toString(36) + '_' + Math.random().toString(36).slice(2, 8);
      const call = {
        text: '',
        onChunk: typeof o.onChunk === 'function' ? o.onChunk : null,
        resolve,
        reject,
        settle: null,
      };
      const onAbort = () => {
        if (!llmCalls.has(id)) return;
        call.settle();
        // ホストの返事（llm:error）を待たずに終える。ホスト側の生成は abort で止まる
        transport.requestHost('llm:abort', { id }).catch(() => {});
        reject(llmAbortError());
      };
      call.settle = () => {
        llmCalls.delete(id);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      if (signal) signal.addEventListener('abort', onAbort);
      llmCalls.set(id, call);
      transport.requestHost('llm:start', { id, request, tag: o.tag }).catch((err) => {
        if (!llmCalls.has(id)) return;
        call.settle();
        // 開始の段で断られた（要求の形が受けられない・ホストに届かない）。走り出したあとの失敗と同じく種類（code）を持たせる
        const failure = err instanceof Error ? err : new Error(String((err && err.message) || err));
        if (!failure.code) failure.code = 'failed';
        reject(failure);
      });
    });
  // ---- カメラ・マイクの流れ（MetaOS.device.openStream。T-0971）
  // ゲストは opaque origin なので、自分では getUserMedia できない（ブラウザが断る）。ホストが取った流れを、
  // 同じ機械の中の RTCPeerConnection で受け取る。合図（offer / answer）は RPC で運ぶ。届くのは受信したトラックで、
  // 圧縮を通っている。圧縮を通らない 1 枚は grabFrame（ホストが元のトラックから取る）。
  const deviceStreams = new Map();
  let deviceStreamSeq = 0;
  const DEVICE_ICE_BOUND_MS = 5000;
  const deviceIceGathered = (pc) =>
    new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve();
      const timer = setTimeout(resolve, DEVICE_ICE_BOUND_MS);
      pc.addEventListener('icegatheringstatechange', () => {
        if (pc.iceGatheringState !== 'complete') return;
        clearTimeout(timer);
        resolve();
      });
    });
  const devicePeerConnected = (pc) =>
    new Promise((resolve, reject) => {
      const check = () => {
        if (pc.connectionState === 'connected') resolve();
        else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          reject(new Error('MetaOS.device.openStream: the connection to the host failed.'));
        }
      };
      pc.addEventListener('connectionstatechange', check);
      check();
    });
  // 手元の側を畳む（接続を閉じ、受信したトラックを止める）。もう畳んであれば null
  const dropDeviceStream = (id) => {
    const entry = deviceStreams.get(id);
    if (!entry) return null;
    deviceStreams.delete(id);
    entry.handle.closed = true;
    try {
      entry.pc.close();
    } catch (e) {}
    entry.handle.stream.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch (e) {}
    });
    return entry;
  };
  const openDeviceStream = async (constraints) => {
    if (typeof RTCPeerConnection !== 'function') {
      throw new Error('MetaOS.device.openStream: RTCPeerConnection is not available in this browser.');
    }
    const c = constraints || {};
    deviceStreamSeq += 1;
    const id =
      'dev_' +
      Date.now().toString(36) +
      '_' +
      deviceStreamSeq.toString(36) +
      '_' +
      Math.random().toString(36).slice(2, 8);
    // ホストが機器を取り、offer を返す（許可の窓が出るのはここ。断られたらここで失敗する）
    const offer = await transport.requestHost('dev:stream_open', { id, video: c.video, audio: c.audio });
    const pc = new RTCPeerConnection({ iceServers: [] });
    const stream = new MediaStream();
    const handle = {
      id,
      stream,
      tracks: offer.tracks || [],
      closed: false,
      onended: null,
      close: async () => {
        if (!dropDeviceStream(id)) return false;
        await transport.requestHost('dev:stream_close', { id }).catch(() => {});
        return true;
      },
      grabFrame: async (options) => {
        if (handle.closed) throw new Error('MetaOS.device: this stream is closed.');
        return transport.requestHost('dev:stream_grab', { id, options: options || {} });
      },
    };
    // ホストの側で終わった（利用者が止めた・機器が止まった）ら、繋がるのを待っている途中でもここで失敗させる
    let failOpen = null;
    const endedWhileOpening = new Promise((_, reject) => {
      failOpen = reject;
    });
    endedWhileOpening.catch(() => {});
    deviceStreams.set(id, { pc, handle, failOpen });
    try {
      pc.addEventListener('track', (ev) => stream.addTrack(ev.track));
      await pc.setRemoteDescription(offer.sdp);
      await pc.setLocalDescription(await pc.createAnswer());
      await deviceIceGathered(pc);
      const connected = devicePeerConnected(pc);
      connected.catch(() => {});
      const local = pc.localDescription;
      await transport.requestHost('dev:stream_answer', { id, sdp: { type: local.type, sdp: local.sdp } });
      await Promise.race([connected, endedWhileOpening]);
    } catch (err) {
      // 手元がまだ在れば畳み、ホストにも放させる（ホストが先に終えていれば、もう畳んである）
      if (dropDeviceStream(id)) transport.requestHost('dev:stream_close', { id }).catch(() => {});
      throw err;
    }
    return handle;
  };
  transport.on('dev:stream_ended', (p) => {
    const entry = p && dropDeviceStream(p.id);
    if (!entry) return;
    const reason = typeof p.reason === 'string' ? p.reason : '';
    entry.failOpen(new Error('MetaOS.device.openStream: ' + (reason || 'the stream ended.')));
    if (typeof entry.handle.onended === 'function') {
      try {
        entry.handle.onended(reason);
      } catch (e) {
        console.error('[MetaOS.device] onended failed', e);
      }
    }
  });

  transport.on('llm:chunk', (p) => {
    const call = p && llmCalls.get(p.id);
    if (!call || typeof p.text !== 'string') return;
    call.text += p.text;
    if (call.onChunk) {
      try {
        call.onChunk(p.text);
      } catch (e) {
        console.error('[MetaOS.llm] onChunk failed', e);
      }
    }
  });
  transport.on('llm:end', (p) => {
    const call = p && llmCalls.get(p.id);
    if (!call) return;
    call.settle();
    call.resolve({ text: call.text, ...(p.result || {}) });
  });
  transport.on('llm:error', (p) => {
    const call = p && llmCalls.get(p.id);
    if (!call) return;
    call.settle();
    if (p.code === 'aborted') return call.reject(llmAbortError());
    const err = new Error(p.message || 'The generation failed.');
    err.code = p.code || 'failed';
    call.reject(err);
  });

  // アプリが作ったエンジンの取っ手（MetaOS.engine。T-0908）。動詞は MetaOS.chat と同じで、相手が「自分が作ったエンジン」になる。
  // 知らせ（engine:event）はこのプロセス宛てに届き、id で取っ手の聞き手へ振り分ける。知らない id の知らせは捨てる
  // （畳んだあとに届いたもの）。聞き始める前に起きたことは turns() で読む。
  // 🔴 知らせの名前の 2 つ目の置き場（正は EngineManager.ts の ENGINE_OWNER_EVENTS。ゲストは TS を import できない）。
  //    guest_bridge.engine.test.ts が 2 つを突き合わせる。
  const ENGINE_EVENTS = ['turn_start', 'stream_chunk', 'turn_end', 'loop_stop', 'turn_placed', 'reset', 'disposed'];
  const engineListeners = new Map(); // エンジンの id → Map(知らせの名前 → [聞き手])
  const engineHandle = (id) => {
    const listeners = new Map();
    engineListeners.set(id, listeners);
    const call = (action, payload) => transport.requestHost('engine:' + action, { id, ...(payload || {}) });
    return {
      id,
      append: async (role, content, opts = {}) => call('append', { role, content, opts }),
      wake: async () => call('wake'),
      stop: async () => call('stop'),
      reset: async (opts = {}) => call('reset', { opts }),
      status: async () => call('status'),
      turns: async () => call('turns'),
      save: async (path) => call('save', { path }),
      dispose: async () => call('dispose'),
      // 名前の綴り違いを黙って受けると、呼ばれない聞き手が残る。知らない名前は断る
      on: (event, callback) => {
        if (!ENGINE_EVENTS.includes(event)) {
          throw new TypeError('MetaOS.engine: unknown event "' + event + '" (' + ENGINE_EVENTS.join(', ') + ')');
        }
        if (typeof callback !== 'function') throw new TypeError('MetaOS.engine: the listener must be a function');
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(callback);
      },
      off: (event, callback) => {
        const list = listeners.get(event);
        if (list)
          listeners.set(
            event,
            list.filter((cb) => cb !== callback),
          );
      },
    };
  };
  transport.on('engine:event', (p) => {
    const listeners = p && engineListeners.get(p.id);
    if (!listeners) return;
    // 畳まれたら、この取っ手にはもう何も届かない（表から外してから、聞き手に知らせる）
    if (p.event === 'disposed') engineListeners.delete(p.id);
    for (const callback of (listeners.get(p.event) || []).slice()) {
      try {
        callback(p.data);
      } catch (e) {
        console.error('[MetaOS.engine] A listener failed (' + p.event + ')', e);
      }
    }
  });

  const localToolHandlers = new Map();
  const mountHandlers = new Map();
  // マウントごとの onMove（T-0689）。持つマウントだけ入る。提示（capabilities.move）はこの有無から導く
  const moveHandlers = new Map();
  // 最長一致でマウントの担当を引く（ルート '' は他の深いマウントに必ず負ける）
  const matchMountHandler = (map, path) => {
    let longestMatch = '';
    let matched = null;
    for (const [mountedPath, handler] of map.entries()) {
      if (mountedPath === '' || path === mountedPath || path.startsWith(mountedPath + '/')) {
        if (mountedPath === '' && longestMatch !== '') continue;
        if (mountedPath.length >= longestMatch.length) {
          longestMatch = mountedPath;
          matched = handler;
        }
      }
    }
    return matched;
  };

  const reportedErrors = new Set();
  let errorCount = 0;
  const MAX_ERRORS = 10;

  window.addEventListener('error', (e) => {
    if (errorCount >= MAX_ERRORS) return;
    const errKey = e.message + ':' + e.lineno;
    if (reportedErrors.has(errKey)) return;
    reportedErrors.add(errKey);
    errorCount++;
    transport
      .requestHost('sys:report_error', {
        message: e.message,
        filename: e.filename,
        line: e.lineno,
        col: e.colno,
        stack: e.error ? e.error.stack : null,
      })
      .catch(() => {});
  });

  window.addEventListener('unhandledrejection', (e) => {
    if (errorCount >= MAX_ERRORS) return;
    let msg = 'Unhandled Rejection';
    let stack = null;
    if (e.reason instanceof Error) {
      msg = e.reason.message;
      stack = e.reason.stack;
    } else {
      msg = String(e.reason);
    }
    const errKey = 'promise:' + msg;
    if (reportedErrors.has(errKey)) return;
    reportedErrors.add(errKey);
    errorCount++;
    transport
      .requestHost('sys:report_error', {
        message: msg,
        stack: stack,
      })
      .catch(() => {});
  });

  transport.registerHandler('fs:resolve_missing', async (payload) => {
    const matchedHandler = matchMountHandler(mountHandlers, payload.path);
    if (matchedHandler) {
      return await matchedHandler(payload.path);
    }
    return false;
  });

  // 同じプロバイダの中の改名・移動を向こう側でも動かす（T-0689）。核は手元を動かす前にこれを呼ぶ。
  // true 以外（false・例外・担当なし）は「何も変えていない」として核が実体化の経路に戻る
  transport.registerHandler('fs:move_content', async (payload) => {
    const handler = matchMountHandler(moveHandlers, payload.oldPath);
    if (!handler) return false;
    return (await handler(payload.oldPath, payload.newPath)) === true;
  });

  transport.registerHandler('execute_tool', async (payload) => {
    const handler = localToolHandlers.get(payload.name);
    if (!handler) throw new Error('Tool handler not found: ' + payload.name);
    return await handler(payload.params);
  });

  transport.registerHandler('eval_js', async (payload) => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const func = new AsyncFunction(payload.code);
    return await func();
  });

  global.MetaOS = {
    // このプロセス自身（同期で読める。T-0822）。
    //   path: 入口の文書の VFS のパス ／ dir: そのフォルダ ／ resolve(rel): 相対パス → VFS のパス
    // 例: MetaOS.fs.read(MetaOS.app.resolve('items.json'))・MetaOS.fs.resolveUrl(MetaOS.app.resolve('img/a.png'))
    app: Object.freeze({ pid: MY_PID, path: MY_PATH, dir: MY_DIR, resolve: resolveAppPath }),
    fs: {
      read: async (path, opts = {}) => transport.requestHost('fs:read', { path, opts }),
      write: async (path, content, opts = {}) => transport.requestHost('fs:write', { path, content, opts }),
      append: async (path, content, opts = {}) => transport.requestHost('fs:append', { path, content, opts }),
      // 読む→直す→書く を版の照合で守る（T-0715）。updater は (content, version) => 新しい中身 | null（null なら書かない）。
      // 書く瞬間に版が違えば（その間に誰かが書いた）読み直して updater をやり直す。上限は opts.maxAttempts（既定 8）。
      // updater はこの窓（ゲスト）で走るので、輪もここで回す（関数は iframe を越えられない）。
      update: async (path, updater, opts = {}) => {
        const maxAttempts = Math.max(1, opts.maxAttempts || 8);
        for (let attempts = 1; ; attempts++) {
          const { content, version } = await transport.requestHost('fs:read', { path, opts: { withVersion: true } });
          const next = await updater(content, version);
          if (next === null || next === undefined) return { message: 'Unchanged ' + path, version, attempts };
          try {
            const message = await transport.requestHost('fs:write', {
              path,
              content: next,
              opts: { overwrite: true, ifVersion: version, silent: opts.silent },
            });
            return { message, version: version + 1, attempts };
          } catch (err) {
            if (!(err && err.code === 'ESTALE') || attempts >= maxAttempts) throw err;
          }
        }
      },
      delete: async (path, opts = {}) => transport.requestHost('fs:delete', { path, opts }),
      rename: async (oldPath, newPath, opts = {}) => transport.requestHost('fs:rename', { oldPath, newPath, opts }),
      restore: async (path, opts = {}) => transport.requestHost('fs:restore', { path, opts }),
      copy: async (srcPath, destPath, opts = {}) => transport.requestHost('fs:copy', { srcPath, destPath, opts }),
      mkdir: async (path, opts = {}) => transport.requestHost('fs:mkdir', { path, opts }),
      stat: async (path) => transport.requestHost('fs:stat', { path }),
      list: async (path, opts = {}) => transport.requestHost('fs:list', { path, opts }),
      exists: async (path) => transport.requestHost('fs:exists', { path }),
      getSyncState: async (path) => transport.requestHost('fs:get_sync_state', { path }),
      getUsage: async () => transport.requestHost('fs:get_usage', {}),
      listMounts: async () => transport.requestHost('fs:list_mounts', {}),
      // 実体は Blob（OPFS の File の handle）で受け取り、この窓で object URL を作る（T-0770）。
      // ホストが作った URL はこの文書から読めるとは限らない（opaque origin）。
      // URL の寿命は、URL.revokeObjectURL(url) されるか、この文書が終わるまで（上の urlHolds）
      resolveUrl: async (path) => {
        const { blob, hold } = await transport.requestHost('fs:read_blob', { path });
        const url = URL.createObjectURL(blob);
        if (hold) urlHolds.set(url, hold);
        return url;
      },
      getAcl: async (path) => transport.requestHost('fs:get_acl', { path }),
      setAcl: async (path, acl, opts = {}) => transport.requestHost('fs:set_acl', { path, acl, opts }),
      registerSyncProvider: async (path, handlers) => {
        let normPath = path.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
        if (handlers.onFetchContent) mountHandlers.set(normPath, handlers.onFetchContent);
        // 提示は関数の有無から導く（別に宣言させると実装とずれられる）
        const canMove = typeof handlers.onMove === 'function';
        if (canMove) moveHandlers.set(normPath, handlers.onMove);
        else moveHandlers.delete(normPath);

        if (handlers.onMutate) {
          transport.on('sync:onMutate', (payload) => {
            handlers.onMutate(payload.mutations);
          });
        }

        return transport.requestHost('fs:register_provider', { path: normPath, capabilities: { move: canMove } });
      },
      unregisterSyncProvider: async (path) => {
        let normPath = path.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
        mountHandlers.delete(normPath);
        moveHandlers.delete(normPath);
        return transport.requestHost('fs:unregister_provider', { path: normPath });
      },
      createStub: async (path, meta, opts = {}) => transport.requestHost('fs:create_stub', { path, meta, opts }),
    },
    // 会話の基本操作（T-0634）。LLM を通さずにホストの会話を操作する口。
    //   append(role, content, { wake, visible, eventType, attachments }) … 履歴にターンを置く（wake で起こす）
    //   wake()   … 評価を頼む（未読が無ければ何も起きない）
    //   stop()   … 生成・結果待ちをやめる
    //   reset({ summary, restoreTools = true }) … 会話を空にする（いまの会話は退避される）。LLM が死んでいても効く。起こさない（次の発言で起きて summary を読む）
    //   status() … { running, busy, outstandingTools, turns, lastTurnAt, session, context }
    //   sessions() / switchSession(id) / saveSession(id = 'current') / loadSession(path)
    chat: {
      append: async (role, content, opts = {}) => transport.requestHost('chat:append', { role, content, opts }),
      wake: async () => transport.requestHost('chat:wake', {}),
      stop: async () => transport.requestHost('chat:stop', {}),
      reset: async (opts = {}) => transport.requestHost('chat:reset', { opts }),
      status: async () => transport.requestHost('chat:status', {}),
      sessions: async () => transport.requestHost('chat:sessions', {}),
      switchSession: async (id) => transport.requestHost('chat:switch_session', { id }),
      saveSession: async (id = 'current') => transport.requestHost('chat:save_session', { id }),
      loadSession: async (path) => transport.requestHost('chat:load_session', { path }),
    },
    // LLM を 1 回呼ぶ（T-0807）。会話もエンジンも通らない —— 渡した messages が上流へ行き、返事が戻るだけ。
    //   generate({ config, system, messages }, { onChunk, signal, tag }) → { text, provider, model, usage, stopReason }
    //     config   … llm.json と同じ形で必須（{ model: 'provider/model', … }）。OS の設定を使うなら system.getConfig('llm') を渡す
    //     messages … [{ role: 'user' | 'model', content: 文字列 | [{text} | {media:{path}}] }]（添付は呼んだアプリの権限で読む）
    //     送れない添付があれば失敗する（err.code === 'media'）。止めたら AbortError（err.code === 'aborted'）
    //     それ以外の失敗は err.code === 'failed'（上流のエラー・要求の形が受けられない、など。理由は err.message）
    //   models() … 選べるモデル [{ id: 'provider/model', name, contextTokens, pricing, capabilities, defaultConfig, available }]
    llm: {
      generate: (request, opts = {}) => llmGenerate(request, opts),
      models: async () => transport.requestHost('llm:models', {}),
    },
    // アプリが自分のエンジンを作って動かす（T-0908）。OS のチャットとは別の会話で、道具と権限は同じ。起動手順は無い ——
    // 役割は最初の発言で渡す。持ち主は作ったプロセスで、畳むか、このプロセスが終わるか、OS が読み込み直されると消える。
    //   create({ config, from }) → 取っ手 e（どちらも省ける）
    //     config … このエンジンだけの設定の上書き { llm: {…}, preferences: { maxContinuousTools, agentName, username, language } }
    //     from   … 保存してあった会話（e.save か、チャットの会話の保存が書いたディレクトリ）から始める
    //   e.id / e.append / e.wake / e.stop / e.reset / e.status … MetaOS.chat と同じ動詞・同じ規則（相手がこのエンジン）
    //   e.on(event, cb) / e.off … turn_start {role, turnId}・stream_chunk {text}・turn_end {role, turn}・
    //                             loop_stop {reason, message?}・turn_placed {turn}・reset {session}・disposed {reason}
    //   e.turns() … 会話の全文   e.save(dir) … 文書として書く（<dir>/session.json と <dir>/media/）   e.dispose() … 畳む
    //   list() … 自分が持っているエンジン [{ id, status }]
    engine: {
      create: async (spec = {}) => {
        const created = await transport.requestHost('engine:create', { spec });
        return engineHandle(created.id);
      },
      list: async () => transport.requestHost('engine:list', {}),
    },
    // 従来の ai.* は chat.append / chat.stop の薄皮（ホストには chat:* しか無い）。
    // ask: 利用者の発言として置いて起こす（silent なら置くだけ）。task: system_task として起こす。log: 記録（trigger_llm で起こす）
    ai: {
      ask: async (text, opts = {}) => {
        await transport.requestHost('chat:append', {
          role: 'user',
          content: text || '',
          opts: { attachments: opts.attachments || [], wake: opts.silent !== true },
        });
        return true;
      },
      task: async (instruction, context, opts = {}) => {
        let text = `[System Task Request]\n${instruction}`;
        if (context) text += `\n\n[Context]\n${JSON.stringify(context, null, 2)}`;
        await transport.requestHost('chat:append', {
          role: 'system',
          content: `<event type="system_task">\n${text}\n</event>`,
          opts: { eventType: 'system_task', wake: true, visible: !(opts && opts.silent) },
        });
        return true;
      },
      log: async (message, type, opts = {}) => {
        const eventType = type || 'app_event';
        await transport.requestHost('chat:append', {
          role: 'system',
          content: `<event type="${eventType}">\n${message}\n</event>`,
          opts: { eventType, wake: !!(opts && opts.trigger_llm === true) },
        });
        return true;
      },
      stop: async () => transport.requestHost('chat:stop', {}),
    },
    system: {
      spawn: async (path, opts = {}) => transport.requestHost('sys:spawn', { path, opts }),
      kill: async (pid) => transport.requestHost('sys:kill', { pid }),
      ps: async () => transport.requestHost('sys:ps', {}),
      info: async () => transport.requestHost('sys:info', {}),
      broadcast: async (eventName, payload) => transport.requestHost('sys:broadcast', { eventName, payload }),
      on: (eventName, handler) => transport.on(eventName, handler),
      off: (eventName, handler) => transport.off(eventName, handler),
      capture: async (pid) => transport.requestHost('sys:capture', { pid }),
      getArgs: async () => transport.requestHost('sys:get_args', {}),
      getProviders: async () => transport.requestHost('sys:get_providers', {}),
      // 設定は層（配信の既定 → 利用者の上書き）になっている。併合と書き先はホストが決める（T-0431）
      getConfig: async (category) => transport.requestHost('sys:get_config', { category }),
      updateConfig: async (category, updates) => transport.requestHost('sys:update_config', { category, updates }),
      // 登録簿（apps / services / associations）も層になっている。重ねた値と書き先はホストが決める（T-0447）
      getRegistry: async (name) => transport.requestHost('sys:get_registry', { name }),
      updateRegistry: async (name, id, updates) => transport.requestHost('sys:update_registry', { name, id, updates }),
    },
    // 端末ローカルの小さな状態（開いているフォルダ・表示の切り替えなど。T-0771）。
    // ホストの localStorage に pid ごとの JSON で置かれ、他の端末へは運ばれない（利用者の設定は system.getConfig の側）。
    // ゲストが自分で localStorage を触らない —— それはホストと同一オリジンであることに頼る書き方で、別オリジンでは落ちる。
    storage: {
      local: {
        get: async (key) => transport.requestHost('storage:local_get', { key }),
        set: async (key, value) => transport.requestHost('storage:local_set', { key, value }),
        remove: async (key) => transport.requestHost('storage:local_remove', { key }),
        keys: async () => transport.requestHost('storage:local_keys', {}),
      },
    },
    host: {
      goHome: async () => transport.requestHost('host:go_home', {}),
      showOpenDialog: async (options = {}) => transport.requestHost('host:show_open_dialog', { options }),
      showSaveDialog: async (options = {}) => transport.requestHost('host:show_save_dialog', { options }),
      openEditor: async (path) => transport.requestHost('host:open_editor', { path }),
      notify: async (message, type, duration) => transport.requestHost('host:notify', { message, type, duration }),
      copyText: async (text) => transport.requestHost('host:copy', { text }),
      openExternal: async (url) => transport.requestHost('host:open_url', { url }),
      // 非推奨（T-0453）: MetaOS.nav.declare(path) を使う。中身は同じ handler（前面アプリの場所を申告する）
      updateAddressBar: async (path) => transport.requestHost('nav:declare', { path }),
      revealInExplorer: async (path) => transport.requestHost('host:reveal_in_explorer', { path }),
      open: async (path) => transport.requestHost('host:open_path', { path }),
      showMessageBox: async (options) => transport.requestHost('host:show_message_box', { options }),
      showLoading: async (message) => transport.requestHost('host:show_loading', { message }),
      hideLoading: async () => transport.requestHost('host:hide_loading', {}),
      // ホストのページの読み直しを頼む（T-1440）。{ wake, note, maxWaitSec }。preferences.allowGuestReload が true のときだけ
      reload: async (opts = {}) => transport.requestHost('host:reload', { opts }),
    },
    // アプリをまたぐ「戻る／進む」（T-0453）。履歴はホスト（シェル）が持つ。活性の変化は system.on('nav_changed', …)
    nav: {
      declare: async (path) => transport.requestHost('nav:declare', { path }),
      back: async () => transport.requestHost('nav:back', {}),
      forward: async () => transport.requestHost('nav:forward', {}),
      state: async () => transport.requestHost('nav:state', {}),
    },
    net: {
      fetch: async (url, options = {}) => transport.requestHost('net:fetch', { url, options }),
      download: async (url, destPath, options = {}) =>
        transport.requestHost('net:download', { url, destPath, options }),
      oauth: async (providerId, authUrl, instructions) =>
        transport.requestHost('net:oauth', { providerId, authUrl, instructions }),
    },
    // ホストが同梱する vendor ライブラリ（pdf.js など）。配置はホストが知る。window.top.location を覗かない（T-0685）
    vendor: {
      resolve: async (name) => transport.requestHost('vendor:resolve', { name }),
      list: async () => transport.requestHost('vendor:list', {}),
    },
    device: {
      getLocation: async (options = {}) => transport.requestHost('dev:location', { options }),
      takePhoto: async (options = {}) => transport.requestHost('dev:photo', { options }),
      recordAudio: async (options = {}) => transport.requestHost('dev:audio', { options }),
      vibrate: async (pattern) => transport.requestHost('dev:vibrate', { pattern }),
      // カメラ・マイクの生の流れ（ゲストは自分では getUserMedia できない）。取っ手 { id, stream, tracks, close(), grabFrame(), onended } を返す
      openStream: (constraints) => openDeviceStream(constraints),
      listDevices: async () => transport.requestHost('dev:devices', {}),
    },
    tools: {
      register: async (toolDef) => {
        if (!toolDef || !toolDef.name || typeof toolDef.handler !== 'function') {
          throw new Error('Invalid tool definition.');
        }
        // 先に自分の表へ入れる（登録の返事より先に呼び出しが届いても応えられるように）。
        // ホストが断ったら（同じ名前の道具がもう在る、など）、表を元に戻してから失敗を伝える
        const had = localToolHandlers.has(toolDef.name);
        const previous = localToolHandlers.get(toolDef.name);
        localToolHandlers.set(toolDef.name, toolDef.handler);
        try {
          await transport.requestHost('tools:register', {
            name: toolDef.name,
            description: toolDef.description,
            definition: toolDef.definition,
          });
        } catch (e) {
          if (had) localToolHandlers.set(toolDef.name, previous);
          else localToolHandlers.delete(toolDef.name);
          throw e;
        }
      },
      unregister: async (name) => {
        localToolHandlers.delete(name);
        await transport.requestHost('tools:unregister', { name });
      },
    },
  };

  // テーマの追随（T-0539）。OS がアプリへ入れた <style id="itera-guest-theme"> は OS の持ち物なので、
  // 差し替えも OS の部品（このブリッジ）が受け持つ。アプリの中身には触らない（ui.js を使わないアプリにも効く）。
  // theme_changed はテーマの持ち主（ホストの ThemeService）が当て終えてから来るので、そのとき取り直す。
  // 立て続けに来たら最後の 1 回だけを当てる（応答の順が入れ替わっても古い CSS で上書きしない）。
  let themeSeq = 0;
  transport.on('theme_changed', async () => {
    const el = document.getElementById('itera-guest-theme');
    if (!el) return;
    const seq = ++themeSeq;
    try {
      const css = await transport.requestHost('sys:get_theme_css', {});
      if (seq !== themeSeq || typeof css !== 'string') return;
      el.textContent = css;
    } catch (e) {
      console.warn('[Itera] Could not refresh the theme', e);
    }
  });

  // <html lang> の追随（P-0046 / T-0545）。アプリが自分で lang を書いていれば触らない（アプリの持ち物）。
  // 書いていないアプリにだけ、OS の UI の言語（appearance.locale）を入れ、切り替わったら追随する。
  // 入れたことは data-itera-lang で覚える（アプリが後から自分で書いた lang と区別するため）。
  const rootEl = document.documentElement;
  const osOwnsLang = !!rootEl && (!rootEl.hasAttribute('lang') || rootEl.hasAttribute('data-itera-lang'));
  const syncLang = async () => {
    if (!osOwnsLang) return;
    try {
      // 設定はホストの口（sys:get_config）から読む。'en' は既定の言語（src/config/config_layers.ts の DEFAULT_LOCALE）の写しで、
      // locale が無いときと、口が答えないときに使う（T-1439。ミャク楽と同じ形）
      let appearance = null;
      try {
        appearance = await transport.requestHost('sys:get_config', { category: 'appearance' });
      } catch (e) {
        /* 読めなければ既定の言語 */
      }
      let locale = String((appearance && appearance.locale) || 'en');
      try {
        locale = Intl.getCanonicalLocales(locale)[0] || locale;
      } catch (e) {
        /* 読めない名前はそのまま */
      }
      rootEl.setAttribute('lang', locale);
      rootEl.setAttribute('data-itera-lang', '');
    } catch (e) {
      console.warn('[Itera] Could not read the UI language', e);
    }
  };
  if (osOwnsLang) {
    void syncLang();
    transport.on('config_changed', (payload) => {
      const categories = payload && Array.isArray(payload.categories) ? payload.categories : [];
      if (categories.includes('appearance')) void syncLang();
    });
  }

  // 本体の文書が load したことをホストへ（T-0784）。ProcessManager.spawn はこれを待って返る
  // （二段起動では iframe の load はブートストラップの文書の分で、本体の読み込み終わりを示さない）
  const reportReady = () => {
    transport.requestHost('sys:ready', {}).catch(() => {
      /* 起動の途中で kill されたなど。ゲストにできることは無い */
    });
  };
  if (document.readyState === 'complete') reportReady();
  else window.addEventListener('load', reportReady, { once: true });

  console.log('[Itera] MetaOS Bridge v2 Initialized (PID: ' + MY_PID + ')');
})(window);
