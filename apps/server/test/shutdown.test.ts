import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { DOC_FIELD } from '@sangamark/editor';
import { setupTestApp } from './helpers.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

async function start() {
  const t = await setupTestApp({ listen: true });
  cleanup = t.close;
  const setup = await t.app.inject({
    method: 'POST',
    url: '/api/setup',
    payload: { name: 'Satheez', email: 'admin@example.com', password: 'correct horse battery' },
  });
  const token = setup.json().accessToken as string;
  const doc = await t.app.inject({
    method: 'POST',
    url: '/api/nodes',
    headers: { authorization: `Bearer ${token}` },
    payload: { parentId: null, type: 'doc', title: 'Plan' },
  });
  return { ...t, token, docId: doc.json().id as string };
}

describe('live updates from the desktop apps', () => {
  it('allows their origin on the event stream', async () => {
    const { url, token } = await start();
    const abort = new AbortController();
    const res = await fetch(`${url}/api/events`, {
      headers: { authorization: `Bearer ${token}`, origin: 'tauri://localhost' },
      signal: abort.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('tauri://localhost');
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    abort.abort();
  });
});

describe('stopping the server', () => {
  it('finishes quickly while people are connected, and saves what they just typed', async () => {
    const { app, db, url, token, docId } = await start();
    const events = await fetch(`${url}/api/events`, { headers: { authorization: `Bearer ${token}` } });
    const reader = events.body!.getReader();
    await reader.read();

    const ydoc = new Y.Doc();
    let synced = false;
    const provider = new HocuspocusProvider({
      url: `${url.replace(/^http/, 'ws')}/collab`,
      name: docId,
      document: ydoc,
      token,
      onSynced: () => {
        synced = true;
      },
    });
    while (!synced) await sleep(20);
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText('Typed just before the restart')]);
    ydoc.getXmlFragment(DOC_FIELD).push([p]);
    while (provider.unsyncedChanges > 0) await sleep(5);

    const started = Date.now();
    await app.close();
    expect(Date.now() - started).toBeLessThan(3000);
    provider.destroy();

    const row = await db.query<{ markdown: string }>('SELECT markdown FROM doc_state WHERE node_id = $1', [docId]);
    expect(row.rows[0]?.markdown).toContain('Typed just before the restart');
  });
});
