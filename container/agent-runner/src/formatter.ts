import { findByRouting } from './destinations.js';
import type { MessageInRow } from './db/messages-in.js';
import { getSessionRouting } from './db/session-routing.js';
import { TIMEZONE, formatLocalStamp, formatLocalTime } from './timezone.js';

/**
 * Command categories for messages starting with '/'.
 * - admin: sender must be in NANOCLAW_ADMIN_USER_IDS
 * - filtered: silently drop (mark completed without processing)
 * - passthrough: unknown application/skill slash command; format as chat
 * - none: not a command — format normally
 */
export type CommandCategory = 'admin' | 'filtered' | 'passthrough' | 'none';

const ADMIN_COMMANDS = new Set(['/remote-control', '/clear', '/compact', '/context', '/cost', '/files']);
const FILTERED_COMMANDS = new Set(['/help', '/login', '/logout', '/doctor', '/config', '/start']);

export interface CommandInfo {
  category: CommandCategory;
  command: string; // the command name (e.g., '/clear')
  text: string; // full original text
  senderId: string | null;
}

function extractCommand(text: string): string {
  const token = text.split(/\s/, 1)[0].toLowerCase();
  // Keep this grammar aligned with the host command gate. Telegram group
  // commands may use /command@bot_name, but arbitrary /clear... prefixes
  // must not acquire /clear's privileged meaning inside the container.
  return token.match(/^([^@]+)@[a-z0-9_]+$/)?.[1] ?? token;
}

/**
 * Categorize a message as a command or not.
 * Only applies to chat/chat-sdk messages.
 *
 * The extracted `senderId` is compared against `NANOCLAW_ADMIN_USER_IDS`
 * which stores ids in the namespaced form `<channel_type>:<raw>` (see
 * src/db/users.ts). chat-sdk-bridge serializes `author.userId` as a raw
 * platform id with no prefix, so we prefix it here. If the id already
 * contains a `:` we assume it's pre-namespaced (non-chat-sdk adapters
 * that populate `senderId` directly) and leave it alone.
 */
/**
 * Content flag the runner sets on its own failure notices. The host passes
 * a2a content through unchanged, so the flag reaches the receiving agent and
 * a failure there sends no notice back (never answer an error with an error;
 * upstream 48f5e067).
 */
export const FAILURE_NOTICE_FIELD = 'failureNotice';

export function isFailureNotice(msg: MessageInRow): boolean {
  try {
    return JSON.parse(msg.content)?.[FAILURE_NOTICE_FIELD] === true;
  } catch {
    return false;
  }
}

export function categorizeMessage(msg: MessageInRow): CommandInfo {
  const content = parseContent(msg.content);
  const text = (content.text || '').trim();
  const senderId = extractSenderId(msg, content);

  // A failure notice whose error text happens to start with a slash is never
  // a command.
  if (isFailureNotice(msg) || !text.startsWith('/')) {
    return { category: 'none', command: '', text, senderId };
  }

  // Extract the command name (e.g., '/clear' from '/clear some args')
  const command = extractCommand(text);

  if (ADMIN_COMMANDS.has(command)) {
    return { category: 'admin', command, text, senderId };
  }

  if (FILTERED_COMMANDS.has(command)) {
    return { category: 'filtered', command, text, senderId };
  }

  return { category: 'passthrough', command, text, senderId };
}

/**
 * Narrow check for /clear — the only command the runner handles directly.
 * All other command gating (filtered, admin) is done by the host router
 * before messages reach the container.
 */
export function isClearCommand(msg: MessageInRow): boolean {
  const info = categorizeMessage(msg);
  return info.category === 'admin' && info.command === '/clear';
}

/**
 * True for any known native/admin slash command that needs the outer loop's
 * command path. Unknown slash commands are application/skill triggers and can
 * be formatted as normal chat. Used by the follow-up poller to bail out and
 * let the outer loop reopen the query.
 */
export function isRunnerCommand(msg: MessageInRow): boolean {
  if (msg.kind !== 'chat' && msg.kind !== 'chat-sdk') return false;
  const cat = categorizeMessage(msg).category;
  return cat === 'admin';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractSenderId(msg: MessageInRow, content: any): string | null {
  const raw: string | null = content?.senderId || content?.author?.userId || null;
  if (!raw) return null;
  // Already namespaced (e.g. "telegram:123") — use as-is.
  if (raw.includes(':')) return raw;
  // Raw platform id from chat-sdk serialization — prefix with channel type.
  if (!msg.channel_type) return raw;
  return `${msg.channel_type}:${raw}`;
}

/**
 * Routing context extracted from messages_in rows.
 * Copied to messages_out by default so responses go back to the sender.
 */
export interface RoutingContext {
  platformId: string | null;
  channelType: string | null;
  threadId: string | null;
  inReplyTo: string | null;
  /**
   * Batch is a task fire. One-door delivery: only the send_message tool
   * delivers from a task session; final-text `<message to>` blocks are inert
   * and the final text auto-appends to the series run log.
   *
   * D3: gated on the HOST-STAMPED session_routing.is_task, not on message kind
   * alone (which is what upstream does). Task rows also exist in chat sessions
   * — every series created before the `ncl tasks` port. Treating those as task
   * fires would make their output undeliverable: delivery.ts drops a task_log
   * row that arrives outside a task session.
   */
  taskFire: boolean;
  /** Every row that woke this turn (trigger != 0) is a runner failure notice. */
  failureNoticeWake?: boolean;
}

/**
 * Extract routing context from a batch of messages.
 * Uses the first message's routing fields.
 */
export function extractRouting(messages: MessageInRow[]): RoutingContext {
  const waking = messages.filter((m) => m.trigger !== 0);
  // A batch that opens with a failure notice routes by its first real waking
  // message, so a failure answers the requester, not the agent that failed.
  const preferred = messages[0] && isFailureNotice(messages[0]) ? waking.find((m) => !isFailureNotice(m)) : undefined;
  const first = preferred ?? messages[0];
  return {
    platformId: first?.platform_id ?? null,
    channelType: first?.channel_type ?? null,
    threadId: first?.thread_id ?? null,
    inReplyTo: first?.id ?? null,
    taskFire: getSessionRouting().is_task === 1 && messages.length > 0 && messages.every((m) => m.kind === 'task'),
    // Accumulated trigger=0 context rides along but did not wake the turn.
    failureNoticeWake: waking.length > 0 && waking.every(isFailureNotice),
  };
}

/**
 * Format a batch of messages_in rows into a prompt string.
 *
 * Prepends a `<context timezone="<IANA>" />` header so the agent always knows
 * what timezone it's in — every timestamp it sees in message bodies is the
 * user's local time, and every time it produces (schedules, suggests) should
 * be interpreted as local time in that same zone. This header is v1 behavior
 * (src/v1/router.ts:20-22); dropping it led to misinterpretations where the
 * agent scheduled tasks for the wrong hour.
 *
 * Strips routing fields — the agent never sees platform_id, channel_type, thread_id.
 */
export function formatMessages(messages: MessageInRow[], now = new Date()): string {
  const header = `<context timezone="${escapeXml(TIMEZONE)}" />\n`;
  if (messages.length === 0) return header;

  // Group by kind
  const chatMessages = messages.filter((m) => m.kind === 'chat' || m.kind === 'chat-sdk');
  const taskMessages = messages.filter((m) => m.kind === 'task');
  const webhookMessages = messages.filter((m) => m.kind === 'webhook');
  const systemMessages = messages.filter((m) => m.kind === 'system');
  const agentTasks = messages.filter((m) => m.kind === 'agent-task');
  const agentTaskEvents = messages.filter((m) => m.kind === 'agent-task-event');
  const agentTaskCancels = messages.filter((m) => m.kind === 'agent-task-cancel');

  const parts: string[] = [];

  if (chatMessages.length > 0) {
    parts.push(formatChatMessages(chatMessages));
  }
  if (taskMessages.length > 0) {
    parts.push(...taskMessages.map((message) => formatTaskMessage(message, now)));
  }
  if (webhookMessages.length > 0) {
    parts.push(...webhookMessages.map(formatWebhookMessage));
  }
  if (systemMessages.length > 0) {
    parts.push(...systemMessages.map(formatSystemMessage));
  }
  if (agentTasks.length > 0) parts.push(...agentTasks.map(formatAgentTask));
  if (agentTaskEvents.length > 0) parts.push(...agentTaskEvents.map(formatAgentTaskEvent));
  if (agentTaskCancels.length > 0) parts.push(...agentTaskCancels.map(formatAgentTaskCancel));

  return header + parts.join('\n\n');
}

function formatChatMessages(messages: MessageInRow[]): string {
  // Each `<message id="..." from="...">...</message>` block is self-contained;
  // concatenating them reads to the agent as a sequence of distinct messages.
  // Earlier revisions wrapped multi-message batches in an outer `<messages>`
  // envelope, but the Claude Agent SDK responded to that shape with a
  // synthetic stub (`model: "<synthetic>"`, `content: "No response
  // requested."`) instead of calling the API — see #2555 for the full trace.
  // The fix is simply to drop the wrapper; the single-message path (which
  // already worked) is now just the N=1 case of the same code.
  return messages.map(formatSingleChat).join('\n');
}

function formatSingleChat(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  if (content.type === 'choice_response') return formatChoiceResponse(content, msg);
  const sender = content.sender || content.author?.fullName || content.author?.userName || 'Unknown';
  const time = formatLocalTime(msg.timestamp, TIMEZONE);
  const text = content.text || '';
  const idAttr = msg.seq != null ? ` id="${msg.seq}"` : '';
  const replyAttr = content.replyTo?.id ? ` reply_to="${escapeXml(String(content.replyTo.id))}"` : '';
  const replyPrefix = formatReplyContext(content.replyTo);
  const attachmentsSuffix = formatAttachments(content.attachments);

  const fromAttr = originAttr(msg);

  return `<message${idAttr}${fromAttr} sender="${escapeXml(sender)}" time="${escapeXml(time)}"${replyAttr}>${replyPrefix}${escapeXml(text)}${attachmentsSuffix}</message>`;
}

function formatChoiceResponse(content: any, msg: MessageInRow): string {
  // eslint-disable-line @typescript-eslint/no-explicit-any
  const interactionId = typeof content.interaction_id === 'string' ? content.interaction_id : '';
  const value = typeof content.value === 'string' ? content.value : '';
  const label = typeof content.label === 'string' ? content.label : '';
  const answeredAt = typeof content.answered_at === 'string' ? content.answered_at : msg.timestamp;
  const metadata = content.metadata && typeof content.metadata === 'object' ? content.metadata : {};
  const fromAttr = originAttr(msg);
  return `<choice_response${fromAttr} interaction_id="${escapeXml(interactionId)}" value="${escapeXml(value)}" label="${escapeXml(label)}" answered_at="${escapeXml(answeredAt)}"><metadata>${escapeXml(JSON.stringify(metadata))}</metadata></choice_response>`;
}

/**
 * Build a ` from="destination_name"` attribute string from a message's routing
 * fields. Shared by all formatters so the agent always knows where a message
 * originated — critical for explicit addressing.
 */
function originAttr(msg: MessageInRow): string {
  const fromDest = findByRouting(msg.channel_type, msg.platform_id);
  if (fromDest) return ` from="${escapeXml(fromDest.name)}"`;
  if (msg.channel_type || msg.platform_id) {
    return ` from="unknown:${escapeXml(msg.channel_type || '')}:${escapeXml(msg.platform_id || '')}"`;
  }
  return '';
}

function formatTaskMessage(msg: MessageInRow, now: Date): string {
  const content = parseContent(msg.content);
  const from = originAttr(msg);
  const time = formatLocalTime(msg.process_after ?? msg.timestamp, TIMEZONE);
  const currentTime = formatLocalStamp(now, TIMEZONE);
  const parts: string[] = [];
  if (content.scriptOutput) {
    parts.push('Script output:', jsonForBlock(content.scriptOutput, 2), '');
  }
  // Only '<' can close the block. Prompts often contain shell commands and
  // URLs, so preserve every other character exactly as supplied.
  parts.push('Instructions:', String(content.prompt || '').replace(/</g, '&lt;'));
  return `<task${from} time="${escapeXml(time)}" current_time="${escapeXml(currentTime)}">${parts.join('\n')}</task>`;
}

function formatWebhookMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const source = content.source || 'unknown';
  const event = content.event || 'unknown';
  const from = originAttr(msg);
  return `<webhook${from} source="${escapeXml(source)}" event="${escapeXml(event)}">${jsonForBlock(content.payload || content, 2)}</webhook>`;
}

function formatSystemMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const from = originAttr(msg);
  return `<system_response${from} action="${escapeXml(content.action || 'unknown')}" status="${escapeXml(content.status || 'unknown')}">${jsonForBlock(content.result || null)}</system_response>`;
}

function bounded(value: unknown, max = 65_536): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function formatAgentTask(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const id = bounded(content.taskId, 128);
  const requester = bounded(content.requesterAgentGroupId, 128);
  const goal = escapeXml(bounded(content.goal, 16_384));
  const context = escapeXml(bounded(content.context));
  const capabilities = Array.isArray(content.requiredCapabilities)
    ? content.requiredCapabilities
        .filter((item: unknown): item is string => typeof item === 'string')
        .slice(0, 64)
        .join(', ')
    : '';
  return [
    `<agent_task id="${escapeXml(id)}" requester="${escapeXml(requester)}" artifact_policy="${escapeXml(bounded(content.artifactPolicy, 32))}">`,
    `<goal>${goal}</goal>`,
    context ? `<context>${context}</context>` : '',
    `<required_capabilities>${escapeXml(capabilities)}</required_capabilities>`,
    'Use report_agent_task_progress/block_agent_task while working. Finish exactly once with complete_agent_task or fail_agent_task.',
    '</agent_task>',
  ]
    .filter(Boolean)
    .join('\n');
}

function formatAgentTaskEvent(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const event = content.event && typeof content.event === 'object' ? content.event : {};
  const body = escapeXml(JSON.stringify(event).slice(0, 65_536));
  return `<agent_task_event id="${escapeXml(bounded(content.taskId, 128))}" seq="${escapeXml(String(content.eventSeq ?? ''))}" type="${escapeXml(bounded(event.type, 32))}" assignee="${escapeXml(bounded(content.assigneeAgentGroupId, 128))}">${body}</agent_task_event>`;
}

function formatAgentTaskCancel(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  return `<agent_task_cancel id="${escapeXml(bounded(content.taskId, 128))}">Stop work on this task and do not report a result.</agent_task_cancel>`;
}

/**
 * Render the quoted original inside the <message> body.
 *
 * Matches v1 format (src/v1/router.ts:10-18): `<quoted_message from="X">Y</quoted_message>`.
 * Requires BOTH sender and text — if only id is present the reply_to attribute
 * on the parent <message> carries the link without an inline preview.
 *
 * No truncation here (v1 didn't truncate).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatReplyContext(replyTo: any): string {
  if (!replyTo) return '';
  const sender = replyTo.sender;
  const text = replyTo.text;
  if (!sender || !text) return '';
  return `\n  <quoted_message from="${escapeXml(sender)}">${escapeXml(text)}</quoted_message>\n`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatAttachments(attachments: any[] | undefined): string {
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  const parts = attachments.map((a) => {
    const name = a.name || a.filename || 'attachment';
    const type = String(a.type || 'file');
    const localPath = a.localPath ? `/workspace/${a.localPath}` : '';
    const url = a.url || '';
    if (localPath) {
      return `[${escapeXml(type)}: ${escapeXml(name)} — saved to ${escapeXml(localPath)}]`;
    }
    return url
      ? `[${escapeXml(type)}: ${escapeXml(name)} (${escapeXml(url)})]`
      : `[${escapeXml(type)}: ${escapeXml(name)}]`;
  });
  return '\n' + parts.join('\n');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseContent(json: string): any {
  try {
    return JSON.parse(json);
  } catch {
    return { text: json };
  }
}

function escapeXml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Serialize JSON inside an XML-like prompt block without permitting a closing tag. */
function jsonForBlock(value: unknown, space?: number): string {
  return JSON.stringify(value, null, space).replace(/</g, '\\u003c');
}

/**
 * Strip `<internal>...</internal>` blocks from agent output, then trim.
 * Ported from v1 (src/v1/router.ts:25-27). Used to remove the agent's
 * own scratchpad/reasoning before a reply goes out over a channel.
 */
export function stripInternalTags(text: string): string {
  return text.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();
}
