import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

/** Durable, one-shot choices emitted by the non-blocking choice prompt tool. */
export const migration036: Migration = {
  version: 36,
  name: 'durable-choice-interactions',
  up(db: Database.Database) {
    db.exec(`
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
    `);
  },
};
