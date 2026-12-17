/**
 * src/core/vfs/AclWriteDiff.test.ts
 * ACL を当てる操作は、ACL が違うノードだけ書く。領域の ACL は、入れ子の領域を二度書かない（T-1433 の E）
 *
 * 起動のたびに `applyAreaAcls` が領域の全ノードを、読み込んだ時点の写しのまま書き戻していた
 * （`system` を readonly にしてから、中の `system/config` などを open に戻すので、入れ子の分は毎回 2 度）。
 * 同じ端末で 2 つの OS が重なる間（タブの引き継ぎ）にこれが走ると、古い側が進めた記録を古い写しで上書きする
 * （T-1429 の §10.2: 記録が、もう無い鍵を指したまま残る）。
 *
 *   - 同じ ACL のノードは書かない（値で比べる。鍵の並びは見ない）
 *   - 並びの順で後の領域が勝つ、は変えない。外側を当てるとき、後で当てる内側の領域は除く（結果は同じ・書くのは 1 度）
 *   - ふつうの起動（前の起動で当て終わっている）では、1 件も書かない
 */
import { describe, it, expect } from 'vitest';
import { buildVfs, OPEN_ACL, CLOSED_ACL, type Spec } from './listTestKit';
import { applyAreaAcls, aclOfPolicy, type ResolvedArea, type AclPolicy } from './areaAcl';
import { SYSTEM_PRINCIPAL, type VfsNode } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */

/** 列挙の試験の道具の木に、書き込みを覚える commit を足す */
function make(entries: Record<string, Spec>) {
  const { vfs, store, ids } = buildVfs(entries);
  const pathOf = new Map<string, string>();
  const commits: VfsNode[][] = [];
  (store as any).commitTransaction = async (puts: VfsNode[], deletes: string[]) => {
    if (deletes.length > 0) throw new Error('unexpected delete');
    commits.push([...puts]);
    for (const node of puts) store.add(node);
  };
  const refresh = () => {
    pathOf.clear();
    for (const [p, id] of ids) pathOf.set(id, p);
  };
  refresh();
  const written = () => commits.flatMap((puts) => puts.map((n) => pathOf.get(n.id) ?? `?${n.id}`)).sort();
  const aclAt = (path: string) => store.getNode(ids.get(path)!)!.acl;
  const reset = () => commits.splice(0, commits.length);
  return { vfs: vfs as any, store, ids, commits, written, aclAt, reset };
}

const area = (path: string, policy: AclPolicy, ensure = false): ResolvedArea => ({
  path,
  policy,
  acl: aclOfPolicy(policy),
  ensure,
});

describe('setAcl・setAclRecursive: ACL が違うノードだけ書く', () => {
  const TREE: Record<string, Spec> = {
    'a/x.md': {},
    'a/y.md': {},
    'a/in/z.md': {},
    'b/w.md': {},
  };

  it('部分木の全部が既にその ACL なら、1 件も書かない', async () => {
    const k = make(TREE);
    await k.vfs.setAclRecursive(SYSTEM_PRINCIPAL, 'a', OPEN_ACL());
    expect(k.commits).toEqual([]);
  });

  it('違うノードだけを書く（ほかのノードの記録には触らない）', async () => {
    const k = make({ ...TREE, 'a/x.md': { closed: true }, 'a/in/z.md': { closed: true } });
    const untouched = k.store.getNode(k.ids.get('a/y.md')!);
    await k.vfs.setAclRecursive(SYSTEM_PRINCIPAL, 'a', OPEN_ACL());
    expect(k.written()).toEqual(['a/in/z.md', 'a/x.md']);
    expect(k.aclAt('a/x.md')).toEqual(OPEN_ACL());
    expect(k.aclAt('a/in/z.md')).toEqual(OPEN_ACL());
    expect(k.store.getNode(k.ids.get('a/y.md')!)).toBe(untouched);
  });

  it('値が同じなら、鍵の並びが違っても書かない', async () => {
    const k = make(TREE);
    const reordered = {
      rules: [{ permissions: ['read', 'write'], principal: { id: '*', type: 'any' } }],
      owner: { id: 'kernel', type: 'system' },
    };
    await k.vfs.setAclRecursive(SYSTEM_PRINCIPAL, 'a', reordered);
    expect(k.commits).toEqual([]);
  });

  it('1 ノードの setAcl も同じ（同じなら書かない・違えば書く）', async () => {
    const k = make(TREE);
    await k.vfs.setAcl(SYSTEM_PRINCIPAL, 'a/x.md', OPEN_ACL());
    expect(k.commits).toEqual([]);
    await k.vfs.setAcl(SYSTEM_PRINCIPAL, 'a/x.md', CLOSED_ACL());
    expect(k.written()).toEqual(['a/x.md']);
    expect(k.aclAt('a/x.md')).toEqual(CLOSED_ACL());
  });

  it('except: 除いた部分木は、根も中も歩かない（名前の頭が同じだけの隣は除かない）', async () => {
    const k = make({ ...TREE, 'a/in2/v.md': {} });
    await k.vfs.setAclRecursive(SYSTEM_PRINCIPAL, 'a', CLOSED_ACL(), { except: ['a/in'] });
    expect(k.written()).toEqual(['a', 'a/in2', 'a/in2/v.md', 'a/x.md', 'a/y.md']);
    expect(k.aclAt('a/in')).toEqual(OPEN_ACL());
    expect(k.aclAt('a/in/z.md')).toEqual(OPEN_ACL());
    expect(k.aclAt('a/in2/v.md')).toEqual(CLOSED_ACL());
  });
});

describe('applyAreaAcls: 入れ子の領域を二度書かない・当て終わっていれば何も書かない', () => {
  const TREE: Record<string, Spec> = {
    'system/a.md': {},
    'system/config/c.json': {},
    'system/config/sub/d.json': {},
    'system/temp/t.json': {},
    'memory/x.md': {},
    'data/y.md': {},
  };
  const READONLY = aclOfPolicy('readonly');
  const OPEN = aclOfPolicy('open');
  const once = (written: string[]) => expect(new Set(written).size, `written twice: ${written}`).toBe(written.length);

  it('外側（readonly）→ 内側（open）: どのノードも 1 度だけ、最後に勝つ ACL で書く。2 度目の起動は 0 件', async () => {
    const k = make(TREE);
    const areas = [area('system', 'readonly'), area('system/config', 'open'), area('memory', 'agent-only')];
    const applied = await applyAreaAcls(k.vfs, areas);
    expect(applied).toEqual(['system', 'system/config', 'memory']);
    once(k.written());
    expect(k.written()).toEqual([
      'memory',
      'memory/x.md',
      'system',
      'system/a.md',
      'system/config',
      'system/config/c.json',
      'system/config/sub',
      'system/config/sub/d.json',
      'system/temp',
      'system/temp/t.json',
    ]);
    // 内側の領域のノードが、途中で外側の ACL（readonly）で書かれることは無い
    const configIds = new Set(
      ['system/config', 'system/config/c.json', 'system/config/sub', 'system/config/sub/d.json'].map((p) =>
        k.ids.get(p)!,
      ),
    );
    for (const puts of k.commits) for (const n of puts) if (configIds.has(n.id)) expect(n.acl).toEqual(OPEN);
    expect(k.aclAt('system/a.md')).toEqual(READONLY);
    expect(k.aclAt('system/temp/t.json')).toEqual(READONLY);
    expect(k.aclAt('system/config/sub/d.json')).toEqual(OPEN);
    expect(k.aclAt('memory/x.md')).toEqual(aclOfPolicy('agent-only'));
    expect(k.aclAt('data/y.md')).toEqual(OPEN_ACL());

    k.reset();
    await applyAreaAcls(k.vfs, areas);
    expect(k.commits).toEqual([]);
  });

  it('内側 → 外側の順なら、後の外側が勝つ（前の内側の分は書かない）', async () => {
    const k = make(TREE);
    const areas = [area('system/config', 'open'), area('system', 'readonly')];
    await applyAreaAcls(k.vfs, areas);
    once(k.written());
    expect(k.aclAt('system/config/c.json')).toEqual(READONLY);
    expect(k.aclAt('system/a.md')).toEqual(READONLY);
    for (const puts of k.commits) for (const n of puts) expect(n.acl).toEqual(READONLY);

    k.reset();
    await applyAreaAcls(k.vfs, areas);
    expect(k.commits).toEqual([]);
  });

  it('同じ場所が 2 度出たら、後が勝つ（1 度だけ書く）', async () => {
    const k = make(TREE);
    const areas = [area('system/config', 'readonly'), area('system/config', 'open')];
    await applyAreaAcls(k.vfs, areas);
    once(k.written());
    expect(k.aclAt('system/config/c.json')).toEqual(OPEN);

    k.reset();
    await applyAreaAcls(k.vfs, areas);
    expect(k.commits).toEqual([]);
  });

  it('無い場所は飛ばす・ensure の場所は作る、は前のまま（入れ子でも）', async () => {
    const k = make(TREE);
    const areas = [area('memory', 'agent-only'), area('missing', 'open'), area('memory/scratch', 'agent-shared', true)];
    const applied = await applyAreaAcls(k.vfs, areas);
    expect(applied).toEqual(['memory', 'memory/scratch']);
    expect(k.vfs.exists(SYSTEM_PRINCIPAL, 'memory/scratch')).toBe(true);
    expect(k.vfs.exists(SYSTEM_PRINCIPAL, 'missing')).toBe(false);
  });
});
