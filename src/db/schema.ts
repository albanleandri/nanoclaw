/**
 * Reference copy of the current v2 schema.
 * Read this to understand the DB structure.
 * Actual creation is done by migrations — do not use this at runtime.
 */

export const SCHEMA = `
-- Agent workspaces: folder, skills, CLAUDE.md.
-- All workspaces are equal; privilege lives on users, not groups.
-- Container config lives in the container_configs table (see migration 014).
CREATE TABLE agent_groups (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  folder           TEXT NOT NULL UNIQUE,
  agent_provider   TEXT,
  created_at       TEXT NOT NULL
);

-- Platform groups/channels. unknown_sender_policy governs what happens
-- when a sender we've never seen before posts in this chat.
-- The column DEFAULT is "strict" (inherited from migration 001), but it
-- only matters if something inserts without specifying the field, which no
-- current callsite does. Router auto-create hardcodes "request_approval"
-- (see src/router.ts:151); setup scripts pick per context.
CREATE TABLE messaging_groups (
  id                    TEXT PRIMARY KEY,
  channel_type          TEXT NOT NULL,
  platform_id           TEXT NOT NULL,
  name                  TEXT,
  is_group              INTEGER DEFAULT 0,
  unknown_sender_policy TEXT NOT NULL DEFAULT 'strict',
                        -- 'strict' | 'request_approval' | 'public'
  created_at            TEXT NOT NULL,
  UNIQUE(channel_type, platform_id)
);

-- Which agent groups handle which messaging groups.
-- engage_mode / engage_pattern / sender_scope / ignored_message_policy are
-- the four orthogonal axes that together replace v1's opaque trigger_rules
-- JSON + response_scope enum. See docs/v1-vs-v2/ACTION-ITEMS.md item 1.
CREATE TABLE messaging_group_agents (
  id                     TEXT PRIMARY KEY,
  messaging_group_id     TEXT NOT NULL REFERENCES messaging_groups(id),
  agent_group_id         TEXT NOT NULL REFERENCES agent_groups(id),
  engage_mode            TEXT NOT NULL DEFAULT 'mention',
                         -- 'pattern' | 'mention' | 'mention-sticky'
  engage_pattern         TEXT,   -- regex; required when engage_mode='pattern';
                                 -- '.' means "match every message" (the "always" flavor)
  sender_scope           TEXT NOT NULL DEFAULT 'all',    -- 'all' | 'known'
  ignored_message_policy TEXT NOT NULL DEFAULT 'drop',   -- 'drop' | 'accumulate'
  session_mode           TEXT DEFAULT 'shared',
  priority               INTEGER DEFAULT 0,
  created_at             TEXT NOT NULL,
  UNIQUE(messaging_group_id, agent_group_id)
);

-- Users are messaging-platform identifiers, namespaced: "phone:+1555...",
-- "tg:123", "discord:456", "email:a@x.com". A single human can own multiple
-- user rows if they have identifiers on unrelated channels (no linking yet).
CREATE TABLE users (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  display_name TEXT,
  created_at   TEXT NOT NULL
);

-- Role grants on users. Privilege is user-level, not group-level.
--   role ∈ {owner, admin}
--   owner: always global (agent_group_id IS NULL)
--   admin: agent_group_id NULL = global, else scoped to that agent group
-- Invariant: admin @ A implies membership in A (no row needed).
CREATE TABLE user_roles (
  user_id        TEXT NOT NULL REFERENCES users(id),
  role           TEXT NOT NULL,
  agent_group_id TEXT REFERENCES agent_groups(id),
  granted_by     TEXT REFERENCES users(id),
  granted_at     TEXT NOT NULL,
  PRIMARY KEY (user_id, role, agent_group_id)
);
CREATE INDEX idx_user_roles_scope ON user_roles(agent_group_id, role);
CREATE UNIQUE INDEX idx_user_roles_global_unique
  ON user_roles(user_id, role) WHERE agent_group_id IS NULL;

-- "Known" membership in an agent group. Required for an unprivileged user
-- to interact with a workspace. Admin @ A is implicitly a member of A.
CREATE TABLE agent_group_members (
  user_id        TEXT NOT NULL REFERENCES users(id),
  agent_group_id TEXT NOT NULL REFERENCES agent_groups(id),
  added_by       TEXT REFERENCES users(id),
  added_at       TEXT NOT NULL,
  PRIMARY KEY (user_id, agent_group_id)
);

-- Cached mapping from (user, channel) to the DM messaging group. Lets the
-- host initiate cold DMs (pairing, approvals) without reprobing the
-- platform API on every send. Populated lazily by ensureUserDm().
CREATE TABLE user_dms (
  user_id            TEXT NOT NULL REFERENCES users(id),
  channel_type       TEXT NOT NULL,
  messaging_group_id TEXT NOT NULL REFERENCES messaging_groups(id),
  resolved_at        TEXT NOT NULL,
  PRIMARY KEY (user_id, channel_type)
);

-- Sessions: one folder = one session = one container when running
CREATE TABLE sessions (
  id                 TEXT PRIMARY KEY,
  agent_group_id     TEXT NOT NULL REFERENCES agent_groups(id),
  messaging_group_id TEXT REFERENCES messaging_groups(id),
  thread_id          TEXT,
  agent_provider     TEXT,
  status             TEXT DEFAULT 'active',
  container_status   TEXT DEFAULT 'stopped',
  last_active        TEXT,
  created_at         TEXT NOT NULL
);
CREATE INDEX idx_sessions_agent_group ON sessions(agent_group_id);
CREATE INDEX idx_sessions_lookup ON sessions(messaging_group_id, thread_id);

-- Trusted-host integration metadata. Protected payloads are never stored in
-- this database; credential_ref is an opaque generated handle into a host-only
-- credential backend.
CREATE TABLE integration_profiles (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL UNIQUE,
  adapter_id         TEXT NOT NULL,
  adapter_version    INTEGER NOT NULL CHECK (adapter_version > 0),
  config_json        TEXT NOT NULL,
  credential_backend TEXT NOT NULL CHECK (
    credential_backend IN ('local-file', 'systemd')
  ),
  credential_ref     TEXT NOT NULL,
  security_tier      TEXT NOT NULL CHECK (security_tier = 'trusted-host'),
  enabled            INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  version            INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX idx_integration_profiles_adapter
  ON integration_profiles(adapter_id, adapter_version, enabled);

CREATE TABLE integration_profile_grants (
  profile_id       TEXT NOT NULL REFERENCES integration_profiles(id)
                   ON DELETE CASCADE,
  agent_group_id   TEXT NOT NULL REFERENCES agent_groups(id)
                   ON DELETE CASCADE,
  operation        TEXT NOT NULL,
  granted_at       TEXT NOT NULL,
  PRIMARY KEY (profile_id, agent_group_id, operation)
);
CREATE INDEX idx_integration_profile_grants_group
  ON integration_profile_grants(agent_group_id, operation, profile_id);

-- Metadata-only integration audit. Arguments, results, credential references,
-- upstream bodies, and protected selectors do not belong in this table.
CREATE TABLE integration_invocations (
  id                 TEXT PRIMARY KEY,
  profile_id         TEXT REFERENCES integration_profiles(id)
                     ON DELETE SET NULL,
  profile_name       TEXT NOT NULL,
  adapter_id         TEXT NOT NULL,
  adapter_version    INTEGER NOT NULL,
  operation          TEXT NOT NULL,
  caller_type        TEXT NOT NULL CHECK (caller_type IN ('host', 'agent')),
  agent_group_id     TEXT REFERENCES agent_groups(id) ON DELETE SET NULL,
  session_id         TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  status             TEXT NOT NULL CHECK (
    status IN ('running', 'succeeded', 'failed', 'interrupted')
  ),
  result_class       TEXT,
  duration_ms        INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  started_at         TEXT NOT NULL,
  finished_at        TEXT
);
CREATE INDEX idx_integration_invocations_profile_started
  ON integration_invocations(profile_id, started_at);
CREATE INDEX idx_integration_invocations_status_started
  ON integration_invocations(status, started_at);

-- Shared-resource ownership is independent of private-memory writer state.
-- Grants remain in container_configs.shared_resources. Pilot/uncontrolled
-- resources and every non-owner grant are mounted read-only.
CREATE TABLE shared_resource_control (
  resource_name TEXT PRIMARY KEY,
  owner_agent_group_id TEXT REFERENCES agent_groups(id) ON DELETE RESTRICT,
  reconciliation_state TEXT NOT NULL DEFAULT 'pilot'
    CHECK (reconciliation_state IN ('pilot','reconciling','validated','reconciled')),
  classification_report_path TEXT,
  classification_report_sha256 TEXT,
  validation_report_json TEXT,
  approved_at TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

-- Group-scoped provider-neutral memory rollout, writer ownership, and
-- maintenance fencing. Existing and new groups default to disabled/none.
CREATE TABLE agent_group_memory_control (
  agent_group_id          TEXT PRIMARY KEY REFERENCES agent_groups(id) ON DELETE CASCADE,
  mode                    TEXT NOT NULL DEFAULT 'disabled'
                          CHECK (mode IN ('disabled','shadow','active')),
                          -- 'disabled' | 'shadow' | 'active'
  migration_state         TEXT NOT NULL DEFAULT 'none'
                          CHECK (migration_state IN ('none','staging','validated','migrated')),
                          -- 'none' | 'staging' | 'validated' | 'migrated'
  writer_session_id       TEXT REFERENCES sessions(id) ON DELETE RESTRICT,
  maintenance_fence_owner TEXT,
  maintenance_fence_token TEXT,
  maintenance_fenced_at   TEXT,
  version                 INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  last_transition_at      TEXT NOT NULL,
  updated_at              TEXT NOT NULL,
  CHECK (
    (mode = 'disabled' AND migration_state = 'none') OR
    (mode = 'shadow' AND migration_state IN ('staging','validated')) OR
    (mode = 'active' AND migration_state = 'migrated')
  ),
  CHECK (mode <> 'active' OR writer_session_id IS NOT NULL),
  CHECK (
    (maintenance_fence_owner IS NULL AND maintenance_fence_token IS NULL AND maintenance_fenced_at IS NULL) OR
    (maintenance_fence_owner IS NOT NULL AND maintenance_fence_token IS NOT NULL AND maintenance_fenced_at IS NOT NULL)
  )
);
CREATE TRIGGER agent_group_memory_control_create
AFTER INSERT ON agent_groups
BEGIN
  INSERT INTO agent_group_memory_control (
    agent_group_id, mode, migration_state, writer_session_id, version, last_transition_at, updated_at
  ) VALUES (NEW.id, 'disabled', 'none', NULL, 1, NEW.created_at, NEW.created_at);
END;

-- Pending interactive questions
CREATE TABLE pending_questions (
  question_id    TEXT PRIMARY KEY,
  session_id     TEXT NOT NULL REFERENCES sessions(id),
  message_out_id TEXT NOT NULL,
  platform_id    TEXT,
  channel_type   TEXT,
  thread_id      TEXT,
  title          TEXT NOT NULL,
  options_json   TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

-- Durable non-blocking choice prompts. Callback payloads contain only the
-- short callback_token and an opaque option id; values remain host-side.
CREATE TABLE choice_interactions (
  callback_token       TEXT PRIMARY KEY,
  interaction_id       TEXT NOT NULL,
  agent_group_id       TEXT NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
  session_id           TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  messaging_group_id   TEXT NOT NULL REFERENCES messaging_groups(id) ON DELETE CASCADE,
  user_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_out_id       TEXT NOT NULL UNIQUE,
  platform_message_id  TEXT,
  channel_type         TEXT NOT NULL,
  platform_id          TEXT NOT NULL,
  thread_id            TEXT,
  title                TEXT NOT NULL,
  question             TEXT NOT NULL,
  options_json         TEXT NOT NULL,
  metadata_json        TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'answered', 'expired')),
  expires_at           TEXT NOT NULL,
  created_at           TEXT NOT NULL,
  answered_at          TEXT,
  answered_option_id   TEXT,
  resolved_at          TEXT,
  event_enqueued_at    TEXT,
  CHECK (
    (status = 'pending' AND answered_at IS NULL AND answered_option_id IS NULL AND resolved_at IS NULL) OR
    (status = 'answered' AND answered_at IS NOT NULL AND answered_option_id IS NOT NULL AND resolved_at IS NOT NULL) OR
    (status = 'expired' AND answered_at IS NULL AND answered_option_id IS NULL AND resolved_at IS NOT NULL)
  )
);
CREATE INDEX idx_choice_interactions_unenqueued
  ON choice_interactions(status, event_enqueued_at)
  WHERE status = 'answered' AND event_enqueued_at IS NULL;
CREATE INDEX idx_choice_interactions_expiry
  ON choice_interactions(status, expires_at);

-- Host-owned screen-market guided wizard state
CREATE TABLE screen_market_wizards (
  id                 TEXT PRIMARY KEY,
  status             TEXT NOT NULL,
  step               TEXT NOT NULL,
  agent_group_id     TEXT NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
  session_id         TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  messaging_group_id TEXT REFERENCES messaging_groups(id) ON DELETE SET NULL,
  channel_type       TEXT NOT NULL,
  platform_id        TEXT NOT NULL,
  thread_id          TEXT,
  requested_by       TEXT,
  answers_json       TEXT NOT NULL DEFAULT '{}',
  preview_json       TEXT,
  job_id             TEXT REFERENCES jobs(id) ON DELETE SET NULL,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  expires_at         TEXT NOT NULL
);
CREATE INDEX idx_screen_market_wizards_origin
  ON screen_market_wizards(channel_type, platform_id, thread_id, status);
CREATE INDEX idx_screen_market_wizards_expiry
  ON screen_market_wizards(status, expires_at);

CREATE TABLE screen_market_wizard_questions (
  question_id TEXT PRIMARY KEY,
  wizard_id   TEXT NOT NULL REFERENCES screen_market_wizards(id) ON DELETE CASCADE,
  step        TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX idx_screen_market_wizard_questions_wizard
  ON screen_market_wizard_questions(wizard_id, step);

-- Host-owned interactive questions. These render like ask_question cards,
-- but responses are consumed by host modules rather than routed to agents.
CREATE TABLE pending_host_questions (
  question_id  TEXT PRIMARY KEY,
  owner_type   TEXT NOT NULL,
  owner_id     TEXT NOT NULL,
  title        TEXT NOT NULL,
  options_json TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX idx_pending_host_questions_owner
  ON pending_host_questions(owner_type, owner_id);

-- Pending approvals for unknown senders and 24h decline stamps
-- (unknown_sender_policy='request_approval' or 'decline_notify').
-- In-flight dedup via UNIQUE(messaging_group_id, sender_identity): a second
-- message from the same unknown sender while a card is pending is silently
-- dropped instead of spamming the admin.
CREATE TABLE pending_sender_approvals (
  id                 TEXT PRIMARY KEY,
  messaging_group_id TEXT NOT NULL REFERENCES messaging_groups(id),
  agent_group_id     TEXT NOT NULL REFERENCES agent_groups(id),
  sender_identity    TEXT NOT NULL,    -- namespaced user id (channel_type:handle)
  sender_name        TEXT,
  original_message   TEXT NOT NULL,    -- JSON of the original InboundEvent
  approver_user_id   TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  UNIQUE(messaging_group_id, sender_identity)
);
-- Host-owned durable long jobs. Agents request jobs through NanoClaw tools;
-- the host owns lifecycle, progress, cancellation, and delivery truth.
CREATE TABLE jobs (
  id                 TEXT PRIMARY KEY,
  type               TEXT NOT NULL,
  status             TEXT NOT NULL,
  agent_group_id     TEXT NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
  session_id         TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  messaging_group_id TEXT REFERENCES messaging_groups(id) ON DELETE SET NULL,
  channel_type       TEXT,
  platform_id        TEXT,
  thread_id          TEXT,
  requested_by       TEXT,
  params_json        TEXT NOT NULL,
  result_json        TEXT,
  error              TEXT,
  progress_current   INTEGER,
  progress_total     INTEGER,
  started_at         TEXT,
  finished_at        TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX idx_jobs_status_updated ON jobs(status, updated_at);
CREATE INDEX idx_jobs_agent_group_created ON jobs(agent_group_id, created_at);

CREATE TABLE job_events (
  id         TEXT PRIMARY KEY,
  job_id     TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  seq        INTEGER NOT NULL,
  level      TEXT NOT NULL,
  event_type TEXT NOT NULL,
  message    TEXT,
  data_json  TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(job_id, seq)
);
CREATE INDEX idx_job_events_job_seq ON job_events(job_id, seq);

CREATE TABLE job_deliveries (
  job_id              TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  event_seq           INTEGER NOT NULL,
  message_out_id      TEXT,
  platform_message_id TEXT,
  delivered_at        TEXT NOT NULL,
  PRIMARY KEY (job_id, event_seq)
);
`;

/**
 * Session DB schemas — split into two files with one normal writer side each.
 * This eliminates normal SQLite write contention across the host-container
 * mount boundary. A stopped-container-only host control-write exception exists
 * for outbound.db.
 *
 *   inbound.db  — host writes, container reads (read-only mount or open read-only)
 *   outbound.db — container writes, host reads (read-only open)
 */

/** Host-owned: inbound messages + delivery tracking + destination map. */
export const INBOUND_SCHEMA = `
CREATE TABLE IF NOT EXISTS messages_in (
  id             TEXT PRIMARY KEY,
  seq            INTEGER UNIQUE,
  kind           TEXT NOT NULL,
  timestamp      TEXT NOT NULL,
  status         TEXT DEFAULT 'pending',
  process_after  TEXT,
  recurrence     TEXT,
  series_id      TEXT,
  tries          INTEGER DEFAULT 0,
  trigger        INTEGER NOT NULL DEFAULT 1,
                 -- 0 = accumulated context (don't wake), 1 = wake agent
  platform_id    TEXT,
  channel_type   TEXT,
  thread_id      TEXT,
  content        TEXT NOT NULL,
  -- For agent-to-agent inbound rows: the source session that emitted the
  -- triggering outbound. Used as a return path when the target replies —
  -- the reply routes back to this exact session, not to the source agent
  -- group's "newest" session. NULL on channel-side inbound and on a2a rows
  -- written before this column existed.
  source_session_id TEXT,
  -- Correlates a host-created orchestration run without changing the
  -- adapter-provided message id. NULL for non-orchestrated inbound rows.
  orchestration_run_id TEXT,
  on_wake        INTEGER NOT NULL DEFAULT 0
               -- 1 = only deliver on the container's first poll (fresh start).
               -- Dying containers (past first poll) skip these rows.
);
CREATE INDEX IF NOT EXISTS idx_messages_in_series ON messages_in(series_id);

-- Host tracks delivery outcomes for messages_out IDs.
-- Avoids writing to outbound.db (container-owned).
CREATE TABLE IF NOT EXISTS delivered (
  message_out_id      TEXT PRIMARY KEY,
  platform_message_id TEXT,
  status              TEXT NOT NULL DEFAULT 'delivered',
  delivered_at        TEXT NOT NULL
);

-- Destination map for this session's agent.
-- Host overwrites on every container wake AND on demand (rewires, new child
-- agents, etc.). Container queries this live on every lookup, so changes
-- take effect mid-session without requiring a container restart.
CREATE TABLE IF NOT EXISTS destinations (
  name            TEXT PRIMARY KEY,
  display_name    TEXT,
  type            TEXT NOT NULL,   -- 'channel' | 'agent'
  channel_type    TEXT,            -- for type='channel'
  platform_id     TEXT,            -- for type='channel'
  agent_group_id  TEXT             -- for type='agent'
);

-- Default reply routing for this session. Single-row table (id=1).
-- Host overwrites on every container wake from the session's messaging_group
-- and thread_id. Container reads it in send_message / ask_user_question to
-- default the channel/thread of outbound messages when the agent doesn't
-- specify an explicit destination.
CREATE TABLE IF NOT EXISTS session_routing (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  channel_type TEXT,
  platform_id  TEXT,
  thread_id    TEXT,
  -- 1 = this session is a task-series session (thread system:tasks:*).
  -- Stamped by the host so the container never has to sniff the magic
  -- thread prefix (which fails open when thread_id is absent/renamed).
  is_task      INTEGER NOT NULL DEFAULT 0
);
`;

/** Container-owned: outbound messages + processing acknowledgments. */
export const OUTBOUND_SCHEMA = `
CREATE TABLE IF NOT EXISTS messages_out (
  id             TEXT PRIMARY KEY,
  seq            INTEGER UNIQUE,
  in_reply_to    TEXT,
  timestamp      TEXT NOT NULL,
  deliver_after  TEXT,
  recurrence     TEXT,
  kind           TEXT NOT NULL,
  platform_id    TEXT,
  channel_type   TEXT,
  thread_id      TEXT,
  content        TEXT NOT NULL
);

-- Container tracks processing status here instead of updating messages_in.
-- Host reads this to know which messages have been processed.
-- On container startup, stale 'processing' entries are cleared (crash recovery).
CREATE TABLE IF NOT EXISTS processing_ack (
  message_id     TEXT PRIMARY KEY,
  status         TEXT NOT NULL,
  status_changed TEXT NOT NULL
);

-- Persistent key/value state owned by the container. Used (among other things)
-- to store the SDK session ID so the agent's conversation resumes across
-- container restarts. Cleared by /clear.
CREATE TABLE IF NOT EXISTS session_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Current tool-in-flight state. Single-row table (id=1). Container writes on
-- PreToolUse and clears on PostToolUse / PostToolUseFailure. Host reads in the
-- sweep to extend the stuck-tolerance window when Bash is running with a
-- declared timeout > 60s (long-running scripts shouldn't be flagged as stuck).
CREATE TABLE IF NOT EXISTS container_state (
  id                       INTEGER PRIMARY KEY CHECK (id = 1),
  current_tool             TEXT,
  tool_declared_timeout_ms INTEGER,
  tool_started_at          TEXT,
  updated_at               TEXT NOT NULL
);
`;
