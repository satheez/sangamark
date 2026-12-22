import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Hocuspocus, type Connection } from '@hocuspocus/server';
import { WebSocketServer } from 'ws';
import * as Y from 'yjs';
import { userColor } from '@sangamark/shared';
import { ydocToMarkdown } from '@sangamark/editor';
import { RANK, rankOf, roleName } from './access.js';
import { authenticateToken, type AuthUser } from './auth.js';
import type { Role } from '@sangamark/shared';
import type { Config } from './config.js';
import { one, tx, type Db } from './db.js';
import type { EventBus, Presence } from './events.js';
import type { Notifier } from './notify.js';
import { newId } from './ids.js';
import { createVersion, lastVersionAt, recordEdit } from './history.js';

export const COLLAB_PATH = '/collab';

export interface CollabContext {
  user: Pick<AuthUser, 'id' | 'name' | 'email' | 'role'>;
  /** Access to this document; Viewers and Commenters get a read-only connection. */
  access?: Role;
  /** Set for connections from a browser or app; absent for server-side writes. */
  socket?: boolean;
}

interface PendingUpdate {
  userId: string;
  update: Uint8Array;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createCollab(config: Config, db: Db, bus: EventBus, presence: Presence, notifier: Notifier) {
  /** Changes received since the last save, per document, kept for the change history. */
  const pending = new Map<string, PendingUpdate[]>();

  /** Per document: who changed it since the last version, and the timer that saves one after a quiet spell. */
  const versioning = new Map<string, { contributors: Set<string>; quiet?: ReturnType<typeof setTimeout> }>();

  /** Saves an automatic version if anything changed since the last one. */
  async function snapshotIfChanged(docName: string) {
    const v = versioning.get(docName);
    if (!v || v.contributors.size === 0) return;
    clearTimeout(v.quiet);
    const contributors = [...v.contributors];
    versioning.delete(docName);
    const state = await readStateFor(docName);
    if (!state) return;
    const node = await one(db, `SELECT 1 FROM nodes WHERE id = $1`, [docName]);
    if (!node) return;
    await createVersion(db, { nodeId: docName, state, kind: 'auto', actorId: contributors.at(-1) ?? null, contributors });
  }

  async function readStateFor(docName: string): Promise<Uint8Array | null> {
    const open = hocuspocus.documents.get(docName);
    if (open) return Y.encodeStateAsUpdate(open);
    const row = await one<{ ydoc: Buffer }>(db, `SELECT ydoc FROM doc_state WHERE node_id = $1 AND deleted_at IS NULL`, [docName]);
    return row ? new Uint8Array(row.ydoc) : null;
  }

  /** Documents being changed by an action that saves its own version (a restore). */
  const ownVersion = new Set<string>();

  async function noteChanges(docName: string, userIds: string[]) {
    if (ownVersion.has(docName)) return;
    let v = versioning.get(docName);
    if (!v) versioning.set(docName, (v = { contributors: new Set() }));
    for (const u of userIds) v.contributors.add(u);
    clearTimeout(v.quiet);
    v.quiet = setTimeout(() => void snapshotIfChanged(docName).catch((e) => console.error('version failed', e)), config.versionQuietMs);
    v.quiet.unref?.();
    const last = await lastVersionAt(db, docName);
    if (!last || Date.now() - last.getTime() > config.versionMaxMs) {
      // Long editing session, or the document's first content: keep a version now.
      await snapshotIfChanged(docName);
    }
  }

  const hocuspocus = new Hocuspocus<CollabContext>({
    name: 'sangamark',
    debounce: 2_000,
    maxDebounce: 10_000,
    timeout: 30_000,
    quiet: true,

    async onAuthenticate({ token, documentName, connectionConfig }) {
      if (!UUID.test(documentName)) throw new Error('not_found');
      const user = await authenticateToken(config, db, token);
      if (user === 'expired') throw new Error('expired');
      if (!user) throw new Error('unauthorized');
      const node = await one<{ type: string }>(
        db,
        `SELECT type FROM nodes WHERE id = $1 AND deleted_at IS NULL`,
        [documentName],
      );
      if (!node || node.type !== 'doc') throw new Error('not_found');
      const rank = await rankOf(db, user.id, documentName, true);
      if (rank === 0) throw new Error('not_found');
      connectionConfig.readOnly = rank < RANK.editor;
      const context: CollabContext = {
        user: { id: user.id, name: user.name, email: user.email, role: user.role },
        access: roleName(rank),
        socket: true,
      };
      return context;
    },

    async onLoadDocument({ documentName, document }) {
      const row = await one<{ ydoc: Buffer }>(
        db,
        `SELECT ydoc FROM doc_state WHERE node_id = $1 AND deleted_at IS NULL`,
        [documentName],
      );
      if (row) Y.applyUpdate(document, new Uint8Array(row.ydoc));
      return document;
    },

    async onChange({ documentName, update, context }) {
      if (!context?.user) return;
      let list = pending.get(documentName);
      if (!list) pending.set(documentName, (list = []));
      list.push({ userId: context.user.id, update });
    },

    async onStoreDocument({ documentName, document }) {
      const changes = pending.get(documentName) ?? [];
      pending.delete(documentName);
      const state = Buffer.from(Y.encodeStateAsUpdate(document));
      const vector = Buffer.from(Y.encodeStateVector(document));
      let markdown = '';
      try {
        markdown = ydocToMarkdown(document);
      } catch (err) {
        console.error('markdown render failed', documentName, err);
      }
      const lastEditor = changes.at(-1)?.userId ?? null;

      const saved = await tx(db, async (c) => {
        const node = await one<{ id: string }>(c, `SELECT id FROM nodes WHERE id = $1`, [documentName]);
        if (!node) return null; // deleted for good while open
        const existing = await one<{ id: string }>(
          c,
          `SELECT id FROM doc_state WHERE node_id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [documentName],
        );
        if (existing) {
          await c.query(
            `UPDATE doc_state SET ydoc = $2, state_vector = $3, markdown = $4,
                    updated_at = now(), updated_by = coalesce($5, updated_by)
              WHERE id = $1`,
            [existing.id, state, vector, markdown, lastEditor],
          );
        } else {
          await c.query(
            `INSERT INTO doc_state (id, node_id, ydoc, state_vector, markdown, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $6)`,
            [newId(), documentName, state, vector, markdown, lastEditor],
          );
        }
        // One history row per person per save, merged from their keystrokes.
        const byUser = new Map<string, Uint8Array[]>();
        for (const ch of changes) {
          const arr = byUser.get(ch.userId) ?? [];
          arr.push(ch.update);
          byUser.set(ch.userId, arr);
        }
        for (const [userId, updates] of byUser) {
          await c.query(
            `INSERT INTO doc_updates (id, node_id, "update", created_by, updated_by) VALUES ($1, $2, $3, $4, $4)`,
            [newId(), documentName, Buffer.from(Y.mergeUpdates(updates)), userId],
          );
        }
        if (!lastEditor) return null;
        return one<{ updated_at: Date; name: string }>(
          c,
          `UPDATE nodes n SET updated_at = now(), updated_by = $2
             FROM users u WHERE n.id = $1 AND u.id = $2
           RETURNING n.updated_at, u.name`,
          [documentName, lastEditor],
        );
      });
      const editors = [...new Set(changes.map((ch) => ch.userId))];
      for (const userId of editors) {
        // A new editing session tells the owner and followers (once per session, not per keystroke).
        if (await recordEdit(db, documentName, userId)) {
          await notifier.notify({ type: 'edited', userIds: await notifier.watchers(db, documentName), nodeId: documentName, actorId: userId });
        }
      }
      if (editors.length) await noteChanges(documentName, editors);
      if (saved && lastEditor) {
        bus.publish({
          type: 'node',
          id: documentName,
          updatedAt: saved.updated_at.toISOString(),
          updatedBy: { id: lastEditor, name: saved.name },
        });
      }
    },

    async connected({ documentName, context, socketId }) {
      if (context?.user) {
        presence.join(documentName, socketId, {
          id: context.user.id,
          name: context.user.name,
          color: userColor(context.user.id),
        });
      }
    },

    async onDisconnect({ documentName, socketId }) {
      presence.leave(documentName, socketId);
    },

    // Everyone left: keep a version of what they did.
    async afterUnloadDocument({ documentName }) {
      await snapshotIfChanged(documentName).catch((e) => console.error('version failed', e));
    },

    // People are who they signed in as: the server fills in each cursor's name and colour.
    async beforeHandleAwareness({ states, context }) {
      if (!context?.user) return;
      for (const state of states.values()) {
        state.user = { id: context.user.id, name: context.user.name, color: userColor(context.user.id) };
      }
    },
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 50 * 1024 * 1024 });

  /** Hands WebSocket upgrades on /collab to the sync server. Returns false for other paths. */
  let closing = false;
  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (closing) return false; // clients that reconnect while the server is stopping
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== COLLAB_PATH) return false;
    wss.handleUpgrade(req, socket, head, (ws) => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }
      const request = new Request(`http://localhost${req.url ?? '/'}`, { headers });
      const conn = hocuspocus.handleConnection(ws, request);
      ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
        const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
        conn.handleMessage(new Uint8Array(bytes));
      });
      ws.on('close', (code, reason) => conn.handleClose({ code, reason: reason.toString() }));
      ws.on('pong', () => conn.touch());
      ws.on('error', () => ws.terminate());
    });
    return true;
  }

  // Keep idle-but-open editors alive through proxies.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) ws.ping();
  }, 20_000);
  heartbeat.unref();

  function forEachConnection(fn: (conn: Connection<CollabContext>, docName: string) => void) {
    hocuspocus.documents.forEach((doc) => {
      doc.connections.forEach((_v, conn) => fn(conn as Connection<CollabContext>, doc.name));
    });
  }

  async function refresh(conn: Connection<CollabContext>, docName: string) {
    const userId = conn.context?.user?.id;
    if (!userId) return;
    const rank = await rankOf(db, userId, docName, true).catch(() => 0);
    if (rank === 0) {
      conn.close();
      return;
    }
    conn.readOnly = rank < RANK.editor;
    conn.context.access = roleName(rank);
  }

  return {
    hocuspocus,
    handleUpgrade,

    /** Closes every open editor of these documents (they were moved to Trash). */
    closeDocuments(ids: string[]) {
      for (const id of ids) hocuspocus.closeConnections(id);
    },

    /**
     * Re-checks everyone's access to these open documents after a sharing change:
     * Viewers become editors (or back) on the spot; people who lost access are disconnected.
     */
    async refreshDocuments(ids: string[]) {
      const wanted = new Set(ids);
      const jobs: Promise<void>[] = [];
      forEachConnection((conn, docName) => {
        if (wanted.has(docName)) jobs.push(refresh(conn, docName));
      });
      await Promise.all(jobs);
    },

    /** Re-checks one person's access to every document they have open (their groups changed). */
    async refreshUser(userId: string) {
      const jobs: Promise<void>[] = [];
      forEachConnection((conn, docName) => {
        if (conn.context?.user?.id === userId) jobs.push(refresh(conn, docName));
      });
      await Promise.all(jobs);
    },

    /** Closes every open editor of this person (disabled, removed or signed out everywhere). */
    closeUser(userId: string) {
      forEachConnection((conn) => {
        if (conn.context?.user?.id === userId) conn.close();
      });
    },

    /** Changes a document as this user; open editors receive the change immediately. */
    async transact(
      docId: string,
      user: CollabContext['user'],
      fn: (doc: Y.Doc) => void,
      opts: { savesOwnVersion?: boolean } = {},
    ) {
      if (opts.savesOwnVersion) ownVersion.add(docId);
      const direct = await hocuspocus.openDirectConnection(docId, { user });
      try {
        await direct.transact(fn);
      } finally {
        await direct.disconnect();
        ownVersion.delete(docId);
      }
    },

    /** Applies a Yjs update as if typed by this user. */
    async applyUpdate(docId: string, update: Uint8Array, user: CollabContext['user']) {
      await this.transact(docId, user, (doc) => Y.applyUpdate(doc, update));
    },

    /** The current document: from memory when someone has it open, else from the database. */
    async readState(docId: string): Promise<Uint8Array | null> {
      const open = hocuspocus.documents.get(docId);
      if (open) return Y.encodeStateAsUpdate(open);
      const row = await one<{ ydoc: Buffer }>(
        db,
        `SELECT ydoc FROM doc_state WHERE node_id = $1 AND deleted_at IS NULL`,
        [docId],
      );
      return row ? new Uint8Array(row.ydoc) : null;
    },

    /** Saves pending automatic versions now (on shutdown, and in tests). */
    async flushVersions() {
      for (const docName of [...versioning.keys()]) await snapshotIfChanged(docName);
    },

    async close() {
      closing = true;
      clearInterval(heartbeat);
      await hocuspocus.destroy(); // saves open documents and closes their connections
      for (const docName of [...versioning.keys()]) await snapshotIfChanged(docName).catch(() => {});
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}

export type Collab = ReturnType<typeof createCollab>;
