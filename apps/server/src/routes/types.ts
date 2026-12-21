import type { Config } from '../config.js';
import type { Db } from '../db.js';
import type { makeGuards } from '../auth.js';

export interface RouteDeps {
  db: Db;
  config: Config;
  guards: ReturnType<typeof makeGuards>;
}
