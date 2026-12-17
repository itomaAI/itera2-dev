/**
 * src/core/vfs/VfsLockManager.ts
 * Itera OS v2: VFS Hierarchical Asynchronous Mutex
 *
 * 決まり:
 *  1. 錠は階層つき。2 つのパスは、同じか、片方がもう片方の祖先のとき「関係する」。
 *     根（''）は全部のパスの祖先。
 *  2. 取り手は、呼ばれたその場（await を挟まない区間）で、自分の全部のパスを予約する。
 *  3. 取り手が待つのは、自分より先に予約した、関係する取り手だけ。
 *
 * 3 から、待ちの向きは必ず「後から来た取り手 → 先に来た取り手」になり、輪は出来ない（行き詰まらない）。
 * 2 を破ってパスを 1 つずつ間を空けて予約すると、その間に来た取り手が一部のパスで先になり、
 * 互いに待つ輪が出来る（T-1431: rename・copy・restore と、祖先のパスの操作）。
 *
 * 再入はできない: task の中から、自分が持っているパスに関係する錠を取ると、自分を待って止まる。
 */

export class VfsLockManager {
  /**
   * パス → そのパスを最後に予約した取り手が終わると解ける Promise（そのパスの列の最後尾）。
   * ここに入る Promise は reject しない（待ちと、解くだけの Promise から作る）。
   */
  private locks: Map<string, Promise<void>> = new Map();

  /**
   * 1 つのパスの錠を取り、タスクを実行する。
   * 自分自身だけでなく、祖先（親ディレクトリ）や子孫（配下のファイル）の錠も待つ。
   */
  acquire<T>(path: string, task: () => Promise<T>): Promise<T> {
    return this.acquireMultiple([path], task);
  }

  /**
   * 複数のパスの錠をまとめて 1 回で取り、タスクを実行する。
   * タスクの間、渡したパスの全部（と、その祖先・子孫）がほかの取り手から守られる。
   */
  async acquireMultiple<T>(paths: string[], task: () => Promise<T>): Promise<T> {
    const own = Array.from(new Set(paths.map((p) => this._normalize(p))));

    // 先に予約した取り手のうち、自分のどれかのパスに関係するもの全部
    const earlier = new Set<Promise<void>>();
    for (const [lockedPath, tail] of this.locks) {
      if (own.some((p) => this._related(p, lockedPath))) earlier.add(tail);
    }
    const waitPromise: Promise<unknown> = earlier.size > 0 ? Promise.all(earlier) : Promise.resolve();

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    // 自分の全部のパスを、ここで予約する（ここまでに await は無い）。
    // 同じパスの前の最後尾は earlier に入っているので、置き換えてよい。
    const tail = waitPromise.then(() => held);
    for (const p of own) this.locks.set(p, tail);

    try {
      await waitPromise;
      return await task();
    } finally {
      release();
      // 自分が最後尾のままのパスだけを消す（置き換えられていたら、それは後から来た取り手のもの）
      for (const p of own) {
        if (this.locks.get(p) === tail) this.locks.delete(p);
      }
    }
  }

  /** a は b を覆うか: 同じパスか、a が b の祖先。根（''）は全部のパスの祖先。 */
  private _covers(a: string, b: string): boolean {
    return a === '' || a === b || b.startsWith(a + '/');
  }

  /** 2 つのパスが関係するか（同じ・祖先・子孫）。 */
  private _related(a: string, b: string): boolean {
    return this._covers(a, b) || this._covers(b, a);
  }

  private _normalize(path: string): string {
    if (!path) return '';
    return path.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').trim();
  }
}
