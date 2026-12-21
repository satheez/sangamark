import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { HocuspocusProvider } from '@hocuspocus/provider';
import type { FastifyInstance } from 'fastify';
import { DOC_FIELD } from '@sangamark/editor';
import type { Db } from '../src/db.js';
import { setupTestApp } from './helpers.js';

let app: FastifyInstance;
let db: Db;
let base = '';
let close: () => Promise<void>;
let adminToken = '';
let memberToken = '';
let adminId = '';
let memberId = '';
let docId = '';
const providers: HocuspocusProvider[] = [];

const wsUrl = () => base.replace(/^http/, 'ws') + '/collab';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean | Promise<boolean>, timeout = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await check()) return;
    await sleep(30);
  }
  throw new Error('timed out waiting');
}

function connect(token: string, name = docId) {
  const doc = new Y.Doc();
  const state = { synced: false, failed: '', closed: false };
  const provider = new HocuspocusProvider({
    url: wsUrl(),
    name,
    document: doc,
    token,
    onSynced: () => {
      state.synced = true;
    },
    onAuthenticationFailed: ({ reason }) => {
      state.failed = reason;
    },
    onClose: () => {
      state.closed = true;
    },
  });
  providers.push(provider);
  return { doc, provider, state };
}

function appendParagraph(doc: Y.Doc, text: string) {
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment(DOC_FIELD).push([p]);
}
const text = (doc: Y.Doc) => doc.getXmlFragment(DOC_FIELD).toString();

beforeAll(async () => {
  ({ app, db, url: base, close } = await setupTestApp({ listen: true }));
  const setup = await app.inject({
    method: 'POST',
    url: '/api/setup',
    payload: { name: 'Satheez', email: 'admin@example.com', password: 'correct horse battery' },
  });
  adminToken = setup.json().accessToken;
  adminId = setup.json().user.id;
  const auth = { authorization: `Bearer ${adminToken}` };
  const member = await app.inject({
    method: 'POST',
    url: '/api/users',
    headers: auth,
    payload: { name: 'Priya', email: 'priya@example.com', password: 'priya long password' },
  });
  memberId = member.json().id;
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'priya@example.com', password: 'priya long password' },
  });
  memberToken = login.json().accessToken;
  const doc = await app.inject({
    method: 'POST',
    url: '/api/nodes',
    headers: auth,
    payload: { parentId: null, type: 'doc', title: 'Shared plan' },
  });
  docId = doc.json().id;
  await app.inject({
    method: 'PUT',
    url: `/api/nodes/${docId}/sharing/grants`,
    headers: auth,
    payload: { principalType: 'user', principalId: memberId, role: 'editor' },
  });
});

afterAll(async () => {
  for (const p of providers) p.destroy();
  await close?.();
});

describe('live co-editing', () => {
  it('refuses a connection without a valid sign-in', async () => {
    const bad = connect('not-a-token');
    await waitFor(() => bad.state.failed !== '');
    expect(bad.state.synced).toBe(false);
  });

  it('refuses a document that does not exist', async () => {
    const missing = connect(adminToken, '00000000-0000-7000-8000-000000000000');
    await waitFor(() => missing.state.failed !== '');
  });

  it('merges simultaneous edits from two people', async () => {
    const a = connect(adminToken);
    const b = connect(memberToken);
    await waitFor(() => a.state.synced && b.state.synced);

    appendParagraph(a.doc, 'From Satheez');
    appendParagraph(b.doc, 'From Priya');
    await waitFor(() => text(a.doc).includes('From Priya') && text(b.doc).includes('From Satheez'));
    expect(text(a.doc)).toBe(text(b.doc));
  });

  it('saves to the database with Markdown, history rows and the last editor', async () => {
    await waitFor(async () => {
      const r = await db.query('SELECT markdown FROM doc_state WHERE node_id = $1', [docId]);
      return (r.rows[0]?.markdown ?? '').includes('From Priya') && r.rows[0].markdown.includes('From Satheez');
    }, 15_000);
    const people = await db.query('SELECT DISTINCT created_by FROM doc_updates WHERE node_id = $1', [docId]);
    expect(new Set(people.rows.map((r) => r.created_by))).toEqual(new Set([adminId, memberId]));
    const node = await db.query('SELECT updated_by FROM nodes WHERE id = $1', [docId]);
    expect([adminId, memberId]).toContain(node.rows[0].updated_by);
  });

  it('shows each person under their real name, whatever their client claims', async () => {
    const a = connect(adminToken);
    const b = connect(memberToken);
    await waitFor(() => a.state.synced && b.state.synced);
    b.provider.setAwarenessField('user', { name: 'Someone Else', color: '#000000' });
    await waitFor(() =>
      [...a.provider.awareness!.getStates().values()].some((s) => s.user?.name === 'Priya'),
    );
    const names = [...a.provider.awareness!.getStates().values()].map((s) => s.user?.name);
    expect(names).not.toContain('Someone Else');
  });

  it('streams who has the document open', async () => {
    const res = await fetch(`${base}/api/events`, { headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const first = JSON.parse(new TextDecoder().decode(value).replace(/^data: /, '').trim());
    expect(first.type).toBe('hello');
    const here = (first.presence[docId] ?? []).map((u: { name: string }) => u.name).sort();
    expect(here).toEqual(['Priya', 'Satheez']);
    await reader.cancel();
  });

  it('pushes a REST update into open editors', async () => {
    const a = connect(adminToken);
    await waitFor(() => a.state.synced);
    const offline = new Y.Doc();
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(a.doc));
    appendParagraph(offline, 'Written offline');
    const res = await app.inject({
      method: 'PUT',
      url: `/api/docs/${docId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { update: Buffer.from(Y.encodeStateAsUpdate(offline)).toString('base64') },
    });
    expect(res.statusCode).toBe(200);
    await waitFor(() => text(a.doc).includes('Written offline'));
  });

  it('closes open editors when the document moves to Trash', async () => {
    const a = connect(memberToken);
    await waitFor(() => a.state.synced);
    a.state.closed = false;
    await app.inject({ method: 'DELETE', url: `/api/nodes/${docId}`, headers: { authorization: `Bearer ${adminToken}` } });
    await waitFor(() => a.state.closed);
    // and it cannot be reopened
    const again = connect(memberToken);
    await waitFor(() => again.state.failed !== '');
  });

  it('closes a removed member’s editors', async () => {
    await app.inject({ method: 'POST', url: `/api/trash/${docId}/restore`, headers: { authorization: `Bearer ${adminToken}` } });
    const b = connect(memberToken);
    await waitFor(() => b.state.synced);
    b.state.closed = false;
    await app.inject({ method: 'DELETE', url: `/api/users/${memberId}`, headers: { authorization: `Bearer ${adminToken}` } });
    await waitFor(() => b.state.closed);
  });
});
