import { randomBytes } from 'node:crypto';

export interface Config {
  databaseUrl: string;
  port: number;
  host: string;
  /** Public address people open, e.g. https://docs.example.com */
  publicUrl: string;
  sessionSecret: Uint8Array;
  /** Folder with the built web app; served when present. */
  webDist: string | null;
  /** Days a soft-deleted row stays before the purge job removes it. */
  trashRetentionDays: number;
  trustProxy: boolean;
  /** Save a version after this long without edits (ms). */
  versionQuietMs: number;
  /** During long editing, save a version at least this often (ms). */
  versionMaxMs: number;
  /** e.g. smtps://user:pass@smtp.example.com:465 — email is off when unset. */
  smtpUrl: string | null;
  smtpFrom: string;
  /** Where uploaded images are kept. */
  uploadDir: string;
  maxUploadBytes: number;
  /** Folder of backup files to list on the admin page (read-only mount), if any. */
  backupDir: string | null;
  /** Desktop apps older than this are asked to update. */
  minDesktopVersion: string;
  /** Other web addresses allowed to call this server, e.g. the desktop app in development. */
  extraOrigins: string[];
  /** Sign-in attempts allowed per address per minute. */
  authRateLimit: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set');

  let secret = env.SESSION_SECRET;
  if (!secret) {
    secret = randomBytes(48).toString('base64url');
    console.warn('SESSION_SECRET is not set; using a temporary one. Set it in .env so sign-ins survive restarts.');
  }
  if (secret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');

  return {
    databaseUrl,
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? '0.0.0.0',
    publicUrl: (env.PUBLIC_URL ?? 'http://localhost:3000').replace(/\/$/, ''),
    sessionSecret: new TextEncoder().encode(secret),
    webDist: env.WEB_DIST ?? null,
    trashRetentionDays: Number(env.TRASH_RETENTION_DAYS ?? 30),
    trustProxy: env.TRUST_PROXY !== 'false',
    versionQuietMs: Number(env.VERSION_QUIET_MS ?? 5 * 60_000),
    versionMaxMs: Number(env.VERSION_MAX_MS ?? 30 * 60_000),
    smtpUrl: env.SMTP_URL || null,
    smtpFrom: env.SMTP_FROM ?? 'Sangamark <no-reply@localhost>',
    uploadDir: env.UPLOAD_DIR ?? './data/uploads',
    maxUploadBytes: Number(env.MAX_UPLOAD_MB ?? 20) * 1024 * 1024,
    backupDir: env.BACKUP_DIR || null,
    minDesktopVersion: env.MIN_DESKTOP_VERSION ?? '0.1.0',
    extraOrigins: (env.EXTRA_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean),
    authRateLimit: Number(env.AUTH_RATE_LIMIT ?? 10),
  };
}
