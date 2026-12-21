import type { Db } from './db.js';

/**
 * Standard columns carried by every table: UUID key, who/when created,
 * who/when last updated, and soft delete.
 */
const STD = `
  id          uuid PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid REFERENCES users(id),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES users(id),
  deleted_at  timestamptz,
  deleted_by  uuid REFERENCES users(id)`;

interface Migration {
  id: string;
  sql: string;
}

/** Applied in order; never edit one that has shipped, add a new one instead. */
export const migrations: Migration[] = [
  {
    id: '0001_init',
    sql: `
CREATE TABLE users (
  id            uuid PRIMARY KEY,
  email         text NOT NULL,
  name          text NOT NULL,
  avatar_url    text,
  password_hash text NOT NULL,
  role          text NOT NULL CHECK (role IN ('admin', 'member')),
  disabled_at   timestamptz,
  last_login_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid REFERENCES users(id),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    uuid REFERENCES users(id),
  deleted_at    timestamptz,
  deleted_by    uuid REFERENCES users(id)
);
CREATE UNIQUE INDEX users_email_live ON users (lower(email)) WHERE deleted_at IS NULL;

CREATE TABLE devices (
  ${STD},
  user_id      uuid NOT NULL REFERENCES users(id),
  platform     text NOT NULL,
  app_version  text,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  ${STD},
  user_id            uuid NOT NULL REFERENCES users(id),
  device_id          uuid NOT NULL REFERENCES devices(id),
  refresh_token_hash text NOT NULL,
  expires_at         timestamptz NOT NULL
);
CREATE UNIQUE INDEX sessions_token_live ON sessions (refresh_token_hash) WHERE deleted_at IS NULL;
CREATE INDEX sessions_user_live ON sessions (user_id) WHERE deleted_at IS NULL;

CREATE TABLE nodes (
  ${STD},
  parent_id     uuid REFERENCES nodes(id) ON DELETE CASCADE,
  type          text NOT NULL CHECK (type IN ('folder', 'doc')),
  title         text NOT NULL,
  position      text COLLATE "C" NOT NULL,
  owner_id      uuid NOT NULL REFERENCES users(id),
  is_restricted boolean NOT NULL DEFAULT false
);
CREATE INDEX nodes_children_live ON nodes (parent_id, position) WHERE deleted_at IS NULL;
CREATE INDEX nodes_deleted ON nodes (deleted_at) WHERE deleted_at IS NOT NULL;

CREATE TABLE doc_state (
  ${STD},
  node_id      uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  ydoc         bytea NOT NULL,
  state_vector bytea NOT NULL,
  markdown     text NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX doc_state_node_live ON doc_state (node_id) WHERE deleted_at IS NULL;

CREATE TABLE audit_log (
  ${STD},
  action      text NOT NULL,
  target_type text,
  target_id   uuid,
  ip          text,
  details     jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_log_created ON audit_log (created_at DESC);
`,
  },
  {
    id: '0002_doc_updates',
    sql: `
CREATE TABLE doc_updates (
  ${STD},
  node_id   uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  device_id uuid REFERENCES devices(id) ON DELETE SET NULL,
  "update"  bytea NOT NULL
);
CREATE INDEX doc_updates_node_live ON doc_updates (node_id, created_at) WHERE deleted_at IS NULL;
`,
  },
];

export async function migrate(db: Db): Promise<void> {
  const client = await db.connect();
  try {
    // One server at a time runs migrations.
    await client.query('SELECT pg_advisory_lock(727401)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set(
      (await client.query<{ id: string }>('SELECT id FROM schema_migrations')).rows.map((r) => r.id),
    );
    const known = new Set(migrations.map((m) => m.id));
    const unknown = [...done].filter((id) => !known.has(id));
    if (unknown.length) {
      throw new Error(
        `The database has migrations this server does not know (${unknown.join(', ')}). ` +
          'It was used by a newer version; upgrade the server instead of downgrading.',
      );
    }
    for (const m of migrations) {
      if (done.has(m.id)) continue;
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727401)').catch(() => {});
    client.release();
  }
}
