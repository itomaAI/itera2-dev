"""Local Bridge サーバーの試験（long-poll と版の表現）。

実行: python3 -m pytest tests/guest/test_bridge_server.py -q

注意: Bridge は ~/.itera/roots.json を読み書きする。実運用の登録を壊さないよう、
      すべての試験で CONFIG_DIR / ROOTS_FILE / MACHINE_FILE を一時ディレクトリへ差し替える。
      （過去に、使い捨てサーバーが実運用の状態ファイルを共有して汚した事故がある）
"""

import importlib.util
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

REPO = Path(__file__).resolve().parents[2]
SERVER_PY = REPO / "vfs_root" / "system" / "services" / "itera_bridge_server.py"


def _load_module():
    spec = importlib.util.spec_from_file_location("itera_bridge_server", SERVER_PY)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["itera_bridge_server"] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture()
def srv(tmp_path):
    """隔離した状態ファイルを持つサーバーと、ルート1つ。"""
    mod = _load_module()
    cfg = tmp_path / "dot_itera"
    mod.CONFIG_DIR = cfg
    mod.ROOTS_FILE = cfg / "roots.json"
    mod.MACHINE_FILE = cfg / "machine.json"

    root_dir = tmp_path / "root_a"
    root_dir.mkdir()
    (root_dir / "a.txt").write_text("hello", encoding="utf-8")

    bridge = mod.Bridge(exec_enabled=False)
    name = bridge.add_root(str(root_dir), name="root_a")
    scanner = bridge.scanner(name)
    scanner.scan()

    client = TestClient(mod.build_app(bridge))
    return {"mod": mod, "bridge": bridge, "scanner": scanner, "client": client, "dir": root_dir}


def _bump(srv, text):
    """ホスト側で中身を変えて再走査する（rev が上がる）。"""
    (srv["dir"] / "a.txt").write_text(text, encoding="utf-8")
    srv["scanner"].scan()


# ---------- 版の表現 ----------

def test_status_advertises_longpoll_and_token(srv):
    body = srv["client"].get("/api/status").json()
    assert body["longPoll"] is True
    assert isinstance(body["revToken"], str) and body["revToken"]


def test_status_keeps_old_keys(srv):
    """旧 OS 側が読む鍵を落とさない（互換）。"""
    body = srv["client"].get("/api/status").json()
    for key in ("version", "execEnabled", "roots", "ignorePatterns", "hostname"):
        assert key in body, key


def test_rev_token_changes_when_content_changes(srv):
    before = srv["bridge"].rev_token()
    _bump(srv, "changed")
    assert srv["bridge"].rev_token() != before


def test_rev_token_stable_when_nothing_changes(srv):
    before = srv["bridge"].rev_token()
    srv["scanner"].scan()
    assert srv["bridge"].rev_token() == before


def test_rev_token_changes_when_root_added(srv, tmp_path):
    before = srv["bridge"].rev_token()
    other = tmp_path / "root_b"
    other.mkdir()
    srv["bridge"].add_root(str(other), name="root_b")
    assert srv["bridge"].rev_token() != before


# ---------- long-poll ----------

def test_longpoll_returns_as_soon_as_rev_changes(srv):
    token = srv["bridge"].rev_token()
    with ThreadPoolExecutor(max_workers=1) as pool:
        started = time.monotonic()
        fut = pool.submit(srv["client"].get, f"/api/status?wait=10&since={token}")
        time.sleep(0.5)
        _bump(srv, "changed")
        body = fut.result(timeout=10).json()
        elapsed = time.monotonic() - started
    assert body["revToken"] != token
    assert 0.4 <= elapsed < 5.0, f"変更に追随していない: {elapsed:.2f}s"


def test_longpoll_holds_until_timeout_when_quiet(srv):
    token = srv["bridge"].rev_token()
    started = time.monotonic()
    body = srv["client"].get(f"/api/status?wait=1&since={token}").json()
    elapsed = time.monotonic() - started
    assert body["revToken"] == token
    assert elapsed >= 0.9, f"待たずに返った: {elapsed:.2f}s"
    # 上限としても効くこと。ここを見ないと min→max の取り違えを見逃す。
    assert elapsed < 3.0, f"頼んだ秒数を超えて待った: {elapsed:.2f}s"


def test_longpoll_returns_immediately_for_stale_since(srv):
    started = time.monotonic()
    srv["client"].get("/api/status?wait=10&since=root_a:999")
    assert time.monotonic() - started < 1.0


def test_longpoll_returns_immediately_without_since(srv):
    """初回（since を持たない）で待たせない。ここで待つと起動が 25 秒遅れる。"""
    started = time.monotonic()
    srv["client"].get("/api/status?wait=10")
    assert time.monotonic() - started < 1.0


def test_plain_status_never_waits(srv):
    started = time.monotonic()
    srv["client"].get("/api/status")
    assert time.monotonic() - started < 1.0


# --------------------------------------------------------------------------
# 監視（inotify）にも除外を効かせる
# --------------------------------------------------------------------------
# v3.6.0 まで、ignore は「走査」にだけ効いていて「監視」には一切効いていなかった。
# 実機では ws_itera 配下 666,152 ディレクトリすべてに watch を張ろうとし、
# fs.inotify.max_user_watches（既定 65,536）を1プロセスで食い潰していた
# （実測 65,131 個）。しかも本人は無言で、巻き添えを食った別のプロセスが
# 「No space left on device」で落ちて初めて露見する。だから試験で止める。


def _watched_rel(mod, root, scanner):
    """filtered な Inotify を1つ作り、実際に watch が張られた相対パスを返す。"""
    inotify = mod._make_filtered_inotify(scanner)(os.fsencode(str(root)), recursive=True)
    try:
        return sorted(
            os.path.relpath(os.fsdecode(p), str(root)).replace(os.sep, "/")
            for p in inotify._wd_for_path
        )
    finally:
        inotify.close()


@pytest.mark.skipif(sys.platform != "linux", reason="inotify は Linux のみ")
def test_watcher_skips_ignored_dirs(tmp_path):
    """除外した木には watch を張らない（起動時の一括登録）。"""
    mod = _load_module()
    root = tmp_path / "root"
    keep = ["src", "src/api", "docs"]
    drop = ["node_modules", "node_modules/a", "node_modules/a/b",
            ".git", ".git/objects", "dist", "src/__pycache__"]
    for d in keep + drop:
        (root / d).mkdir(parents=True, exist_ok=True)

    scanner = mod.RootScanner("t", str(root), list(mod.DEFAULT_IGNORE))
    assert _watched_rel(mod, root, scanner) == [".", "docs", "src", "src/api"]


@pytest.mark.skipif(sys.platform != "linux", reason="inotify は Linux のみ")
def test_watcher_skips_ignored_dirs_created_later(tmp_path):
    """**起動後に**作られたディレクトリも、除外なら watch を張らない。

    watchdog は新しいディレクトリを見つけるたびに _add_watch を呼ぶ。
    初回の枝刈りだけでは、走り出したあとに node_modules を作られて元に戻る。
    """
    mod = _load_module()
    root = tmp_path / "root"
    (root / "src").mkdir(parents=True)
    scanner = mod.RootScanner("t", str(root), list(mod.DEFAULT_IGNORE))

    inotify = mod._make_filtered_inotify(scanner)(os.fsencode(str(root)), recursive=True)
    try:
        later_ok = root / "src" / "added"
        later_ng = root / "node_modules"
        later_ok.mkdir()
        later_ng.mkdir()
        mask = inotify._event_mask
        inotify._add_watch(os.fsencode(str(later_ok)), mask)
        inotify._add_watch(os.fsencode(str(later_ng)), mask)
        rel = {os.path.relpath(os.fsdecode(p), str(root)).replace(os.sep, "/")
               for p in inotify._wd_for_path}
    finally:
        inotify.close()

    assert "src/added" in rel
    assert "node_modules" not in rel


@pytest.mark.skipif(sys.platform != "linux", reason="inotify は Linux のみ")
def test_watcher_honours_per_root_ignore(tmp_path):
    """OS 側が送ってきたルート個別の一覧も監視に効く（既定だけではない）。"""
    mod = _load_module()
    root = tmp_path / "root"
    for d in ["keep", "skipme", "skipme/deep"]:
        (root / d).mkdir(parents=True, exist_ok=True)

    scanner = mod.RootScanner("t", str(root), ["skipme"])
    assert _watched_rel(mod, root, scanner) == [".", "keep"]


# ---------- 番人のスレッドが死なない・死んだら見える（T-1481） ----------
def _watched(inotify, root):
    return {os.path.relpath(os.fsdecode(p), str(root)).replace(os.sep, "/") for p in inotify._wd_for_path}


def _wait(cond, sec):
    end = time.time() + sec
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.05)
    return bool(cond())


def _reader_of(watcher, name):
    """そのルートの inotify を読むスレッド（watchdog の InotifyBuffer）。"""
    w = watcher.watches[name]
    for em in watcher.observer.emitters:
        if em.watch is w:
            return em._inotify
    raise AssertionError("no emitter for the watch")


def _kill_reader(srv, watcher, name):
    """読むスレッドを、わざと落とす（次の read_events で例外）。"""
    reader = _reader_of(watcher, name)

    def boom(*a, **k):
        raise RuntimeError("simulated reader crash")

    reader._inotify.read_events = boom
    # 読むのを待っているスレッドを起こす → 戻って、次の read_events で落ちる
    (srv["dir"] / f"wake_{time.time_ns()}.txt").write_text("x", encoding="utf-8")
    assert _wait(lambda: not reader.is_alive(), 3)


@pytest.mark.skipif(sys.platform != "linux", reason="inotify は Linux のみ")
def test_reader_survives_files_inside_an_ignored_dir_created_later(tmp_path):
    """監視しているディレクトリに、除外するディレクトリと、その中のファイルが出来ても、読む側が落ちない。

    watchdog は、新しいディレクトリを見つけると、その下を歩いて（read_events の中の _recursive_simulate）、
    ファイルごとに「親のディレクトリの watch」を引く。親が、除外して watch を張らなかったディレクトリ
    （__pycache__ …）だと KeyError になり、読むスレッドが終わって、以後、変化が 1 つも届かなかった
    （実機: KeyError: b'…/tmp/t1471/__pycache__'）。
    スレッドを使わずに read_events() を直に呼ぶ（木を作り終えてから読む ＝ 競合しない）。
    """
    mod = _load_module()
    root = tmp_path / "root"
    (root / "src").mkdir(parents=True)
    scanner = mod.RootScanner("t", str(root), list(mod.DEFAULT_IGNORE))
    inotify = mod._make_filtered_inotify(scanner)(os.fsencode(str(root)), recursive=True)
    try:
        (root / "src" / "__pycache__").mkdir()
        (root / "src" / "__pycache__" / "a.cpython-313.pyc").write_bytes(b"x")

        inotify.read_events()  # 直す前は、ここで KeyError

        assert "src/__pycache__" not in _watched(inotify, root)
        # その後の変化も読める
        (root / "src" / "x.txt").write_text("x", encoding="utf-8")
        names = {os.fsdecode(e.src_path) for e in inotify.read_events()}
        assert str(root / "src" / "x.txt") in names
    finally:
        inotify.close()


@pytest.mark.skipif(sys.platform != "linux", reason="inotify は Linux のみ")
def test_reader_survives_a_new_dir_that_already_holds_an_ignored_dir(tmp_path):
    """新しいディレクトリの下に、除外するディレクトリ（中にファイル）と、ふつうのディレクトリが在る。

    除外しない方には watch が張られ、除外する方には張られず、読む側は落ちない。
    """
    mod = _load_module()
    root = tmp_path / "root"
    root.mkdir()
    scanner = mod.RootScanner("t", str(root), list(mod.DEFAULT_IGNORE))
    inotify = mod._make_filtered_inotify(scanner)(os.fsencode(str(root)), recursive=True)
    try:
        job = root / "job"
        (job / "node_modules" / "pkg").mkdir(parents=True)
        (job / "node_modules" / "pkg" / "index.js").write_text("x", encoding="utf-8")
        (job / "sub").mkdir()
        (job / "sub" / "b.txt").write_text("b", encoding="utf-8")

        inotify.read_events()  # 直す前は、ここで KeyError

        rel = _watched(inotify, root)
        assert "job" in rel and "job/sub" in rel
        assert "job/node_modules" not in rel and "job/node_modules/pkg" not in rel

        (job / "sub" / "c.txt").write_text("c", encoding="utf-8")
        names = {os.fsdecode(e.src_path) for e in inotify.read_events()}
        assert str(job / "sub" / "c.txt") in names
    finally:
        inotify.close()


@pytest.mark.skipif(sys.platform != "linux", reason="inotify は Linux のみ")
def test_watcher_still_hears_changes_after_many_new_dirs_with_pycache(srv):
    """本物の監視（スレッドつき）で、__pycache__ つきの新しいディレクトリを続けて作った後も、変化が届く。"""
    mod, scanner, d = srv["mod"], srv["scanner"], srv["dir"]
    watcher = mod.start_watchers(srv["bridge"])
    try:
        for i in range(30):
            job = d / f"job_{i}"
            (job / "__pycache__").mkdir(parents=True)
            (job / "__pycache__" / "m.cpython-313.pyc").write_bytes(b"x")
        time.sleep(0.6)
        scanner.scan()
        assert scanner.dirty is False

        (d / "a.txt").write_text("changed after the storm", encoding="utf-8")
        assert _wait(lambda: scanner.dirty, 3), "the watcher no longer reports changes"
        assert watcher.is_watching("root_a")
    finally:
        watcher.observer.stop()


@pytest.mark.skipif(sys.platform != "linux", reason="inotify は Linux のみ")
@pytest.mark.filterwarnings("ignore::pytest.PytestUnhandledThreadExceptionWarning")
def test_watcher_notices_a_dead_reader_and_starts_over(srv):
    """読むスレッドが（どんな訳でも）終わったら: watching と言わない → 見回りで張り直す → 走査し直させる → また届く。"""
    mod, scanner, d, client = srv["mod"], srv["scanner"], srv["dir"], srv["client"]
    watcher = mod.start_watchers(srv["bridge"])
    try:
        root = client.get("/api/status").json()["roots"][0]
        assert root["watching"] is True
        assert root["watchRestarts"] == 0

        _kill_reader(srv, watcher, "root_a")
        scanner.scan()

        # 死んでいる間は、張れていると言わない（黙って効いていないのが、いちばん困る）
        assert watcher.is_watching("root_a") is False
        assert client.get("/api/status").json()["roots"][0]["watching"] is False

        assert watcher.check() == ["root_a"]
        assert watcher.is_watching("root_a") is True
        assert watcher.restarts["root_a"] == 1
        assert scanner.dirty is True  # 死んでいた間の変化は届いていない ＝ 走査し直させる

        scanner.scan()
        (d / "after.txt").write_text("y", encoding="utf-8")
        assert _wait(lambda: scanner.dirty, 3), "no change reported after the restart"

        root = client.get("/api/status").json()["roots"][0]
        assert root["watching"] is True
        assert root["watchRestarts"] == 1
        assert root["watchError"] is None

        # 生きている監視には、何もしない
        assert watcher.check() == []
        assert watcher.restarts["root_a"] == 1
    finally:
        watcher.observer.stop()


@pytest.mark.skipif(sys.platform != "linux", reason="inotify は Linux のみ")
@pytest.mark.filterwarnings("ignore::pytest.PytestUnhandledThreadExceptionWarning")
def test_watcher_does_not_restart_in_a_tight_loop(srv):
    """張り直した直後にまた死んだら、続けては張り直さない（刻みごとに木を歩き直さない）。訳は watchError に出る。"""
    mod, client = srv["mod"], srv["client"]
    watcher = mod.start_watchers(srv["bridge"])
    try:
        _kill_reader(srv, watcher, "root_a")
        assert watcher.check() == ["root_a"]
        _kill_reader(srv, watcher, "root_a")

        assert watcher.check() == []
        assert watcher.restarts["root_a"] == 1
        root = client.get("/api/status").json()["roots"][0]
        assert root["watching"] is False
        assert root["watchError"]

        # 間をあければ、また張り直す
        watcher.last_restart["root_a"] -= mod.WATCH_RESTART_GAP_SEC + 1
        assert watcher.check() == ["root_a"]
        assert watcher.restarts["root_a"] == 2
        assert watcher.is_watching("root_a") is True
    finally:
        watcher.observer.stop()


def test_scan_tick_survives_a_failing_scan_and_says_so(srv):
    """走査が落ちても、見回りは続く（終わると、保険の走査も止まり、同期が全部止まる）。訳は scanError に出る。"""
    mod, bridge, scanner, client = srv["mod"], srv["bridge"], srv["scanner"], srv["client"]
    assert client.get("/api/status").json()["roots"][0]["scanError"] is None

    calls = {"n": 0}
    real = scanner.scan

    def flaky():
        calls["n"] += 1
        if calls["n"] == 1:
            raise OSError("simulated scan failure")
        return real()

    scanner.scan = flaky
    scanner.touch()
    last = {}
    t = time.time()
    mod.scan_tick(bridge, last, t)  # 静穏待ちの始まり
    mod.scan_tick(bridge, last, t + 2.0)  # 走査 → 失敗。例外は外へ出ない
    assert calls["n"] == 1
    assert scanner.dirty is True
    assert "simulated scan failure" in client.get("/api/status").json()["roots"][0]["scanError"]

    mod.scan_tick(bridge, last, t + 2.1)  # 失敗の直後は、すぐにはやり直さない
    assert calls["n"] == 1

    mod.scan_tick(bridge, last, t + 4.0)  # 静穏待ちの後に、やり直す
    assert calls["n"] == 2
    assert scanner.dirty is False
    assert client.get("/api/status").json()["roots"][0]["scanError"] is None


def test_scan_tick_keeps_the_old_timing(srv):
    """刻みの中身は前のまま: 汚れてから静穏待ち（1.5 秒）の後に走査・汚れていなければ 60 秒ごとの保険の走査。"""
    mod, bridge, scanner = srv["mod"], srv["bridge"], srv["scanner"]
    rev0 = scanner.rev
    (srv["dir"] / "a.txt").write_text("v2", encoding="utf-8")
    scanner.touch()
    last = {}
    t = time.time()
    mod.scan_tick(bridge, last, t)
    mod.scan_tick(bridge, last, t + 1.0)
    assert scanner.rev == rev0 and scanner.dirty is True  # まだ走査しない
    mod.scan_tick(bridge, last, t + 1.6)
    assert scanner.rev == rev0 + 1 and scanner.dirty is False

    (srv["dir"] / "a.txt").write_text("v3", encoding="utf-8")  # 誰も touch しない変化
    mod.scan_tick(bridge, last, scanner.last_scan + 59.0)
    assert scanner.rev == rev0 + 1
    mod.scan_tick(bridge, last, scanner.last_scan + 60.5)
    assert scanner.rev == rev0 + 2


def test_scan_skips_a_dir_that_vanishes_between_listing_and_stat(srv, monkeypatch):
    """一覧に出たディレクトリが、stat の前に消えても、走査は落ちない（その 1 つを飛ばす）。"""
    mod, scanner, d = srv["mod"], srv["scanner"], srv["dir"]
    (d / "gone").mkdir()
    (d / "stay").mkdir()
    (d / "stay" / "f.txt").write_text("f", encoding="utf-8")
    real_stat = os.stat

    def fake(path, *a, **k):
        if str(path).endswith(os.sep + "gone"):
            raise FileNotFoundError(path)
        return real_stat(path, *a, **k)

    monkeypatch.setattr(mod.os, "stat", fake)
    scanner.scan()
    assert "stay/f.txt" in scanner.meta
    assert "gone" not in scanner.meta

# ---------- 改名・移動（T-0691） ----------
def test_move_renames_on_disk_and_updates_the_listing_at_once(srv, tmp_path):
    d = srv["dir"]
    (d / "A" / "sub").mkdir(parents=True)
    (d / "A" / "x.txt").write_text("x", encoding="utf-8")
    (d / "A" / "sub" / "y.txt").write_text("y", encoding="utf-8")
    (d / "A2").mkdir()
    (d / "A2" / "z.txt").write_text("z", encoding="utf-8")
    srv["scanner"].scan()
    rev_before = srv["scanner"].rev

    res = srv["client"].post("/api/root_a/move", json={"from": "A", "to": "B/A"})
    assert res.status_code == 200
    assert res.json()["ok"] is True
    assert res.json()["moved"] == 4  # A, A/sub, A/x.txt, A/sub/y.txt

    assert not (d / "A").exists()
    assert (d / "B" / "A" / "sub" / "y.txt").read_text(encoding="utf-8") == "y"
    assert (d / "A2" / "z.txt").exists()  # 隣は巻き込まない

    # 走査を待たずに一覧が動いている（次の調停が「新パスはホストに無い」と読まないため）
    meta = srv["client"].get("/api/root_a/meta").json()
    assert "B/A/x.txt" in meta and "B/A/sub/y.txt" in meta and "B/A" in meta and "B" in meta
    assert "A/x.txt" not in meta and "A" not in meta
    assert "A2/z.txt" in meta
    assert srv["scanner"].rev > rev_before

    # その後の走査でも同じ（ディスクと一覧が食い違っていない）
    srv["scanner"].scan()
    meta2 = srv["client"].get("/api/root_a/meta").json()
    assert set(k for k in meta2 if k == "B" or k.startswith("B/")) == {"B", "B/A", "B/A/sub", "B/A/x.txt", "B/A/sub/y.txt"}


def test_move_refuses_bad_requests(srv):
    c = srv["client"]
    assert c.post("/api/root_a/move", json={"from": "", "to": "x"}).status_code == 400
    assert c.post("/api/root_a/move", json={"from": "nope.txt", "to": "x.txt"}).status_code == 404
    assert c.post("/api/root_a/move", json={"from": "a.txt", "to": "a.txt"}).status_code == 409  # 行き先が在る
    assert c.post("/api/root_a/move", json={"from": "a.txt", "to": "../out.txt"}).status_code == 400
    (srv["dir"] / "D").mkdir()
    srv["scanner"].scan()
    assert c.post("/api/root_a/move", json={"from": "D", "to": "D/inner"}).status_code == 400
    assert (srv["dir"] / "a.txt").exists()
