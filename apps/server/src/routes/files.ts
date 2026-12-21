import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { RANK, requireRank } from '../access.js';
import { currentUser } from '../auth.js';
import { one } from '../db.js';
import { badRequest, notFound } from '../errors.js';
import { newId } from '../ids.js';
import type { RouteDeps } from './types.js';

/** Image types accepted, recognised by their first bytes (not by name or claimed type). SVG is refused: it can carry scripts. */
function sniff(buf: Buffer): string | null {
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Images in documents. Each is served at /files/<id>/<key>: the long random key
 * makes the address work like a private link, so <img> tags need no sign-in header.
 */
export async function fileRoutes(app: FastifyInstance, { db, guards, config }: RouteDeps) {
  const dir = resolve(config.uploadDir);
  await mkdir(dir, { recursive: true });

  app.post('/api/docs/:id/attachments', { preHandler: guards.requireUser }, async (req) => {
    const me = currentUser(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const node = await one<{ type: string }>(db, `SELECT type FROM nodes WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!node || node.type !== 'doc') throw notFound('This document no longer exists');
    await requireRank(db, me.id, id, RANK.editor, { withLink: true, message: 'Only editors can add images' });
    const file = await req.file({ limits: { fileSize: config.maxUploadBytes, files: 1 } });
    if (!file) throw badRequest('Choose an image to upload', 'no_file');
    const buf = await file.toBuffer().catch(() => {
      throw badRequest(`Images can be up to ${Math.round(config.maxUploadBytes / 1048576)} MB`, 'too_large');
    });
    if (file.file.truncated) throw badRequest(`Images can be up to ${Math.round(config.maxUploadBytes / 1048576)} MB`, 'too_large');
    const mime = sniff(buf);
    if (!mime) throw badRequest('Only PNG, JPEG, GIF and WebP images can be added', 'bad_type');
    const fileId = newId();
    const key = randomBytes(24).toString('base64url');
    await writeFile(join(dir, fileId), buf, { flag: 'wx' });
    await db.query(
      `INSERT INTO attachments (id, node_id, storage_key, mime, bytes, sha256, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
      [fileId, id, key, mime, buf.length, createHash('sha256').update(buf).digest('hex'), me.id],
    );
    return { id: fileId, url: `/files/${fileId}/${key}`, mime, bytes: buf.length };
  });

  app.get('/files/:id/:key', async (req, reply) => {
    const { id, key } = z.object({ id: z.uuid(), key: z.string().max(64) }).parse(req.params);
    const row = await one<{ storage_key: string; mime: string }>(
      db,
      `SELECT a.storage_key, a.mime FROM attachments a JOIN nodes n ON n.id = a.node_id
        WHERE a.id = $1 AND a.deleted_at IS NULL`,
      [id],
    );
    if (!row || row.storage_key !== key) throw notFound('Image not found');
    const data = await readFile(join(dir, id)).catch(() => null);
    if (!data) throw notFound('Image not found');
    return reply
      .header('content-type', row.mime)
      .header('content-disposition', 'inline')
      .header('cache-control', 'private, max-age=31536000, immutable')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cross-origin-resource-policy', 'cross-origin')
      .send(data);
  });
}
