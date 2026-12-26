import type Database from 'better-sqlite3';

import { log } from '../../log.js';
import { migration001 } from './001-initial.js';
import { migration002 } from './002-chat-sdk-state.js';
import { moduleAgentToAgentDestinations } from './module-agent-to-agent-destinations.js';
import { migration008 } from './008-dropped-messages.js';
import { migration009 } from './009-drop-pending-credentials.js';
import { migration010 } from './010-engage-modes.js';
import { migration011 } from './011-pending-sender-approvals.js';
import { migration012 } from './012-channel-registration.js';
import { migration013 } from './013-approval-render-metadata.js';
import { migration014 } from './014-container-configs.js';
import { migration015 } from './015-cli-scope.js';
import { migration016 } from './016-durable-jobs.js';
import { migration017 } from './017-screen-market-guided.js';
import { migration018 } from './018-shared-resources.js';
import { migration019 } from './019-provider-profiles.js';
import { migration020 } from './020-schedule-admin-grants.js';
import { migration021 } from './021-provider-tool-verification.js';
import { migration022 } from './022-agent-tasks.js';
import { migration023 } from './023-auxiliary-routing.js';
import { migration024 } from './024-session-search.js';
import { migration025 } from './025-skill-provenance.js';
import { migration026 } from './026-capability-audit.js';
import { migration027 } from './027-orchestration-runs.js';
import { migration028 } from './028-orchestration-lifecycle.js';
import { migration029 } from './029-orchestration-fallback.js';
import { migration030 } from './030-orchestration-execution-sessions.js';
import { migration031 } from './031-capability-audit-tenant-scope.js';
import { migration032 } from './032-user-role-global-uniqueness.js';
import { migration033 } from './033-agent-group-memory-control.js';
import { migration034 } from './034-shared-resource-control.js';
import { migration035 } from './035-host-integrations.js';
import { migration036 } from './036-choice-interactions.js';
import { migration037 } from './037-capability-grants.js';
import { moduleApprovalsPendingApprovals } from './module-approvals-pending-approvals.js';
import { moduleApprovalsTitleOptions } from './module-approvals-title-options.js';

export interface Migration {
  version: number;
  name: string;
  up: (db: Database.Database) => void;
}

export const migrations: readonly Migration[] = [
  migration001,
  migration002,
  moduleApprovalsPendingApprovals,
  moduleAgentToAgentDestinations,
  moduleApprovalsTitleOptions,
  migration008,
  migration009,
  migration010,
  migration011,
  migration012,
  migration013,
  migration014,
  migration015,
  migration016,
  migration017,
  migration018,
  migration019,
  migration020,
  migration021,
  migration022,
  migration023,
  migration024,
  migration025,
  migration026,
  migration027,
  migration028,
  migration029,
  migration030,
  migration031,
  migration032,
  migration033,
  migration034,
  migration035,
  migration036,
  migration037,
];

export function runMigrations(db: Database.Database, plan: readonly Migration[] = migrations): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      name    TEXT NOT NULL,
      applied TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_schema_version_name ON schema_version(name);
  `);

  // Uniqueness is keyed on `name`, not `version`. This lets module
  // migrations (added later by install skills) pick arbitrary version
  // numbers without coordinating across modules. `version` stays on
  // the Migration object as an ordering hint within the barrel array;
  // the stored `version` column is auto-assigned at insert time as an
  // applied-order number.
  const applied = new Set<string>(
    (db.prepare('SELECT name FROM schema_version').all() as { name: string }[]).map((r) => r.name),
  );
  const pending = plan.filter((m) => !applied.has(m.name));
  if (pending.length === 0) return;

  log.info('Running migrations', { count: pending.length });

  for (const m of pending) {
    // Another process may have migrated since the pending list was chosen.
    // `.immediate()` takes SQLite's write lock at BEGIN, so this recheck and
    // up() cannot interleave with a concurrent migrator (upstream 1d5179b2).
    const applied = db
      .transaction(() => {
        if (db.prepare('SELECT 1 FROM schema_version WHERE name = ?').get(m.name)) return false;
        m.up(db);
        const next = (
          db.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM schema_version').get() as { v: number }
        ).v;
        db.prepare('INSERT INTO schema_version (version, name, applied) VALUES (?, ?, ?)').run(
          next,
          m.name,
          new Date().toISOString(),
        );
        return true;
      })
      .immediate();
    if (applied) log.info('Migration applied', { name: m.name });
  }
}
