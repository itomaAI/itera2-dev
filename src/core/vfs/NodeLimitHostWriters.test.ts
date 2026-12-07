import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { VfsService } from './VfsService';
import { PathResolver } from './PathResolver';
import { VfsEventBus } from './VfsEventBus';
import { SYSTEM_PRINCIPAL, USER_PRINCIPAL, type VfsNode } from './types';

/**
 * src/core/vfs/NodeLimitHostWriters.test.ts
 * ホストの中の書き手（同期のアダプタ）の主体は SYSTEM_PRINCIPAL と同じ値（T-0830）
 *
 * ノードの数の上限が免除するのは OS 自身（SYSTEM_PRINCIPAL ＝ { type: 'system', id: 'kernel' }）だけ。
 * google_drive_auth.js は以前 { type: 'system', id: 'system' } と別の綴りで書いていたので、線を越えた環境で
 * トークンのファイルが無いと、書き込みが断られた（Drive のサインインが通らない）。
 * アダプタは VFS の中のファイルで import できないので、値を写している。その値が定数と同じであることと、
 * その主体で、線を越えた状態からトークンのファイルを新しく書けることを見る。
 * （アダプタを試験で動かす型は無いので、主体の値を突き合わせる。）
 */
const ADAPTER = readFileSync(resolve(__dirname, '../../../vfs_root/system/adapters/google_drive_auth.js'), 'utf-8');

function constOf(name: string): unknown {
  const m = ADAPTER.match(new RegExp(`^const ${name} = (.*);$`, 'm'));
  if (!m) throw new Error(`google_drive_auth.js から ${name} を取り出せなかった`);
  return new Function(`return (${m[1]});`)();
}

class MemoryNodeStore {
  memoryMap = new Map<string, VfsNode>();
  childrenIndex = new Map<string | null, Map<string, string>>();
  getNode(id: string) {
    return this.memoryMap.get(id);
  }
  getChildId(parentId: string | null, name: string) {
    return this.childrenIndex.get(parentId)?.get(name);
  }
  getChildren(parentId: string | null) {
    return [...(this.childrenIndex.get(parentId)?.values() || [])].map((id) => this.memoryMap.get(id)!).filter(Boolean);
  }
  getAllNodes() {
    return this.memoryMap.values();
  }
  getTotalSize() {
    return 0;
  }
  getNodeCount() {
    return this.memoryMap.size;
  }
  async commitTransaction(puts: VfsNode[], deletes: string[]) {
    for (const id of deletes) {
      const ex = this.memoryMap.get(id);
      if (ex) {
        this.childrenIndex.get(ex.parentId)?.delete(ex.name);
        this.memoryMap.delete(id);
      }
    }
    for (const node of puts) {
      const ex = this.memoryMap.get(node.id);
      if (ex) this.childrenIndex.get(ex.parentId)?.delete(ex.name);
      this.memoryMap.set(node.id, node);
      if (!this.childrenIndex.has(node.parentId)) this.childrenIndex.set(node.parentId, new Map());
      this.childrenIndex.get(node.parentId)!.set(node.name, node.id);
    }
  }
}

const contentStore = {
  async write(key: string) {
    return { backend: 'memory' as const, key };
  },
  async delete() {},
};

describe('google_drive_auth.js の主体（T-0830）', () => {
  it('SYSTEM_PRINCIPAL と同じ値', () => {
    expect(constOf('SYSTEM_PRINCIPAL')).toEqual(SYSTEM_PRINCIPAL);
  });

  it('線を越えた状態で、トークンのファイルが無い所から書ける（以前の綴りなら断られる）', async () => {
    const ns = new MemoryNodeStore();
    const vfs = new VfsService(ns as any, contentStore as any, new PathResolver(ns as any), new VfsEventBus());
    await vfs.mkdir(SYSTEM_PRINCIPAL, 'system/temp');
    for (let i = 0; i < 5; i++) await vfs.writeFile(USER_PRINCIPAL, `data/f${i}.md`, 'x');
    vfs.setNodeLimits({ warn: 1, max: 3 }); // いまの数（8）は線の上
    const tokenPath = constOf('TOKEN_PATH') as string;
    const principal = constOf('SYSTEM_PRINCIPAL') as any;

    await expect(
      vfs.writeFile({ type: 'system', id: 'system' }, tokenPath, '{}', { overwrite: true }),
    ).rejects.toMatchObject({ code: 'ENOSPC' });
    await vfs.writeFile(principal, tokenPath, '{}', { overwrite: true });
    expect(vfs.exists(SYSTEM_PRINCIPAL, tokenPath)).toBe(true);
  });
});
