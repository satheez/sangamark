import { SyncEngine, base64ToBytes, bytesToBase64, type LocalStore } from '@sangamark/sync';
import type { SyncOp, TreeNode } from '@sangamark/shared';
import { getAccessToken } from './api';
import { isDesktop, secrets, serverUrl } from './platform';

/**
 * The desktop apps' offline copy: an SQLite database whose contents are
 * encrypted (AES-GCM) with a key kept in the system keychain.
 */

const KEY_SECRET = 'offline-key';
const KEEP_DAYS = 30;

type Db = { execute: (sql: string, args?: unknown[]) => Promise<unknown>; select: <T>(sql: string, args?: unknown[]) => Promise<T> };
let dbPromise: Promise<Db> | null = null;
let keyPromise: Promise<CryptoKey> | null = null;

function database(): Promise<Db> {
  dbPromise ??= (async () => {
    const { default: Database } = await import('@tauri-apps/plugin-sql');
    const db = (await Database.load('sqlite:sangamark-offline.db')) as unknown as Db;
    await db.execute(`CREATE TABLE IF NOT EXISTS tree (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)`);
    await db.execute(`CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, data TEXT NOT NULL, dirty INTEGER NOT NULL, opened_at INTEGER NOT NULL)`);
    await db.execute(`CREATE TABLE IF NOT EXISTS ops (seq INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)`);
    await db.execute(`CREATE TABLE IF NOT EXISTS unsynced (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
    return db;
  })();
  return dbPromise;
}

function key(): Promise<CryptoKey> {
  keyPromise ??= (async () => {
    let raw = await secrets.get(KEY_SECRET);
    if (!raw) {
      raw = bytesToBase64(crypto.getRandomValues(new Uint8Array(32)));
      await secrets.set(KEY_SECRET, raw);
    }
    return crypto.subtle.importKey('raw', base64ToBytes(raw) as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']);
  })();
  return keyPromise;
}

async function seal(bytes: Uint8Array): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(), bytes as BufferSource));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return bytesToBase64(out);
}

async function open(text: string): Promise<Uint8Array> {
  const all = base64ToBytes(text);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.subarray(0, 12) as BufferSource }, await key(), all.subarray(12) as BufferSource);
  return new Uint8Array(pt);
}

const sealJson = (v: unknown) => seal(new TextEncoder().encode(JSON.stringify(v)));
const openJson = async <T>(text: string) => JSON.parse(new TextDecoder().decode(await open(text))) as T;

export interface PendingChanges {
  docs: { id: string; title: string }[];
  folderChanges: number;
}

class SqliteStore implements LocalStore {
  async loadTree(): Promise<TreeNode[]> {
    const rows = await (await database()).select<{ data: string }[]>(`SELECT data FROM tree WHERE id = 1`);
    return rows[0] ? openJson<TreeNode[]>(rows[0].data) : [];
  }
  async saveTree(nodes: TreeNode[]) {
    await (await database()).execute(`INSERT OR REPLACE INTO tree (id, data) VALUES (1, $1)`, [await sealJson(nodes)]);
  }
  async getDoc(id: string) {
    const rows = await (await database()).select<{ data: string; dirty: number }[]>(`SELECT data, dirty FROM docs WHERE id = $1`, [id]);
    return rows[0] ? { state: await open(rows[0].data), dirty: rows[0].dirty === 1 } : null;
  }
  async putDoc(id: string, state: Uint8Array, dirty: boolean) {
    await (await database()).execute(
      `INSERT INTO docs (id, data, dirty, opened_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data, dirty = excluded.dirty`,
      [id, await seal(state), dirty ? 1 : 0, Date.now()],
    );
  }
  async listDocs() {
    const rows = await (await database()).select<{ id: string; dirty: number }[]>(`SELECT id, dirty FROM docs`);
    return rows.map((r) => ({ id: r.id, dirty: r.dirty === 1 }));
  }
  async enqueue(op: SyncOp) {
    await (await database()).execute(`INSERT INTO ops (data) VALUES ($1)`, [await sealJson(op)]);
  }
  async peekOps() {
    const rows = await (await database()).select<{ seq: number; data: string }[]>(`SELECT seq, data FROM ops ORDER BY seq`);
    return Promise.all(rows.map(async (r) => ({ seq: r.seq, op: await openJson<SyncOp>(r.data) })));
  }
  async dropOps(seqs: number[]) {
    const db = await database();
    for (const seq of seqs) await db.execute(`DELETE FROM ops WHERE seq = $1`, [seq]);
  }
  async markUnsynced(id: string, title: string, reason: string) {
    await (await database()).execute(`INSERT OR REPLACE INTO unsynced (id, data) VALUES ($1, $2)`, [id, await sealJson({ title, reason })]);
  }
  async listUnsynced() {
    const rows = await (await database()).select<{ id: string; data: string }[]>(`SELECT id, data FROM unsynced`);
    return Promise.all(rows.map(async (r) => ({ id: r.id, ...(await openJson<{ title: string; reason: string }>(r.data)) })));
  }
  async forgetUnsynced(id: string) {
    await (await database()).execute(`DELETE FROM unsynced WHERE id = $1`, [id]);
  }
  /** What is still waiting to be sent to the server. */
  async listPending(): Promise<PendingChanges> {
    const [docs, tree, ops] = await Promise.all([this.listDocs(), this.loadTree(), this.peekOps()]);
    const titles = new Map(tree.map((n) => [n.id, n.title]));
    return {
      docs: docs.filter((d) => d.dirty).map((d) => ({ id: d.id, title: titles.get(d.id) ?? 'Untitled document' })),
      folderChanges: ops.length,
    };
  }
  /** Marks a document as opened, so it stays in the offline copy for another 30 days. */
  async touch(id: string) {
    await (await database()).execute(`UPDATE docs SET opened_at = $2 WHERE id = $1`, [id, Date.now()]);
  }
  /** Drops documents not opened for 30 days (unless they hold unsent changes). */
  async prune() {
    await (await database()).execute(`DELETE FROM docs WHERE dirty = 0 AND opened_at < $1`, [Date.now() - KEEP_DAYS * 86_400_000]);
  }
}

let writes: Promise<unknown> = Promise.resolve();

/** Runs changes to the offline copy one after another, so two saves never overwrite each other. */
export function inOrder<T>(fn: () => Promise<T>): Promise<T> {
  const next = writes.then(fn);
  writes = next.catch(() => {});
  return next;
}

let store: SqliteStore | null = null;
let engine: SyncEngine | null = null;

export function offlineStore(): SqliteStore {
  if (!isDesktop) throw new Error('The offline copy is only in the desktop apps');
  store ??= new SqliteStore();
  return store;
}

export function syncEngine(): SyncEngine {
  engine ??= new SyncEngine({ serverUrl: serverUrl(), getToken: getAccessToken, store: offlineStore() });
  return engine;
}

/** Signing out removes everything kept on this computer. */
export async function wipeOfflineCopy(): Promise<void> {
  if (!isDesktop) return;
  try {
    const db = await database();
    for (const t of ['tree', 'docs', 'ops', 'unsynced']) await db.execute(`DELETE FROM ${t}`);
    await secrets.delete(KEY_SECRET);
  } finally {
    keyPromise = null;
    engine = null;
  }
}
