import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { HocuspocusProvider } from '@hocuspocus/provider';
import type { FastifyInstance } from 'fastify';
import type { TreeNode } from '@sangamark/shared';
import { DOC_FIELD } from '@sangamark/editor';
import { setupTestApp } from './helpers.js';

let app: FastifyInstance;
let base = '';
let close: () => Promise<void>;
const tokens: Record<string, string> = {};
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- ids are filled in as the tests run
const ids: Record<string, any> = {};
const providers: HocuspocusProvider[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call<T = any>(who: string, method: string, url: string, payload?: unknown) {
  const res = await app.inject({
    method: method as any,
    url,
    headers: { authorization: `Bearer ${tokens[who]}` },
    payload: payload as any,
  });
  return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : undefined) as T };
}
const titles = async (who: string) => (await call<TreeNode[]>(who, 'GET', '/api/nodes')).body.map((n) => n.title).sort();
const node = async (who: string, id: string) => (await call<TreeNode[]>(who, 'GET', '/api/nodes')).body.find((n) => n.id === id);
const mk = async (who: string, parentId: string | null, type: 'doc' | 'folder', title: string) =>
  (await call<TreeNode>(who, 'POST', '/api/nodes', { parentId, type, title })).body.id;
const share = (who: string, nodeId: string, body: object) => call(who, 'PUT', `/api/nodes/${nodeId}/sharing/grants`, body);

beforeAll(async () => {
  ({ app, url: base, close } = await setupTestApp({ listen: true }));
  const setup = await app.inject({
    method: 'POST',
    url: '/api/setup',
    payload: { name: 'Owner Olga', email: 'olga@example.com', password: 'olga long password' },
  });
  tokens.olga = setup.json().accessToken;
  ids.olga = setup.json().user.id;
  for (const name of ['Vince', 'Erin', 'Gus']) {
    const email = `${name.toLowerCase()}@example.com`;
    const u = await call('olga', 'POST', '/api/users', { name, email, password: `${name} long password` });
    ids[name.toLowerCase()] = u.body.id;
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: `${name} long password` } });
    tokens[name.toLowerCase()] = login.json().accessToken;
  }
});

afterAll(async () => {
  for (const p of providers) p.destroy();
  await close?.();
});

describe('private by default', () => {
  it('keeps new items to their owner', async () => {
    ids.secret = await mk('olga', null, 'doc', 'Secret plan');
    expect(await titles('vince')).toEqual([]);
    expect((await call('vince', 'GET', `/api/nodes/${ids.secret}`)).status).toBe(404);
    expect((await call('vince', 'GET', `/api/docs/${ids.secret}`)).status).toBe(404);
    expect((await call('vince', 'PATCH', `/api/nodes/${ids.secret}`, { title: 'Mine now' })).status).toBe(404);
    expect((await node('olga', ids.secret))?.role).toBe('owner');
  });

  it('does not let admins read private documents by default', async () => {
    // Olga is the admin; Gus's private doc stays private from her.
    ids.gusPrivate = await mk('gus', null, 'doc', 'Gus diary');
    expect(await titles('olga')).not.toContain('Gus diary');
  });
});

describe('sharing with people', () => {
  it('gives a viewer read access only', async () => {
    expect((await share('olga', ids.secret, { principalType: 'user', principalId: ids.vince, role: 'viewer' })).status).toBe(200);
    const n = await node('vince', ids.secret);
    expect(n?.role).toBe('viewer');
    expect(n?.shared).toBe(true);
    expect((await call('vince', 'GET', `/api/docs/${ids.secret}`)).status).toBe(200);
    expect((await call('vince', 'PUT', `/api/docs/${ids.secret}`, { update: Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())).toString('base64') })).status).toBe(403);
    expect((await call('vince', 'PATCH', `/api/nodes/${ids.secret}`, { title: 'x' })).status).toBe(403);
    expect((await call('vince', 'DELETE', `/api/nodes/${ids.secret}`)).status).toBe(403);
  });

  it('drops a viewer’s live edits', async () => {
    const connect = (who: string) => {
      const doc = new Y.Doc();
      const state = { synced: false };
      const p = new HocuspocusProvider({
        url: base.replace(/^http/, 'ws') + '/collab',
        name: ids.secret,
        document: doc,
        token: tokens[who],
        onSynced: () => (state.synced = true),
      });
      providers.push(p);
      return { doc, state };
    };
    const owner = connect('olga');
    const viewer = connect('vince');
    for (let i = 0; i < 100 && !(owner.state.synced && viewer.state.synced); i++) await sleep(30);
    const para = (d: Y.Doc, t: string) => {
      const p = new Y.XmlElement('paragraph');
      p.insert(0, [new Y.XmlText(t)]);
      d.getXmlFragment(DOC_FIELD).push([p]);
    };
    para(viewer.doc, 'viewer was here');
    para(owner.doc, 'owner wrote this');
    for (let i = 0; i < 100 && !viewer.doc.getXmlFragment(DOC_FIELD).toString().includes('owner wrote'); i++) await sleep(30);
    await sleep(300);
    expect(viewer.doc.getXmlFragment(DOC_FIELD).toString()).toContain('owner wrote this');
    expect(owner.doc.getXmlFragment(DOC_FIELD).toString()).not.toContain('viewer was here');
  });

  it('lists who has access, with who granted it', async () => {
    const s = await call('vince', 'GET', `/api/nodes/${ids.secret}/sharing`);
    expect(s.body.owner.name).toBe('Owner Olga');
    expect(s.body.grants).toHaveLength(1);
    expect(s.body.grants[0].principal.name).toBe('Vince');
    expect(s.body.grants[0].grantedBy.name).toBe('Owner Olga');
    expect(s.body.canManage).toBe(false);
  });

  it('lets people remove their own access', async () => {
    const s = await call('vince', 'GET', `/api/nodes/${ids.secret}/sharing`);
    expect((await call('vince', 'DELETE', `/api/nodes/${ids.secret}/sharing/grants/${s.body.grants[0].id}`)).status).toBe(200);
    expect(await titles('vince')).toEqual([]);
  });
});

describe('folders', () => {
  it('passes a folder’s access down to everything inside', async () => {
    ids.team = await mk('olga', null, 'folder', 'Team');
    ids.teamDoc = await mk('olga', ids.team, 'doc', 'Roadmap');
    await share('olga', ids.team, { principalType: 'user', principalId: ids.erin, role: 'editor' });
    expect(await titles('erin')).toEqual(['Roadmap', 'Team']);
    expect((await node('erin', ids.teamDoc))?.role).toBe('editor');
    // Erin can add inside the shared folder; it shows for Olga too.
    ids.erinDoc = await mk('erin', ids.team, 'doc', 'Erin notes');
    expect(await titles('olga')).toContain('Erin notes');
  });

  it('stops inheritance at a restricted folder', async () => {
    ids.hr = await mk('olga', ids.team, 'folder', 'HR');
    ids.hrDoc = await mk('olga', ids.hr, 'doc', 'Salaries');
    expect(await titles('erin')).toContain('Salaries');
    expect((await call('olga', 'PATCH', `/api/nodes/${ids.hr}/sharing`, { isRestricted: true })).status).toBe(200);
    expect(await titles('erin')).not.toContain('Salaries');
    expect(await titles('erin')).not.toContain('HR');
    expect((await call('erin', 'GET', `/api/docs/${ids.hrDoc}`)).status).toBe(404);
  });

  it('lets only the owner change restriction and editor sharing', async () => {
    expect((await call('erin', 'PATCH', `/api/nodes/${ids.team}/sharing`, { isRestricted: true })).status).toBe(403);
    // Editors can share by default...
    expect((await share('erin', ids.teamDoc, { principalType: 'user', principalId: ids.gus, role: 'viewer' })).status).toBe(200);
    // ...until the owner turns it off.
    await call('olga', 'PATCH', `/api/nodes/${ids.teamDoc}/sharing`, { editorsCanShare: false });
    expect((await share('erin', ids.teamDoc, { principalType: 'user', principalId: ids.gus, role: 'editor' })).status).toBe(403);
  });

  it('blocks moving items out of a folder you can only view', async () => {
    ids.ref = await mk('olga', null, 'folder', 'Reference');
    ids.refDoc = await mk('olga', ids.ref, 'doc', 'Style guide');
    await share('olga', ids.ref, { principalType: 'user', principalId: ids.gus, role: 'viewer' });
    await share('olga', ids.refDoc, { principalType: 'user', principalId: ids.gus, role: 'editor' });
    const gusFolder = await mk('gus', null, 'folder', 'Gus stuff');
    const r = await call('gus', 'POST', `/api/nodes/${ids.refDoc}/move`, { parentId: gusFolder, index: 0 });
    expect(r.status).toBe(403);
    // and into a folder they can only view
    const r2 = await call('gus', 'POST', `/api/nodes/${ids.gusPrivate}/move`, { parentId: ids.ref, index: 0 });
    expect(r2.status).toBe(403);
  });

  it('shows items whose folder you cannot see at your top level', async () => {
    const list = (await call<TreeNode[]>('gus', 'GET', '/api/nodes')).body;
    const roadmap = list.find((n) => n.title === 'Roadmap');
    expect(roadmap?.parentId).toBeNull(); // Gus cannot see the Team folder
  });
});

describe('groups, everyone and links', () => {
  it('grants access through a group, and takes it away with membership', async () => {
    const g = await call('olga', 'POST', '/api/groups', { name: 'Design' });
    ids.design = g.body.id;
    ids.designDoc = await mk('olga', null, 'doc', 'Brand');
    await share('olga', ids.designDoc, { principalType: 'group', principalId: ids.design, role: 'commenter' });
    expect(await titles('gus')).not.toContain('Brand');
    await call('olga', 'PUT', `/api/groups/${ids.design}/members`, { userIds: [ids.gus] });
    expect((await node('gus', ids.designDoc))?.role).toBe('commenter');
    await call('olga', 'PUT', `/api/groups/${ids.design}/members`, { userIds: [] });
    expect(await titles('gus')).not.toContain('Brand');
  });

  it('shares with everyone on the server', async () => {
    ids.handbook = await mk('olga', null, 'doc', 'Handbook');
    await share('olga', ids.handbook, { principalType: 'everyone', role: 'viewer' });
    for (const who of ['vince', 'erin', 'gus']) expect(await titles(who)).toContain('Handbook');
  });

  it('opens by link without listing it', async () => {
    ids.linkDoc = await mk('olga', null, 'doc', 'Link only');
    await call('olga', 'PATCH', `/api/nodes/${ids.linkDoc}/sharing`, { linkRole: 'viewer' });
    expect(await titles('vince')).not.toContain('Link only');
    const r = await call<TreeNode>('vince', 'GET', `/api/nodes/${ids.linkDoc}`);
    expect(r.status).toBe(200);
    expect(r.body.role).toBe('viewer');
    expect((await call('vince', 'GET', `/api/docs/${ids.linkDoc}`)).status).toBe(200);
    await call('olga', 'PATCH', `/api/nodes/${ids.linkDoc}/sharing`, { linkRole: null });
    expect((await call('vince', 'GET', `/api/nodes/${ids.linkDoc}`)).status).toBe(404);
  });

  it('only lets members search people and groups to share with', async () => {
    const d = await call('vince', 'GET', '/api/directory');
    expect(d.body.users.map((u: { name: string }) => u.name)).toContain('Erin');
    expect(d.body.groups.map((g: { name: string }) => g.name)).toContain('Design');
    expect((await call('vince', 'GET', '/api/groups')).status).toBe(403);
  });
});

describe('ownership', () => {
  it('transfers ownership and keeps the old owner as editor', async () => {
    const id = await mk('olga', null, 'doc', 'Handover');
    expect((await call('erin', 'POST', `/api/nodes/${id}/owner`, { userId: ids.erin })).status).toBe(404);
    expect((await call('olga', 'POST', `/api/nodes/${id}/owner`, { userId: ids.erin })).status).toBe(200);
    expect((await node('erin', id))?.role).toBe('owner');
    expect((await node('olga', id))?.role).toBe('editor');
  });

  it('hands a removed member’s files to someone else', async () => {
    const id = await mk('vince', null, 'doc', 'Vince report');
    expect((await call('olga', 'DELETE', `/api/users/${ids.vince}?transferTo=${ids.erin}`)).status).toBe(200);
    const n = await node('erin', id);
    expect(n?.role).toBe('owner');
    expect(n?.owner?.name).toBe('Erin');
  });
});

describe('trash', () => {
  it('shows only items you could edit', async () => {
    await call('olga', 'DELETE', `/api/nodes/${ids.secret}`);
    const erinTrash = (await call('erin', 'GET', '/api/trash')).body.map((t: TreeNode) => t.title);
    expect(erinTrash).not.toContain('Secret plan');
    const olgaTrash = (await call('olga', 'GET', '/api/trash')).body.map((t: TreeNode) => t.title);
    expect(olgaTrash).toContain('Secret plan');
  });
});

describe('role changes while a document is open', () => {
  it('lets a viewer edit after being made an editor, without reopening', async () => {
    const docId = await mk('olga', null, 'doc', 'Upgrade me');
    await share('olga', docId, { principalType: 'user', principalId: ids.gus, role: 'viewer' });
    const connect = (who: string) => {
      const doc = new Y.Doc();
      const state = { synced: false, status: '' };
      const p = new HocuspocusProvider({
        url: base.replace(/^http/, 'ws') + '/collab',
        name: docId,
        document: doc,
        token: tokens[who] ?? '',
        onSynced: () => (state.synced = true),
        onStatus: ({ status }) => (state.status = status),
      });
      providers.push(p);
      return { doc, state, p };
    };
    const owner = connect('olga');
    const gus = connect('gus');
    for (let i = 0; i < 100 && !(owner.state.synced && gus.state.synced); i++) await sleep(30);
    await share('olga', docId, { principalType: 'user', principalId: ids.gus, role: 'editor' });
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText('gus can edit now')]);
    gus.doc.getXmlFragment(DOC_FIELD).push([p]);
    let ok = false;
    for (let i = 0; i < 200 && !ok; i++) {
      ok = owner.doc.getXmlFragment(DOC_FIELD).toString().includes('gus can edit now');
      await sleep(30);
    }
    expect(ok).toBe(true);
  });

  it('disconnects someone whose access is removed', async () => {
    const docId = await mk('olga', null, 'doc', 'Revoke me');
    await share('olga', docId, { principalType: 'user', principalId: ids.gus, role: 'editor' });
    const doc = new Y.Doc();
    const state = { synced: false, closed: false };
    providers.push(
      new HocuspocusProvider({
        url: base.replace(/^http/, 'ws') + '/collab',
        name: docId,
        document: doc,
        token: tokens.gus ?? '',
        onSynced: () => (state.synced = true),
        onClose: () => (state.closed = true),
      }),
    );
    for (let i = 0; i < 100 && !state.synced; i++) await sleep(30);
    const grants = (await call('olga', 'GET', `/api/nodes/${docId}/sharing`)).body.grants;
    await call('olga', 'DELETE', `/api/nodes/${docId}/sharing/grants/${grants[0].id}`);
    for (let i = 0; i < 100 && !state.closed; i++) await sleep(30);
    expect(state.closed).toBe(true);
  });
});
