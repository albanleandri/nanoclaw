/**
 * Default reply routing for this session — written by the host on every
 * container wake (see src/session-manager.ts `writeSessionRouting`).
 *
 * MCP tools use this as a fallback when there is no active inbound request.
 * The router strips or preserves thread_id based on the adapter's thread
 * support.
 */
import { getCurrentInReplyTo } from '../current-batch.js';
import { getInboundDb } from './connection.js';
import { getMessageIn } from './messages-in.js';

export interface SessionRouting {
  channel_type: string | null;
  platform_id: string | null;
  thread_id: string | null;
  /** 1 = host stamped this session as a task-series session. */
  is_task: 0 | 1;
}

export function getSessionRouting(): SessionRouting {
  const db = getInboundDb();
  try {
    const row = db
      .prepare('SELECT channel_type, platform_id, thread_id, is_task FROM session_routing WHERE id = 1')
      .get() as SessionRouting | undefined;
    if (row) return row;
  } catch {
    // is_task column may not exist yet (host predates the stamp) — retry
    // without it and derive task-ness from the thread prefix.
    try {
      const row = db.prepare('SELECT channel_type, platform_id, thread_id FROM session_routing WHERE id = 1').get() as
        Omit<SessionRouting, 'is_task'> | undefined;
      if (row) return { ...row, is_task: row.thread_id?.startsWith('system:tasks') ? 1 : 0 };
    } catch {
      // Table may not exist on an older session DB — fall through to defaults
    }
  }
  return { channel_type: null, platform_id: null, thread_id: null, is_task: 0 };
}

/** Prefer the active request in warm sessions that serve several conversations. */
export function getReplyRouting(): SessionRouting {
  const session = getSessionRouting();
  if (session.is_task === 1 || session.thread_id?.startsWith('system:tasks')) return session;
  const id = getCurrentInReplyTo();
  const request = id ? getMessageIn(id) : undefined;
  if (!request?.channel_type || !request.platform_id) return session;
  return {
    channel_type: request.channel_type,
    platform_id: request.platform_id,
    thread_id: request.thread_id,
    is_task: session.is_task,
  };
}
