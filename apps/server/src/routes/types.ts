import type { Config } from '../config.js';
import type { Db } from '../db.js';
import type { makeGuards } from '../auth.js';
import type { Collab } from '../collab.js';
import type { EventBus, Presence } from '../events.js';
import type { Notifier } from '../notify.js';

export interface RouteDeps {
  db: Db;
  config: Config;
  guards: ReturnType<typeof makeGuards>;
  bus: EventBus;
  presence: Presence;
  collab: Collab;
  notifier: Notifier;
}
