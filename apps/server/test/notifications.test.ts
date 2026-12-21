import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { FastifyInstance } from 'fastify';
import type { CommentThread, NotificationList, TreeNode } from '@sangamark/shared';
import { markdownToYDoc, setupTestApp } from './helpers.js';

let app: FastifyInstance;
let close: () => Promise<void>;
const tokens: Record<string, string> = {};
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- filled in as the tests run
const ids: Record<string, any> = {};

async function call<T = any>(who: string, method: string, url: string, payload?: unknown) {
  const res = await app.inject({ method: method as any, url, headers: { authorization: `Bearer ${tokens[who]}` }, payload: payload as any });
  return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : undefined) as T };
}
const inbox = async (who: string) => (await call<NotificationList>(who, 'GET', '/api/notifications')).body;
const types = async (who: string) => (await inbox(who)).items.map((n) => n.type);
const enc = (d: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(d)).toString('base64');

beforeAll(async () => {
  ({ app, close } = await setupTestApp());
  const s = await app.inject({ method: 'POST', url: '/api/setup', payload: { name: 'Ann', email: 'ann@example.com', password: 'ann long password' } });
  tokens.ann = s.json().accessToken;
  for (const name of ['Bob', 'Cy', 'Dee']) {
    const email = `${name.toLowerCase()}@example.com`;
    ids[name.toLowerCase()] = (await call('ann', 'POST', '/api/users', { name, email, password: `${name} long password` })).body.id;
    tokens[name.toLowerCase()] = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: `${name} long password` } })).json().accessToken;
  }
  ids.doc = (await call<TreeNode>('ann', 'POST', '/api/nodes', { parentId: null, type: 'doc', title: 'Launch plan' })).body.id;
});
afterAll(async () => {
  await close?.();
});

describe('notifications', () => {
  it('tells people when something is shared with them', async () => {
    await call('ann', 'PUT', `/api/nodes/${ids.doc}/sharing/grants`, { principalType: 'user', principalId: ids.bob, role: 'commenter' });
    await call('ann', 'PUT', `/api/nodes/${ids.doc}/sharing/grants`, { principalType: 'user', principalId: ids.cy, role: 'viewer' });
    const b = await inbox('bob');
    expect(b.unread).toBe(1);
    expect(b.items[0]).toMatchObject({ type: 'shared', actor: { name: 'Ann' }, node: { title: 'Launch plan' }, data: { role: 'commenter' } });
    expect(await types('ann')).toEqual([]); // never yourself
  });

  it('lets commenters comment but not viewers', async () => {
    expect((await call('cy', 'POST', `/api/docs/${ids.doc}/comments`, { body: 'hi' })).status).toBe(403);
    const r = await call('bob', 'POST', `/api/docs/${ids.doc}/comments`, {
      body: '@Cy can you check the dates?',
      mentions: [ids.cy, ids.dee],
      anchor: { from: 'AAA=', to: 'AAA=', quote: 'March 3' },
    });
    expect(r.status).toBe(200);
    ids.thread = r.body.id;
  });

  it('notifies mentions (only people with access) and the owner', async () => {
    expect(await types('cy')).toContain('mention');
    expect(await types('dee')).toEqual([]); // Dee cannot open the document
    const ann = await inbox('ann');
    expect(ann.items[0]).toMatchObject({ type: 'comment', actor: { name: 'Bob' }, data: { excerpt: '@Cy can you check the dates?' } });
  });

  it('notifies thread participants about replies, and replying reopens a resolved thread', async () => {
    await call('ann', 'POST', `/api/docs/${ids.doc}/comments/${ids.thread}/resolve`, { resolved: true });
    let threads = (await call<CommentThread[]>('bob', 'GET', `/api/docs/${ids.doc}/comments`)).body;
    expect(threads[0]!.resolvedBy?.name).toBe('Ann');
    await call('ann', 'POST', `/api/docs/${ids.doc}/comments/${ids.thread}/replies`, { body: 'Dates are fine.' });
    expect((await inbox('bob')).items[0]).toMatchObject({ type: 'reply', actor: { name: 'Ann' } });
    threads = (await call<CommentThread[]>('bob', 'GET', `/api/docs/${ids.doc}/comments`)).body;
    expect(threads[0]!.resolvedAt).toBeNull();
    expect(threads[0]!.comments.map((c) => c.body)).toEqual(['@Cy can you check the dates?', 'Dates are fine.']);
    expect(threads[0]!.anchor?.quote).toBe('March 3');
    expect(threads[0]!.comments[0]!.mentions.map((m) => m.name)).toEqual(['Cy', 'Dee']);
  });

  it('only lets people edit their own comments', async () => {
    const t = (await call<CommentThread[]>('ann', 'GET', `/api/docs/${ids.doc}/comments`)).body[0]!;
    expect((await call('ann', 'PATCH', `/api/docs/${ids.doc}/comments/${t.comments[0]!.id}`, { body: 'changed' })).status).toBe(403);
    expect((await call('bob', 'PATCH', `/api/docs/${ids.doc}/comments/${t.comments[0]!.id}`, { body: '@Cy please check the dates' })).status).toBe(200);
  });

  it('follows preferences: turning off in-app replies', async () => {
    await call('bob', 'PUT', '/api/notifications/prefs', { reply: { app: false, desktop: false } });
    const before = (await inbox('bob')).items.length;
    await call('ann', 'POST', `/api/docs/${ids.doc}/comments/${ids.thread}/replies`, { body: 'One more thing.' });
    expect((await inbox('bob')).items.length).toBe(before);
    const prefs = (await call('bob', 'GET', '/api/notifications/prefs')).body;
    expect(prefs.prefs.reply).toEqual({ app: false, desktop: false, email: false });
    expect(prefs.prefs.mention.app).toBe(true);
  });

  it('marks everything read', async () => {
    expect((await inbox('bob')).unread).toBeGreaterThan(0);
    await call('bob', 'POST', '/api/notifications/read', {});
    expect((await inbox('bob')).unread).toBe(0);
  });

  it('tells the owner once per editing session', async () => {
    await call('ann', 'PUT', `/api/nodes/${ids.doc}/sharing/grants`, { principalType: 'user', principalId: ids.dee, role: 'editor' });
    const before = (await types('ann')).filter((t) => t === 'edited').length;
    const d = markdownToYDoc('# Launch\n\nFirst edit.');
    await call('dee', 'PUT', `/api/docs/${ids.doc}`, { update: enc(d) });
    await call('dee', 'PUT', `/api/docs/${ids.doc}`, { update: enc(markdownToYDoc('Second edit.')) });
    const after = (await types('ann')).filter((t) => t === 'edited').length;
    expect(after - before).toBe(1);
  });

  it('lets people follow a document they do not own', async () => {
    await call('cy', 'PUT', `/api/nodes/${ids.doc}/follow`, { follow: true });
    expect((await call('cy', 'GET', `/api/nodes/${ids.doc}/follow`)).body).toEqual({ following: true, owner: false });
  });
});
