import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AuditEntry, ServerStatus, TreeNode } from '@sangamark/shared';
import { totpCode } from '../src/totp.js';
import { setupTestApp } from './helpers.js';

let app: FastifyInstance;
let close: () => Promise<void>;
const tokens: Record<string, string> = {};
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- filled in as the tests run
const ids: Record<string, any> = {};

async function call<T = any>(who: string | null, method: string, url: string, payload?: unknown) {
  const res = await app.inject({ method: method as any, url, headers: who ? { authorization: `Bearer ${tokens[who]}` } : {}, payload: payload as any });
  let body: unknown;
  try {
    body = JSON.parse(res.body);
  } catch {
    body = res.body;
  }
  return { status: res.statusCode, body: body as T, headers: res.headers, raw: res.rawPayload };
}
const login = (email: string, password: string, code?: string) =>
  app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password, ...(code ? { code } : {}) } });

function multipart(name: string, type: string, data: Buffer) {
  const boundary = '----sangamark' + Math.random().toString(16).slice(2);
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');

beforeAll(async () => {
  ({ app, close } = await setupTestApp());
  const s = await app.inject({ method: 'POST', url: '/api/setup', payload: { name: 'Ada', email: 'ada@example.com', password: 'ada long password' } });
  tokens.ada = s.json().accessToken;
  ids.eve = (await call('ada', 'POST', '/api/users', { name: 'Eve', email: 'eve@example.com', password: 'eve long password' })).body.id;
  tokens.eve = (await login('eve@example.com', 'eve long password')).json().accessToken;
  ids.doc = (await call<TreeNode>('ada', 'POST', '/api/nodes', { parentId: null, type: 'doc', title: 'With pictures' })).body.id;
});
afterAll(async () => {
  await close?.();
});

describe('sign-in protection', () => {
  it('locks an email for 15 minutes after five wrong passwords', async () => {
    await call('ada', 'POST', '/api/users', { name: 'Lou', email: 'lou@example.com', password: 'lou long password' });
    for (let i = 0; i < 5; i++) expect((await login('lou@example.com', 'wrong password')).statusCode).toBe(401);
    const locked = await login('lou@example.com', 'lou long password');
    expect(locked.statusCode).toBe(429);
    expect(locked.json().message).toMatch(/15 minutes/);
  });

  it('asks for a two-step code once it is turned on', async () => {
    const setup = await call<{ secret: string; url: string }>('eve', 'POST', '/api/auth/two-step/setup');
    expect(setup.body.url).toMatch(/^otpauth:\/\/totp\//);
    const now = Math.floor(Date.now() / 30_000);
    expect((await call('eve', 'POST', '/api/auth/two-step/enable', { code: '000000' })).status).toBe(400);
    expect((await call('eve', 'POST', '/api/auth/two-step/enable', { code: totpCode(setup.body.secret, now) })).status).toBe(200);

    const noCode = await login('eve@example.com', 'eve long password');
    expect(noCode.statusCode).toBe(401);
    expect(noCode.json().error).toBe('code_required');
    expect((await login('eve@example.com', 'eve long password', '123456')).json().error).toBe('wrong_code');
    const ok = await login('eve@example.com', 'eve long password', totpCode(setup.body.secret, now));
    expect(ok.statusCode).toBe(200);
    expect(ok.json().user.twoStep).toBe(true);
    tokens.eve = ok.json().accessToken;
  });

  it('lets an admin turn off someone’s two-step sign-in', async () => {
    await call('ada', 'PATCH', `/api/users/${ids.eve}`, { resetTwoStep: true });
    expect((await login('eve@example.com', 'eve long password')).statusCode).toBe(200);
  });
});

describe('images', () => {
  it('accepts a PNG from an editor and serves it at its private address', async () => {
    const { body, contentType } = multipart('dot.png', 'image/png', PNG);
    const res = await app.inject({ method: 'POST', url: `/api/docs/${ids.doc}/attachments`, headers: { authorization: `Bearer ${tokens.ada}`, 'content-type': contentType }, payload: body });
    expect(res.statusCode).toBe(200);
    const { url, mime } = res.json();
    expect(mime).toBe('image/png');
    const img = await app.inject({ method: 'GET', url });
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    expect(img.headers['content-security-policy']).toContain('sandbox');
    expect(img.rawPayload.equals(PNG)).toBe(true);
    const wrongKey = await app.inject({ method: 'GET', url: url.replace(/\/[^/]+$/, '/not-the-key') });
    expect(wrongKey.statusCode).toBe(404);
  });

  it('refuses SVG and anything that is not really an image', async () => {
    for (const [name, type, data] of [
      ['x.svg', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
      ['fake.png', 'image/png', Buffer.from('not a png at all')],
    ] as const) {
      const { body, contentType } = multipart(name, type, data);
      const res = await app.inject({ method: 'POST', url: `/api/docs/${ids.doc}/attachments`, headers: { authorization: `Bearer ${tokens.ada}`, 'content-type': contentType }, payload: body });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('bad_type');
    }
  });

  it('only lets editors add images', async () => {
    const { body, contentType } = multipart('dot.png', 'image/png', PNG);
    const res = await app.inject({ method: 'POST', url: `/api/docs/${ids.doc}/attachments`, headers: { authorization: `Bearer ${tokens.eve}`, 'content-type': contentType }, payload: body });
    expect(res.statusCode).toBe(404); // Eve cannot see the document at all
  });
});

describe('admin', () => {
  it('shows server status and the audit log to admins only', async () => {
    const status = await call<ServerStatus>('ada', 'GET', '/api/admin/status');
    expect(status.body.users.active).toBe(3);
    expect(status.body.documents).toBe(1);
    expect(status.body.uploadsBytes).toBe(PNG.length);
    expect((await call('eve', 'GET', '/api/admin/status')).status).toBe(403);
    const audit = await call<AuditEntry[]>('ada', 'GET', '/api/admin/audit?action=auth.login_failed');
    expect(audit.body.length).toBeGreaterThanOrEqual(5);
    expect(audit.body[0]!.details).toHaveProperty('email');
  });

  it('tells the desktop apps the server version', async () => {
    const v = await call(null, 'GET', '/api/version');
    expect(v.body).toEqual({ version: '0.1.0', minDesktop: '0.1.0' });
  });
});
