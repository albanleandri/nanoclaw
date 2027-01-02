/**
 * Chat SDK bridge — wraps a Chat SDK adapter + Chat instance
 * to conform to the NanoClaw ChannelAdapter interface.
 *
 * Used by Discord, Slack, and other Chat SDK-supported platforms.
 */
import { createHash, timingSafeEqual } from 'crypto';
import http from 'http';
import { types } from 'node:util';

import {
  Chat,
  Card,
  CardText,
  Actions,
  Button,
  Chart,
  Divider,
  Field,
  Fields,
  LinkButton,
  Table,
  type CardChild,
  type CardElement,
  type Adapter,
  type ConcurrencyStrategy,
  type Logger,
  type Message as ChatMessage,
} from 'chat';
import { log } from '../log.js';
import { SqliteStateAdapter } from '../state-sqlite.js';
import { registerWebhookAdapter } from '../webhook-server.js';
import { getAskQuestionRender } from '../db/sessions.js';
import { normalizeOptions, type NormalizedOption } from './ask-question.js';
import { cardPartProblems, isCardPart, isRecord, type CardPart } from './card-parts.js';
import type { ChannelAdapter, ChannelSetup, InboundMessage } from './adapter.js';

const multiSelectQuestionState = new Map<string, Set<string>>();
const multiSelectQuestionPrompts = new Map<string, string>();

/**
 * Surface only Chat SDK queue-loss events. The SDK emits them at info level,
 * while its other log records may contain message text or adapter data that
 * does not belong in host logs.
 */
export function chatSdkLogger(prefix = 'chat-sdk'): Logger {
  return {
    child: (name: string) => chatSdkLogger(`${prefix}:${name}`),
    debug: () => {},
    info: (message, ...args) => {
      const data = lostMessageData(message, args[0]);
      if (data) log.warn(`${prefix}: ${message}`, data);
    },
    warn: () => {},
    error: () => {},
  };
}

/** Return the bounded, text-free fields for an SDK event that lost inbound work. */
function lostMessageData(message: string, data: unknown): Record<string, unknown> | undefined {
  if (message !== 'message-expired' && message !== 'message-dequeued') return undefined;
  if (!isRecord(data)) return message === 'message-expired' ? {} : undefined;
  if (message === 'message-dequeued' && !(typeof data.skippedCount === 'number' && data.skippedCount > 0)) {
    return undefined;
  }

  const safe: Record<string, unknown> = {};
  if (typeof data.threadId === 'string') safe.threadId = data.threadId;
  if (typeof data.messageId === 'string') safe.messageId = data.messageId;
  if (message === 'message-dequeued') safe.skippedCount = data.skippedCount;
  return safe;
}

function selectedValuesLabel(options: NormalizedOption[], selected: Set<string>): string {
  const labels = options.filter((opt) => selected.has(opt.value)).map((opt) => opt.selectedLabel);
  return labels.length > 0 ? labels.join(', ') : '(no selection)';
}

export function formatMultiSelectOptionLabel(label: string, selected: boolean): string {
  return selected ? label + ' ✓' : label;
}

function buildQuestionActions(
  questionId: string,
  options: NormalizedOption[],
  multiple: boolean,
  selectedOverride?: ReadonlySet<string>,
  explicitRows?: number[][],
): CardChild[] {
  if (!multiple) {
    const rows = explicitRows?.length ? explicitRows : [options.map((_, idx) => idx)];
    return rows.map(
      (row) =>
        Actions(
          row.map((idx) => Button({ id: `ncq:${questionId}:${idx}`, label: options[idx].label, value: String(idx) })),
        ) as CardChild,
    );
  }

  const selected = selectedOverride ?? multiSelectQuestionState.get(questionId) ?? new Set<string>();
  if (!selectedOverride) multiSelectQuestionState.set(questionId, selected as Set<string>);
  return [
    ...options.map(
      (opt, idx) =>
        Actions([
          Button({
            id: `ncqm:${questionId}:${idx}`,
            label: formatMultiSelectOptionLabel(opt.label, selected.has(opt.value)),
            style: selected.has(opt.value) ? 'primary' : 'default',
            value: String(idx),
          }),
        ]) as CardChild,
    ),
    Actions([Button({ id: `ncqm:${questionId}:done`, label: 'Submit', value: 'done' })]) as CardChild,
  ];
}

function questionRows(
  options: NormalizedOption[],
  rows: unknown,
  layout: unknown,
  multiple: boolean,
): number[][] | undefined {
  if (multiple) return options.map((_, idx) => [idx]);
  if (Array.isArray(rows)) {
    const normalized = rows
      .filter(Array.isArray)
      .map((row) => row.filter((idx): idx is number => Number.isInteger(idx) && idx >= 0 && idx < options.length));
    if (normalized.length > 0 && normalized.every((row) => row.length > 0)) return normalized;
  }
  if (layout === 'vertical') return options.map((_, idx) => [idx]);
  return undefined;
}

function buildChoicePromptActions(
  callbackToken: string,
  options: Array<NormalizedOption & { id: string }>,
  rows: number[][],
): CardChild[] {
  return rows.map(
    (row) =>
      Actions(
        row.map((idx) => {
          const option = options[idx];
          return Button({ id: `ncc:${callbackToken}:${option.id}`, label: option.label, value: option.id });
        }),
      ) as CardChild,
  );
}

export function formatSelectedQuestionMarkdown(title: string, selectedLabel: string): string {
  return `${title}

Selected: ${selectedLabel}`;
}

export function buildOpenMultiSelectQuestionCard(
  questionId: string,
  title: string,
  question: string | undefined,
  options: NormalizedOption[],
  selectedOverride?: ReadonlySet<string>,
): CardElement {
  return Card({
    title,
    children: [
      ...(question ? ([CardText(question)] as CardChild[]) : []),
      ...buildQuestionActions(questionId, options, true, selectedOverride),
    ],
  });
}

/** Adapter with optional gateway support (e.g., Discord). */
interface GatewayAdapter extends Adapter {
  startGatewayListener?(
    options: { waitUntil?: (task: Promise<unknown>) => void },
    durationMs?: number,
    abortSignal?: AbortSignal,
    webhookUrl?: string,
  ): Promise<Response>;
}

/** Reply context extracted from a platform's raw message. */
export interface ReplyContext {
  text: string;
  sender: string;
}

/** Extract reply context from a platform-specific raw message. Return null if no reply. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ReplyContextExtractor = (raw: Record<string, any>) => ReplyContext | null;

export interface ChatSdkBridgeConfig {
  adapter: Adapter;
  concurrency?: ConcurrencyStrategy;
  /** Chat SDK adapters render callback actions unless a channel explicitly opts out. */
  supportsCallbackButtons?: boolean;
  /** Bot token for authenticating forwarded Gateway events (required for interaction handling). */
  botToken?: string;
  /** Platform-specific reply context extraction. */
  extractReplyContext?: ReplyContextExtractor;
  /**
   * Whether this platform uses threads as the primary conversation unit.
   * See `ChannelAdapter.supportsThreads`. Declared by the calling channel
   * skill, not inferred, because some platforms (Discord) can be used either
   * way and the default depends on installation style.
   */
  supportsThreads: boolean;
  /**
   * Optional transform applied to outbound text/markdown before it reaches the
   * adapter. Used by channels that need to sanitize for a platform-specific
   * quirk (e.g. Telegram's legacy Markdown parse mode).
   */
  transformOutboundText?: (text: string) => string;
  /**
   * When the adapter rejects a formatted message and this predicate matches
   * the error, the bridge re-posts the same chunk as raw plain text instead
   * of letting the delivery retry loop resend an identical (deterministically
   * failing) payload and then drop the reply. Used by Telegram, whose Bot API
   * rejects the whole message when the rendered MarkdownV2 has unbalanced
   * entities ("can't parse entities"). Degraded formatting beats silence.
   */
  shouldFallbackToPlainText?: (err: unknown) => boolean;
  /**
   * Maximum text length the underlying adapter accepts in a single message.
   * When set, the bridge splits outbound text longer than this on paragraph
   * → line → hard-char boundaries and posts multiple messages. Without this,
   * adapters like Discord (2000) and Telegram (4096) silently truncate
   * mid-response. The returned id is the first chunk's id so subsequent edits
   * and reactions still target the head of the reply.
   */
  maxTextLength?: number;
}

/**
 * Split `text` into chunks no larger than `limit`, preferring paragraph
 * breaks, then line breaks, then a hard character cut as a last resort.
 * Preserves code fences only structurally — a fenced block that straddles a
 * chunk boundary will render as two independent blocks on the receiving
 * platform, which is the same behavior as manually re-opening a fence.
 */
/**
 * Decode the actual option value from a button callback. Buttons are encoded
 * with an integer index (to keep under Telegram's 64-byte callback_data cap),
 * and the real value is looked up via `getAskQuestionRender(questionId)`.
 * Falls back to treating the tail as a literal value so old in-flight cards
 * (encoded before this shortening landed) still resolve.
 */
function resolveSelectedOption(
  render: { options: NormalizedOption[] } | undefined,
  eventValue: string | undefined,
  tail: string | undefined,
): string {
  const candidate = eventValue ?? tail ?? '';
  if (render && /^\d+$/.test(candidate)) {
    const idx = Number(candidate);
    if (render.options[idx]) return render.options[idx].value;
  }
  return candidate;
}

export function splitForLimit(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n\n', limit);
    if (cut <= 0) cut = remaining.lastIndexOf('\n', limit);
    if (cut <= 0) cut = remaining.lastIndexOf(' ', limit);
    if (cut <= 0) cut = limit;
    // A lone UTF-16 surrogate cannot be encoded by channel clients. Back off
    // when a hard cut would split an emoji or another supplementary code point.
    if (cut > 1 && isHighSurrogate(remaining.charCodeAt(cut - 1))) cut--;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

/** Rebuild a validated part from its allowed fields only. */
function buildCardPart(part: CardPart): CardChild {
  // Chat SDK builders have precise variant types; props are validated before
  // this function and narrowed by the part discriminator below.
  const props = (isRecord(part.props) ? part.props : {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  switch (part.type) {
    case 'Text':
      return props.style ? CardText(props.content, { style: props.style }) : CardText(props.content);
    case 'Fields':
      return Fields(
        (part.children as Array<{ props: { label: string; value: string | number } }>).map((field) =>
          Field({ label: field.props.label, value: String(field.props.value) }),
        ),
      );
    case 'Table':
      return Table({
        headers: props.headers,
        rows: (props.rows as Array<Array<string | number>>).map((row) => row.map(String)),
        ...(props.align ? { align: props.align } : {}),
        ...(props.caption ? { caption: props.caption } : {}),
      });
    case 'Chart': {
      const chart = props.chart;
      if (chart.type === 'pie') {
        const segments = (chart.segments as Array<{ label: string; value: number }>).map(({ label, value }) => ({
          label,
          value,
        }));
        return Chart({ title: props.title, chart: { type: 'pie', segments } });
      }
      const categories = chart.categories as string[];
      return Chart({
        title: props.title,
        chart: {
          type: chart.type,
          categories,
          ...(chart.xLabel ? { xLabel: chart.xLabel } : {}),
          ...(chart.yLabel ? { yLabel: chart.yLabel } : {}),
          series: (chart.series as Array<{ name: string; values: number[] }>).map((series) => ({
            name: series.name,
            data: series.values.map((value, i) => ({ label: categories[i], value })),
          })),
        },
      });
    }
    default:
      return Divider();
  }
}

function encodeAttachmentData(data: unknown): string {
  if (Buffer.isBuffer(data)) return data.toString('base64');
  if (types.isArrayBuffer(data)) return Buffer.from(data).toString('base64');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
  }
  // fetchData returns bytes. Base64 strings are produced here for the host's
  // inbound JSON contract, and have no encoding marker at the SDK boundary.
  throw new TypeError('Unsupported attachment download payload');
}

export function createChatSdkBridge(config: ChatSdkBridgeConfig): ChannelAdapter {
  const { adapter } = config;
  const transformText = (t: string): string => (config.transformOutboundText ? config.transformOutboundText(t) : t);
  let chat: Chat;
  let state: SqliteStateAdapter;
  let setupConfig: ChannelSetup;
  let gatewayAbort: AbortController | null = null;
  let gatewayWebhookServer: http.Server | null = null;

  async function messageToInbound(
    message: ChatMessage,
    isMention: boolean,
    isGroup?: boolean,
  ): Promise<InboundMessage> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const serialized = message.toJSON() as Record<string, any>;

    // Download attachment data before serialization loses fetchData()
    if (message.attachments && message.attachments.length > 0) {
      const enriched = [];
      for (const att of message.attachments) {
        const entry: Record<string, unknown> = {
          type: att.type,
          name: att.name,
          mimeType: att.mimeType,
          size: att.size,
          width: (att as unknown as Record<string, unknown>).width,
          height: (att as unknown as Record<string, unknown>).height,
        };
        if (att.fetchData) {
          try {
            entry.data = encodeAttachmentData(await att.fetchData());
            // eslint-disable-next-line no-catch-all/no-catch-all -- one failed attachment must not discard the rest of the inbound message
          } catch {
            // Download errors can contain credential-bearing URLs or response data.
            log.warn('Failed to download or encode attachment', { type: att.type });
          }
        }
        enriched.push(entry);
      }
      serialized.attachments = enriched;
    }

    // Extract reply context via platform-specific hook
    if (config.extractReplyContext && message.raw) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const replyTo = config.extractReplyContext(message.raw as Record<string, any>);
      if (replyTo) serialized.replyTo = replyTo;
    }

    // Project chat-sdk's nested author into the flat sender fields the router
    // expects (see src/router.ts extractAndUpsertUser). Native adapters already
    // populate these directly; this brings chat-sdk adapters in line.
    const author = serialized.author as { userId?: string; fullName?: string; userName?: string } | undefined;
    if (author) {
      const name = author.fullName ?? author.userName;
      serialized.senderId = author.userId;
      serialized.sender = name;
      serialized.senderName = name;
    }

    // Drop raw to save DB space (can be very large)
    serialized.raw = undefined;

    return {
      id: message.id,
      kind: 'chat-sdk',
      content: serialized,
      timestamp: message.metadata.dateSent.toISOString(),
      isMention,
      isGroup,
    };
  }

  const bridge: ChannelAdapter = {
    name: adapter.name,
    channelType: adapter.name,
    supportsCallbackButtons: config.supportsCallbackButtons ?? true,
    supportsThreads: config.supportsThreads,

    async setup(hostConfig: ChannelSetup) {
      setupConfig = hostConfig;

      state = new SqliteStateAdapter();

      chat = new Chat({
        adapters: { [adapter.name]: adapter },
        userName: adapter.userName || 'NanoClaw',
        concurrency: config.concurrency ?? 'concurrent',
        state,
        logger: chatSdkLogger(),
      });

      // Four SDK dispatch paths — bridge just forwards. All per-wiring
      // engage / accumulate / drop / subscribe decisions live in the host
      // router (src/router.ts routeInbound / evaluateEngage). The bridge
      // only resolves channel ids and sets the platform-confirmed isMention
      // flag that routeInbound evaluates; the router calls back into
      // bridge.subscribe(...) when a mention-sticky wiring engages.

      // Subscribed threads — every message in a thread we've previously
      // engaged. Carry the SDK's `message.isMention` through so mention-mode
      // wirings still fire on in-thread mentions.
      chat.onSubscribedMessage(async (thread, message) => {
        const channelId = adapter.channelIdFromThreadId(thread.id);
        await setupConfig.onInbound(
          channelId,
          thread.id,
          await messageToInbound(message, message.isMention === true, true),
        );
      });

      // @mention in an unsubscribed thread — SDK-confirmed bot mention.
      chat.onNewMention(async (thread, message) => {
        const channelId = adapter.channelIdFromThreadId(thread.id);
        await setupConfig.onInbound(channelId, thread.id, await messageToInbound(message, true, true));
      });

      // DMs — by definition addressed to the bot. Thread id flows through
      // so sub-thread context reaches delivery (Slack users can open threads
      // inside a DM). Router collapses DM sub-threads to one session via
      // is_group=0 short-circuit.
      chat.onDirectMessage(async (thread, message) => {
        const channelId = adapter.channelIdFromThreadId(thread.id);
        log.info('Inbound DM received', {
          adapter: adapter.name,
          channelId,
          sender: message.author.fullName || message.author.userId || 'unknown',
          threadId: thread.id,
        });
        await setupConfig.onInbound(channelId, thread.id, await messageToInbound(message, true, false));
      });

      // Plain messages in unsubscribed threads.
      //
      // Chat SDK dispatch (handling-events.mdx §"Handler dispatch order") is
      // exclusive: subscribed → onSubscribedMessage; unsubscribed+mention →
      // onNewMention; unsubscribed+pattern-match → onNewMessage. Registering
      // with `/[\s\S]*/` lets the router see every plain message (including
      // media-only messages with empty text) on every unsubscribed thread the
      // getMessagingGroupWithAgentCount (~1 DB read) for unwired channels,
      // so forwarding every one is cheap enough to not need a bridge-side
      // flood gate.
      chat.onNewMessage(/[\s\S]*/, async (thread, message) => {
        const channelId = adapter.channelIdFromThreadId(thread.id);
        await setupConfig.onInbound(channelId, thread.id, await messageToInbound(message, false, true));
      });

      // Handle button clicks (ask_user_question + durable choice prompts).
      chat.onAction(async (event) => {
        if (event.actionId.startsWith('ncc:')) {
          const [, callbackToken, opaqueOptionId] = event.actionId.split(':');
          if (!callbackToken || !opaqueOptionId) return;
          const platformId = adapter.channelIdFromThreadId(event.threadId);
          setupConfig.onAction(`ncc:${callbackToken}`, opaqueOptionId, event.user?.userId || '', {
            platformId,
            threadId: config.supportsThreads ? event.threadId : null,
            messageId: event.messageId,
          });
          return;
        }
        if (!event.actionId.startsWith('ncq:') && !event.actionId.startsWith('ncqm:')) return;
        const parts = event.actionId.split(':');
        if (parts.length < 3) return;
        const isMulti = parts[0] === 'ncqm';
        const questionId = parts[1];
        const tail = parts.slice(2).join(':');
        const userId = event.user?.userId || '';

        // Resolve render metadata BEFORE dispatching onAction (which deletes the row).
        const render = getAskQuestionRender(questionId);
        const title = render?.title ?? '❓ Question';

        if (isMulti) {
          const selected = multiSelectQuestionState.get(questionId) ?? new Set<string>();
          multiSelectQuestionState.set(questionId, selected);

          if (tail === 'done' || event.value === 'done') {
            const selectedOption = [...selected].join(', ');
            const selectedLabel = render
              ? selectedValuesLabel(render.options, selected)
              : selectedOption || '(no selection)';
            try {
              await adapter.editMessage(event.threadId, event.messageId, {
                markdown: formatSelectedQuestionMarkdown(title, selectedLabel),
              });
              // eslint-disable-next-line no-catch-all/no-catch-all -- the response is durable even if the cosmetic card edit fails
            } catch (err) {
              log.warn('Failed to update card after multi-select completion', { err });
            }
            multiSelectQuestionState.delete(questionId);
            multiSelectQuestionPrompts.delete(questionId);
            setupConfig.onAction(questionId, selectedOption, userId, {
              platformId: adapter.channelIdFromThreadId(event.threadId),
              threadId: config.supportsThreads ? event.threadId : null,
              messageId: event.messageId,
            });
            return;
          }

          const selectedOption = resolveSelectedOption(render, event.value, tail);
          if (!selectedOption) return;
          if (selected.has(selectedOption)) selected.delete(selectedOption);
          else selected.add(selectedOption);

          try {
            const options = render?.options ?? [];
            const card = buildOpenMultiSelectQuestionCard(
              questionId,
              title,
              multiSelectQuestionPrompts.get(questionId),
              options,
            );
            await adapter.editMessage(event.threadId, event.messageId, { card });
            // eslint-disable-next-line no-catch-all/no-catch-all -- selection state remains valid when the cosmetic card edit fails
          } catch (err) {
            log.warn('Failed to update multi-select card after action', { err });
          }
          return;
        }

        // New format: button id/value is an integer index into options (kept
        // short to fit Telegram's 64-byte callback_data cap). Old format:
        // the full value is embedded in actionId/value directly.
        const selectedOption = resolveSelectedOption(render, event.value, tail);
        const matched = render?.options.find((o) => o.value === selectedOption);
        const selectedLabel = matched?.selectedLabel ?? selectedOption ?? '(clicked)';

        // Update the card to show the selected answer, who acted, and remove buttons
        const actorName = event.user?.userName || event.user?.fullName || '';
        const byLine = actorName ? ` — ${actorName}` : '';
        try {
          const tid = event.threadId;
          await adapter.editMessage(tid, event.messageId, {
            markdown: `${title}\n\n${selectedLabel}${byLine}`,
          });
          // eslint-disable-next-line no-catch-all/no-catch-all -- the action is already accepted; card editing is best-effort
        } catch (err) {
          log.warn('Failed to update card after action', { err });
        }

        setupConfig.onAction(questionId, selectedOption, userId, {
          platformId: adapter.channelIdFromThreadId(event.threadId),
          threadId: config.supportsThreads ? event.threadId : null,
          messageId: event.messageId,
        });
      });

      await chat.initialize();

      // Start Gateway listener for adapters that support it (e.g., Discord)
      const gatewayAdapter = adapter as GatewayAdapter;
      if (gatewayAdapter.startGatewayListener) {
        gatewayAbort = new AbortController();

        // Start local HTTP server to receive forwarded Gateway events (including interactions)
        const gatewayWebhook = await startLocalWebhookServer(gatewayAdapter, setupConfig, config.botToken);
        gatewayWebhookServer = gatewayWebhook.server;
        const webhookUrl = gatewayWebhook.url;

        // Exponential backoff capped at 1h. Without this, an unrecoverable
        // failure (e.g., TokenInvalid) restarts ~10×/sec and Discord's
        // Cloudflare layer issues a multi-hour IP block. A run that lasts
        // longer than 5 minutes counts as healthy and resets the counter.
        let consecutiveFailures = 0;
        const startGateway = () => {
          if (gatewayAbort?.signal.aborted) return;
          const startedAt = Date.now();
          // Capture the long-running listener promise via waitUntil
          let listenerPromise: Promise<unknown> | undefined;
          gatewayAdapter.startGatewayListener!(
            {
              waitUntil: (p: Promise<unknown>) => {
                listenerPromise = p;
              },
            },
            24 * 60 * 60 * 1000,
            gatewayAbort!.signal,
            webhookUrl,
          ).then(() => {
            // startGatewayListener resolves immediately with a Response;
            // the actual work is in the listenerPromise passed to waitUntil
            if (!listenerPromise) return;
            const reschedule = (err?: unknown) => {
              if (gatewayAbort?.signal.aborted) return;
              const ranForMs = Date.now() - startedAt;
              if (ranForMs > 5 * 60 * 1000) consecutiveFailures = 0;
              else consecutiveFailures++;
              const delayMs = Math.min(60 * 60 * 1000, 2 ** consecutiveFailures * 1000);
              if (err) {
                log.error('Gateway listener error, retrying', {
                  adapter: adapter.name,
                  err,
                  consecutiveFailures,
                  delayMs,
                });
              } else {
                log.info('Gateway listener expired, restarting', {
                  adapter: adapter.name,
                  consecutiveFailures,
                  delayMs,
                });
              }
              setTimeout(startGateway, delayMs);
            };
            listenerPromise.then(() => reschedule()).catch(reschedule);
          });
        };
        startGateway();
        log.info('Gateway listener started', { adapter: adapter.name });
      } else if ('runtimeMode' in adapter && adapter.runtimeMode === 'polling') {
        // Polling adapters (Telegram) pull updates themselves. A route here
        // would bind the shared webhook port on 0.0.0.0 and accept unsigned
        // forged updates when no adapter webhook secret is configured. Read
        // after initialize(): the adapter resolves mode 'auto' there.
        log.info('Polling adapter: no webhook route registered', { adapter: adapter.name });
      } else {
        // Non-gateway adapters (Slack, Teams, GitHub, etc.) — register on the shared webhook server
        registerWebhookAdapter(chat, adapter.name);
      }

      log.info('Chat SDK bridge initialized', { adapter: adapter.name });
    },

    async deliver(platformId: string, threadId: string | null, message): Promise<string | undefined> {
      // platformId is already in the adapter's encoded format (e.g. "telegram:6037840640",
      // "discord:guildId:channelId") — use it directly as the thread ID
      const tid = threadId ?? platformId;
      const content = message.content as Record<string, unknown>;

      if (content.operation === 'edit' && content.messageId) {
        await adapter.editMessage(tid, content.messageId as string, {
          markdown: transformText((content.text as string) || (content.markdown as string) || ''),
        });
        return;
      }

      if (content.operation === 'reaction' && content.messageId && content.emoji) {
        await adapter.addReaction(tid, content.messageId as string, content.emoji as string);
        return;
      }

      // Ask question card — render as Card with buttons
      if (content.type === 'ask_question' && content.questionId && content.options) {
        const questionId = content.questionId as string;
        const title = content.title as string;
        const question = content.question as string;
        if (!title) {
          log.error('ask_question missing required title — skipping delivery', { questionId });
          return;
        }
        const options: NormalizedOption[] = normalizeOptions(content.options as never);
        const multiple = content.multiple === true;
        if (multiple) multiSelectQuestionPrompts.set(questionId, question);
        const card = Card({
          title,
          children: [
            CardText(question) as CardChild,
            // Encode button id/value with the option index rather than the
            // full value. Telegram caps callback_data at 64 bytes, and
            // long values (e.g. ISO datetimes, URLs) push the JSON payload
            // well past that. The onAction handlers resolve the index back
            // to the real value via getAskQuestionRender(questionId).
            ...buildQuestionActions(
              questionId,
              options,
              multiple,
              undefined,
              questionRows(options, content.rows, content.layout, multiple),
            ),
          ],
        });
        const result = await adapter.postMessage(tid, {
          card,
          fallbackText: `${title}\n\n${question}\nOptions: ${options.map((o) => o.label).join(', ')}`,
        });
        return result?.id;
      }

      // Durable choice prompt — values stay in the central DB. Telegram sees
      // only a short callback token plus an opaque option id.
      if (content.type === 'choice_prompt' && content.callbackToken && Array.isArray(content.options)) {
        const callbackToken = content.callbackToken as string;
        const title = content.title as string;
        const question = content.question as string;
        const options = content.options as Array<NormalizedOption & { id: string }>;
        const rows = questionRows(options, content.rows, content.layout, false) ?? [options.map((_, idx) => idx)];
        const card = Card({
          title,
          children: [CardText(question) as CardChild, ...buildChoicePromptActions(callbackToken, options, rows)],
        });
        const result = await adapter.postMessage(tid, {
          card,
          fallbackText: `${title}\n\n${question}\nOptions: ${options.map((option) => option.label).join(', ')}`,
        });
        return result?.id;
      }

      // Display card (send_card MCP tool) — returns immediately, no callback flow.
      // Non-URL actions are dropped: send_card's contract is fire-and-forget, so a
      // callback button would have nowhere to land. URL actions render as link buttons.
      if (content.type === 'card' && content.card && typeof content.card === 'object') {
        const cardSpec = content.card as Record<string, unknown>;
        const title = (cardSpec.title as string) || '';
        const fallbackText = (content.fallbackText as string) || (cardSpec.description as string) || title || '';

        const cardChildren: CardChild[] = [];
        if (typeof cardSpec.description === 'string' && cardSpec.description) {
          cardChildren.push(CardText(cardSpec.description));
        }
        if (Array.isArray(cardSpec.children)) {
          // Anything in the container can write an outbound row, so repeat
          // the runner's allowlist and size validation at the trust boundary.
          const problems = cardPartProblems(cardSpec.children);
          if (problems.length > 0) throw new Error(`send_card card refused: ${problems.join('; ')}`);
          for (const child of cardSpec.children) {
            if (isCardPart(child)) {
              cardChildren.push(buildCardPart(child));
            } else if (typeof child === 'string' && child) {
              cardChildren.push(CardText(child));
            } else if (
              child &&
              typeof child === 'object' &&
              typeof (child as Record<string, unknown>).text === 'string'
            ) {
              cardChildren.push(CardText((child as Record<string, string>).text));
            }
          }
        }
        if (Array.isArray(cardSpec.actions)) {
          const linkButtons = (cardSpec.actions as Array<Record<string, unknown>>)
            .filter((a) => typeof a.url === 'string' && a.url && typeof a.label === 'string' && a.label)
            .map((a) => {
              const style = a.style;
              const safeStyle: 'primary' | 'danger' | 'default' | undefined =
                style === 'primary' || style === 'danger' || style === 'default' ? style : undefined;
              return LinkButton({
                label: a.label as string,
                url: a.url as string,
                style: safeStyle,
              });
            });
          if (linkButtons.length > 0) {
            cardChildren.push(Actions(linkButtons));
          }
        }

        if (cardChildren.length === 0 && !title) {
          log.warn('send_card payload empty, skipping delivery');
          return;
        }

        const card = Card({ title, children: cardChildren });
        const result = await adapter.postMessage(tid, { card, fallbackText });
        return result?.id;
      }

      // Normal message
      const rawText = (content.markdown as string) || (content.text as string);
      const text = rawText ? transformText(rawText) : rawText;
      if (text) {
        // Attach files if present (FileUpload format: { data, filename })
        const fileUploads = message.files?.map((f: { data: Buffer; filename: string }) => ({
          data: f.data,
          filename: f.filename,
        }));
        // Split if over the adapter's max length. Files ride on the first
        // chunk so the head of the reply still carries them.
        const chunks =
          config.maxTextLength && text.length > config.maxTextLength
            ? splitForLimit(text, config.maxTextLength)
            : [text];
        let firstId: string | undefined;
        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          const attachFiles = i === 0 && fileUploads && fileUploads.length > 0;
          let result;
          try {
            result = await adapter.postMessage(
              tid,
              attachFiles ? { markdown: chunk, files: fileUploads } : { markdown: chunk },
            );
          } catch (err) {
            if (!config.shouldFallbackToPlainText?.(err)) throw err;
            log.warn('Adapter rejected formatted message, re-posting as plain text', {
              adapter: adapter.name,
              err,
            });
            result = await adapter.postMessage(tid, attachFiles ? { raw: chunk, files: fileUploads } : { raw: chunk });
          }
          if (i === 0) firstId = result?.id;
        }
        return firstId;
      } else if (message.files && message.files.length > 0) {
        // Files only, no text
        const fileUploads = message.files.map((f: { data: Buffer; filename: string }) => ({
          data: f.data,
          filename: f.filename,
        }));
        const result = await adapter.postMessage(tid, { markdown: '', files: fileUploads });
        return result?.id;
      }
    },

    async setTyping(platformId: string, threadId: string | null) {
      const tid = threadId ?? platformId;
      await adapter.startTyping(tid);
    },

    async teardown() {
      gatewayAbort?.abort();
      if (gatewayWebhookServer) {
        await new Promise<void>((resolve, reject) => {
          gatewayWebhookServer!.close((error) => (error ? reject(error) : resolve()));
        });
        gatewayWebhookServer = null;
      }
      await chat.shutdown();
      log.info('Chat SDK bridge shut down', { adapter: adapter.name });
    },

    isConnected() {
      return true;
    },

    async subscribe(_platformId: string, threadId: string) {
      // Chat SDK's subscription state lives on the StateAdapter (not on the
      // Chat instance itself). SqliteStateAdapter.subscribe is idempotent —
      // a second call on an already-subscribed thread is a no-op. threadId
      // is the SDK's thread id, which is what the router already has from
      // the original inbound event.
      await state.subscribe(threadId);
    },
  };

  // Only expose openDM when the underlying Chat SDK adapter implements it.
  // Delegate straight to adapter.openDM rather than going through chat.openDM:
  // the latter dispatches via inferAdapterFromUserId, which only recognizes
  // Discord snowflakes, Slack U-ids, Teams 29:-ids, and gChat users/-ids, and
  // throws for everything else (Telegram numeric ids, iMessage, Matrix, …).
  // Calling adapter.openDM directly also preserves the adapter's native
  // platform_id encoding via channelIdFromThreadId (e.g. "telegram:<chatId>"),
  // which matches what onInbound stores in messaging_groups — avoiding a
  // duplicate-row / decode-error cascade at delivery time. See user-dm.ts for
  // the direct-addressable fallback when the adapter has no openDM at all.
  if (adapter.openDM) {
    bridge.openDM = async (userHandle: string): Promise<string> => {
      const threadId = await adapter.openDM!(userHandle);
      return adapter.channelIdFromThreadId(threadId);
    };
  }

  return bridge;
}

/**
 * Start a local HTTP server to receive forwarded Gateway events.
 * This is needed because the Gateway listener in webhook-forwarding mode
 * sends ALL raw events (including INTERACTION_CREATE for button clicks)
 * to the webhookUrl, which we handle here.
 */
function startLocalWebhookServer(
  adapter: GatewayAdapter,
  setupConfig: ChannelSetup,
  botToken?: string,
): Promise<{ url: string; server: http.Server }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (!gatewayTokenMatches(req.headers['x-discord-gateway-token'], botToken)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{"error":"unauthorized"}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        handleForwardedEvent(body, adapter, setupConfig, botToken)
          .then(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
          })
          .catch((err) => {
            log.error('Webhook server error', { err });
            res.writeHead(500);
            res.end('{"error":"internal"}');
          });
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      const url = `http://127.0.0.1:${addr.port}/webhook`;
      log.info('Local webhook server started', { port: addr.port });
      resolve({ url, server });
    });
  });
}

/** Hash first so comparisons are fixed-length; an absent configured token never matches. */
export function gatewayTokenMatches(header: string | string[] | undefined, botToken: string | undefined): boolean {
  if (!botToken || typeof header !== 'string') return false;
  const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(header), digest(botToken));
}

async function handleForwardedEvent(
  body: string,
  adapter: GatewayAdapter,
  setupConfig: ChannelSetup,
  botToken?: string,
): Promise<void> {
  let event: { type: string; data: Record<string, unknown> };
  try {
    event = JSON.parse(body);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return;
  }

  // Handle interaction events (button clicks) — not handled by adapter's handleForwardedGatewayEvent
  if (event.type === 'GATEWAY_INTERACTION_CREATE' && event.data) {
    const interaction = event.data;
    // type 3 = MessageComponent (button/select)
    if (interaction.type === 3) {
      const customId = (interaction.data as Record<string, unknown>)?.custom_id as string;
      // In guilds the clicker is at interaction.member.user; in DMs it's interaction.user directly.
      const user =
        ((interaction.member as Record<string, unknown>)?.user as Record<string, string> | undefined) ??
        (interaction.user as Record<string, string> | undefined);
      const interactionId = interaction.id as string;
      const interactionToken = interaction.token as string;

      // Parse the selected option from custom_id
      let questionId: string | undefined;
      let tail: string | undefined;
      if (customId?.startsWith('ncq:')) {
        const colonIdx = customId.indexOf(':', 4); // after "ncq:"
        if (colonIdx !== -1) {
          questionId = customId.slice(4, colonIdx);
          tail = customId.slice(colonIdx + 1);
        }
      }

      // Update the card to show the selected answer and remove buttons
      const originalEmbeds =
        ((interaction.message as Record<string, unknown>)?.embeds as Array<Record<string, unknown>>) || [];
      const originalDescription = (originalEmbeds[0]?.description as string) || '';
      const render = questionId ? getAskQuestionRender(questionId) : undefined;
      // Discord custom_id mirrors the new index-based encoding (see Button
      // construction). Decode back to the real option value for downstream.
      const selectedOption = resolveSelectedOption(render, tail, tail);
      const cardTitle = render?.title ?? ((originalEmbeds[0]?.title as string) || '❓ Question');
      const matchedOpt = render?.options.find((o) => o.value === selectedOption);
      const selectedLabel = matchedOpt?.selectedLabel ?? selectedOption ?? customId;
      try {
        await fetch(`https://discord.com/api/v10/interactions/${interactionId}/${interactionToken}/callback`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 7, // UPDATE_MESSAGE — acknowledge + update in one call
            data: {
              embeds: [
                {
                  title: cardTitle,
                  description: `${originalDescription}\n\n${selectedLabel}`,
                },
              ],
              components: [], // remove buttons
            },
          }),
        });
        // eslint-disable-next-line no-catch-all/no-catch-all -- interaction was acknowledged by the platform; logging is the only safe fallback
      } catch (err) {
        log.error('Failed to update interaction', { err });
      }

      // Dispatch to host
      if (questionId && selectedOption) {
        setupConfig.onAction(questionId, selectedOption, user?.id || '');
      }
      return;
    }
  }

  // Forward other events to the adapter's webhook handler for normal processing
  const fakeRequest = new Request('http://localhost/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-discord-gateway-token': botToken || '',
    },
    body,
  });
  await adapter.handleWebhook(fakeRequest, {});
}
