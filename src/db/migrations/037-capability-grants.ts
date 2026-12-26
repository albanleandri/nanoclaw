import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

/**
 * Explicit, additive per-group capabilities.
 *
 * Core capabilities remain code-owned defaults. This column is only for
 * narrowly granted capabilities that must not appear in every agent session.
 */
export const migration037: Migration = {
  version: 37,
  name: 'container-capability-grants',
  up(db: Database.Database) {
    db.prepare("ALTER TABLE container_configs ADD COLUMN capability_grants TEXT NOT NULL DEFAULT '[]'").run();
  },
};
