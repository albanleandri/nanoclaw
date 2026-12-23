/**
 * Outbound message delivery.
 * Polls session outbound DBs for undelivered messages, delivers through channel adapters.
 *
 * Two-DB architecture:
 *   - Reads messages_out from outbound.db (container-owned, opened read-only)
 *   - Tracks delivery in inbound.db's `delivered` table (host-owned)
 *   - Never writes to outbound.db — preserves single-writer-per-file invariant
 */
import type Database from 'better-sqlite3';

import {
  getRunningSessions,
  getActiveSessions,
  createPendingQuestion,
  isTaskThread,
  TASKS_SYSTEM_THREAD_ID,
} from './db/sessions.js';
import {
  createChoiceInteraction,
  getChoiceInteraction,
  getChoiceInteractionByPublicId,
  updateChoicePlatformMessageId,
} from './db/choice-interactions.js';
import { getAgentGroup } from './db/agent-groups.js';
import { getDb, hasTable } from './db/connection.js';
import {
  getDueOutboundMessages,
  getDeliveredIds,
  markDelivered,
  markDeliveryFailed,
  migrateDeliveredTable,
} from './db/session-db.js';
import { log } from './log.js';
import { normalizeOptions } from './channels/ask-question.js';
import { clearOutbox, openInboundDb, openOutboundDb, readOutboxFiles } from './session-manager.js';
import { pauseTypingRefreshAfterDelivery, setTypingAdapter } from './modules/typing/index.js';
import { appendRunLog } from './modules/scheduling/run-log.js';
import { hasPoolBots, deliverViaPool } from './channels/telegram-pool.js';
import type { OutboundFile } from './channels/adapter.js';
import type { Session } from './types.js';
import { tryIndexSessionMessage } from './session-search/indexer.js';
import {
  authorizeCorrelatedHostAction,
  authorizeSessionHostAction,
  directDeliveryDecision,
  recordDirectDelivery,
} from './orchestration/run-store.js';
import { authorizeChannelDestination } from './channel-destination-auth.js';
import { namespacedUserId } from './platform-id.js';
import type { ChoiceInteractionOption } from './types.js';
import { getMessagingGroupByPlatform } from './db/messaging-groups.js';

const ACTIVE_POLL_MS = 1000;
const SWEEP_POLL_MS = 60_000;

function recordOrchestrationDelivery(input: Parameters<typeof recordDirectDelivery>[0]): void {
  try {
    recordDirectDelivery(input);
    // Orchestration telemetry must not turn an already-attempted channel
    // delivery into a retry and risk duplicating the external side effect.
    // eslint-disable-next-line no-catch-all/no-catch-all
  } catch (err) {
    log.warn('Failed to record orchestration delivery outcome', {
      sessionId: input.sourceSessionId,
      outboundMessageId: input.outboundMessageId,
      err,
    });
  }
}
const MAX_DELIVERY_ATTEMPTS = 3;

/** Track delivery attempt counts. Resets on process restart (gives failed messages a fresh chance). */
const deliveryAttempts = new Map<string, number>();

/**
 * Sessions whose outbound queue is currently being drained.
 *
 * The active poll (1s, running sessions) and the sweep poll (60s, all
 * active sessions) both call deliverSessionMessages, and a running session
 * is in *both* result sets. Without this guard, the two timer chains can
 * race on the same outbound row: both read it as undelivered, both call
 * the channel adapter, both markDelivered (idempotent in the DB via
 * INSERT OR IGNORE — but the user has already seen the message twice).
 *
 * Skipping (vs. queueing) is correct: any message left over when the
 * second caller skips will be picked up on the next poll tick (~1s).
 */
const inflightDeliveries = new Set<string>();

export interface ChannelDeliveryAdapter {
  deliver(
    channelType: string,
    platformId: string,
    threadId: string | null,
    kind: string,
    content: string,
    files?: OutboundFile[],
  ): Promise<string | undefined>;
  setTyping?(channelType: string, platformId: string, threadId: string | null): Promise<void>;
  sendStatus?(channelType: string, platformId: string, threadId: string | null, text: string): Promise<void>;
}

let deliveryAdapter: ChannelDeliveryAdapter | null = null;
let activePolling = false;
let sweepPolling = false;

/**
 * Callbacks fired when the delivery adapter is first set (and again if it's
 * replaced). Lets modules that need the adapter at boot (e.g. approvals →
 * OneCLI handler) hook in without core calling into the module directly.
 *
 * Not a general-purpose registry — narrow lifecycle hook only.
 */
type AdapterReadyCallback = (adapter: ChannelDeliveryAdapter) => void | Promise<void>;
const adapterReadyCallbacks: AdapterReadyCallback[] = [];

/** Current delivery adapter or null if not yet set. Modules use this in live
 *  message-flow handlers where the adapter is guaranteed to be set. For
 *  boot-time setup (before the adapter is ready), use onDeliveryAdapterReady. */
export function getDeliveryAdapter(): ChannelDeliveryAdapter | null {
  return deliveryAdapter;
}

export function onDeliveryAdapterReady(cb: AdapterReadyCallback): void {
  adapterReadyCallbacks.push(cb);
  if (deliveryAdapter) {
    // Already set — fire immediately so late registrations still run.
    void Promise.resolve()
      .then(() => cb(deliveryAdapter as ChannelDeliveryAdapter))
      .catch((err) => log.error('onDeliveryAdapterReady callback threw', { err }));
  }
}

export function setDeliveryAdapter(adapter: ChannelDeliveryAdapter): void {
  deliveryAdapter = adapter;
  // Forward to the typing module so it can fire setTyping on its own
  // interval. Direct call, not a registry — typing is a default module.
  setTypingAdapter(adapter);
  for (const cb of adapterReadyCallbacks) {
    void Promise.resolve()
      .then(() => cb(adapter))
      .catch((err) => log.error('onDeliveryAdapterReady callback threw', { err }));
  }
}

/** Start the active container poll loop (~1s). */
export function startActiveDeliveryPoll(): void {
  if (activePolling) return;
  activePolling = true;
  pollActive();
}

/** Start the sweep poll loop (~60s). */
export function startSweepDeliveryPoll(): void {
  if (sweepPolling) return;
  sweepPolling = true;
  pollSweep();
}

async function pollActive(): Promise<void> {
  if (!activePolling) return;

  try {
    await deliverToSessions(getRunningSessions());
    // eslint-disable-next-line no-catch-all/no-catch-all -- poll loop logs and re-arms after any tick-level failure
  } catch (err) {
    log.error('Active delivery poll error', { err });
  }

  setTimeout(pollActive, ACTIVE_POLL_MS);
}

async function pollSweep(): Promise<void> {
  if (!sweepPolling) return;

  try {
    await deliverToSessions(getActiveSessions());
    // eslint-disable-next-line no-catch-all/no-catch-all -- sweep poll logs and retries on the next tick
  } catch (err) {
    log.error('Sweep delivery poll error', { err });
  }

  setTimeout(pollSweep, SWEEP_POLL_MS);
}

/**
 * Drain each session in turn. A session whose drain throws (e.g. a corrupt
 * or locked session DB) is logged and skipped, so it cannot starve every
 * session after it in the same tick (upstream f4598c01, isolation only —
 * delivery stays serial here because session DBs are local SQLite).
 */
export async function deliverToSessions(sessions: readonly Session[]): Promise<void> {
  for (const session of sessions) {
    try {
      await deliverSessionMessages(session);
      // Isolation boundary: any failure is scoped to this session's tick and
      // retried on the next one; rethrowing would starve the sessions after it.
      // eslint-disable-next-line no-catch-all/no-catch-all
    } catch (err) {
      log.error('Session delivery failed; continuing with remaining sessions', { sessionId: session.id, err });
    }
  }
}

export async function deliverSessionMessages(session: Session): Promise<void> {
  // Reject re-entry from a concurrent poll on the same session — see the
  // comment on inflightDeliveries above.
  if (inflightDeliveries.has(session.id)) return;
  inflightDeliveries.add(session.id);

  try {
    await drainSession(session);
  } finally {
    inflightDeliveries.delete(session.id);
  }
}

async function drainSession(session: Session): Promise<void> {
  const agentGroup = getAgentGroup(session.agent_group_id);
  if (!agentGroup) return;

  let outDb: Database.Database;
  let inDb: Database.Database;
  try {
    outDb = openOutboundDb(agentGroup.id, session.id);
    inDb = openInboundDb(agentGroup.id, session.id);
    // eslint-disable-next-line no-catch-all/no-catch-all -- a session may not have materialized its DBs yet; later polls retry
  } catch {
    return; // DBs might not exist yet
  }

  try {
    // Read all due messages from outbound.db (read-only)
    const allDue = getDueOutboundMessages(outDb);
    if (allDue.length === 0) return;

    // Filter out already-delivered messages using inbound.db's delivered table
    const delivered = getDeliveredIds(inDb);
    const undelivered = allDue.filter((m) => !delivered.has(m.id));
    if (undelivered.length === 0) return;

    // Ensure platform_message_id column exists (migration for existing sessions)
    migrateDeliveredTable(inDb);

    for (const msg of undelivered) {
      if (msg.in_reply_to && msg.kind !== 'system' && msg.kind !== 'task_log' && msg.channel_type !== 'agent') {
        const decision = directDeliveryDecision(session.id, msg.in_reply_to);
        if (decision.state === 'wait') continue;
        if (decision.state === 'suppress') {
          markDeliveryFailed(inDb, msg.id);
          log.info('Suppressed outbound delivery for cancelled orchestration run', {
            messageId: msg.id,
            runId: decision.runId,
          });
          continue;
        }
      }
      try {
        const platformMsgId = await deliverMessage(msg, session, inDb);
        markDelivered(inDb, msg.id, platformMsgId ?? null);
        if (msg.in_reply_to && msg.kind !== 'system' && msg.kind !== 'task_log' && msg.channel_type !== 'agent') {
          recordOrchestrationDelivery({
            sourceSessionId: session.id,
            inputMessageId: msg.in_reply_to,
            outboundMessageId: msg.id,
            status: 'succeeded',
          });
        }
        tryIndexSessionMessage({
          agentGroupId: session.agent_group_id,
          sessionId: session.id,
          sourceKind: 'outbound',
          messageId: msg.id,
          timestamp: msg.timestamp,
          kind: msg.kind,
          channelType: msg.channel_type,
          content: msg.content,
        });
        deliveryAttempts.delete(msg.id);

        // Pause the typing indicator after a real user-facing message
        // lands on the user's screen, so the client has time to visually
        // clear the indicator before the next heartbeat tick brings it
        // back. Skip the pause for internal traffic (system actions,
        // agent-to-agent routing, task run-log appends) — the user doesn't
        // see those and shouldn't get a gap in their typing indicator for
        // them. A task session has no chat attached in the first place.
        if (msg.kind !== 'system' && msg.kind !== 'task_log' && msg.channel_type !== 'agent') {
          pauseTypingRefreshAfterDelivery(session.id);
        }
        // eslint-disable-next-line no-catch-all/no-catch-all -- per-message retry/drop accounting is the delivery failure contract
      } catch (err) {
        const attempts = (deliveryAttempts.get(msg.id) ?? 0) + 1;
        deliveryAttempts.set(msg.id, attempts);
        if (attempts >= MAX_DELIVERY_ATTEMPTS) {
          log.error('Message delivery failed permanently, giving up', {
            messageId: msg.id,
            sessionId: session.id,
            attempts,
            err,
          });
          markDeliveryFailed(inDb, msg.id);
          if (msg.in_reply_to && msg.kind !== 'system' && msg.kind !== 'task_log' && msg.channel_type !== 'agent') {
            recordOrchestrationDelivery({
              sourceSessionId: session.id,
              inputMessageId: msg.in_reply_to,
              outboundMessageId: msg.id,
              status: 'failed',
            });
          }
          deliveryAttempts.delete(msg.id);
        } else {
          log.warn('Message delivery failed, will retry', {
            messageId: msg.id,
            sessionId: session.id,
            attempt: attempts,
            maxAttempts: MAX_DELIVERY_ATTEMPTS,
            err,
          });
        }
      }
    }
  } finally {
    outDb.close();
    inDb.close();
  }
}

export async function deliverMessage(
  msg: {
    id: string;
    timestamp: string;
    kind: string;
    platform_id: string | null;
    channel_type: string | null;
    thread_id: string | null;
    content: string;
    in_reply_to: string | null;
  },
  session: Session,
  inDb: Database.Database,
): Promise<string | undefined> {
  if (!deliveryAdapter) {
    throw new Error('no delivery adapter configured for message ' + msg.id);
  }

  const content = JSON.parse(msg.content);

  // System actions — handle internally (cli_request, schedule_task, etc.)
  if (msg.kind === 'system') {
    await handleSystemAction(content, session, inDb, {
      inReplyTo: msg.in_reply_to,
      outboundMessageId: msg.id,
    });
    return;
  }

  // Task-fire run log: the runner mirrors a fire's final text here (one-door
  // delivery — final text never reaches a channel; the send_message tool is
  // the only delivery path from a task session). Append to the series log,
  // never deliver. The caller marks it delivered so it isn't retried.
  if (msg.kind === 'task_log') {
    if (session.messaging_group_id === null && isTaskThread(session.thread_id) && session.thread_id) {
      const series = session.thread_id.slice(`${TASKS_SYSTEM_THREAD_ID}:`.length);
      try {
        appendRunLog(session.agent_group_id, series, typeof content.text === 'string' ? content.text : '');
        // eslint-disable-next-line no-catch-all/no-catch-all -- auxiliary run-log projection must not duplicate an already-delivered message
      } catch (err) {
        log.warn('Failed to append task run log', { id: msg.id, sessionId: session.id, err });
      }
    } else {
      log.warn('task_log row outside a task session — ignoring', { id: msg.id, sessionId: session.id });
    }
    return;
  }

  // Agent-to-agent — route to target session via the agent-to-agent module.
  // Guarded by the channel_type check. If the module isn't installed the
  // `agent_destinations` table won't exist and `routeAgentMessage`'s permission
  // check will throw, which falls into the normal retry → mark-failed path.
  if (msg.channel_type === 'agent') {
    if (!hasTable(getDb(), 'agent_destinations')) {
      throw new Error(`agent-to-agent module not installed — cannot route message ${msg.id}`);
    }
    const { routeAgentMessage } = await import('./modules/agent-to-agent/agent-route.js');
    await routeAgentMessage(msg, session);
    return;
  }

  if (!msg.channel_type || !msg.platform_id) {
    throw new Error(`Message ${msg.id} is missing channel delivery routing`);
  }

  // Permission check: the source agent must be allowed to deliver to this
  // channel destination. Two ways it passes:
  //
  //   1. The target is the session's own origin chat (session.messaging_group_id
  //      matches). An agent can always reply to the chat it was spawned from;
  //      requiring a destinations row for the obvious case is a footgun.
  //
  //   2. Otherwise, the agent must have an explicit agent_destinations row
  //      targeting that messaging group. createMessagingGroupAgent() inserts
  //      these automatically when wiring, so an operator wiring additional
  //      chats to the agent doesn't need a separate ACL step.
  //
  // Failures throw — unlike a silent `return`, an Error falls into the retry
  // path in deliverSessionMessages and eventually marks the message as failed
  // (instead of marking it delivered when nothing was actually delivered,
  // which was the pre-refactor bug).
  authorizeChannelDestination(session, msg.channel_type, msg.platform_id);

  if (content.type === 'choice_prompt') {
    persistChoicePrompt(content, msg, session, inDb);
  }

  // Track pending questions for ask_user_question flow.
  // Guarded: without the interactive module, `pending_questions` doesn't
  // exist and we skip persistence — the card still delivers to the user,
  // but the response path has nowhere to land and will log unclaimed.
  if (content.type === 'ask_question' && content.questionId && hasTable(getDb(), 'pending_questions')) {
    const title = content.title as string | undefined;
    const rawOptions = content.options as unknown;
    if (!title || !Array.isArray(rawOptions)) {
      log.error('ask_question missing required title/options — not persisting', {
        questionId: content.questionId,
      });
    } else {
      const inserted = createPendingQuestion({
        question_id: content.questionId,
        session_id: session.id,
        message_out_id: msg.id,
        platform_id: msg.platform_id,
        channel_type: msg.channel_type,
        thread_id: msg.thread_id,
        title,
        options: normalizeOptions(rawOptions as never),
        created_at: new Date().toISOString(),
      });
      if (inserted) {
        log.info('Pending question created', { questionId: content.questionId, sessionId: session.id });
      }
    }
  }

  // Read file attachments from outbox if the content declares files.
  // File I/O lives in session-manager.ts (symmetric with inbound
  // extractAttachmentFiles) — delivery just hands buffers to the adapter.
  const files =
    Array.isArray(content.files) && content.files.length > 0
      ? readOutboxFiles(session.agent_group_id, session.id, msg.id, content.files as string[])
      : undefined;

  // Route Telegram messages through pool bots only when the message explicitly
  // requests a specific bot via `bot_index`. Plain conversational replies and messages
  // with only a `sender` label go through the main bot — callers must pin a specific
  // pool slot; discovery-by-sender is intentionally not supported.
  if (
    msg.channel_type === 'telegram' &&
    msg.platform_id &&
    hasPoolBots() &&
    msg.kind !== 'system' &&
    typeof content.bot_index === 'number'
  ) {
    const poolMsgId = await deliverViaPool(session.agent_group_id, msg.platform_id, content);
    if (poolMsgId !== undefined) return poolMsgId;
  }

  const platformMsgId = await deliveryAdapter.deliver(
    msg.channel_type,
    msg.platform_id,
    msg.thread_id,
    msg.kind,
    withPlatformMessageId(content, msg.content, session.agent_group_id),
    files,
  );
  if (content.type === 'choice_prompt' && typeof content.callbackToken === 'string' && platformMsgId) {
    updateChoicePlatformMessageId(content.callbackToken, platformMsgId);
  }
  log.info('Message delivered', {
    id: msg.id,
    channelType: msg.channel_type,
    platformId: msg.platform_id,
    platformMsgId,
    fileCount: files?.length,
  });

  clearOutbox(session.agent_group_id, session.id, msg.id);

  return platformMsgId;
}

function originatingChoiceUser(
  inDb: Database.Database,
  inReplyTo: string | null,
  channelType: string,
  session: Session,
): string | null {
  if (!inReplyTo) return null;
  const row = inDb.prepare('SELECT content FROM messages_in WHERE id = ?').get(inReplyTo) as
    { content: string } | undefined;
  if (!row) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(row.content) as Record<string, unknown>;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  if (parsed.type === 'choice_response' && typeof parsed.interaction_id === 'string') {
    const callbackToken = inReplyTo.startsWith('choice-response-') ? inReplyTo.slice('choice-response-'.length) : '';
    if (callbackToken) return getChoiceInteraction(callbackToken)?.user_id ?? null;
    return getChoiceInteractionByPublicId(session.agent_group_id, session.id, parsed.interaction_id)?.user_id ?? null;
  }
  const author =
    parsed.author && typeof parsed.author === 'object' ? (parsed.author as Record<string, unknown>) : undefined;
  const raw =
    (typeof parsed.senderId === 'string' && parsed.senderId) ||
    (typeof author?.userId === 'string' && author.userId) ||
    (typeof parsed.sender === 'string' && parsed.sender) ||
    null;
  return raw ? namespacedUserId(channelType, raw) : null;
}

function persistChoicePrompt(
  content: Record<string, unknown>,
  msg: {
    id: string;
    in_reply_to: string | null;
    channel_type: string | null;
    platform_id: string | null;
    thread_id: string | null;
  },
  session: Session,
  inDb: Database.Database,
): void {
  if (
    typeof content.callbackToken !== 'string' ||
    !/^[A-Za-z0-9_-]{8,24}$/.test(content.callbackToken) ||
    typeof content.interactionId !== 'string' ||
    content.interactionId.length > 128 ||
    typeof content.title !== 'string' ||
    content.title.length > 200 ||
    typeof content.question !== 'string' ||
    content.question.length > 4_000 ||
    !Array.isArray(content.options) ||
    !msg.channel_type ||
    !msg.platform_id
  ) {
    throw new Error(`choice_prompt ${msg.id} has invalid required fields`);
  }
  const options = content.options as ChoiceInteractionOption[];
  if (
    options.length < 1 ||
    options.length > 20 ||
    options.some(
      (option) =>
        !option ||
        typeof option.id !== 'string' ||
        !/^[A-Za-z0-9_-]{4,16}$/.test(option.id) ||
        typeof option.label !== 'string' ||
        option.label.length > 100 ||
        typeof option.selectedLabel !== 'string' ||
        option.selectedLabel.length > 200 ||
        typeof option.value !== 'string' ||
        option.value.length > 2_000,
    )
  ) {
    throw new Error(`choice_prompt ${msg.id} has invalid options`);
  }
  if (new Set(options.map((option) => option.id)).size !== options.length) {
    throw new Error(`choice_prompt ${msg.id} repeats an opaque option id`);
  }
  const expiresIn = Number(content.expiresIn);
  if (!Number.isInteger(expiresIn) || expiresIn < 60 || expiresIn > 2_592_000) {
    throw new Error(`choice_prompt ${msg.id} has invalid expiry`);
  }
  const metadata = content.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || JSON.stringify(metadata).length > 8_000) {
    throw new Error(`choice_prompt ${msg.id} has invalid metadata`);
  }
  const userId = originatingChoiceUser(inDb, msg.in_reply_to, msg.channel_type, session);
  if (!userId) throw new Error(`choice_prompt ${msg.id} is not correlated with a human response`);
  const messagingGroup = getMessagingGroupByPlatform(msg.channel_type, msg.platform_id);
  if (!messagingGroup) throw new Error(`choice_prompt ${msg.id} has no originating messaging group`);

  const now = new Date();
  const inserted = createChoiceInteraction({
    callback_token: content.callbackToken,
    interaction_id: content.interactionId,
    agent_group_id: session.agent_group_id,
    session_id: session.id,
    messaging_group_id: messagingGroup.id,
    user_id: userId,
    message_out_id: msg.id,
    platform_message_id: null,
    channel_type: msg.channel_type,
    platform_id: msg.platform_id,
    thread_id: msg.thread_id,
    title: content.title,
    question: content.question,
    options,
    metadata: metadata as Record<string, unknown>,
    expires_at: new Date(now.getTime() + expiresIn * 1000).toISOString(),
    created_at: now.toISOString(),
  });
  if (inserted) {
    log.info('Durable choice interaction created', {
      callbackToken: content.callbackToken,
      sessionId: session.id,
      optionCount: options.length,
    });
  } else {
    const existing = getChoiceInteraction(content.callbackToken);
    if (!existing || existing.message_out_id !== msg.id) {
      throw new Error(`choice_prompt ${msg.id} callback token collision`);
    }
  }
}

/**
 * The router stores inbound rows as `<platform message id>:<agent group id>`.
 * edit_message and add_reaction resolve that row id, but the platform only
 * knows the unsuffixed id. Strip exactly this session's suffix before the
 * operation reaches Telegram or another channel adapter.
 */
export function withPlatformMessageId(content: unknown, raw: string, agentGroupId: string): string {
  if (!content || typeof content !== 'object') return raw;
  const { operation, messageId } = content as { operation?: unknown; messageId?: unknown };
  const suffix = `:${agentGroupId}`;
  if (!operation || typeof messageId !== 'string' || !messageId.endsWith(suffix)) return raw;
  return JSON.stringify({ ...content, messageId: messageId.slice(0, -suffix.length) });
}

/**
 * Delivery action registry.
 *
 * Modules register handlers for system-kind outbound message actions via
 * `registerDeliveryAction`. Core checks the registry first in
 * `handleSystemAction` and falls through to the inline switch when no
 * handler is registered. The switch will shrink as modules are extracted
 * (scheduling, approvals, agent-to-agent) and eventually only its default
 * branch remains.
 *
 * Default when no handler registered and the switch doesn't match: log
 * "Unknown system action" and return.
 */
export interface DeliveryActionSource {
  inReplyTo: string | null;
  outboundMessageId: string;
}

export type DeliveryActionHandler = (
  content: Record<string, unknown>,
  session: Session,
  inDb: Database.Database,
  source?: DeliveryActionSource,
) => Promise<void>;

const actionHandlers = new Map<string, DeliveryActionHandler>();

export function registerDeliveryAction(action: string, handler: DeliveryActionHandler): void {
  if (actionHandlers.has(action)) {
    log.warn('Delivery action handler overwritten', { action });
  }
  actionHandlers.set(action, handler);
}

/** Look up a registered delivery-action handler. Lets module registrations be behavior-tested. */
export function getDeliveryAction(action: string): DeliveryActionHandler | undefined {
  return actionHandlers.get(action);
}

/**
 * Handle system actions from the container agent.
 * These are written to messages_out because the container can't write to inbound.db.
 * The host applies them to inbound.db here.
 */
export async function handleSystemAction(
  content: Record<string, unknown>,
  session: Session,
  inDb: Database.Database,
  source?: DeliveryActionSource,
): Promise<void> {
  const action = content.action as string;
  log.info('System action from agent', { sessionId: session.id, action });

  const registered = actionHandlers.get(action);
  if (registered) {
    if (action !== 'capability_audit' && action !== 'orchestration_result') {
      if (source?.inReplyTo) {
        authorizeCorrelatedHostAction({
          sourceSessionId: session.id,
          inputMessageId: source.inReplyTo,
          outboundMessageId: source.outboundMessageId,
          action,
        });
      } else {
        authorizeSessionHostAction(session.id, action);
      }
    }
    await registered(content, session, inDb, source);
    return;
  }

  log.warn('Unknown system action', { action });
}

export function clearDeliveryAdapterForTesting(): void {
  deliveryAdapter = null;
}

export function stopDeliveryPolls(): void {
  activePolling = false;
  sweepPolling = false;
}
