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
  {
    id: '0003_permissions',
    sql: `
CREATE TABLE groups (
  ${STD},
  name        text NOT NULL,
  description text NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX groups_name_live ON groups (lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE group_members (
  ${STD},
  group_id uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id  uuid NOT NULL REFERENCES users(id)
);
CREATE UNIQUE INDEX group_members_live ON group_members (group_id, user_id) WHERE deleted_at IS NULL;
CREATE INDEX group_members_user_live ON group_members (user_id) WHERE deleted_at IS NULL;

-- principal_type: user | group | everyone (all members of this server) | link (anyone signed in who has the link)
CREATE TABLE permissions (
  ${STD},
  node_id        uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  principal_type text NOT NULL CHECK (principal_type IN ('user', 'group', 'everyone', 'link')),
  principal_id   uuid,
  role           text NOT NULL CHECK (role IN ('viewer', 'commenter', 'editor')),
  rank           smallint GENERATED ALWAYS AS (
                   CASE role WHEN 'viewer' THEN 1 WHEN 'commenter' THEN 2 WHEN 'editor' THEN 3 END
                 ) STORED,
  CHECK ((principal_type IN ('user', 'group')) = (principal_id IS NOT NULL))
);
CREATE UNIQUE INDEX permissions_principal_live
  ON permissions (node_id, principal_type, coalesce(principal_id, '00000000-0000-0000-0000-000000000000'))
  WHERE deleted_at IS NULL;
CREATE INDEX permissions_lookup_live ON permissions (principal_type, principal_id) WHERE deleted_at IS NULL;

ALTER TABLE nodes ADD COLUMN editors_can_share boolean NOT NULL DEFAULT true;

-- Role ranks: 0 none, 1 viewer, 2 commenter, 3 editor, 4 owner.
-- A node inherits access from its folders up to and including the nearest restricted folder.
CREATE FUNCTION sm_role(p_user uuid, p_node uuid, p_link boolean) RETURNS smallint
LANGUAGE sql STABLE AS $fn$
  WITH RECURSIVE anc AS (
    SELECT id, parent_id, is_restricted, owner_id FROM nodes WHERE id = p_node
    UNION ALL
    SELECT n.id, n.parent_id, n.is_restricted, n.owner_id
      FROM nodes n JOIN anc ON n.id = anc.parent_id
     WHERE NOT anc.is_restricted
  ),
  my_groups AS (
    SELECT gm.group_id FROM group_members gm JOIN groups g ON g.id = gm.group_id
     WHERE gm.user_id = p_user AND gm.deleted_at IS NULL AND g.deleted_at IS NULL
  )
  SELECT coalesce(max(r), 0)::smallint FROM (
    SELECT 4 AS r FROM anc WHERE owner_id = p_user
    UNION ALL
    SELECT p.rank FROM permissions p JOIN anc ON p.node_id = anc.id
     WHERE p.deleted_at IS NULL
       AND (   (p.principal_type = 'user' AND p.principal_id = p_user)
            OR (p.principal_type = 'group' AND p.principal_id IN (SELECT group_id FROM my_groups))
            OR  p.principal_type = 'everyone'
            OR (p.principal_type = 'link' AND p_link))
  ) x
$fn$;
`,
  },
  {
    id: '0004_versions_activity',
    sql: `
-- kind: auto | named | restore (after a restore) | before-restore | offline-merge
CREATE TABLE versions (
  ${STD},
  node_id       uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  ydoc_snapshot bytea NOT NULL,
  markdown      text NOT NULL DEFAULT '',
  name          text,
  kind          text NOT NULL CHECK (kind IN ('auto', 'named', 'restore', 'before-restore', 'offline-merge')),
  contributors  uuid[] NOT NULL DEFAULT '{}'
);
CREATE INDEX versions_node_live ON versions (node_id, created_at DESC) WHERE deleted_at IS NULL;

-- The changelog. Edits are grouped into sessions: created_at to updated_at.
CREATE TABLE activity (
  ${STD},
  node_id uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  action  text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX activity_node_live ON activity (node_id, updated_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX activity_session ON activity (node_id, created_by, updated_at DESC) WHERE action = 'edited' AND deleted_at IS NULL;
`,
  },
  {
    id: '0005_comments_notifications',
    sql: `
-- A thread is its first comment (thread_id = id); replies share its thread_id.
-- anchor: Yjs relative positions of the commented text plus the quoted words.
CREATE TABLE comments (
  ${STD},
  node_id     uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  thread_id   uuid NOT NULL,
  body        text NOT NULL,
  mentions    uuid[] NOT NULL DEFAULT '{}',
  anchor      jsonb,
  resolved_at timestamptz,
  resolved_by uuid REFERENCES users(id)
);
CREATE INDEX comments_node_live ON comments (node_id, created_at) WHERE deleted_at IS NULL;
CREATE INDEX comments_thread ON comments (thread_id);

-- People who get told about changes to a document (owners always are).
CREATE TABLE follows (
  ${STD},
  node_id uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id)
);
CREATE UNIQUE INDEX follows_live ON follows (node_id, user_id) WHERE deleted_at IS NULL;

-- type: mention | shared | reply | comment | edited | restored | sync_failed
CREATE TABLE notifications (
  ${STD},
  user_id    uuid NOT NULL REFERENCES users(id),
  type       text NOT NULL,
  node_id    uuid REFERENCES nodes(id) ON DELETE CASCADE,
  actor_id   uuid REFERENCES users(id),
  data       jsonb NOT NULL DEFAULT '{}',
  read_at    timestamptz,
  emailed_at timestamptz
);
CREATE INDEX notifications_user_live ON notifications (user_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX notifications_email_due ON notifications (created_at) WHERE emailed_at IS NULL AND deleted_at IS NULL;

ALTER TABLE users ADD COLUMN notification_prefs jsonb NOT NULL DEFAULT '{}';
`,
  },
  {
    id: '0006_hardening',
    sql: `
ALTER TABLE users ADD COLUMN totp_secret text;
ALTER TABLE users ADD COLUMN totp_enabled_at timestamptz;

CREATE TABLE attachments (
  ${STD},
  node_id     uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  storage_key text NOT NULL,
  mime        text NOT NULL,
  bytes       integer NOT NULL,
  sha256      text NOT NULL
);
CREATE INDEX attachments_node_live ON attachments (node_id) WHERE deleted_at IS NULL;
CREATE INDEX audit_log_failed_logins ON audit_log ((details->>'email'), created_at) WHERE action = 'auth.login_failed';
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
