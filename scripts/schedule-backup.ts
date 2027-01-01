/**
 * Export live schedule definitions alongside a central backup. Restore only
 * missing definitions and leave them paused for review before any fire.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { ensureSchema, openInboundDb } from '../src/db/session-db.js';
import { insertTaskRow } from '../src/modules/scheduling/db.js';
import { requireStoppedHost } from './backup-state.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const dataDir = path.join(projectRoot, 'data');
const safeSegment = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

interface SessionRef {
  id: string;
  agentGroupId: string;
}

interface Schedule {
  id: string;
  seriesId: string;
  timestamp: string;
  status: 'pending' | 'paused';
  content: string;
  processAfter: string | null;
  recurrence: string | null;
  platformId: string | null;
  channelType: string | null;
  threadId: string | null;
}

interface ScheduleBackup {
  version: 1;
  sessions: Array<SessionRef & { schedules: Schedule[] }>;
}

function activeSessions(centralPath: string): SessionRef[] {
  const db = new Database(centralPath, { readonly: true, fileMustExist: true });
  try {
    return db
      .prepare("SELECT id, agent_group_id AS agentGroupId FROM sessions WHERE status = 'active' ORDER BY id")
      .all() as SessionRef[];
  } finally {
    db.close();
  }
}

function sessionPath(session: SessionRef): string {
  if (!safeSegment.test(session.id) || !safeSegment.test(session.agentGroupId)) {
    throw new Error('Invalid session or agent group ID in the schedule backup.');
  }
  return path.join(dataDir, 'v2-sessions', session.agentGroupId, session.id);
}

function exportSchedules(centralPath: string, output: string): void {
  const backup: ScheduleBackup = { version: 1, sessions: [] };
  let missing = 0;
  let count = 0;
  for (const session of activeSessions(centralPath)) {
    const inbound = path.join(sessionPath(session), 'inbound.db');
    if (!fs.statSync(inbound, { throwIfNoEntry: false })) {
      missing++;
      continue;
    }
    const db = new Database(inbound, { readonly: true, fileMustExist: true, timeout: 5000 });
    try {
      const rows = db
        .prepare(
          `SELECT id, COALESCE(series_id, id) AS seriesId, timestamp, status, content,
                  process_after AS processAfter, recurrence, platform_id AS platformId,
                  channel_type AS channelType, thread_id AS threadId
           FROM (
             SELECT *, ROW_NUMBER() OVER (PARTITION BY COALESCE(series_id, id) ORDER BY seq DESC, id) AS newest
             FROM messages_in WHERE kind = 'task' AND status IN ('pending', 'paused')
           ) WHERE newest = 1 ORDER BY seriesId`,
        )
        .all() as Schedule[];
      if (rows.length === 0) continue;
      backup.sessions.push({ ...session, schedules: rows });
      count += rows.length;
    } finally {
      db.close();
    }
  }
  fs.writeFileSync(output, JSON.stringify(backup), { mode: 0o600, flag: 'wx' });
  console.log(`[schedules] Saved ${count} definitions. Active sessions with no inbound DB: ${missing}.`);
}

function validateSchedule(row: Schedule): void {
  const strings = ['id', 'seriesId', 'timestamp', 'content'] as const;
  const nullable = ['processAfter', 'recurrence', 'platformId', 'channelType', 'threadId'] as const;
  if (
    !row ||
    strings.some((key) => typeof row[key] !== 'string' || row[key].length === 0) ||
    nullable.some((key) => row[key] !== null && typeof row[key] !== 'string') ||
    (row.status !== 'pending' && row.status !== 'paused')
  ) {
    throw new Error('Invalid schedule definition in the backup.');
  }
  const content: unknown = JSON.parse(row.content);
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw new Error('Schedule backup content must be a JSON object.');
  }
}

async function restoreSchedules(input: string): Promise<void> {
  await requireStoppedHost(projectRoot);
  const backup: ScheduleBackup = JSON.parse(fs.readFileSync(input, 'utf8'));
  if (backup?.version !== 1 || !Array.isArray(backup.sessions)) throw new Error('Unsupported schedule backup.');
  const sessions = new Map(activeSessions(path.join(dataDir, 'v2.db')).map((session) => [session.id, session]));
  for (const session of backup.sessions) {
    if (
      !session ||
      typeof session.id !== 'string' ||
      typeof session.agentGroupId !== 'string' ||
      sessions.get(session.id)?.agentGroupId !== session.agentGroupId ||
      !Array.isArray(session.schedules)
    ) {
      throw new Error('Schedule session is unavailable. Restore the matching central database first.');
    }
    sessionPath(session);
    session.schedules.forEach(validateSchedule);
  }

  await requireStoppedHost(projectRoot);
  process.umask(0o077);
  let restored = 0;
  let skipped = 0;
  for (const session of backup.sessions) {
    if (session.schedules.length === 0) continue;
    const directory = sessionPath(session);
    fs.mkdirSync(directory, { recursive: true });
    const inbound = path.join(directory, 'inbound.db');
    const outbound = path.join(directory, 'outbound.db');
    if (!fs.existsSync(inbound)) ensureSchema(inbound, 'inbound');
    if (!fs.existsSync(outbound)) ensureSchema(outbound, 'outbound');

    const db = openInboundDb(inbound);
    try {
      const existing = db.prepare(
        "SELECT 1 FROM messages_in WHERE id = ? OR (kind = 'task' AND COALESCE(series_id, id) = ?) LIMIT 1",
      );
      const restoreMetadata = db.prepare(
        'UPDATE messages_in SET timestamp = ?, platform_id = ?, channel_type = ?, thread_id = ? WHERE id = ?',
      );
      db.transaction(() => {
        for (const row of session.schedules) {
          if (existing.get(row.id, row.seriesId)) {
            skipped++;
            continue;
          }
          insertTaskRow(db, {
            id: row.id,
            seriesId: row.seriesId,
            processAfter: row.processAfter,
            recurrence: row.recurrence,
            content: row.content,
            status: 'paused',
          });
          restoreMetadata.run(row.timestamp, row.platformId, row.channelType, row.threadId, row.id);
          restored++;
        }
      })();
    } finally {
      db.close();
    }
  }
  console.log(`[schedules] Restored ${restored} paused schedules. Skipped ${skipped} existing IDs or series.`);
}

const [mode, firstPath, secondPath] = process.argv.slice(2);
try {
  if (mode === 'export' && firstPath && secondPath) exportSchedules(firstPath, secondPath);
  else if (mode === 'restore' && firstPath && !secondPath) await restoreSchedules(firstPath);
  else throw new Error('Usage: schedule-backup.ts export <central-snapshot> <output> | restore <schedule-backup>');
} catch (error) {
  console.error(`[schedules] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
