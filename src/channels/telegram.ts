/**
 * Telegram channel adapter (v2) — uses Chat SDK bridge, with a pairing
 * interceptor wrapped around onInbound to verify chat ownership before
 * registration. See telegram-pairing.ts for the why.
 */
import { createTelegramAdapter } from '@chat-adapter/telegram';

import { readEnvFile, readEnvFileByPrefix } from '../env.js';
import { log } from '../log.js';
import { createMessagingGroup, getMessagingGroupByPlatform, updateMessagingGroup } from '../db/messaging-groups.js';
import { grantRole, hasAnyOwner } from '../modules/permissions/db/user-roles.js';
import { upsertUser } from '../modules/permissions/db/users.js';
import { createChatSdkBridge, type ReplyContext } from './chat-sdk-bridge.js';
import { sanitizeTelegramLegacyMarkdown } from './telegram-markdown-sanitize.js';
import { parseTextStyles } from '../text-styles.js';
import { initTelegramPool } from './telegram-pool.js';
import { resolveTelegramPoolTokens } from './telegram-pool-config.js';
import { registerChannelAdapter } from './channel-registry.js';
import type { ChannelAdapter, ChannelSetup, InboundMessage } from './adapter.js';
import { tryConsume } from './telegram-pairing.js';

/**
 * Retry a one-shot operation that can fail on transient network errors at
 * cold-start (DNS hiccups, brief upstream outages). Exponential backoff capped
 * at 5 attempts — if the network is truly down we surface it instead of
 * hanging the service indefinitely.
 */
async function withRetry<T>(fn: () => Promise<T>, label: string, maxAttempts = 5): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
      // eslint-disable-next-line no-catch-all/no-catch-all -- bounded startup retry always rethrows the final failure below
    } catch (err) {
      lastErr = err;
      if (attempt === maxAttempts) break;
      const delay = Math.min(16000, 1000 * 2 ** (attempt - 1));
      log.warn('Telegram setup failed, retrying', { label, attempt, delayMs: delay, err });
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

function extractReplyContext(raw: Record<string, unknown>): ReplyContext | null {
  const reply = raw.reply_to_message;
  if (!reply || typeof reply !== 'object') return null;
  const record = reply as Record<string, unknown>;
  const from = record.from && typeof record.from === 'object' ? (record.from as Record<string, unknown>) : undefined;
  return {
    text:
      (typeof record.text === 'string' ? record.text : undefined) ??
      (typeof record.caption === 'string' ? record.caption : ''),
    sender:
      (typeof from?.first_name === 'string' ? from.first_name : undefined) ??
      (typeof from?.username === 'string' ? from.username : 'Unknown'),
  };
}

/** Look up the bot username via Telegram getMe. Cached after first call. */
async function fetchBotUsername(token: string): Promise<string | null> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const json = (await res.json()) as { ok: boolean; result?: { username?: string } };
    return json.ok ? (json.result?.username ?? null) : null;
    // eslint-disable-next-line no-catch-all/no-catch-all -- bot-name discovery is optional and setup can continue without it
  } catch (err) {
    log.warn('Telegram getMe failed', { err });
    return null;
  }
}

function isGroupPlatformId(platformId: string): boolean {
  // platformId is "telegram:<chatId>". Negative chat IDs are groups/channels.
  const id = platformId.split(':').pop() ?? '';
  return id.startsWith('-');
}

interface InboundFields {
  text: string;
  authorUserId: string | null;
}

function readInboundFields(message: InboundMessage): InboundFields {
  if (message.kind !== 'chat-sdk' || !message.content || typeof message.content !== 'object') {
    return { text: '', authorUserId: null };
  }
  const c = message.content as { text?: string; author?: { userId?: string } };
  return { text: c.text ?? '', authorUserId: c.author?.userId ?? null };
}

/**
 * Build an onInbound interceptor that consumes pairing codes before they
 * reach the router. On match: records the chat + its paired user, promotes
 * the user to owner if the instance has no owner yet, and short-circuits.
 * On miss: forwards to the host.
 */
/**
 * Send a one-shot confirmation back to the paired chat. Best-effort — failures
 * are logged but never propagated, so a Telegram outage can't undo a successful
 * pairing or trigger the interceptor's fail-open path.
 */
async function sendPairingConfirmation(token: string, platformId: string): Promise<void> {
  const chatId = platformId.split(':').slice(1).join(':');
  if (!chatId) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: 'Pairing success! Head back to the NanoClaw installer to finish setup.',
      }),
    });
    if (!res.ok) {
      log.warn('Telegram pairing confirmation non-OK', { status: res.status });
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- pairing is already committed before this best-effort confirmation
  } catch (err) {
    log.warn('Telegram pairing confirmation failed', { err });
  }
}

export async function sendTelegramTyping(token: string, platformId: string): Promise<void> {
  const chatId = platformId.split(':').slice(1).join(':');
  if (!chatId) return;
  const res = await fetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, action: 'typing' }),
  });
  if (!res.ok) {
    log.debug('Telegram typing chat action non-OK', { status: res.status });
  }
}

function createPairingInterceptor(
  channelType: string,
  botUsernamePromise: Promise<string | null>,
  hostOnInbound: ChannelSetup['onInbound'],
  token: string,
): ChannelSetup['onInbound'] {
  return async (platformId, threadId, message) => {
    try {
      const botUsername = await botUsernamePromise;
      if (!botUsername) {
        hostOnInbound(platformId, threadId, message);
        return;
      }
      const { text, authorUserId } = readInboundFields(message);
      if (!text) {
        hostOnInbound(platformId, threadId, message);
        return;
      }
      const consumed = await tryConsume({
        text,
        botUsername,
        platformId,
        isGroup: isGroupPlatformId(platformId),
        adminUserId: authorUserId,
      });
      if (!consumed) {
        hostOnInbound(platformId, threadId, message);
        return;
      }
      // Pairing matched — record the chat and short-circuit so the
      // code-bearing message never reaches an agent. Privilege is now a
      // property of the paired user, not the chat: upsert the user, and if
      // this instance has no owner yet, promote them to owner.
      const existing = getMessagingGroupByPlatform(channelType, platformId);
      if (existing) {
        updateMessagingGroup(existing.id, {
          is_group: consumed.consumed!.isGroup ? 1 : 0,
        });
      } else {
        createMessagingGroup({
          id: `mg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          channel_type: channelType,
          platform_id: platformId,
          name: consumed.consumed!.name,
          is_group: consumed.consumed!.isGroup ? 1 : 0,
          unknown_sender_policy: 'strict',
          created_at: new Date().toISOString(),
        });
      }

      const pairedUserId = `telegram:${consumed.consumed!.adminUserId}`;
      upsertUser({
        id: pairedUserId,
        kind: 'telegram',
        display_name: null,
        created_at: new Date().toISOString(),
      });

      let promotedToOwner = false;
      if (!hasAnyOwner()) {
        grantRole({
          user_id: pairedUserId,
          role: 'owner',
          agent_group_id: null,
          granted_by: null,
          granted_at: new Date().toISOString(),
        });
        promotedToOwner = true;
      }

      log.info('Telegram pairing accepted — chat registered', {
        platformId,
        pairedUser: pairedUserId,
        promotedToOwner,
        intent: consumed.intent,
      });

      await sendPairingConfirmation(token, platformId);
      // eslint-disable-next-line no-catch-all/no-catch-all -- interceptor intentionally fails open so normal Telegram traffic still routes
    } catch (err) {
      log.error('Telegram pairing interceptor error', { err });
      // Fail open: pass through so a pairing bug doesn't break normal traffic.
      hostOnInbound(platformId, threadId, message);
    }
  };
}

function createTelegramChannelAdapter(options: {
  registrationName: string;
  channelType: string;
  token: string;
  poolTokens?: string[];
}): ChannelAdapter {
  const { channelType, token } = options;
  const telegramAdapter = createTelegramAdapter({
    botToken: token,
    mode: 'polling',
  });
  const bridge = createChatSdkBridge({
    adapter: telegramAdapter,
    concurrency: 'concurrent',
    supportsCallbackButtons: true,
    extractReplyContext,
    supportsThreads: false,
    transformOutboundText: (text: string) => sanitizeTelegramLegacyMarkdown(parseTextStyles(text, 'telegram')),
    // Telegram rejects the whole message when the rendered MarkdownV2 has
    // unbalanced entities; the same payload can never succeed on retry, so
    // fall back to plain text rather than dropping the reply.
    shouldFallbackToPlainText: (err: unknown) => err instanceof Error && /can't parse entities/i.test(err.message),
    maxTextLength: 4000,
  });

  const botUsernamePromise = fetchBotUsername(token);

  if (options.poolTokens?.length) {
    initTelegramPool(options.poolTokens).catch((err) => log.error('Pool init failed', { err }));
  }

  const wrapped: ChannelAdapter = {
    ...bridge,
    name: options.registrationName,
    channelType,
    resolveChannelName: async (platformId: string) => {
      const chatId = platformId.split(':').slice(1).join(':');
      if (!chatId) return null;
      try {
        const res = await fetch(`https://api.telegram.org/bot${token}/getChat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId }),
        });
        const data = (await res.json()) as { ok?: boolean; result?: { title?: string } };
        return data.ok ? (data.result?.title ?? null) : null;
        // eslint-disable-next-line no-catch-all/no-catch-all -- channel-name lookup is optional metadata
      } catch {
        return null;
      }
    },
    async setTyping(platformId: string) {
      await sendTelegramTyping(token, platformId);
    },
    async setup(hostConfig: ChannelSetup) {
      const intercepted: ChannelSetup = {
        ...hostConfig,
        onInbound: createPairingInterceptor(channelType, botUsernamePromise, hostConfig.onInbound, token),
      };
      return withRetry(() => bridge.setup(intercepted), `${options.registrationName}.setup`);
    },
  };
  return wrapped;
}

registerChannelAdapter('telegram', {
  factory: () => {
    const env = readEnvFile(['TELEGRAM_CLAUDE_BOT_TOKEN', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_BOT_POOL']);
    const token = env.TELEGRAM_CLAUDE_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN;
    if (!token) return null;
    return createTelegramChannelAdapter({
      registrationName: 'telegram',
      channelType: 'telegram',
      token,
      poolTokens: resolveTelegramPoolTokens(env.TELEGRAM_BOT_POOL, readEnvFileByPrefix('TELEGRAM_BOT_POOL_')),
    });
  },
});

registerChannelAdapter('telegram_codex', {
  factory: () => {
    const env = readEnvFile(['TELEGRAM_CODEX_BOT_TOKEN']);
    if (!env.TELEGRAM_CODEX_BOT_TOKEN) return null;
    return createTelegramChannelAdapter({
      registrationName: 'telegram_codex',
      channelType: 'telegram_codex',
      token: env.TELEGRAM_CODEX_BOT_TOKEN,
    });
  },
});

/**
 * Resolve a DM on the approvals bot. Telegram bots cannot message a user who
 * has never opened them, so verify the chat exists: throwing here makes
 * approval routing fall back to the ordinary bots instead of losing the card.
 */
export async function openApprovalsDm(token: string, handle: string): Promise<string> {
  const res = await fetch(`https://api.telegram.org/bot${token}/getChat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: handle }),
  });
  const data = (await res.json()) as { ok?: boolean };
  if (!data.ok) throw new Error('Telegram approvals chat unavailable; the approver must message the bot first');
  return `telegram:${handle}`;
}

registerChannelAdapter('telegram_approvals', {
  factory: () => {
    const env = readEnvFile(['TELEGRAM_APPROVALS_BOT_TOKEN']);
    const token = env.TELEGRAM_APPROVALS_BOT_TOKEN;
    if (!token) return null;
    return {
      ...createTelegramChannelAdapter({
        registrationName: 'telegram_approvals',
        channelType: 'telegram_approvals',
        token,
      }),
      approvalsFor: 'telegram',
      openDM: (handle: string) => openApprovalsDm(token, handle),
    };
  },
});

registerChannelAdapter('telegram_lumo', {
  factory: () => {
    const env = readEnvFile(['TELEGRAM_LUMO_BOT_TOKEN']);
    if (!env.TELEGRAM_LUMO_BOT_TOKEN) return null;
    return createTelegramChannelAdapter({
      registrationName: 'telegram_lumo',
      channelType: 'telegram_lumo',
      token: env.TELEGRAM_LUMO_BOT_TOKEN,
    });
  },
});
