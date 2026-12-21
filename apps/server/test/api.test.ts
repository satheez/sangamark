import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { FastifyInstance } from 'fastify';
import type { TreeNode } from '@sangamark/shared';
import type { Db } from '../src/db.js';
import { migrate } from '../src/migrations.js';
import { setupTestApp, markdownToYDoc } from './helpers.js';
import { DOC_FIELD } from '@sangamark/editor';

let app: FastifyInstance;
let db: Db;
let close: () => Promise<void>;
let adminToken = '';
let adminCookie = '';

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function call<T = any>(method: string, url: string, token?: string, payload?: unknown) {
  const res = await app.inject({ method: method as any, url, headers: token ? auth(token) : {}, payload: payload as any });
  return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as T) : (undefined as T), res };
}

beforeAll(async () => {
  ({ app, db, close } = await setupTestApp());
});
afterAll(async () => {
  await close?.();
});

describe('first-run setup and sign-in', () => {
  it('asks for setup on an empty server', async () => {
    expect((await call('GET', '/api/setup')).body).toEqual({ needsSetup: true });
  });

  it('creates the first admin with UUIDv7 id and audit columns', async () => {
    const r = await call('POST', '/api/setup', undefined, { name: 'Satheez', email: 'Admin@Example.com', password: 'correct horse battery' });
    expect(r.status).toBe(200);
    expect(r.body.user.email).toBe('admin@example.com');
    expect(r.body.user.role).toBe('admin');
    expect(r.body.user.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/);
    expect(r.body.user.createdBy).toEqual({ id: r.body.user.id, name: 'Satheez' });
    adminToken = r.body.accessToken;
    adminCookie = String(r.res.headers['set-cookie']);
    expect(adminCookie).toContain('sm_refresh=');
    expect(adminCookie).toContain('HttpOnly');
  });

  it('refuses a second setup', async () => {
    const r = await call('POST', '/api/setup', undefined, { name: 'X', email: 'x@example.com', password: 'another long password' });
    expect(r.status).toBe(409);
    expect((await call('GET', '/api/setup')).body).toEqual({ needsSetup: false });
  });

  it('rejects a wrong password with the same message as an unknown email', async () => {
    const wrong = await call('POST', '/api/auth/login', undefined, { email: 'admin@example.com', password: 'nope' });
    const unknown = await call('POST', '/api/auth/login', undefined, { email: 'ghost@example.com', password: 'nope' });
    expect(wrong.status).toBe(401);
    expect(unknown.body.message).toBe(wrong.body.message);
  });

  it('rotates the refresh token', async () => {
    const cookie = adminCookie.split(';')[0]!;
    const first = await app.inject({ method: 'POST', url: '/api/auth/refresh', headers: { cookie } });
    expect(first.statusCode).toBe(200);
    const again = await app.inject({ method: 'POST', url: '/api/auth/refresh', headers: { cookie } });
    expect(again.statusCode).toBe(401); // the old token was replaced
    adminToken = first.json().accessToken;
  });

  it('answers a refresh with no sign-in quietly', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/refresh' });
    expect(r.statusCode).toBe(204);
  });

  it('blocks API calls without a token', async () => {
    expect((await call('GET', '/api/nodes')).status).toBe(401);
  });
});

describe('members', () => {
  let memberId = '';
  it('lets an admin add a member, recording who added them', async () => {
    const r = await call('POST', '/api/users', adminToken, { name: 'Priya', email: 'priya@example.com', password: 'priya long password' });
    expect(r.status).toBe(200);
    expect(r.body.createdBy.name).toBe('Satheez');
    memberId = r.body.id;
    const dupe = await call('POST', '/api/users', adminToken, { name: 'P2', email: 'PRIYA@example.com', password: 'priya long password' });
    expect(dupe.status).toBe(409);
  });

  it('keeps members out of admin routes', async () => {
    const login = await call('POST', '/api/auth/login', undefined, { email: 'priya@example.com', password: 'priya long password' });
    expect((await call('GET', '/api/users', login.body.accessToken)).status).toBe(403);
  });

  it('records who last updated a user', async () => {
    const r = await call('PATCH', `/api/users/${memberId}`, adminToken, { name: 'Priya K' });
    expect(r.body.updatedBy.name).toBe('Satheez');
  });

  it('soft-deletes a member, ends their sessions and frees the email', async () => {
    const login = await call('POST', '/api/auth/login', undefined, { email: 'priya@example.com', password: 'priya long password' });
    expect((await call('DELETE', `/api/users/${memberId}`, adminToken)).status).toBe(200);
    expect((await call('GET', '/api/nodes', login.body.accessToken)).status).toBe(401);
    const row = await db.query('SELECT deleted_at, deleted_by FROM users WHERE id = $1', [memberId]);
    expect(row.rows[0].deleted_at).not.toBeNull();
    const again = await call('POST', '/api/users', adminToken, { name: 'Priya', email: 'priya@example.com', password: 'priya long password' });
    expect(again.status).toBe(200);
  });

  it('protects the last admin', async () => {
    const me = await call('GET', '/api/auth/me', adminToken);
    expect((await call('PATCH', `/api/users/${me.body.id}`, adminToken, { role: 'member' })).status).toBe(400);
  });
});

describe('folder tree', () => {
  const mk = (parentId: string | null, type: 'folder' | 'doc', title: string, index?: number) =>
    call<TreeNode>('POST', '/api/nodes', adminToken, { parentId, type, title, index });
  const titlesIn = async (parentId: string | null) => {
    const all = (await call<TreeNode[]>('GET', '/api/nodes', adminToken)).body;
    return all
      .filter((n) => n.parentId === parentId)
      .sort((a, b) => (a.position < b.position ? -1 : 1))
      .map((n) => n.title);
  };

  let eng = '', specs = '', guide = '', notes = '';

  it('creates nested folders and documents in order', async () => {
    eng = (await mk(null, 'folder', 'Engineering')).body.id;
    specs = (await mk(eng, 'folder', 'Specs')).body.id;
    guide = (await mk(eng, 'doc', 'Guide')).body.id;
    notes = (await mk(eng, 'doc', 'Notes', 0)).body.id;
    expect(await titlesIn(eng)).toEqual(['Notes', 'Specs', 'Guide']);
  });

  it('refuses to put items inside a document', async () => {
    expect((await mk(guide, 'doc', 'Child')).status).toBe(400);
  });

  it('moves and reorders with drag-and-drop indexes', async () => {
    await call('POST', `/api/nodes/${guide}/move`, adminToken, { parentId: eng, index: 0 });
    expect(await titlesIn(eng)).toEqual(['Guide', 'Notes', 'Specs']);
    await call('POST', `/api/nodes/${notes}/move`, adminToken, { parentId: specs, index: 0 });
    expect(await titlesIn(specs)).toEqual(['Notes']);
    expect(await titlesIn(eng)).toEqual(['Guide', 'Specs']);
  });

  it('refuses to move a folder into itself or its own subfolder', async () => {
    expect((await call('POST', `/api/nodes/${eng}/move`, adminToken, { parentId: eng, index: 0 })).status).toBe(400);
    expect((await call('POST', `/api/nodes/${eng}/move`, adminToken, { parentId: specs, index: 0 })).status).toBe(400);
  });

  it('renames and records the editor', async () => {
    const r = await call<TreeNode>('PATCH', `/api/nodes/${guide}`, adminToken, { title: 'Style guide' });
    expect(r.body.title).toBe('Style guide');
    expect(r.body.updatedBy?.name).toBe('Satheez');
  });

  it('sends a folder and its contents to Trash, then restores them together', async () => {
    const del = await call('DELETE', `/api/nodes/${eng}`, adminToken);
    expect(del.body.items).toBe(4);
    expect(await titlesIn(null)).toEqual([]);
    const trash = await call('GET', '/api/trash', adminToken);
    expect(trash.body).toHaveLength(1);
    expect(trash.body[0].title).toBe('Engineering');
    expect(trash.body[0].childCount).toBe(3);
    expect(trash.body[0].deletedBy.name).toBe('Satheez');

    await call('POST', `/api/trash/${eng}/restore`, adminToken);
    expect(await titlesIn(eng)).toEqual(['Style guide', 'Specs']);
    expect(await titlesIn(specs)).toEqual(['Notes']);
    expect((await call('GET', '/api/trash', adminToken)).body).toHaveLength(0);
  });

  it('restores an item to the top level when its folder is still in Trash', async () => {
    await call('DELETE', `/api/nodes/${notes}`, adminToken);
    await call('DELETE', `/api/nodes/${specs}`, adminToken);
    expect((await call('GET', '/api/trash', adminToken)).body).toHaveLength(2);
    const r = await call<TreeNode>('POST', `/api/trash/${notes}/restore`, adminToken);
    expect(r.body.parentId).toBeNull();
  });

  it('deletes forever from Trash', async () => {
    expect((await call('DELETE', `/api/trash/${specs}`, adminToken)).status).toBe(200);
    const row = await db.query('SELECT count(*) FROM nodes WHERE id = $1', [specs]);
    expect(Number(row.rows[0].count)).toBe(0);
  });
});

describe('documents', () => {
  let docId = '';
  const enc = (d: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(d)).toString('base64');

  it('starts empty', async () => {
    docId = (await call<TreeNode>('POST', '/api/nodes', adminToken, { parentId: null, type: 'doc', title: 'Plan' })).body.id;
    const r = await call('GET', `/api/docs/${docId}`, adminToken);
    expect(r.body.state).toBe('');
    expect(r.body.node.title).toBe('Plan');
  });

  it('merges updates from two clients and renders Markdown on the server', async () => {
    const a = markdownToYDoc('# Plan\n\nFirst **point**.');
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect((await call('PUT', `/api/docs/${docId}`, adminToken, { update: enc(a) })).status).toBe(200);
    // b adds a paragraph on top of a's content
    const frag = b.getXmlFragment(DOC_FIELD);
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText('Second point.')]);
    frag.push([p]);
    expect((await call('PUT', `/api/docs/${docId}`, adminToken, { update: enc(b) })).status).toBe(200);
    // Re-sending is harmless.
    await call('PUT', `/api/docs/${docId}`, adminToken, { update: enc(a) });

    const r = await app.inject({ method: 'GET', url: `/api/docs/${docId}/markdown`, headers: auth(adminToken) });
    expect(r.headers['content-type']).toContain('text/markdown');
    expect(r.body).toBe('# Plan\n\nFirst **point**.\n\nSecond point.');
    const doc = await call('GET', `/api/docs/${docId}`, adminToken);
    expect(doc.body.stateUpdatedBy.name).toBe('Satheez');
  });

  it('keeps a history row per person per save', async () => {
    const rows = await db.query('SELECT created_by FROM doc_updates WHERE node_id = $1', [docId]);
    expect(rows.rowCount).toBeGreaterThan(0);
    const me = await call('GET', '/api/auth/me', adminToken);
    expect(new Set(rows.rows.map((r) => r.created_by))).toEqual(new Set([me.body.id]));
  });

  it('rejects garbage updates', async () => {
    const r = await call('PUT', `/api/docs/${docId}`, adminToken, { update: Buffer.from('not yjs').toString('base64') });
    expect(r.status).toBe(400);
  });
});

describe('migrations', () => {
  it('refuses a database touched by a newer server', async () => {
    await db.query(`INSERT INTO schema_migrations (id) VALUES ('9999_future')`);
    await expect(migrate(db)).rejects.toThrow(/newer version/);
    await db.query(`DELETE FROM schema_migrations WHERE id = '9999_future'`);
  });
});
