import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDb, type Db } from '../src/db.js';
import { migrate } from '../src/migrations.js';

/**
 * Creates a throwaway database for one test file.
 * Needs TEST_DATABASE_URL pointing at a server where the user can CREATE DATABASE.
 */
export async function setupTestApp(): Promise<{ app: FastifyInstance; db: Db; close: () => Promise<void> }> {
  const base = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
  const name = `sangamark_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const url = new URL(base);
  url.pathname = `/${name}`;
  const config = loadConfig({
    DATABASE_URL: url.toString(),
    SESSION_SECRET: 'test-secret-test-secret-test-secret-123',
    PUBLIC_URL: 'http://localhost:3000',
  });
  const db = createDb(config.databaseUrl);
  await migrate(db);
  const app = await buildApp(config, db, { logger: false });

  return {
    app,
    db,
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
