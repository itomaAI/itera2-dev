#!/usr/bin/env python3
"""
itera_bridge_server.py - Itera OS Local Bridge (v3)

ホスト側で動くサーバー兼 CLI。1プロセスで複数のルート（作業ディレクトリ）を扱い、
Itera OS の VFS へ `local/<接続名>/<ルート名>` としてマウントさせる。

    python itera_bridge_server.py serve --port 8001
    python itera_bridge_server.py attach [DIR] [--name NAME] [--port 8001]
    python itera_bridge_server.py detach NAME [--port 8001]
    python itera_bridge_server.py ls [--port 8001]
    python itera_bridge_server.py serve --require-token   # トークンを持った相手だけを通す
    python itera_bridge_server.py token [--rotate]        # トークンを表示する（無ければ作る）

依存: fastapi, uvicorn, watchdog (任意), requests (CLI のみ)

設計上の約束:
  * ルート一覧は ~/.itera/roots.json に永続化する。プロセスを落としても消えない。
    置き場は環境変数 ITERA_CONFIG_DIR で差し替えられる（同じ機械で 2 つ目のサーバーを、
    ルート一覧と同一性を分けて動かすため。HOME を偽ると bash_exec の ~ まで変わる）。
  * シェル実行の「都度確認」は OS 側（ブラウザ）の責務。ホストには UI が無いため、
    サーバーは --exec off という固い遮断だけを持つ。
  * 作業ディレクトリは永続化しない。毎回ルート起点で実行し、実効ディレクトリを返す。
  * 認証は任意。serve --require-token を付けたサーバーだけが、設定の置き場の token ファイルと
    同じトークン（Authorization: Bearer）を持った相手を通す。付けなければ今までどおり誰でも通す。
    届く範囲を決めるのは listen 先と経路で、トークンはその内側の関門である。
  * 番人のスレッド（走査のループ・変更監視の読むスレッド）は、失敗で黙って終わらない。
    走査の失敗は次の刻みでやり直し、読むスレッドが終わっていたら張り直す。
    どちらも /api/status（scanError・watching・watchRestarts）とログに出す。
"""

import argparse
import asyncio
import fnmatch
import getpass
import hashlib
import hmac
import json
import os
import platform
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

VERSION = "3.9.1"
# long-poll（変更があるまで応答を保留する）の上限と刻み。
# 刻みは応答の遅れの下限になるので細かく、ただし空回りが目に見えない程度に。
MAX_LONG_POLL_SEC = 60.0
LONG_POLL_STEP_SEC = 0.1
# 変更監視の読むスレッドが終わっていたら張り直す。張り直した直後にまた終わったときは、これだけあける
# （刻みごとに木を歩き直さない）。
WATCH_RESTART_GAP_SEC = 30.0
CONFIG_DIR = (
    Path(os.environ["ITERA_CONFIG_DIR"]).expanduser()
    if os.environ.get("ITERA_CONFIG_DIR")
    else Path.home() / ".itera"
)
ROOTS_FILE = CONFIG_DIR / "roots.json"
MACHINE_FILE = CONFIG_DIR / "machine.json"
DEFAULT_IGNORE = [
    ".git", ".venv", "venv", "node_modules", "__pycache__",
    "*.pyc", ".DS_Store", "dist", "build",
]

# --------------------------------------------------------------------------
# 設定の永続化
# --------------------------------------------------------------------------

_state_lock = threading.RLock()


def load_state():
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    if not ROOTS_FILE.exists():
        return {"roots": {}, "ignorePatterns": list(DEFAULT_IGNORE), "rootIgnore": {}}
    try:
        data = json.loads(ROOTS_FILE.read_text(encoding="utf-8"))
    except Exception as e:
        # 壊れた設定を黙って初期化すると、利用者はルートを失ったことに気づけない。
        raise SystemExit(f"[itera] Cannot read {ROOTS_FILE}: {e}")
    data.setdefault("roots", {})
    data.setdefault("ignorePatterns", list(DEFAULT_IGNORE))
    # ルートごとの無視パターン。OS 側（local_bridge デーモン）が接続のたびに送ってくる
    # 「そのルートで実際に効いている一覧」をそのまま保存する（T-0164）。
    # 在るルートでは全体の ignorePatterns より**こちらが優先**（和にしない）。
    # 和にすると、サーバーだけが隠す項目が生まれ、OS 側はそれを「ホストから消えた」と読む。
    if not isinstance(data.get("rootIgnore"), dict):
        data["rootIgnore"] = {}
    return data


def save_state(state):
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    tmp = ROOTS_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(ROOTS_FILE)


# --------------------------------------------------------------------------
# 接続用トークン（serve --require-token のときだけ検査する）
# --------------------------------------------------------------------------

_token_cache = {"key": None, "value": None}


def token_path():
    # 呼ばれるたびに CONFIG_DIR から導く。定数にすると、試験が CONFIG_DIR を差し替えても
    # 実運用の ~/.itera/token を見てしまう。
    return CONFIG_DIR / "token"


def read_token():
    """トークンを返す。ファイルが無い・空なら None。

    走っているサーバーが作り直し（token --rotate）に追随できるよう、毎回ファイルの
    stat を見て、変わったときだけ読み直す。
    """
    p = token_path()
    try:
        st = p.stat()
    except FileNotFoundError:
        _token_cache["key"] = None
        _token_cache["value"] = None
        return None
    key = (str(p), st.st_mtime_ns, st.st_size, st.st_ino)
    if _token_cache["key"] != key:
        _token_cache["value"] = p.read_text(encoding="utf-8").strip() or None
        _token_cache["key"] = key
    return _token_cache["value"]


def write_token(value):
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    p = token_path()
    tmp = p.with_name(p.name + ".tmp")
    # 持ち主だけが読める形で作ってから書く（書いてから絞ると、その間だけ他人に読める）。
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.chmod(str(tmp), 0o600)  # 前回の残りが別の権限で在った場合
    except OSError:
        pass
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(value + "\n")
    tmp.replace(p)


def ensure_token(rotate=False):
    """(トークン, 新しく作ったか) を返す。無ければ作る。rotate=True なら作り直す。"""
    if not rotate:
        current = read_token()
        if current:
            return current, False
    value = secrets.token_urlsafe(32)
    write_token(value)
    return value, True


# --------------------------------------------------------------------------
# 同一性（この機械が誰であるかを名乗る）
# --------------------------------------------------------------------------

_identity_cache = None


def machine_id():
    """この機械を一意に指す ID。~/.itera/machine.json に永続化する。

    URL は同一性の根拠にならない。ssh -L でポート転送すると、転送先が
    どの機械であっても OS からは 127.0.0.1:<port> に見えるためである。
    ホスト名も改名されうるので、区別のための ID は別に持つ。

    壊れた machine.json を黙って作り直すと、この機械が別人として現れ、
    OS 側の同一性照合が「別の機械に繋ぎ替えられた」と誤検出する。
    直せるのは人間だけなので、ここでは失敗させる。
    """
    if MACHINE_FILE.exists():
        try:
            data = json.loads(MACHINE_FILE.read_text(encoding="utf-8"))
        except Exception as e:
            raise SystemExit(f"[itera] Cannot read {MACHINE_FILE}: {e}")
        mid = data.get("machineId")
        if isinstance(mid, str) and mid:
            return mid
        raise SystemExit(f"[itera] {MACHINE_FILE} has no machineId")
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    mid = str(uuid.uuid4())
    tmp = MACHINE_FILE.with_suffix(".json.tmp")
    tmp.write_text(
        json.dumps({"machineId": mid, "createdAt": int(time.time() * 1000)}, indent=2),
        encoding="utf-8",
    )
    tmp.replace(MACHINE_FILE)
    return mid


def host_identity():
    """起動時に1度だけ確定させる。実行中に名前が変わる方が事故になる。"""
    global _identity_cache
    if _identity_cache is None:
        _identity_cache = {
            "hostname": socket.gethostname(),
            "user": getpass.getuser(),
            "platform": f"{platform.system()} {platform.release()}".strip(),
            "machineId": machine_id(),
        }
    return dict(_identity_cache)


# --------------------------------------------------------------------------
# 走査とメタデータ
# --------------------------------------------------------------------------

class RootScanner:
    """1ルート分の走査結果を保持する。ハッシュは (mtime, size) が変わった時だけ再計算する。"""

    def __init__(self, name, path, ignore_patterns):
        self.name = name
        self.path = Path(path).expanduser().resolve()
        self.ignore = list(ignore_patterns)
        self.meta = {}
        self.tombstones = {}
        self.hash_cache = {}
        self.lock = threading.RLock()
        self.dirty = True
        self.last_scan = 0.0
        # 中身が実際に変わったときだけ増える番号。OS 側はこれを見て調停する。
        # lastScan では駄目で、無変更でも 60 秒ごとに動くため毎回調停してしまう。
        self.rev = 0
        # 最後の走査が失敗した訳（成功したら None）。/api/status の scanError に出る。
        self.scan_error = None

    def set_ignore(self, patterns):
        with self.lock:
            self.ignore = list(patterns)
            self.dirty = True

    def is_ignored(self, rel):
        parts = rel.split("/")
        for raw in self.ignore:
            pat = (raw or "").strip()
            if not pat or pat.startswith("#"):
                continue
            if pat.endswith("/"):
                pat = pat[:-1]
            if not pat:
                continue
            if "/" in pat:
                if fnmatch.fnmatch(rel, pat):
                    return True
            else:
                if any(fnmatch.fnmatch(seg, pat) for seg in parts):
                    return True
        return False

    def file_hash(self, abs_path, st):
        key = str(abs_path)
        cached = self.hash_cache.get(key)
        if cached and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
            return cached[2]
        h = hashlib.sha256()
        with open(abs_path, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
        digest = h.hexdigest()
        self.hash_cache[key] = (st.st_mtime_ns, st.st_size, digest)
        return digest

    def scan(self):
        """フルスキャン。除外ディレクトリは枝刈り段階で捨てる（stat も hash もしない）。"""
        new_meta = {}
        base = self.path
        if not base.is_dir():
            with self.lock:
                self.meta = {}
                self.dirty = False
                self.last_scan = time.time()
            return
        for dirpath, dirnames, filenames in os.walk(base):
            rel_dir = os.path.relpath(dirpath, base).replace(os.sep, "/")
            if rel_dir == ".":
                rel_dir = ""
            kept = []
            for d in dirnames:
                rel = f"{rel_dir}/{d}" if rel_dir else d
                if self.is_ignored(rel):
                    continue
                try:
                    mtime = int(os.stat(os.path.join(dirpath, d)).st_mtime * 1000)
                except OSError:
                    # 一覧に出た後で消えた（rm -rf の途中など）。この 1 つを飛ばす（降りない）。
                    # ここで落ちると、走査ごと止まる。
                    continue
                kept.append(d)
                new_meta[rel] = {
                    "kind": "directory",
                    "size": 0,
                    "updatedAt": mtime,
                    "hash": None,
                }
            dirnames[:] = kept
            for fn in filenames:
                rel = f"{rel_dir}/{fn}" if rel_dir else fn
                if self.is_ignored(rel):
                    continue
                abs_path = os.path.join(dirpath, fn)
                try:
                    st = os.stat(abs_path)
                    new_meta[rel] = {
                        "kind": "file",
                        "size": st.st_size,
                        "updatedAt": int(st.st_mtime * 1000),
                        "hash": self.file_hash(abs_path, st),
                    }
                except (OSError, PermissionError):
                    # 読めない1件で全体を落とさない。ただし黙って消さないため記録もしない。
                    continue
        with self.lock:
            for rel in list(self.tombstones.keys()):
                if rel in new_meta:
                    del self.tombstones[rel]
            if new_meta != self.meta:
                self.rev += 1
            self.meta = new_meta
            self.dirty = False
            self.last_scan = time.time()

    def snapshot(self):
        with self.lock:
            out = dict(self.meta)
            for rel, ts in self.tombstones.items():
                out[rel] = {"kind": "file", "size": 0, "updatedAt": ts, "hash": None, "isDeleted": True}
            return out

    def mark_deleted(self, rel):
        with self.lock:
            self.tombstones[rel] = int(time.time() * 1000)
            self.meta.pop(rel, None)
            self.dirty = True
            self.rev += 1

    def move(self, old_rel, new_rel):
        """改名・移動を一覧に即時に反映する（T-0691）。

        次の走査を待つと、その間の調停が「新パスはホストに無い」と読んで VFS 側を消し、次の周で
        stub を作り直す（PUT の直後と同じ往復）。同期デーモンは onMove の直後に調停するので、
        一覧はここで動かしておく。old_rel そのものと old_rel/ 配下を同じ相対位置で new_rel の下へ。
        """
        with self.lock:
            moved = {}
            for rel in list(self.meta.keys()):
                if rel == old_rel or rel.startswith(old_rel + "/"):
                    moved[new_rel + rel[len(old_rel) :]] = self.meta.pop(rel)
            self.meta.update(moved)
            for rel in moved:
                self.tombstones.pop(rel, None)
            # 行き先のために作った親ディレクトリも載せる（走査を待たせない）
            parent = new_rel.rsplit("/", 1)[0] if "/" in new_rel else ""
            while parent and parent not in self.meta:
                try:
                    mtime = int(os.stat(self.path / parent).st_mtime * 1000)
                except OSError:
                    break
                self.meta[parent] = {"kind": "directory", "size": 0, "updatedAt": mtime, "hash": None}
                parent = parent.rsplit("/", 1)[0] if "/" in parent else ""
            self.dirty = True
            self.rev += 1
            return len(moved)

    def touch(self):
        with self.lock:
            self.dirty = True


class Bridge:
    def __init__(self, exec_enabled=True, require_token=False):
        self.state = load_state()
        self.scanners = {}
        self.exec_enabled = exec_enabled
        # True のとき、トークンを持った相手だけを通す（build_app の TokenGate が読む）。
        self.require_token = require_token
        # 変更検知。serve のときだけ入る（CLI では None のまま）。
        self.watcher = None
        for name, path in self.state["roots"].items():
            self.scanners[name] = RootScanner(name, path, self.ignore_for(name))

    # -- 無視パターン -----------------------------------------------------
    def ignore_for(self, name):
        """ルートで効く一覧。OS 側から受け取ったものがあればそれ、無ければ全体の既定。"""
        pats = self.state["rootIgnore"].get(name)
        return list(pats) if isinstance(pats, list) else list(self.state["ignorePatterns"])

    def ignore_source(self, name):
        return "client" if isinstance(self.state["rootIgnore"].get(name), list) else "server"

    def set_root_ignore(self, name, patterns):
        """OS 側が送ってきた一覧を保存して即座に効かせる。変わったときだけ True。"""
        patterns = [str(p) for p in patterns]
        with _state_lock:
            if name not in self.state["roots"]:
                raise KeyError(name)
            if self.state["rootIgnore"].get(name) == patterns:
                return False
            self.state["rootIgnore"][name] = patterns
            save_state(self.state)
            s = self.scanners.get(name)
            if s:
                s.set_ignore(patterns)
        return True

    # -- ルート管理 -------------------------------------------------------
    def add_root(self, path, name=None):
        p = Path(path).expanduser().resolve()
        if not p.is_dir():
            raise ValueError(f"No such directory: {p}")
        name = name or p.name
        with _state_lock:
            existing = self.state["roots"].get(name)
            if existing and Path(existing).resolve() != p:
                raise ValueError(f"The root name '{name}' is already used for another path: {existing}")
            self.state["roots"][name] = str(p)
            save_state(self.state)
            self.scanners[name] = RootScanner(name, p, self.ignore_for(name))
        # **起動後に増えたルートにも監視を張る。** これを忘れると、そのルートは
        # 60 秒ごとの保険走査でしか変更に気づかない（実測 42〜57 秒）。
        if self.watcher:
            self.watcher.watch(name)
        return name

    def remove_root(self, name):
        with _state_lock:
            if name not in self.state["roots"]:
                raise KeyError(name)
            del self.state["roots"][name]
            self.state["rootIgnore"].pop(name, None)
            save_state(self.state)
            self.scanners.pop(name, None)
        if self.watcher:
            self.watcher.unwatch(name)

    def scanner(self, name):
        s = self.scanners.get(name)
        if s is None:
            raise KeyError(name)
        return s

    def set_ignore(self, patterns):
        with _state_lock:
            self.state["ignorePatterns"] = list(patterns)
            save_state(self.state)
            for name, s in self.scanners.items():
                # OS 側から受け取った一覧を持つルートには全体の既定は効かない
                if self.ignore_source(name) == "server":
                    s.set_ignore(patterns)

    def rev_token(self):
        """いまの状態を表す短い文字列。ルートの増減と各ルートの rev を含む。

        約束するのは一点だけ:「中身が変わればこの文字列も変わる」。
        OS 側はこれを解釈せず、受け取った値をそのまま since に載せて返す。
        """
        with _state_lock:
            names = sorted(self.state["roots"].keys())
        parts = []
        for name in names:
            s = self.scanners.get(name)
            parts.append(f"{name}:{s.rev if s else 0}")
        return "|".join(parts)

    def describe(self):
        out = []
        for name, path in self.state["roots"].items():
            s = self.scanners.get(name)
            out.append({
                "name": name,
                "path": str(path),
                "files": len(s.meta) if s else 0,
                "lastScan": s.last_scan if s else 0,
                "rev": s.rev if s else 0,
                # 監視が張れているか。**黙って効いていない**のがいちばん困るので必ず出す。
                "watching": bool(self.watcher and self.watcher.is_watching(name)),
                "watchError": self.watcher.error_of(name) if self.watcher else "the watcher is not running",
                # 読むスレッドが終わっていて、張り直した回数（ふつうは 0。増えるなら、訳がサーバーのログに出ている）。
                "watchRestarts": self.watcher.restarts.get(name, 0) if self.watcher else 0,
                # 最後の走査が失敗した訳（ふつうは None）。
                "scanError": s.scan_error if s else None,
                # いま効いている無視パターン。OS 側は自分の一覧と比べ、違えば送り直す。
                # 旧サーバーはこの鍵を持たないので、OS 側は「無ければ送らない」と判断できる。
                "ignorePatterns": list(s.ignore) if s else [],
                "ignoreSource": self.ignore_source(name),
            })
        return out


# --------------------------------------------------------------------------
# サーバー
# --------------------------------------------------------------------------

def build_app(bridge):
    from fastapi import FastAPI, HTTPException, Request
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import JSONResponse, Response

    class TokenGate:
        """必須のとき、トークンを持った相手だけを通す（素の ASGI ミドルウェア）。

        * /api/ に限らず全部の道を見る（/docs・/openapi.json も出さない）。
        * CORS のミドルウェアより内側に置く。ブラウザの preflight（OPTIONS）は外側の CORS が
          答えるのでここへは届かず、ここが返す 401 には外側で CORS のヘッダが付く
          （付かないと、ブラウザの側では 401 ではなく通信の失敗に見える）。
        * 必須なのにトークンのファイルが読めないときは、全部断る（開けない側へ倒す）。
        """

        def __init__(self, inner):
            self.inner = inner

        async def __call__(self, scope, receive, send):
            if scope["type"] != "http" or not bridge.require_token:
                await self.inner(scope, receive, send)
                return
            supplied = None
            for key, value in scope.get("headers") or []:
                if key == b"authorization":
                    supplied = value.decode("latin-1")
                    break
            try:
                expected = read_token()
            except OSError:
                expected = None
            if supplied is None:
                code = "token_required"
            else:
                scheme, _, credential = supplied.partition(" ")
                same = bool(expected) and hmac.compare_digest(
                    credential.strip().encode("utf-8"), (expected or "").encode("utf-8")
                )
                code = None if scheme.lower() == "bearer" and same else "token_invalid"
            if code is None:
                await self.inner(scope, receive, send)
                return
            detail = (
                "This server requires a token" if code == "token_required" else "The token was not accepted"
            )
            body = json.dumps({"detail": detail, "code": code, "tokenRequired": True}).encode("utf-8")
            await send({
                "type": "http.response.start",
                "status": 401,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode("ascii")),
                    (b"www-authenticate", b"Bearer"),
                ],
            })
            await send({"type": "http.response.body", "body": body})

    app = FastAPI(title="Itera Local Bridge", version=VERSION)
    # add_middleware は後から足したものが外側になる。関門を先に、CORS を後に足す。
    app.add_middleware(TokenGate)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"], allow_methods=["*"], allow_headers=["*"], expose_headers=["*"],
    )

    def get_scanner(root):
        try:
            return bridge.scanner(root)
        except KeyError:
            raise HTTPException(status_code=404, detail=f"Unknown root: {root}")

    def resolve(scanner, rel):
        target = (scanner.path / rel).resolve()
        if target != scanner.path and scanner.path not in target.parents:
            raise HTTPException(status_code=400, detail="Paths outside the root cannot be touched")
        return target

    def status_payload():
        # 同一性を平坦に載せる。OS 側はこれを接続名の決定と、
        # アンカー照合（別の機械に繋ぎ替えられていないか）に使う。
        out = {
            "version": VERSION,
            "configDir": str(CONFIG_DIR),
            "execEnabled": bridge.exec_enabled,
            # この応答が読めている相手は、既に関門を通っている。画面に「保護されている」と出すための旗。
            "tokenRequired": bridge.require_token,
            "roots": bridge.describe(),
            "ignorePatterns": bridge.state["ignorePatterns"],
            # 変更検知の版。OS 側はこれをそのまま since に載せて返してくる。
            "revToken": bridge.rev_token(),
            # long-poll に対応していることの明示。旧サーバーはこの鍵を持たないので、
            # OS 側は「無ければ従来の間隔ポーリング」と判断できる。
            "longPoll": True,
        }
        out.update(host_identity())
        return out

    @app.get("/api/status")
    async def status(wait: float = 0.0, since: str = ""):
        """wait>0 かつ since が渡されたら、版が変わるまで応答を保留する（long-poll）。

        反映の遅れの支配項は OS 側の 5 秒ポーリングだった（実測）。
        「変わったら即返す」経路を足して、その待ちを 0 にする。
        待機は asyncio.sleep で行う。イベントループもワーカースレッドも塞がない。
        since が空・古い・壊れているときは待たずに即返す（誤って待たせない）。
        """
        if wait > 0 and since:
            deadline = time.monotonic() + min(wait, MAX_LONG_POLL_SEC)
            while bridge.rev_token() == since and time.monotonic() < deadline:
                await asyncio.sleep(LONG_POLL_STEP_SEC)
        return status_payload()

    @app.get("/api/roots")
    async def list_roots():
        return {"roots": bridge.describe()}

    @app.post("/api/roots")
    async def add_root(payload: dict):
        try:
            name = bridge.add_root(payload.get("path"), payload.get("name"))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        bridge.scanner(name).touch()
        return {"ok": True, "name": name}

    @app.delete("/api/roots/{name}")
    async def del_root(name: str):
        try:
            bridge.remove_root(name)
        except KeyError:
            raise HTTPException(status_code=404, detail=f"Unknown root: {name}")
        return {"ok": True}

    @app.get("/api/config")
    async def get_config():
        return {"ignorePatterns": bridge.state["ignorePatterns"]}

    @app.post("/api/config")
    async def set_config(payload: dict):
        pats = payload.get("ignorePatterns")
        if not isinstance(pats, list):
            raise HTTPException(status_code=400, detail="ignorePatterns must be an array")
        bridge.set_ignore(pats)
        return {"ok": True}

    @app.get("/api/{root}/meta")
    async def get_meta(root: str):
        return get_scanner(root).snapshot()

    @app.post("/api/{root}/ignore")
    def set_root_ignore(root: str, payload: dict):
        """OS 側の無視パターンを受け取り、このルートの列挙に効かせる（T-0164）。

        送られてくるのは OS 側で実際に効いている一覧（全体 ∪ 接続 ∪ ルートの和）。
        ここでは**それをそのまま**使う。サーバー側で足し引きすると両者の判定がずれ、
        「OS には来ないのに掃除の対象にも出ない」項目が生まれる。
        変わったときはその場で走査し直し、応答が返る時点で一覧に反映済みにする。
        """
        scanner = get_scanner(root)
        pats = payload.get("ignorePatterns")
        if not isinstance(pats, list) or not all(isinstance(p, str) for p in pats):
            raise HTTPException(status_code=400, detail="ignorePatterns must be an array of strings")
        changed = bridge.set_root_ignore(root, pats)
        if changed:
            scanner.scan()
        return {
            "ok": True,
            "changed": changed,
            "count": len(scanner.ignore),
            "files": len(scanner.meta),
            "rev": scanner.rev,
        }

    # 以下、ブロックする処理を持つハンドラは async def にしない。
    # async def の中で同期 I/O を回すとイベントループが止まり、その間サーバーは
    # 一切の要求に応答できなくなる（bash_exec の中から attach を呼んで自滅した）。
    # 素の def にすると Starlette がワーカースレッドで実行してくれる。
    @app.get("/api/{root}/file/{rel:path}")
    def get_file(root: str, rel: str):
        scanner = get_scanner(root)
        target = resolve(scanner, rel)
        if not target.is_file():
            raise HTTPException(status_code=404, detail="No such file")
        return Response(content=target.read_bytes(), media_type="application/octet-stream")

    @app.put("/api/{root}/file/{rel:path}")
    async def put_file(root: str, rel: str, request: Request):
        scanner = get_scanner(root)
        target = resolve(scanner, rel)
        expected = request.headers.get("x-expected-hash")
        if expected and target.is_file():
            st = target.stat()
            current = scanner.file_hash(str(target), st)
            if current != expected:
                # 楽観的排他。取り違えたまま上書きするより失敗させる。
                raise HTTPException(status_code=409, detail="The host copy has changed")
        body = await request.body()
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(body)
        st = target.stat()
        digest = scanner.file_hash(str(target), st)
        scanner.touch()
        return {"hash": digest, "size": st.st_size, "updatedAt": int(st.st_mtime * 1000)}

    @app.delete("/api/{root}/file/{rel:path}")
    def delete_file(root: str, rel: str, request: Request):
        scanner = get_scanner(root)
        target = resolve(scanner, rel)
        expected = request.headers.get("x-expected-hash")
        if expected and target.is_file():
            current = scanner.file_hash(str(target), target.stat())
            if current != expected:
                raise HTTPException(status_code=409, detail="The host copy has changed")
        if target.is_dir():
            shutil.rmtree(target)
        elif target.exists():
            target.unlink()
        else:
            raise HTTPException(status_code=404, detail="No such file")
        scanner.mark_deleted(rel)
        return {"ok": True}

    @app.post("/api/{root}/move")
    def move_path(root: str, payload: dict):
        """改名・移動（T-0691）。同期デーモンの onMove が呼ぶ。VFS 側を動かす**前**に呼ばれるので、
        ここで動かせなければ 4xx を返す（デーモンは false を返し、OS が実体化してから動かす）。
        """
        scanner = get_scanner(root)
        old_rel = str(payload.get("from") or "").strip("/")
        new_rel = str(payload.get("to") or "").strip("/")
        if not old_rel or not new_rel:
            raise HTTPException(status_code=400, detail="from / to are required")
        src = resolve(scanner, old_rel)
        dst = resolve(scanner, new_rel)
        if src == scanner.path or dst == scanner.path:
            raise HTTPException(status_code=400, detail="The root itself cannot be moved")
        if not src.exists():
            raise HTTPException(status_code=404, detail="No such file")
        if dst.exists():
            raise HTTPException(status_code=409, detail="The destination already exists")
        if src in dst.parents:
            raise HTTPException(status_code=400, detail="Cannot move a directory into itself")
        dst.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.replace(src, dst)
        except OSError:
            shutil.move(str(src), str(dst))
        moved = scanner.move(old_rel, new_rel)
        return {"ok": True, "moved": moved}

    @app.post("/api/{root}/verify")
    def verify(root: str, payload: dict):
        """スタブ化の前提確認。実体があり、ハッシュが一致するときだけ ok を返す。

        「不在」と「判定不能」を混ぜないため、判定できない場合は 5xx を返して
        呼び出し側に中断させる（ここで False を返すと破壊が進む）。
        """
        scanner = get_scanner(root)
        results = {}
        for rel in payload.get("paths", []):
            target = resolve(scanner, rel)
            if not target.is_file():
                results[rel] = {"present": False}
                continue
            st = target.stat()
            results[rel] = {"present": True, "hash": scanner.file_hash(str(target), st), "size": st.st_size}
        return {"results": results}

    @app.post("/api/{root}/search")
    def search(root: str, payload: dict):
        scanner = get_scanner(root)
        query = payload.get("query") or ""
        if not query:
            raise HTTPException(status_code=400, detail="query is required")
        use_regex = bool(payload.get("regex"))
        limit = min(int(payload.get("limit") or 40), 500)
        include = payload.get("include") or ""
        matches = _run_search(scanner, query, use_regex, include, limit)
        return {"matches": matches, "count": len(matches), "engine": _search_engine()}

    @app.post("/api/exec")
    def api_exec(payload: dict):
        if not bridge.exec_enabled:
            raise HTTPException(status_code=403, detail="This server was started with --exec off")
        command = (payload.get("command") or "").strip()
        if not command:
            raise HTTPException(status_code=400, detail="command is required")
        timeout = min(int(payload.get("timeout") or 60), 600)
        scope = payload.get("scope") or "root"
        cwd_in = payload.get("cwd") or "."
        if scope == "host":
            cwd = Path(cwd_in).expanduser().resolve() if cwd_in != "." else Path.home()
        else:
            scanner = get_scanner(payload.get("root"))
            cwd = (scanner.path / cwd_in).resolve()
            if cwd != scanner.path and scanner.path not in cwd.parents:
                raise HTTPException(status_code=400, detail="cwd points outside the root")
        if not cwd.is_dir():
            raise HTTPException(status_code=400, detail=f"No such working directory: {cwd}")
        started = time.time()
        try:
            proc = subprocess.run(
                ["bash", "-lc", command], cwd=str(cwd),
                capture_output=True, text=True, timeout=timeout,
                encoding="utf-8", errors="replace",
            )
            out, err, code = proc.stdout, proc.stderr, proc.returncode
        except subprocess.TimeoutExpired as e:
            out = e.stdout.decode("utf-8", "replace") if isinstance(e.stdout, bytes) else (e.stdout or "")
            err = (e.stderr.decode("utf-8", "replace") if isinstance(e.stderr, bytes) else (e.stderr or "")) + f"\n[timeout {timeout}s]"
            code = 124
        for s in bridge.scanners.values():
            s.touch()
        return {
            "exitCode": code,
            "stdout": out,
            "stderr": err,
            "cwd": str(cwd),
            "durationMs": int((time.time() - started) * 1000),
        }

    # 変更通知に WebSocket は使わない。素の uvicorn では upgrade が失敗するうえ、
    # 送信側の実装も無かった。OS 側は /api/status の rev を見て変更に気づく。
    return app


def _search_engine():
    return "ripgrep" if shutil.which("rg") else "python"


def _run_search(scanner, query, use_regex, include, limit):
    matches = []
    rg = shutil.which("rg")
    if rg:
        cmd = [rg, "--line-number", "--no-heading", "--color", "never", "--max-count", "5"]
        if not use_regex:
            cmd.append("--fixed-strings")
        if include:
            for ext in [e.strip() for e in include.split(",") if e.strip()]:
                cmd += ["--glob", f"*{ext}"]
        for pat in scanner.ignore:
            pat = (pat or "").strip()
            if pat and not pat.startswith("#"):
                cmd += ["--glob", f"!{pat}"]
        cmd += [query, str(scanner.path)]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60,
                                  encoding="utf-8", errors="replace")
            for line in proc.stdout.splitlines():
                parts = line.split(":", 2)
                if len(parts) < 3:
                    continue
                rel = os.path.relpath(parts[0], scanner.path).replace(os.sep, "/")
                matches.append({"path": rel, "line": int(parts[1]), "text": parts[2][:300]})
                if len(matches) >= limit:
                    break
            return matches
        except Exception:
            pass  # ripgrep が失敗したら Python 実装へ落とす
    import re
    needle = re.compile(query) if use_regex else None
    exts = [e.strip() for e in include.split(",") if e.strip()] if include else []
    for rel, info in sorted(scanner.snapshot().items()):
        if info.get("kind") != "file" or info.get("isDeleted"):
            continue
        if exts and not any(rel.endswith(e) for e in exts):
            continue
        target = scanner.path / rel
        try:
            with open(target, "r", encoding="utf-8", errors="ignore") as f:
                for i, line in enumerate(f, 1):
                    hit = needle.search(line) if needle else (query in line)
                    if hit:
                        matches.append({"path": rel, "line": i, "text": line.rstrip()[:300]})
                        if len(matches) >= limit:
                            return matches
        except (OSError, UnicodeDecodeError):
            continue
    return matches


def _make_filtered_inotify(scanner):
    """ignore に当たるディレクトリへ watch を張らない Inotify を作る。

    watchdog の `Observer.schedule(..., recursive=True)` は木を丸ごと歩いて
    **ディレクトリ1つにつき inotify watch を1つ**張る。ignore を渡す口が無いので、
    scanner に渡してある一覧が監視側には一切効いていなかった（v3.6.0 まで）。
    実測では ws_itera 配下 666,152 ディレクトリに watch を張ろうとし、
    `fs.inotify.max_user_watches`（既定 65,536）を1プロセスで食い潰していた。
    ignore を適用すれば 35 個で足りる。

    ルートを小分けにして `schedule` を複数回呼ぶ案は採らない。schedule 1回につき
    inotify **インスタンス**が1つ増え、今度は `max_user_instances`（既定 128）に
    当たるため。枝刈りは1つのインスタンスの中でやる。
    """
    import errno
    from watchdog.observers.inotify_c import Inotify

    root = str(scanner.path)

    def ignored(raw):
        # watchdog は bytes のパスを渡してくる。判定のときだけ str に直す。
        try:
            p = os.fsdecode(raw)
        except Exception:
            return False
        if p == root:
            return False
        try:
            rel = os.path.relpath(p, root)
        except ValueError:
            return False
        if rel.startswith(".."):
            return False
        return scanner.is_ignored(rel.replace(os.sep, "/"))

    class _WdForPath(dict):
        """ディレクトリ → watch の番号。**watch を張らなかった（除外した）ディレクトリを引かれても落ちない。**

        watchdog は、新しいディレクトリを見つけると、その下を歩いて（read_events の中の
        _recursive_simulate）、ファイルごとに「親のディレクトリの watch」をここで引く。親が、除外して
        watch を張らなかったディレクトリ（__pycache__ …）だと KeyError になり、読むスレッドごと終わって、
        以後、変化が 1 つも届かなかった（T-1481。実機では、起動から 1 時間もたなかった）。
        -1 は「watch が無い」の番号（下の _add_watch が、除外に返すのと同じ。カーネルの番号は 1 から）。
        載せはしない（in・一覧・削除は、前のまま）。
        """

        def __missing__(self, key):
            return -1

    class FilteredInotify(Inotify):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            # 読むスレッドが起きるのは、この後（InotifyBuffer は、作ってから start する）。
            self._wd_for_path = _WdForPath(self._wd_for_path)

        def _add_watch(self, path, mask):
            # 起動時の一括登録だけでなく、**後から作られたディレクトリ**もここを通る。
            if ignored(path):
                return -1
            return super()._add_watch(path, mask)

        def _add_dir_watch(self, path, mask, *, recursive):
            if not os.path.isdir(path):
                raise OSError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), path)
            self._add_watch(path, mask)
            if not recursive:
                return
            for base, dirnames, _ in os.walk(path):
                # 枝刈り。無視する木には watch を張らないだけでなく、**降りない**
                # （node_modules を 63 万ディレクトリ歩くコストごと消える）。
                dirnames[:] = [
                    d for d in dirnames
                    if not os.path.islink(os.path.join(base, d))
                    and not ignored(os.path.join(base, d))
                ]
                for d in dirnames:
                    self._add_watch(os.path.join(base, d), mask)

    return FilteredInotify


class RootWatcher:
    """ホスト側の変更検知。

    **ルートは起動後にも増える。** v3.3.0 までは起動時に存在したルートにしか監視を
    張っておらず、`attach` で足したルートは 60 秒ごとの保険走査でしか気づかなかった。
    しかも遅いだけで動いてはいるので、壊れていることに気づけない
    （実測: 書き込みから rev 更新まで 42〜57 秒）。

    そこで (1) ルートの増減に追従し、(2) **監視が張れているかを外から見えるようにする**。
    watchdog が無い環境や inotify の上限に当たった環境でも、定期走査で動き続ける。
    """

    def __init__(self, bridge):
        self.bridge = bridge
        self.observer = None
        self.watches = {}
        self.errors = {}
        self.error = None
        # ルート → 読むスレッドが終わっていて、張り直した回数／最後に張り直した時刻
        self.restarts = {}
        self.last_restart = {}
        # schedule 中だけ watchdog の内部クラスを差し替えるので、同時に走らせない。
        self._schedule_lock = threading.Lock()
        try:
            from watchdog.observers import Observer
            from watchdog.events import FileSystemEventHandler
        except ImportError:
            self.error = "watchdog is not installed, so changes are only picked up by the periodic scan"
            return

        class Handler(FileSystemEventHandler):
            def __init__(self, scanner):
                self.scanner = scanner

            def on_any_event(self, event):
                self.scanner.touch()

        self._handler_cls = Handler
        self.observer = Observer()
        self.observer.daemon = True
        self.observer.start()

    def watch(self, name):
        """ルート1つに監視を張る。二重には張らない。"""
        if not self.observer or name in self.watches:
            return
        scanner = self.bridge.scanners.get(name)
        if scanner is None or not scanner.path.is_dir():
            return
        try:
            self.watches[name] = self._schedule_filtered(scanner)
            self.errors.pop(name, None)
        except OSError as e:
            # inotify の上限などで張れないことがある。**握りつぶさず理由を残す**
            # （定期走査があるので同期そのものは続く）。
            self.errors[name] = f"Could not start watching: {e}"

    def _schedule_filtered(self, scanner):
        """ignore を効かせて schedule する。

        watchdog に ignore を渡す口が無いため、schedule が内部で作る Inotify を
        **この呼び出しの間だけ**差し替える。InotifyBuffer は emitter の
        `on_thread_start()` で作られ、それは `BaseThread.start()` が同期的に呼ぶので、
        schedule から戻った時点で生成は終わっている（競合しない）。

        差し替えられない環境（watchdog の構成違い、inotify を使わない OS）では
        素の schedule に落ちる。その場合の挙動は従来どおりで、壊れはしない。
        """
        handler = self._handler_cls(scanner)
        path = str(scanner.path)
        try:
            from watchdog.observers import inotify_buffer as _ib
            filtered = _make_filtered_inotify(scanner)
        except Exception:
            return self.observer.schedule(handler, path, recursive=True)

        with self._schedule_lock:
            original = _ib.Inotify
            _ib.Inotify = filtered
            try:
                return self.observer.schedule(handler, path, recursive=True)
            finally:
                _ib.Inotify = original

    def unwatch(self, name):
        w = self.watches.pop(name, None)
        self.errors.pop(name, None)
        if w and self.observer:
            try:
                self.observer.unschedule(w)
            except Exception:
                pass

    def watch_all(self):
        for name in list(self.bridge.scanners.keys()):
            self.watch(name)

    def _reader_alive(self, name):
        """そのルートの監視が、本当に動いているか（変化を読むスレッドが生きているか）。

        監視を張った（self.watches に在る）だけでは、動いているとは言えない。watchdog の inotify の
        読むスレッド（InotifyBuffer）が例外で終わると、emitter は待ち続けるだけで、何も届かなくなる。
        読むスレッドを持たない作り（inotify でない OS）では、emitter が生きていれば、動いているとする。
        """
        w = self.watches.get(name)
        if w is None or not self.observer:
            return False
        for emitter in list(getattr(self.observer, "emitters", ())):
            if getattr(emitter, "watch", None) is not w:
                continue
            if not emitter.is_alive():
                return False
            reader = getattr(emitter, "_inotify", None)
            if reader is not None and hasattr(reader, "is_alive") and not reader.is_alive():
                return False
            return True
        return False

    def is_watching(self, name):
        # **黙って効いていない**のがいちばん困る。張った、ではなく、いま動いている、を答える。
        return self._reader_alive(name)

    def check(self, now=None):
        """読むスレッドが終わっている監視を、張り直す（scan_loop が刻みごとに呼ぶ）。張り直したルートの名前を返す。

        張り直すと、木を歩いて、いま在るディレクトリの全部に watch を張る。終わっていた間の変化は
        届いていないので、走査し直させる（touch）。張り直した直後にまた終わったら、
        WATCH_RESTART_GAP_SEC はあける（刻みごとに木を歩き直さない）。その間は watching が false で、訳が出る。
        """
        if not self.observer:
            return []
        now = time.time() if now is None else now
        revived = []
        for name in list(self.watches.keys()):
            if self._reader_alive(name):
                continue
            last = self.last_restart.get(name)
            if last is not None and now - last < WATCH_RESTART_GAP_SEC:
                self.errors[name] = (
                    "The watcher stopped again right after a restart "
                    f"(restarted {self.restarts.get(name, 0)} time(s)). "
                    f"Retrying every {int(WATCH_RESTART_GAP_SEC)} s; see the server log for the reason."
                )
                continue
            self.last_restart[name] = now
            self.restarts[name] = self.restarts.get(name, 0) + 1
            print(
                f"[itera] The change watcher of root '{name}' had stopped. "
                f"Watching again (restart #{self.restarts[name]}) and rescanning.",
                file=sys.stderr, flush=True,
            )
            self.unwatch(name)
            self.watch(name)  # 張れなければ、訳が errors に残る（watching は false のまま）
            scanner = self.bridge.scanners.get(name)
            if scanner is not None:
                scanner.touch()
            revived.append(name)
        return revived

    def error_of(self, name):
        return self.errors.get(name) or self.error


def start_watchers(bridge):
    """変更検知を起動し、いまあるルートすべてに監視を張る。"""
    watcher = RootWatcher(bridge)
    bridge.watcher = watcher
    watcher.watch_all()
    return watcher


def scan_loop(bridge, quiet_sec=1.5, safety_sec=60.0):
    """デバウンス付きの再走査ループ。イベント1件ごとの即時フルスキャンはしない
    （v2.0 はそれで 13GB のツリー移動時に事実上ハングした）。"""
    last_touch = {}
    while True:
        try:
            scan_tick(bridge, last_touch, time.time(), quiet_sec, safety_sec)
        except Exception as e:
            # scan_tick は投げない作りだが、このスレッドが終わると、保険の走査も止まる。もう 1 段、受ける。
            _complain("scan_loop", f"The scan loop hit an error and continues: {type(e).__name__}: {e}")
        time.sleep(0.5)


_complaints = {}


def _complain(key, message):
    """同じ文を、刻みごとには書かない（文が変わったときだけ、ログに 1 行）。"""
    if _complaints.get(key) != message:
        _complaints[key] = message
        print(f"[itera] {message}", file=sys.stderr, flush=True)


def scan_tick(bridge, last_touch, now, quiet_sec=1.5, safety_sec=60.0):
    """scan_loop の 1 刻み。汚れてから quiet_sec の静穏待ちの後に走査・汚れていなければ safety_sec ごとの保険の走査。

    **この中のどれが失敗しても、例外を外へ出さない**（T-1481）。ここで落ちると scan_loop のスレッドが終わり、
    保険の走査も止まって、同期が全部、黙って止まる。失敗は /api/status（scanError・watchError）とログに出し、
    走査は、静穏待ちをもう 1 回おいて、やり直す。
    """
    if bridge.watcher:
        try:
            bridge.watcher.check()
        except Exception as e:
            _complain("watcher", f"Checking the change watcher failed: {type(e).__name__}: {e}")
    for name, scanner in list(bridge.scanners.items()):
        if scanner.dirty:
            last_touch.setdefault(name, now)
            if now - last_touch[name] < quiet_sec:
                continue
        elif now - scanner.last_scan < safety_sec:
            continue
        try:
            scanner.scan()
            last_touch.pop(name, None)
            scanner.scan_error = None
            _complaints.pop(f"scan:{name}", None)
        except Exception as e:
            message = f"{type(e).__name__}: {e}"
            scanner.scan_error = message
            _complain(f"scan:{name}", f"Scanning root '{name}' failed and will be retried: {message}")
            scanner.touch()
            last_touch[name] = now


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------

def cli_request(port, method, path, payload=None, host="127.0.0.1"):
    import urllib.error
    import urllib.request
    url = f"http://{host}:{port}{path}"
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if data:
        req.add_header("Content-Type", "application/json")
    # 同じ機械の、同じ設定の置き場のトークンを送る（必須でないサーバーは見ないだけ）。
    try:
        token = read_token()
    except OSError:
        token = None
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            return json.loads(res.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        if e.code == 401:
            raise SystemExit(
                f"[itera] The server at {url} requires a token and did not accept ours ({token_path()}). "
                "Run this command with the same ITERA_CONFIG_DIR as the server."
            )
        detail = e.read().decode("utf-8", "replace")[:200]
        raise SystemExit(f"[itera] The server refused the request ({url}): HTTP {e.code} {detail}")
    except urllib.error.URLError as e:
        raise SystemExit(f"[itera] Cannot reach the server ({url}): {e}")


def main():
    parser = argparse.ArgumentParser(description="Itera OS Local Bridge")
    sub = parser.add_subparsers(dest="cmd")

    p_serve = sub.add_parser("serve", help="start the server")
    p_serve.add_argument("--port", type=int, default=8001)
    p_serve.add_argument("--host", default="127.0.0.1")
    p_serve.add_argument("--dir", action="append", default=[], help="root to add at startup (repeatable)")
    p_serve.add_argument("--exec", dest="exec_mode", choices=["on", "off"], default="on")
    p_serve.add_argument(
        "--require-token", action="store_true",
        help="let in only the clients that send the token (see the token command)",
    )

    p_attach = sub.add_parser("attach", help="add a root")
    p_attach.add_argument("dir", nargs="?", default=".")
    p_attach.add_argument("--name")
    p_attach.add_argument("--port", type=int, default=8001)
    p_attach.add_argument("--host", default="127.0.0.1", help="where the server listens (serve --host)")

    p_detach = sub.add_parser("detach", help="detach a root")
    p_detach.add_argument("name")
    p_detach.add_argument("--port", type=int, default=8001)
    p_detach.add_argument("--host", default="127.0.0.1", help="where the server listens (serve --host)")

    p_token = sub.add_parser("token", help="print the connection token (creates it if missing)")
    p_token.add_argument("--rotate", action="store_true", help="replace the token with a new one")

    p_ls = sub.add_parser("ls", help="list the roots")
    p_ls.add_argument("--port", type=int, default=8001)
    p_ls.add_argument("--host", default="127.0.0.1", help="where the server listens (serve --host)")

    args = parser.parse_args()

    if args.cmd in (None, "serve"):
        port = getattr(args, "port", 8001)
        host = getattr(args, "host", "127.0.0.1")
        require_token = bool(getattr(args, "require_token", False))
        if require_token:
            # 必須なのにトークンが無いまま港を開けない（誰も通れないサーバーになる）。
            _, created = ensure_token()
            if created:
                print(f"[itera] Token created: {token_path()}")
        bridge = Bridge(exec_enabled=getattr(args, "exec_mode", "on") == "on", require_token=require_token)
        for d in getattr(args, "dir", []):
            name = bridge.add_root(d)
            print(f"[itera] Root added: {name} -> {Path(d).expanduser().resolve()}")
        for s in bridge.scanners.values():
            s.scan()
        start_watchers(bridge)
        threading.Thread(target=scan_loop, args=(bridge,), daemon=True).start()
        import uvicorn
        ident = host_identity()
        print(f"[itera] Local Bridge v{VERSION} — http://{host}:{port}")
        print(f"[itera] Identity: {ident['hostname']} ({ident['user']}@{ident['platform']})")
        print(f"[itera] machineId: {ident['machineId']}")
        print(f"[itera] Roots: {[r['name'] for r in bridge.describe()] or '(none; add one with itera attach)'}")
        for r in bridge.describe():
            state = "watching" if r["watching"] else f"not watching ({r['watchError'] or 'reason unknown'})"
            print(f"[itera]   {r['name']}: {state}")
        print(f"[itera] Shell exec: {'enabled' if bridge.exec_enabled else 'disabled (--exec off)'}")
        if bridge.require_token:
            print(f"[itera] Token: required ({token_path()}; print it with the token command)")
        else:
            print("[itera] Token: not required (anyone who can reach this port gets in; see --require-token)")
        uvicorn.run(build_app(bridge), host=host, port=port, log_level="warning")
        return

    if args.cmd == "token":
        value, created = ensure_token(rotate=args.rotate)
        # 標準出力にはトークンだけを出す（$(… token) で受けられるように）。説明は標準エラーへ。
        if created:
            what = "Replaced" if args.rotate else "Created"
            print(
                f"[itera] {what}: {token_path()} (a running server picks it up without a restart)",
                file=sys.stderr,
            )
        print(value)
        return

    if args.cmd == "attach":
        path = str(Path(args.dir).expanduser().resolve())
        res = cli_request(args.port, "POST", "/api/roots", {"path": path, "name": args.name}, host=args.host)
        print(f"[itera] Added: {res.get('name')} -> {path}")
        return

    if args.cmd == "detach":
        cli_request(args.port, "DELETE", f"/api/roots/{args.name}", host=args.host)
        print(f"[itera] Detached: {args.name}")
        return

    if args.cmd == "ls":
        res = cli_request(args.port, "GET", "/api/roots", host=args.host)
        for r in res.get("roots", []):
            print(f"  {r['name']:<20} {r['files']:>7} files  {r['path']}")
        return


if __name__ == "__main__":
    main()