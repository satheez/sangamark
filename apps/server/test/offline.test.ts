import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { FastifyInstance } from 'fastify';
import type { NotificationList, TreeNode, VersionSummary } from '@sangamark/shared';
import { DOC_FIELD } from '@sangamark/editor';
import { MemoryStore, SyncEngine } from '@sangamark/sync';
import { setupTestApp } from './helpers.js';

let app: FastifyInstance;
let base = '';
let close: () => Promise<void>;
const tokens: Record<string, string> = {};
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- filled in as the tests run
const ids: Record<string, any> = {};

async function call<T = any>(who: string, method: string, url: string, payload?: unknown) {
  const res = await app.inject({ method: method as any, url, headers: { authorization: `Bearer ${tokens[who]}` }, payload: payload as any });
  let body: unknown;
  try {
    body = JSON.parse(res.body);
  } catch {
    body = res.body;
  }
  return { status: res.statusCode, body: body as T };
}
const engineFor = (who: string) => {
  const store = new MemoryStore();
  return { store, engine: new SyncEngine({ serverUrl: base, getToken: async () => tokens[who]!, store }) };
};
const typed = (text: string, from?: Uint8Array) => {
  const d = new Y.Doc();
  if (from) Y.applyUpdate(d, from);
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(text)]);
  d.getXmlFragment(DOC_FIELD).push([p]);
  return d;
};
const md = async (who: string, id: string) => (await call<string>(who, 'GET', `/api/docs/${id}/markdown`)).body;
const titleOf = async (who: string, id: string) => (await call<TreeNode>(who, 'GET', `/api/nodes/${id}`)).body;

beforeAll(async () => {
  ({ app, url: base, close } = await setupTestApp({ listen: true }));
  const s = await app.inject({ method: 'POST', url: '/api/setup', payload: { name: 'Ann', email: 'ann@example.com', password: 'ann long password' } });
  tokens.ann = s.json().accessToken;
  ids.ann = s.json().user.id;
  const b = await call('ann', 'POST', '/api/users', { name: 'Ben', email: 'ben@example.com', password: 'ben long password' });
  ids.ben = b.body.id;
  tokens.ben = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'ben@example.com', password: 'ben long password' } })).json().accessToken;
  ids.team = (await call<TreeNode>('ann', 'POST', '/api/nodes', { parentId: null, type: 'folder', title: 'Team' })).body.id;
  await call('ann', 'PUT', `/api/nodes/${ids.team}/sharing/grants`, { principalType: 'user', principalId: ids.ben, role: 'editor' });
});
afterAll(async () => {
  await close?.();
});

describe('offline editing in the desktop apps', () => {
  it('creates folders and documents offline, with their text, under the same ids', async () => {
    const { store, engine } = engineFor('ann');
    await engine.syncAll(); // first sync fills the local copy
    const folder = await engine.createOffline(ids.team, 'folder', 'Offline notes', { id: ids.ann, name: 'Ann' });
    const doc = await engine.createOffline(folder.id, 'doc', 'Plane ideas', { id: ids.ann, name: 'Ann' });
    await engine.editOffline(doc.id, Y.encodeStateAsUpdate(typed('Written on the plane.')));
    const report = await engine.syncAll();
    expect(report.opsApplied).toBe(2);
    expect(report.docsPushed).toBe(1);
    expect((await titleOf('ann', doc.id)).title).toBe('Plane ideas');
    expect(await md('ann', doc.id)).toBe('Written on the plane.');
    const versions = (await call<VersionSummary[]>('ann', 'GET', `/api/docs/${doc.id}/versions`)).body;
    expect(versions.map((v) => v.kind)).toContain('offline-merge');
    // Syncing again changes nothing.
    const again = await engine.syncAll();
    expect(again.opsApplied + again.docsPushed).toBe(0);
    expect(store.tree.some((n) => n.id === doc.id && !n.position.startsWith('~'))).toBe(true);
    ids.doc = doc.id;
  });

  it('keeps both people’s edits when the same document was changed offline', async () => {
    const ann = engineFor('ann');
    const ben = engineFor('ben');
    await ann.engine.syncAll();
    await ben.engine.syncAll();
    // Both had the document open recently, so it is kept on their computers.
    await ann.engine.refreshDoc(ids.doc);
    await ben.engine.refreshDoc(ids.doc);
    await ann.engine.editOffline(ids.doc, Y.encodeStateAsUpdate(typed('Ann offline.', (await ann.store.getDoc(ids.doc))!.state)));
    await ben.engine.editOffline(ids.doc, Y.encodeStateAsUpdate(typed('Ben offline.', (await ben.store.getDoc(ids.doc))!.state)));
    await ann.engine.syncAll();
    await ben.engine.syncAll();
    const text = await md('ann', ids.doc);
    expect(text).toContain('Ann offline.');
    expect(text).toContain('Ben offline.');
    expect(text).toContain('Written on the plane.');
  });

  it('lets the later of two renames win', async () => {
    const ann = engineFor('ann');
    const ben = engineFor('ben');
    await ann.engine.renameOffline(ids.doc, 'Ann title');
    await ben.engine.renameOffline(ids.doc, 'Ben title');
    await ann.engine.syncAll();
    await ben.engine.syncAll();
    expect((await titleOf('ann', ids.doc)).title).toBe('Ben title');
  });

  it('keeps the first of two moves and tells the second person', async () => {
    const a = (await call<TreeNode>('ann', 'POST', '/api/nodes', { parentId: ids.team, type: 'folder', title: 'A' })).body.id;
    const b = (await call<TreeNode>('ann', 'POST', '/api/nodes', { parentId: ids.team, type: 'folder', title: 'B' })).body.id;
    const ann = engineFor('ann');
    const ben = engineFor('ben');
    await ann.engine.syncAll();
    await ben.engine.syncAll();
    await ann.engine.moveOffline(ids.doc, a, 0);
    await ben.engine.moveOffline(ids.doc, b, 0);
    await ann.engine.syncAll();
    const report = await ben.engine.syncAll();
    expect(report.opsFailed.map((f) => f.code)).toEqual(['moved_elsewhere']);
    expect((await titleOf('ann', ids.doc)).parentId).toBe(a);
    const inbox = (await call<NotificationList>('ben', 'GET', '/api/notifications')).body;
    expect(inbox.items.map((n) => n.type)).toContain('sync_failed');
  });

  it('puts a document edited offline into Recovered if its folder was deleted', async () => {
    const ben = engineFor('ben');
    const doc = (await call<TreeNode>('ben', 'POST', '/api/nodes', { parentId: ids.team, type: 'doc', title: 'Ben draft' })).body.id;
    await ben.engine.syncAll();
    await ben.engine.editOffline(doc, Y.encodeStateAsUpdate(typed('Ben wrote this offline.')));
    // Meanwhile Ann deletes the doc (as part of tidying up).
    await call('ann', 'DELETE', `/api/nodes/${doc}`);
    const report = await ben.engine.syncAll();
    expect(report.docsRecovered).toEqual([doc]);
    const node = await titleOf('ben', doc);
    const parent = await titleOf('ben', node.parentId!);
    expect(parent.title).toBe('Recovered');
    expect(parent.ownerId).toBe(ids.ben);
    expect(await md('ben', doc)).toBe('Ben wrote this offline.');
  });

  it('keeps changes on the computer when access was removed meanwhile', async () => {
    const solo = (await call<TreeNode>('ann', 'POST', '/api/nodes', { parentId: null, type: 'doc', title: 'Ann only' })).body.id;
    await call('ann', 'PUT', `/api/nodes/${solo}/sharing/grants`, { principalType: 'user', principalId: ids.ben, role: 'editor' });
    const ben = engineFor('ben');
    await ben.engine.syncAll();
    await ben.engine.editOffline(solo, Y.encodeStateAsUpdate(typed('Ben cannot send this.')));
    const grants = (await call('ann', 'GET', `/api/nodes/${solo}/sharing`)).body.grants;
    await call('ann', 'PUT', `/api/nodes/${solo}/sharing/grants`, { principalType: 'user', principalId: ids.ben, role: 'viewer' });
    const report = await ben.engine.syncAll();
    expect(report.docsRefused.map((d) => d.title)).toEqual(['Ann only']);
    expect((await ben.store.listUnsynced()).map((u) => u.reason)).toEqual(['Your access changed to view only']);
    expect(await md('ann', solo)).not.toContain('Ben cannot send this.');
    expect(grants).toHaveLength(1);
  });

  it('creates at your top level when you can no longer add to the folder', async () => {
    const ben = engineFor('ben');
    await ben.engine.syncAll();
    const restricted = (await call<TreeNode>('ann', 'POST', '/api/nodes', { parentId: ids.team, type: 'folder', title: 'Soon private' })).body.id;
    await ben.engine.syncAll();
    const created = await ben.engine.createOffline(restricted, 'doc', 'Ben idea', { id: ids.ben, name: 'Ben' });
    await call('ann', 'PATCH', `/api/nodes/${restricted}/sharing`, { isRestricted: true });
    const report = await ben.engine.syncAll();
    expect(report.relocated).toEqual([created.id]);
    expect((await titleOf('ben', created.id)).parentId).toBeNull();
  });
});
