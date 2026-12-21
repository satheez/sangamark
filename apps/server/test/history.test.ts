import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { FastifyInstance } from 'fastify';
import type { ActivityEntry, TreeNode, VersionDetail, VersionSummary } from '@sangamark/shared';
import { DOC_FIELD } from '@sangamark/editor';
import { markdownToYDoc, setupTestApp } from './helpers.js';

let app: FastifyInstance;
let close: () => Promise<void>;
const tokens: Record<string, string> = {};
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- filled in as the tests run
const ids: Record<string, any> = {};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call<T = any>(who: string, method: string, url: string, payload?: unknown) {
  const res = await app.inject({ method: method as any, url, headers: { authorization: `Bearer ${tokens[who]}` }, payload: payload as any });
  let body: unknown;
  try {
    body = res.body ? JSON.parse(res.body) : undefined;
  } catch {
    body = undefined; // not JSON (e.g. Markdown)
  }
  return { status: res.statusCode, body: body as T, text: res.body };
}
const enc = (d: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(d)).toString('base64');
const markdown = async (id: string) => (await call('ann', 'GET', `/api/docs/${id}/markdown`)).text;
const versions = async (id: string) => (await call<VersionSummary[]>('ann', 'GET', `/api/docs/${id}/versions`)).body;

beforeAll(async () => {
  ({ app, close } = await setupTestApp());
  const s = await app.inject({ method: 'POST', url: '/api/setup', payload: { name: 'Ann', email: 'ann@example.com', password: 'ann long password' } });
  tokens.ann = s.json().accessToken;
  const v = await call('ann', 'POST', '/api/users', { name: 'Val', email: 'val@example.com', password: 'val long password' });
  ids.val = v.body.id;
  tokens.val = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'val@example.com', password: 'val long password' } })).json().accessToken;
  ids.doc = (await call<TreeNode>('ann', 'POST', '/api/nodes', { parentId: null, type: 'doc', title: 'Spec' })).body.id;
});
afterAll(async () => {
  await close?.();
});

describe('versions', () => {
  it('keeps the first content as a version straight away', async () => {
    ids.v1doc = markdownToYDoc('# Spec\n\nFirst draft.');
    await call('ann', 'PUT', `/api/docs/${ids.doc}`, { update: enc(ids.v1doc) });
    const list = await versions(ids.doc);
    expect(list).toHaveLength(1);
    expect(list[0]!.kind).toBe('auto');
    expect(list[0]!.contributors.map((c) => c.name)).toEqual(['Ann']);
  });

  it('saves another version after a quiet spell', async () => {
    const d = new Y.Doc();
    Y.applyUpdate(d, Y.encodeStateAsUpdate(ids.v1doc));
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText('Second draft line.')]);
    d.getXmlFragment(DOC_FIELD).push([p]);
    await call('ann', 'PUT', `/api/docs/${ids.doc}`, { update: enc(d) });
    for (let i = 0; i < 50 && (await versions(ids.doc)).length < 2; i++) await sleep(50);
    expect(await versions(ids.doc)).toHaveLength(2);
    expect(await markdown(ids.doc)).toContain('Second draft line.');
  });

  it('names the current state', async () => {
    const r = await call<VersionSummary>('ann', 'POST', `/api/docs/${ids.doc}/versions`, { name: 'Sent to client' });
    expect(r.body.kind).toBe('named');
    expect(r.body.name).toBe('Sent to client');
  });

  it('shows a version with the one before it for comparing', async () => {
    const list = await versions(ids.doc);
    const second = list.find((v) => v.kind === 'auto' && v !== list.at(-1))!;
    const d = await call<VersionDetail>('ann', 'GET', `/api/docs/${ids.doc}/versions/${second.id}`);
    expect(d.body.markdown).toContain('Second draft line.');
    expect(d.body.previousMarkdown).toBe('# Spec\n\nFirst draft.');
    expect(JSON.stringify(d.body.content)).toContain('Second draft line.');
  });

  it('restores an old version as an edit, keeping what it replaced', async () => {
    const first = (await versions(ids.doc)).at(-1)!;
    expect((await call('ann', 'POST', `/api/docs/${ids.doc}/versions/${first.id}/restore`)).status).toBe(200);
    expect(await markdown(ids.doc)).toBe('# Spec\n\nFirst draft.');
    const kinds = (await versions(ids.doc)).map((v) => v.kind);
    expect(kinds.slice(0, 2)).toEqual(['restore', 'before-restore']);
    const restored = (await versions(ids.doc))[0]!;
    expect(restored.name).toBe('Restored an earlier version');
    // and the restore can be undone by restoring the "before" version
    const before = (await versions(ids.doc))[1]!;
    await call('ann', 'POST', `/api/docs/${ids.doc}/versions/${before.id}/restore`);
    expect(await markdown(ids.doc)).toContain('Second draft line.');
  });

  it('copies a version into a new document', async () => {
    const first = (await versions(ids.doc)).at(-1)!;
    const copy = await call<TreeNode>('ann', 'POST', `/api/docs/${ids.doc}/versions/${first.id}/copy`);
    expect(copy.body.title).toMatch(/^Spec \(/);
    expect(await markdown(copy.body.id)).toBe('# Spec\n\nFirst draft.');
  });

  it('lets viewers see history but not restore', async () => {
    await call('ann', 'PUT', `/api/nodes/${ids.doc}/sharing/grants`, { principalType: 'user', principalId: ids.val, role: 'viewer' });
    const list = await call<VersionSummary[]>('val', 'GET', `/api/docs/${ids.doc}/versions`);
    expect(list.status).toBe(200);
    expect((await call('val', 'POST', `/api/docs/${ids.doc}/versions/${list.body[0]!.id}/restore`)).status).toBe(403);
    expect((await call('val', 'POST', `/api/docs/${ids.doc}/versions`, { name: 'x' })).status).toBe(403);
  });
});

describe('changelog', () => {
  it('groups edits into one session and records renames and sharing', async () => {
    await call('ann', 'PATCH', `/api/nodes/${ids.doc}`, { title: 'Spec v2' });
    const feed = (await call<ActivityEntry[]>('ann', 'GET', `/api/nodes/${ids.doc}/activity`)).body;
    const actions = feed.map((a) => a.action);
    expect(actions.filter((a) => a === 'edited')).toHaveLength(1);
    expect(actions).toEqual(expect.arrayContaining(['created', 'renamed', 'shared', 'version_named', 'version_restored']));
    const renamed = feed.find((a) => a.action === 'renamed')!;
    expect(renamed.details).toEqual({ from: 'Spec', to: 'Spec v2' });
    expect(renamed.actor?.name).toBe('Ann');
    const shared = feed.find((a) => a.action === 'shared')!;
    expect(shared.details).toMatchObject({ with: 'Val', role: 'viewer' });
  });

  it('shows a folder’s changes and those of the items inside', async () => {
    const folder = (await call<TreeNode>('ann', 'POST', '/api/nodes', { parentId: null, type: 'folder', title: 'Specs' })).body.id;
    await call('ann', 'POST', `/api/nodes/${ids.doc}/move`, { parentId: folder, index: 0 });
    const feed = (await call<ActivityEntry[]>('ann', 'GET', `/api/nodes/${folder}/activity`)).body;
    const moved = feed.find((a) => a.action === 'moved');
    expect(moved?.node.title).toBe('Spec v2');
    expect(moved?.details).toMatchObject({ from: null, to: { title: 'Specs' } });
  });
});
