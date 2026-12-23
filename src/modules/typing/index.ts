/**
 * Typing indicator refresh — default module.
 *
 * Most platforms expire a typing indicator after 5–10s, so a one-shot
 * call on message arrival goes stale long before the agent finishes
 * thinking. This module keeps it alive by re-firing `setTyping` on a
 * short interval — but only while the agent is actually WORKING, gated
 * on the heartbeat file's mtime after an initial grace period.
 *
 * If the wait becomes visible, the module sends one low-noise status
 * message through the delivery adapter. After delivering a user-facing
 * message, the refresh is paused for POST_DELIVERY_PAUSE_MS so the
 * client-side indicator can visually clear.
 *
 * Default module status:
 *   - Lives in src/modules/ for signaling (not really core), but ships
 *     on main and is imported directly by core. No registry, no hook.
 *   - Removing requires editing src/router.ts, src/delivery.ts, and
 *     src/container-runner.ts to drop the calls.
 */
import fs from 'fs';

import { heartbeatPath } from '../../session-manager.js';

const TYPING_REFRESH_MS = 4000;
/**
 * Grace window from startTypingRefresh: fire typing unconditionally
 * for this long regardless of heartbeat state. Covers container
 * spawn/wake latency before first heartbeat and lets long-wait UX
 * land once before giving up on a session that never started.
 */
const TYPING_GRACE_MS = 30000;
/**
 * Send a visible, non-spammy status if the user has been waiting long
 * enough and the agent is still plausibly working.
 */
const LONG_WAIT_NOTICE_MS = 25000;
const STILL_WORKING_NOTICE_MS = 180000;
const LONG_WAIT_STATUS_TEXT = 'Working on it...';
const STILL_WORKING_STATUS_TEXT = 'Still working...';
/**
 * After the grace window, a heartbeat must be mtimed within this
 * many ms of now to count as "agent is working." Heartbeats land
 * every few hundred ms during active work, so 6s is well above
 * the working floor and small enough to stop typing quickly when
 * the agent goes idle.
 */
const HEARTBEAT_FRESH_MS = 6000;
/**
 * After we deliver a user-facing message, pause typing for this
 * long so the client-side indicator has time to visually clear.
 * Tuned for the longest common expiry (Discord ~10s). The interval
 * stays running; ticks inside the pause just skip the setTyping call.
 */
const POST_DELIVERY_PAUSE_MS = 10000;

interface TypingAdapter {
  setTyping?(channelType: string, platformId: string, threadId: string | null): Promise<void>;
  sendStatus?(channelType: string, platformId: string, threadId: string | null, text: string): Promise<void>;
}

interface TypingTarget {
  agentGroupId: string;
  channelType: string;
  platformId: string;
  threadId: string | null;
  interval: NodeJS.Timeout;
  startedAt: number;
  pausedUntil: number; // epoch ms; 0 = not paused
  longWaitNoticeSent: boolean;
  stillWorkingNoticeSent: boolean;
}

let adapter: TypingAdapter | null = null;
const typingRefreshers = new Map<string, TypingTarget>();

/**
 * Bind the typing module to the channel delivery adapter so it can
 * call `setTyping`. Called once by `src/delivery.ts` inside
 * `setDeliveryAdapter`. Passing a fresh adapter replaces the prior
 * binding and leaves active refreshers in place (they'll use the
 * new adapter on their next tick).
 */
export function setTypingAdapter(a: TypingAdapter): void {
  adapter = a;
}

async function triggerTyping(channelType: string, platformId: string, threadId: string | null): Promise<void> {
  try {
    await adapter?.setTyping?.(channelType, platformId, threadId);
    // eslint-disable-next-line no-catch-all/no-catch-all -- typing is best-effort UX and must not affect routing
  } catch {
    // Typing is best-effort — don't let it fail delivery or routing.
  }
}

async function sendStatus(
  channelType: string,
  platformId: string,
  threadId: string | null,
  text: string,
): Promise<void> {
  try {
    await adapter?.sendStatus?.(channelType, platformId, threadId, text);
    // eslint-disable-next-line no-catch-all/no-catch-all -- waiting status is best-effort UX and must not affect routing
  } catch {
    // Waiting status is UX-only; never fail routing or delivery.
  }
}

function isHeartbeatFresh(agentGroupId: string, sessionId: string): boolean {
  const hbPath = heartbeatPath(agentGroupId, sessionId);
  try {
    const stat = fs.statSync(hbPath);
    return Date.now() - stat.mtimeMs < HEARTBEAT_FRESH_MS;
    // eslint-disable-next-line no-catch-all/no-catch-all -- unavailable heartbeat is represented as inactive typing state
  } catch {
    return false;
  }
}

function isStillWorking(entry: TypingTarget, sessionId: string): boolean {
  return Date.now() - entry.startedAt < TYPING_GRACE_MS || isHeartbeatFresh(entry.agentGroupId, sessionId);
}

function maybeSendWaitingStatus(entry: TypingTarget): void {
  const elapsed = Date.now() - entry.startedAt;
  if (!entry.longWaitNoticeSent && elapsed >= LONG_WAIT_NOTICE_MS) {
    entry.longWaitNoticeSent = true;
    sendStatus(entry.channelType, entry.platformId, entry.threadId, LONG_WAIT_STATUS_TEXT).catch(() => {});
    return;
  }

  if (!entry.stillWorkingNoticeSent && elapsed >= STILL_WORKING_NOTICE_MS) {
    entry.stillWorkingNoticeSent = true;
    sendStatus(entry.channelType, entry.platformId, entry.threadId, STILL_WORKING_STATUS_TEXT).catch(() => {});
  }
}

export function startTypingRefresh(
  sessionId: string,
  agentGroupId: string,
  channelType: string,
  platformId: string,
  threadId: string | null,
): void {
  const existing = typingRefreshers.get(sessionId);
  if (existing) {
    // Already refreshing. Fire an immediate tick for the new inbound
    // event and reset the grace window — the new message restarts
    // the container-wake latency budget. Also clear any lingering
    // post-delivery pause: a new inbound means the user expects
    // typing to show immediately.
    triggerTyping(channelType, platformId, threadId).catch(() => {});
    existing.startedAt = Date.now();
    existing.pausedUntil = 0;
    existing.channelType = channelType;
    existing.platformId = platformId;
    existing.threadId = threadId;
    existing.agentGroupId = agentGroupId;
    existing.longWaitNoticeSent = false;
    existing.stillWorkingNoticeSent = false;
    return;
  }

  // Immediate tick + periodic refresh.
  triggerTyping(channelType, platformId, threadId).catch(() => {});
  const startedAt = Date.now();
  const interval = setInterval(() => {
    const entry = typingRefreshers.get(sessionId);
    if (!entry) return; // stopped externally since this tick was scheduled

    // Inside a post-delivery pause: skip setTyping but keep the
    // interval running so we resume automatically once the pause
    // expires.
    if (entry.pausedUntil > Date.now()) return;

    if (isStillWorking(entry, sessionId)) {
      triggerTyping(entry.channelType, entry.platformId, entry.threadId).catch(() => {});
      maybeSendWaitingStatus(entry);
      return;
    }

    // Out of grace AND heartbeat stale — agent is idle, stop refreshing.
    clearInterval(entry.interval);
    typingRefreshers.delete(sessionId);
  }, TYPING_REFRESH_MS);
  // unref so a stale refresher can't hold the event loop alive.
  interval.unref();
  typingRefreshers.set(sessionId, {
    agentGroupId,
    channelType,
    platformId,
    threadId,
    interval,
    startedAt,
    pausedUntil: 0,
    longWaitNoticeSent: false,
    stillWorkingNoticeSent: false,
  });
}

/**
 * Pause the typing refresh for POST_DELIVERY_PAUSE_MS. Called after
 * a user-facing message is delivered so the client-side indicator
 * has a chance to visually clear before the agent's next SDK event
 * pushes it back on. No-op if no refresh is active for this session.
 */
export function pauseTypingRefreshAfterDelivery(sessionId: string): void {
  const entry = typingRefreshers.get(sessionId);
  if (!entry) return;
  entry.pausedUntil = Date.now() + POST_DELIVERY_PAUSE_MS;
  entry.longWaitNoticeSent = true;
  entry.stillWorkingNoticeSent = true;
}

export function stopTypingRefresh(sessionId: string): void {
  const entry = typingRefreshers.get(sessionId);
  if (!entry) return;
  clearInterval(entry.interval);
  typingRefreshers.delete(sessionId);
}

export function resetTypingForTests(): void {
  for (const entry of typingRefreshers.values()) {
    clearInterval(entry.interval);
  }
  typingRefreshers.clear();
  adapter = null;
}
