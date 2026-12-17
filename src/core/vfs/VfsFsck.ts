/**
 * src/core/vfs/VfsFsck.ts
 * Itera OS v2: File System Consistency Checker
 */

import type { NodeStore } from './NodeStore';
import { parseContentKey, type ContentStore } from './ContentStore';
import type { VfsNode } from './types';
import { generateId } from '../../utils/id';
import { asStub } from './stubNode';

export interface FsckReport {
  circularReferencesFixed: number;
  orphansRescued: number;
  missingContentsFixed: number;
  danglingContentsRescued: number;
  /** ノードが別の版へ進んだあとに残っていた古い鍵（T-0791 の孤児）。救出ではなく削除 */
  staleContentsRemoved: number;
  totalErrorsFixed: number;
}

export class VfsFsck {
  private nodeStore: NodeStore;
  private contentStore: ContentStore;

  constructor(nodeStore: NodeStore, contentStore: ContentStore) {
    this.nodeStore = nodeStore;
    this.contentStore = contentStore;
  }

  private _generateId(): string {
    return generateId();
  }

  /**
   * VFSの不整合を検査し、安全な状態に修復する
   */
  async runRepair(): Promise<FsckReport> {
    const report: FsckReport = {
      circularReferencesFixed: 0,
      orphansRescued: 0,
      missingContentsFixed: 0,
      danglingContentsRescued: 0,
      staleContentsRemoved: 0,
      totalErrorsFixed: 0,
    };

    const allNodes = Array.from(this.nodeStore.getAllNodes());
    const nodesMap = new Map<string, VfsNode>();
    // メモリ上のオブジェクト参照を保持
    allNodes.forEach((n) => nodesMap.set(n.id, n));

    // ヘルパー: .lost+found ディレクトリの確保
    let lostAndFoundId: string | null = null;
    const getLostAndFoundId = async () => {
      if (lostAndFoundId) return lostAndFoundId;
      const existing = allNodes.find((n) => n.parentId === null && n.name === '.lost+found' && n.kind === 'directory');
      if (existing) {
        lostAndFoundId = existing.id;
        return existing.id;
      }
      lostAndFoundId = this._generateId();
      const lfNode: VfsNode = {
        id: lostAndFoundId,
        name: '.lost+found',
        parentId: null,
        kind: 'directory',
        flags: { isSystem: true, isTrashed: false, isHidden: true },
        meta: {
          size: 0,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          version: 1,
        },
        acl: {
          owner: { type: 'system', id: 'fsck' },
          rules: [
            {
              principal: { type: 'any', id: '*' },
              permissions: ['read', 'write', 'manage'],
            },
          ],
        },
      };
      await this.nodeStore.putNode(lfNode);
      nodesMap.set(lfNode.id, lfNode);
      return lostAndFoundId;
    };

    // 1. 循環参照（Circular References）の切断
    for (const node of nodesMap.values()) {
      let currentId: string | null = node.parentId;
      const visited = new Set<string>([node.id]);
      let isCircular = false;

      while (currentId !== null) {
        if (visited.has(currentId)) {
          isCircular = true;
          break;
        }
        visited.add(currentId);
        const parent = nodesMap.get(currentId);
        currentId = parent ? parent.parentId : null;
      }

      if (isCircular) {
        node.parentId = null; // ループを切断し、強制的にルート直下へ移動
        await this.nodeStore.putNode(node);
        report.circularReferencesFixed++;
      }
    }

    // 2. 孤児ノード（Orphans）の救済
    for (const node of nodesMap.values()) {
      if (node.parentId !== null && !nodesMap.has(node.parentId)) {
        // 親が見つからない場合、.lost+found へ移動
        const lfId = await getLostAndFoundId();
        node.parentId = lfId;
        await this.nodeStore.putNode(node);
        report.orphansRescued++;
      }
    }

    // 3. 実体とインデックスの不一致の修復
    const allContentKeys = await this.contentStore.getAllKeys();
    const contentKeySet = new Set(allContentKeys);
    const referencedKeys = new Set<string>();

    // 現在アクティブなストレージバックエンド（opfs or memory）を判定
    let activeBackend: 'opfs' | 'memory' = 'memory';
    try {
      const testRef = await this.contentStore.write('__fsck_test__', 'test');
      activeBackend = testRef.backend;
      await this.contentStore.delete(testRef);
      contentKeySet.delete('__fsck_test__'); // 念のためリストから除外
    } catch (e) {
      console.warn('[VfsFsck] Failed to detect active backend, falling back to memory.');
    }

    for (const node of nodesMap.values()) {
      if (node.kind === 'file' && node.contentRef) {
        referencedKeys.add(node.contentRef.key);

        // A. インデックスはあるが実体がない場合（Missing Content）
        // 記録を実物に合わせる: 中身が手元に無いノードは stub（T-1432）。読むときにプロバイダから取り直す。
        // 空のファイルを作らない —— hash は前のまま中身だけ空の、「向こう側と同じ」と記録されたファイルが出来てしまう。
        // 一覧に無いだけでは決めず、その鍵を 1 つ見てから直す（stub にすると、手元の中身への道が無くなるため）。
        if (!contentKeySet.has(node.contentRef.key) && !(await this.contentStore.exists(node.contentRef))) {
          const stub = asStub(node);
          await this.nodeStore.putNode(stub);
          nodesMap.set(stub.id, stub);
          report.missingContentsFixed++;
        }
      }
    }

    // 4. 実体はあるがインデックスがない場合（Dangling Content）
    for (const key of contentKeySet) {
      if (!referencedKeys.has(key)) {
        // 鍵は id@版（T-0791）。そのノードが在って別の鍵を指しているなら、これは書き直しで残った古い版
        // （保持者の kill の前に落ちた・release に失敗した）。中身は捨ててよい —— 救出すると
        // 書き直すたびに .lost+found に写しが積もる。版が現在より新しい鍵だけは「書き込みの途中」
        // （書いてから commit するまでの間に fsck が走った）なので触らない。
        const { nodeId, version } = parseContentKey(key);
        const owner = nodesMap.get(nodeId);
        if (owner) {
          const stale = version === null || version < owner.meta.version;
          if (stale) {
            await this.contentStore.delete({ backend: activeBackend, key });
            report.staleContentsRemoved++;
          }
          continue;
        }

        // ノードそのものが無い: どこから来たか分からない実体。.lost+found 内に recovered_file として
        // メタデータを新造し、実体を復活させる
        const lfId = await getLostAndFoundId();
        const newFileId = this._generateId();

        const newNode: VfsNode = {
          id: newFileId,
          name: `recovered_file_${key}`,
          parentId: lfId,
          kind: 'file',
          contentRef: { backend: activeBackend, key },
          flags: { isSystem: false, isTrashed: false },
          meta: {
            size: 0,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            version: 1,
          },
          acl: {
            owner: { type: 'system', id: 'fsck' },
            rules: [
              {
                principal: { type: 'any', id: '*' },
                permissions: ['read', 'write', 'manage'],
              },
            ],
          },
        };

        await this.nodeStore.putNode(newNode);
        nodesMap.set(newNode.id, newNode);
        report.danglingContentsRescued++;
      }
    }

    report.totalErrorsFixed =
      report.circularReferencesFixed +
      report.orphansRescued +
      report.missingContentsFixed +
      report.danglingContentsRescued +
      report.staleContentsRemoved;

    if (report.totalErrorsFixed > 0) {
      // 修復が行われた場合、インデックスと実データの不整合を防ぐため再構築する
      this.nodeStore.rebuildIndex();
      console.warn(`[VfsFsck] Repair complete. Fixed ${report.totalErrorsFixed} issues.`, report);
    } else {
      console.log(`[VfsFsck] File system is clean. No errors found.`);
    }

    return report;
  }
}
