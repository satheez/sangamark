import pg from 'pg';
import { getSchema } from '@tiptap/core';
import { MarkdownManager } from '@tiptap/markdown';
import { prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { contentExtensions, DOC_FIELD } from '@sangamark/editor';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDb, type Db } from '../src/db.js';
import { migrate } from '../src/migrations.js';

/**
 * Creates a throwaway database for one test file.
 * Needs TEST_DATABASE_URL pointing at a server where the user can CREATE DATABASE.
 */
export async function setupTestApp(opts: { listen?: boolean } = {}): Promise<{
  app: FastifyInstance;
  db: Db;
  url: string;
  close: () => Promise<void>;
}> {
  const base = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
  const name = `sangamark_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const dbUrl = new URL(base);
  dbUrl.pathname = `/${name}`;
  const config = loadConfig({
    DATABASE_URL: dbUrl.toString(),
    SESSION_SECRET: 'test-secret-test-secret-test-secret-123',
    PUBLIC_URL: 'http://localhost:3000',
    VERSION_QUIET_MS: '200',
    UPLOAD_DIR: `/tmp/${name}-uploads`,
    AUTH_RATE_LIMIT: '1000',
  });
  const db = createDb(config.databaseUrl);
  await migrate(db);
  const app = await buildApp(config, db, { logger: false });
  let url = '';
  if (opts.listen) url = await app.listen({ port: 0, host: '127.0.0.1' });

  return {
    app,
    db,
    url,
    close: async () => {
      await app.close();
      await db.end();
      const c = new pg.Client({ connectionString: base });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

/** A Yjs document holding the given Markdown, as the web editor would store it. */
export function markdownToYDoc(markdown: string): Y.Doc {
  const exts = contentExtensions();
  const json = new MarkdownManager({ extensions: exts }).parse(markdown);
  return prosemirrorJSONToYDoc(getSchema(exts), json, DOC_FIELD);
}
