/**
 * Interactive MCP tools: ask_user_question, send_card.
 *
 * ask_user_question is a blocking tool call — it writes a messages_out row
 * with a question card, then polls messages_in for the response.
 */
import { findQuestionResponse, markCompleted } from '../db/messages-in.js';
import { getCurrentInReplyTo } from '../current-batch.js';
import { writeMessageOut } from '../db/messages-out.js';
import { getSessionRouting } from '../db/session-routing.js';
import { cardPartProblems } from './card-parts.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

function generateId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function generateOpaqueId(bytes = 9): string {
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  return Buffer.from(values).toString('base64url');
}

function routing() {
  return getSessionRouting();
}

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function err(text: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${text}` }], isError: true };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// http(s) only: the one scheme every adapter renders as a link button. Requires
// a host character and no whitespace, so placeholders like "#" or "/docs" (an
// agent faking a callback button) and markdown-breaking urls are dropped.
const WEB_LINK = /^https?:\/\/[^\s/?#]+[^\s]*$/i;

/**
 * send_card is fire-and-forget, so the bridge drops every action without a url
 * (no callback buttons). Filter invalid actions here and report the count, so
 * the agent learns why a button did not appear instead of blaming the
 * platform (ported from upstream b76fcb3d, without its AJV schema).
 */
export function keepLinkActions(card: Record<string, unknown>): { card: Record<string, unknown>; dropped: number } {
  if (!Array.isArray(card.actions)) return { card, dropped: 0 };
  const kept = card.actions.filter((a): boolean => {
    if (!a || typeof a !== 'object') return false;
    const { label, url } = a as Record<string, unknown>;
    return typeof label === 'string' && label.trim() !== '' && typeof url === 'string' && WEB_LINK.test(url);
  });
  return { card: { ...card, actions: kept }, dropped: card.actions.length - kept.length };
}

/**
 * Compact schema advertised on every request. Detailed part fields live in
 * the tool instructions and validation errors name the child to repair.
 */
const CARD_PART_SCHEMA = Object.freeze({
  type: 'object' as const,
  description:
    'A card part: { type, props } (Fields: { type, children: Field parts }). Fields per part are in the send_card instructions.',
  properties: {
    type: { type: 'string' as const, enum: ['Text', 'Fields', 'Table', 'Chart', 'Divider'] },
    props: { type: 'object' as const },
    children: { type: 'array' as const, items: { type: 'object' as const } },
  },
  required: ['type'],
});

type Layout = 'auto' | 'horizontal' | 'vertical';
type RawChoice = string | { label: string; selectedLabel?: string; value?: string };
interface NormalizedChoice {
  label: string;
  selectedLabel: string;
  value: string;
}

function normalizeChoice(raw: RawChoice): NormalizedChoice | null {
  if (typeof raw === 'string') {
    const label = raw.trim();
    return label ? { label, selectedLabel: label, value: raw } : null;
  }
  if (!raw || typeof raw !== 'object' || typeof raw.label !== 'string' || !raw.label.trim()) return null;
  return {
    label: raw.label.trim(),
    selectedLabel:
      typeof raw.selectedLabel === 'string' && raw.selectedLabel.trim() ? raw.selectedLabel.trim() : raw.label.trim(),
    value: typeof raw.value === 'string' ? raw.value : raw.label,
  };
}

function normalizeChoiceInput(
  args: Record<string, unknown>,
): { options: NormalizedChoice[]; rows: number[][]; layout: Layout } | { error: string } {
  const layout = (args.layout ?? 'auto') as Layout;
  if (!['auto', 'horizontal', 'vertical'].includes(layout)) {
    return { error: 'layout must be auto, horizontal, or vertical' };
  }

  const options: NormalizedChoice[] = [];
  const rows: number[][] = [];
  if (args.rows !== undefined) {
    if (!Array.isArray(args.rows) || args.rows.length === 0) return { error: 'rows must be a non-empty array' };
    for (const rawRow of args.rows) {
      if (!Array.isArray(rawRow) || rawRow.length === 0) return { error: 'each row must contain at least one option' };
      const indexes: number[] = [];
      for (const raw of rawRow) {
        const normalized = normalizeChoice(raw as RawChoice);
        if (!normalized) return { error: 'every row option needs a non-empty label' };
        indexes.push(options.length);
        options.push(normalized);
      }
      rows.push(indexes);
    }
  } else {
    if (!Array.isArray(args.options) || args.options.length === 0) {
      return { error: 'options or rows are required' };
    }
    for (const raw of args.options) {
      const normalized = normalizeChoice(raw as RawChoice);
      if (!normalized) return { error: 'every option needs a non-empty label' };
      options.push(normalized);
    }
    if (layout === 'vertical') {
      rows.push(...options.map((_, index) => [index]));
    } else {
      // Telegram allows at most eight buttons in one inline-keyboard row.
      // Keep the historical single-row shape where possible, then wrap
      // larger legacy flat lists instead of rejecting them.
      for (let start = 0; start < options.length; start += 8) {
        rows.push(options.slice(start, start + 8).map((_, offset) => start + offset));
      }
    }
  }

  if (options.length > 20) return { error: 'at most 20 options are allowed' };
  if (rows.length > 20 || rows.some((row) => row.length > 8)) {
    return { error: 'at most 20 rows and 8 buttons per row are allowed' };
  }
  if (options.some((option) => option.label.length > 100 || option.selectedLabel.length > 200)) {
    return { error: 'option labels must be at most 100 characters (selectedLabel: 200)' };
  }
  if (options.some((option) => option.value.length > 2_000))
    return { error: 'option values must be at most 2000 characters' };
  return { options, rows, layout };
}

const CHOICE_SCHEMA = {
  oneOf: [
    { type: 'string' },
    {
      type: 'object',
      properties: {
        label: { type: 'string' },
        selectedLabel: { type: 'string' },
        value: { type: 'string' },
      },
      required: ['label'],
    },
  ],
} as const;

export const askUserQuestion: McpToolDefinition = {
  tool: {
    name: 'ask_user_question',
    description:
      'Ask the user a multiple-choice question and wait for their response. This is a blocking call — execution pauses until the user responds or the timeout expires. Provide a short card title (e.g. "Confirm deletion") and an array of options — each option may be a plain string (used as both button label and result value) or an object { label, selectedLabel?, value? } where selectedLabel is the text shown on the card after the user clicks.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'Short card title shown above the question' },
        question: { type: 'string', description: 'The question to ask' },
        options: {
          type: 'array',
          items: CHOICE_SCHEMA,
          description: 'Options for the user to choose from (string or {label, selectedLabel?, value?})',
        },
        rows: {
          type: 'array',
          items: { type: 'array', items: CHOICE_SCHEMA },
          description: 'Explicit keyboard rows. When supplied, this replaces the flat options array.',
        },
        layout: {
          type: 'string',
          enum: ['auto', 'horizontal', 'vertical'],
          description: 'Layout for flat options. auto (default) preserves the existing one-row behavior.',
        },
        multiple: {
          type: 'boolean',
          description:
            'When true, render checkbox-style multi-select and return selected values as a comma-separated list',
        },
        timeout: { type: 'number', description: 'Timeout in seconds (default: 300)' },
      },
      required: ['title', 'question'],
    },
  },
  async handler(args) {
    const title = args.title as string;
    const question = args.question as string;
    const multiple = (args.multiple as boolean) || false;
    const timeout = ((args.timeout as number) || 300) * 1000;
    if (!title || !question) {
      return err('title and question are required');
    }
    const normalized = normalizeChoiceInput(args);
    if ('error' in normalized) return err(normalized.error);
    const { options, rows, layout } = normalized;

    const questionId = generateId();
    const r = routing();
    const inReplyTo = getCurrentInReplyTo();

    // Write question card to outbound.db
    writeMessageOut({
      id: questionId,
      in_reply_to: inReplyTo,
      kind: 'chat-sdk',
      platform_id: r.platform_id,
      channel_type: r.channel_type,
      thread_id: r.thread_id,
      content: JSON.stringify({
        type: 'ask_question',
        questionId,
        title,
        question,
        options,
        rows,
        layout,
        multiple,
      }),
    });
    if (inReplyTo) markCompleted([inReplyTo]);

    log(`ask_user_question: ${questionId} → "${question}" [${options.map((option) => option.label).join(', ')}]`);

    // Poll for response in inbound.db (host writes the response there)
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const response = findQuestionResponse(questionId);

      if (response) {
        const parsed = JSON.parse(response.content);
        // Mark the response as completed via processing_ack (outbound.db)
        markCompleted([response.id]);

        log(`ask_user_question response: ${questionId} → ${parsed.selectedOption}`);
        return ok(parsed.selectedOption);
      }

      await sleep(1000);
    }

    log(`ask_user_question timeout: ${questionId}`);
    return err(`Question timed out after ${timeout / 1000}s`);
  },
};

export const sendChoicePrompt: McpToolDefinition = {
  tool: {
    name: 'send_choice_prompt',
    description:
      'Send a durable multiple-choice prompt and return immediately. Use this for self-paced quizzes or any answer that may arrive after the current turn. The eventual click wakes this same agent session as a structured choice_response event.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'Short card title' },
        question: { type: 'string', description: 'Question shown above the buttons' },
        options: { type: 'array', items: CHOICE_SCHEMA, description: 'Flat choice list' },
        rows: {
          type: 'array',
          items: { type: 'array', items: CHOICE_SCHEMA },
          description: 'Explicit keyboard rows; use one option per row for long labels',
        },
        layout: { type: 'string', enum: ['auto', 'horizontal', 'vertical'], default: 'auto' },
        interaction_id: {
          type: 'string',
          description: 'Optional client-visible correlation id returned in the future choice_response event',
        },
        expires_in: {
          type: 'number',
          description: 'Lifetime in seconds (default 604800 / 7 days; range 60 seconds to 30 days)',
        },
        metadata: {
          type: 'object',
          description: 'Small JSON object returned unchanged with the future choice_response event',
        },
      },
      required: ['title', 'question'],
    },
  },
  async handler(args) {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const question = typeof args.question === 'string' ? args.question.trim() : '';
    if (!title || !question) return err('title and question are required');
    if (title.length > 200 || question.length > 4_000)
      return err('title must be at most 200 characters and question at most 4000');

    const normalized = normalizeChoiceInput(args);
    if ('error' in normalized) return err(normalized.error);
    const expiresIn = args.expires_in === undefined ? 604_800 : Number(args.expires_in);
    if (!Number.isInteger(expiresIn) || expiresIn < 60 || expiresIn > 2_592_000) {
      return err('expires_in must be an integer from 60 to 2592000 seconds');
    }
    const metadata = args.metadata === undefined ? {} : args.metadata;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return err('metadata must be an object');
    if (JSON.stringify(metadata).length > 8_000) return err('metadata must be at most 8000 JSON characters');

    const callbackToken = generateOpaqueId();
    const interactionId =
      typeof args.interaction_id === 'string' && args.interaction_id.trim()
        ? args.interaction_id.trim()
        : `choice-${callbackToken}`;
    if (interactionId.length > 128) return err('interaction_id must be at most 128 characters');

    const options = normalized.options.map((option) => ({ ...option, id: generateOpaqueId(6) }));
    const id = generateId();
    const r = routing();
    const inReplyTo = getCurrentInReplyTo();
    if (!inReplyTo) return err('send_choice_prompt must run while handling an inbound user or choice response');

    writeMessageOut({
      id,
      in_reply_to: inReplyTo,
      kind: 'chat-sdk',
      platform_id: r.platform_id,
      channel_type: r.channel_type,
      thread_id: r.thread_id,
      content: JSON.stringify({
        type: 'choice_prompt',
        callbackToken,
        interactionId,
        expiresIn,
        metadata,
        title,
        question,
        options,
        rows: normalized.rows,
        layout: normalized.layout,
      }),
    });
    log(`send_choice_prompt: ${callbackToken} (${interactionId})`);
    return ok(`Choice prompt queued (interaction_id: ${interactionId})`);
  },
};

export const sendCard: McpToolDefinition = {
  tool: {
    name: 'send_card',
    description:
      'Send a display-only card (title, description, text/structured children, optional web-link buttons) to the current conversation. ' +
      'Returns immediately. Never renders callback buttons: use ask_user_question for a synchronous choice or send_choice_prompt for a durable one.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        card: {
          type: 'object',
          description:
            'Card with title, description, children (text or Text/Fields/Table/Chart/Divider parts), and optional top-level actions. ' +
            'Each action is { label, url, style? } where url is an http(s) web link; other actions are dropped.',
          properties: {
            title: { type: 'string' },
            description: { type: 'string' },
            children: {
              type: 'array',
              description:
                'Text plus up to 10 structured parts: at most 10 fields, 1 table (30 rows, 6 columns), and 2 charts. Invalid parts refuse the whole card.',
              items: {
                anyOf: [
                  { type: 'string' },
                  { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
                  CARD_PART_SCHEMA,
                ],
              },
            },
          },
        },
        fallbackText: { type: 'string', description: 'Plain-text version for channels that render cards as text' },
      },
      required: ['card'],
    },
  },
  async handler(args) {
    const card = args.card as Record<string, unknown>;
    if (!card) return err('card is required');

    const { card: sentCard, dropped } = keepLinkActions(card);
    const problems = cardPartProblems(Array.isArray(sentCard.children) ? sentCard.children : []);
    if (problems.length > 0) return err(`Card not sent. Fix these and send it again: ${problems.join('; ')}`);
    const id = generateId();
    const r = routing();

    writeMessageOut({
      id,
      in_reply_to: getCurrentInReplyTo(),
      kind: 'chat-sdk',
      platform_id: r.platform_id,
      channel_type: r.channel_type,
      thread_id: r.thread_id,
      content: JSON.stringify({ type: 'card', card: sentCard, fallbackText: (args.fallbackText as string) || '' }),
    });

    log(`send_card: ${id}${dropped ? ` (${dropped} action(s) dropped)` : ''}`);
    if (dropped === 0) return ok(`Card sent (id: ${id})`);
    return ok(
      `Card sent (id: ${id}). ${dropped} action(s) were dropped: send_card only renders link buttons with an ` +
        `http(s) url. For a button the user can click to answer, use ask_user_question.`,
    );
  },
};

registerTools([askUserQuestion, sendChoicePrompt, sendCard]);
