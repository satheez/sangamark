import * as Y from 'yjs';
import { getSchema } from '@tiptap/core';
import { prosemirrorJSONToYXmlFragment, yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap';
import { contentExtensions, DOC_FIELD, ydocToMarkdown } from '@sangamark/editor';
import { one, type Queryable } from './db.js';
import { newId } from './ids.js';

export type VersionKind = 'auto' | 'named' | 'restore' | 'before-restore' | 'offline-merge';

/** Edits by the same person within this gap count as one editing session in the changelog. */
export const EDIT_SESSION_GAP_MINUTES = 15;

export async function recordActivity(
  db: Queryable,
  nodeId: string,
  actorId: string | null,
  action: string,
  details: Record<string, unknown> = {},
): Promise<void> {
  await db.query(
    `INSERT INTO activity (id, node_id, action, details, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $5)`,
    [newId(), nodeId, action, JSON.stringify(details), actorId],
  );
}

/** Extends the person's current editing session on this document, or starts a new one (returns true). */
export async function recordEdit(db: Queryable, nodeId: string, userId: string): Promise<boolean> {
  const res = await db.query(
    `UPDATE activity SET updated_at = now(), updated_by = $2
      WHERE id = (
        SELECT id FROM activity
         WHERE node_id = $1 AND created_by = $2 AND action = 'edited' AND deleted_at IS NULL
           AND updated_at > now() - make_interval(mins => $3)
         ORDER BY updated_at DESC LIMIT 1)`,
    [nodeId, userId, EDIT_SESSION_GAP_MINUTES],
  );
  if (res.rowCount !== 0) return false;
  await recordActivity(db, nodeId, userId, 'edited');
  return true;
}

export async function createVersion(
  db: Queryable,
  v: {
    nodeId: string;
    state: Uint8Array;
    kind: VersionKind;
    actorId: string | null;
    contributors?: string[];
    name?: string | null;
  },
): Promise<string> {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, v.state);
  let markdown = '';
  try {
    markdown = ydocToMarkdown(doc);
  } finally {
    doc.destroy();
  }
  const id = newId();
  await db.query(
    `INSERT INTO versions (id, node_id, ydoc_snapshot, markdown, name, kind, contributors, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
    [id, v.nodeId, Buffer.from(v.state), markdown, v.name ?? null, v.kind, v.contributors ?? [], v.actorId],
  );
  return id;
}

export async function lastVersionAt(db: Queryable, nodeId: string): Promise<Date | null> {
  const row = await one<{ created_at: Date }>(
    db,
    `SELECT created_at FROM versions WHERE node_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
    [nodeId],
  );
  return row?.created_at ?? null;
}

/** The document body of a stored version as ProseMirror JSON (for read-only viewing). */
export function snapshotToJson(state: Uint8Array): unknown {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return yXmlFragmentToProsemirrorJSON(doc.getXmlFragment(DOC_FIELD));
  } finally {
    doc.destroy();
  }
}

/** Replaces a live document's body with an old version's, as one ordinary edit. */
export function replaceBody(target: Y.Doc, oldState: Uint8Array): void {
  const json = snapshotToJson(oldState);
  const fragment = target.getXmlFragment(DOC_FIELD);
  target.transact(() => {
    fragment.delete(0, fragment.length);
    prosemirrorJSONToYXmlFragment(getSchema(contentExtensions()), json, fragment);
  });
}
