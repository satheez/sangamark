import { v7 as uuidv7 } from 'uuid';
import * as Y from 'yjs';
import type { DocContent, NodeType, SyncOp, SyncResult, TreeNode } from '@sangamark/shared';

/** Where a desktop app keeps its offline copy. The app's version is an encrypted SQLite database. */
export interface LocalStore {
  loadTree(): Promise<TreeNode[]>;
  saveTree(nodes: TreeNode[]): Promise<void>;
  getDoc(id: string): Promise<{ state: Uint8Array; dirty: boolean } | null>;
  putDoc(id: string, state: Uint8Array, dirty: boolean): Promise<void>;
  listDocs(): Promise<{ id: string; dirty: boolean }[]>;
  enqueue(op: SyncOp): Promise<void>;
  peekOps(): Promise<{ seq: number; op: SyncOp }[]>;
  dropOps(seqs: number[]): Promise<void>;
  /** Documents whose offline changes the server refused; kept here so they can be exported. */
  markUnsynced(id: string, title: string, reason: string): Promise<void>;
  listUnsynced(): Promise<{ id: string; title: string; reason: string }[]>;
}

export interface SyncReport {
  opsApplied: number;
  opsFailed: { op: SyncOp; code: string; message: string }[];
  relocated: string[];
  docsPushed: number;
  docsRecovered: string[];
  docsRefused: { id: string; title: string; reason: string }[];
}

interface EngineOptions {
  serverUrl: string;
  getToken: () => Promise<string>;
  store: LocalStore;
  fetch?: typeof fetch;
}

/**
 * Offline editing and sync for the desktop apps.
 * While offline, folder changes queue up and document edits merge into the
 * local copy. syncAll() sends them in the order they happened, then refreshes
 * the local copy from the server.
 */
export class SyncEngine {
  private readonly http: typeof fetch;
  constructor(private readonly opts: EngineOptions) {
    this.http = opts.fetch ?? fetch.bind(globalThis);
  }

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    return this.http(`${this.opts.serverUrl.replace(/\/$/, '')}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await this.opts.getToken()}`,
        'x-sangamark-client': 'desktop',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  /* ---------- offline changes ---------- */

  async createOffline(parentId: string | null, type: NodeType, title: string, owner: { id: string; name: string }): Promise<TreeNode> {
    const now = new Date().toISOString();
    const node: TreeNode = {
      id: uuidv7(),
      parentId,
      type,
      title,
      position: `~${now}`, // sorts after existing siblings until the server assigns a position
      ownerId: owner.id,
      owner,
      role: 'owner',
      shared: false,
      createdAt: now,
      createdBy: owner,
      updatedAt: now,
      updatedBy: owner,
    };
    const tree = await this.opts.store.loadTree();
    await this.opts.store.saveTree([...tree, node]);
    if (type === 'doc') await this.opts.store.putDoc(node.id, Y.encodeStateAsUpdate(new Y.Doc()), true);
    await this.opts.store.enqueue({ op: 'create', id: node.id, parentId, type, title });
    return node;
  }

  async renameOffline(id: string, title: string): Promise<void> {
    await this.patchTree(id, { title });
    await this.opts.store.enqueue({ op: 'rename', id, title });
  }

  async moveOffline(id: string, parentId: string | null, index: number): Promise<void> {
    const tree = await this.opts.store.loadTree();
    const expectedParentId = tree.find((n) => n.id === id)?.parentId ?? null;
    await this.patchTree(id, { parentId });
    await this.opts.store.enqueue({ op: 'move', id, parentId, expectedParentId, index });
  }

  async trashOffline(id: string): Promise<void> {
    const tree = await this.opts.store.loadTree();
    const gone = new Set([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const n of tree) if (n.parentId && gone.has(n.parentId) && !gone.has(n.id)) (gone.add(n.id), (grew = true));
    }
    await this.opts.store.saveTree(tree.filter((n) => !gone.has(n.id)));
    await this.opts.store.enqueue({ op: 'trash', id });
  }

  /** Merges an edit into the local copy and marks it for sending. */
  async editOffline(docId: string, update: Uint8Array): Promise<void> {
    const doc = new Y.Doc();
    const current = await this.opts.store.getDoc(docId);
    if (current) Y.applyUpdate(doc, current.state);
    Y.applyUpdate(doc, update);
    await this.opts.store.putDoc(docId, Y.encodeStateAsUpdate(doc), true);
    doc.destroy();
  }

  private async patchTree(id: string, changes: Partial<TreeNode>) {
    const tree = await this.opts.store.loadTree();
    await this.opts.store.saveTree(tree.map((n) => (n.id === id ? { ...n, ...changes } : n)));
  }

  /* ---------- sync ---------- */

  /** Sends everything made offline, then refreshes the local copy. Safe to run repeatedly. */
  async syncAll(): Promise<SyncReport> {
    const report: SyncReport = { opsApplied: 0, opsFailed: [], relocated: [], docsPushed: 0, docsRecovered: [], docsRefused: [] };

    // 1. Folder changes, in order.
    const queued = await this.opts.store.peekOps();
    if (queued.length) {
      const res = await this.call('POST', '/api/sync/ops', { ops: queued.map((q) => q.op) });
      if (!res.ok) throw new Error(`sync failed (${res.status})`);
      const { results } = (await res.json()) as { results: SyncResult[] };
      results.forEach((r, i) => {
        const op = queued[i]!.op;
        if (r.ok) {
          report.opsApplied++;
          if (r.relocated) report.relocated.push(op.id);
        } else report.opsFailed.push({ op, code: r.code, message: r.message });
      });
      await this.opts.store.dropOps(queued.slice(0, results.length).map((q) => q.seq));
    }

    // 2. Documents edited offline: swap states with the server, then send the merge.
    const tree = await this.opts.store.loadTree();
    for (const { id, dirty } of await this.opts.store.listDocs()) {
      if (!dirty) continue;
      const local = await this.opts.store.getDoc(id);
      if (!local) continue;
      const doc = new Y.Doc();
      Y.applyUpdate(doc, local.state);
      const res = await this.call('PUT', `/api/docs/${id}`, {
        update: bytesToBase64(Y.encodeStateAsUpdate(doc)),
        offline: true,
      });
      if (res.ok) {
        const body = (await res.json()) as { recovered?: boolean };
        if (body.recovered) report.docsRecovered.push(id);
        report.docsPushed++;
        await this.opts.store.putDoc(id, Y.encodeStateAsUpdate(doc), false);
      } else if (res.status === 403 || res.status === 404) {
        const title = tree.find((n) => n.id === id)?.title ?? 'Untitled document';
        const reason = res.status === 403 ? 'Your access changed to view only' : 'You no longer have access';
        await this.opts.store.markUnsynced(id, title, reason);
        await this.opts.store.putDoc(id, local.state, false);
        report.docsRefused.push({ id, title, reason });
      }
      doc.destroy();
    }

    // 3. The folder tree and the documents kept offline, fresh from the server.
    const treeRes = await this.call('GET', '/api/nodes');
    if (treeRes.ok) {
      const nodes = (await treeRes.json()) as TreeNode[];
      await this.opts.store.saveTree(nodes);
      const live = new Set(nodes.map((n) => n.id));
      for (const { id } of await this.opts.store.listDocs()) {
        if (!live.has(id)) continue;
        await this.refreshDoc(id);
      }
    }
    return report;
  }

  /** Fetches a document's latest state into the local copy (keeping any local changes). */
  async refreshDoc(id: string): Promise<void> {
    const res = await this.call('GET', `/api/docs/${id}`);
    if (!res.ok) return;
    const content = (await res.json()) as DocContent;
    const doc = new Y.Doc();
    const local = await this.opts.store.getDoc(id);
    if (local) Y.applyUpdate(doc, local.state);
    if (content.state) Y.applyUpdate(doc, base64ToBytes(content.state));
    await this.opts.store.putDoc(id, Y.encodeStateAsUpdate(doc), local?.dirty ?? false);
    doc.destroy();
  }
}

/** An in-memory store, for tests. */
export class MemoryStore implements LocalStore {
  tree: TreeNode[] = [];
  docs = new Map<string, { state: Uint8Array; dirty: boolean }>();
  ops: { seq: number; op: SyncOp }[] = [];
  unsynced: { id: string; title: string; reason: string }[] = [];
  private seq = 0;
  async loadTree() {
    return this.tree;
  }
  async saveTree(nodes: TreeNode[]) {
    this.tree = nodes;
  }
  async getDoc(id: string) {
    return this.docs.get(id) ?? null;
  }
  async putDoc(id: string, state: Uint8Array, dirty: boolean) {
    this.docs.set(id, { state, dirty });
  }
  async listDocs() {
    return [...this.docs].map(([id, d]) => ({ id, dirty: d.dirty }));
  }
  async enqueue(op: SyncOp) {
    this.ops.push({ seq: ++this.seq, op });
  }
  async peekOps() {
    return [...this.ops];
  }
  async dropOps(seqs: number[]) {
    const drop = new Set(seqs);
    this.ops = this.ops.filter((o) => !drop.has(o.seq));
  }
  async markUnsynced(id: string, title: string, reason: string) {
    this.unsynced = [...this.unsynced.filter((u) => u.id !== id), { id, title, reason }];
  }
  async listUnsynced() {
    return this.unsynced;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
