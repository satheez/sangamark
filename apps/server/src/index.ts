import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { purgeExpired } from './maintenance.js';
import { migrate } from './migrations.js';

const config = loadConfig();
const db = createDb(config.databaseUrl);

await migrate(db);
const app = await buildApp(config, db);

const runPurge = async () => {
  try {
    const removed = await purgeExpired(db, config.trashRetentionDays, config.uploadDir);
    app.log.info({ removed }, 'purged expired items');
  } catch (err) {
    app.log.error(err, 'purge failed');
  }
};
void runPurge();
const purgeTimer = setInterval(runPurge, 24 * 60 * 60 * 1000);
purgeTimer.unref();

// Hourly email digest of notifications not sent straight away.
const digestTimer = setInterval(() => void app.notifier.sendDigests().catch((err) => app.log.error(err, 'digest failed')), 60 * 60 * 1000);
digestTimer.unref();

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  // Docker stops waiting after 10 seconds; leave on our own terms before that.
  setTimeout(() => {
    app.log.error('shutdown took too long, stopping now');
    process.exit(1);
  }, 9000).unref();
  clearInterval(purgeTimer);
  clearInterval(digestTimer);
  await app.close();
  await db.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.port, host: config.host });
