import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Adapter, AdapterPostableMessage, RawMessage } from 'chat';

import {
  buildOpenMultiSelectQuestionCard,
  chatSdkLogger,
  createChatSdkBridge,
  formatMultiSelectOptionLabel,
  formatSelectedQuestionMarkdown,
  splitForLimit,
} from './chat-sdk-bridge.js';
import { log } from '../log.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function stubAdapter(partial: Partial<Adapter>): Adapter {
  return { name: 'stub', ...partial } as unknown as Adapter;
}

interface PostCall {
  threadId: string;
  message: AdapterPostableMessage;
}

function makePostCapture() {
  const calls: PostCall[] = [];
  const postMessage = async (threadId: string, message: AdapterPostableMessage): Promise<RawMessage<unknown>> => {
    calls.push({ threadId, message });
    return { id: 'msg-stub', threadId, raw: {} };
  };
  return { calls, postMessage };
}

describe('splitForLimit', () => {
  it('returns a single chunk when text fits', () => {
    expect(splitForLimit('short text', 100)).toEqual(['short text']);
  });

  it('splits on paragraph boundaries when available', () => {
    const text = 'para one line one\npara one line two\n\npara two line one\npara two line two';
    const chunks = splitForLimit(text, 40);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(40);
  });

  it('falls back to line boundaries when no paragraph fits', () => {
    const text = 'alpha\nbravo\ncharlie\ndelta\necho\nfoxtrot';
    const chunks = splitForLimit(text, 15);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(15);
  });

  it('hard-cuts when no whitespace is available', () => {
    const text = 'a'.repeat(100);
    const chunks = splitForLimit(text, 30);
    expect(chunks.length).toBe(Math.ceil(100 / 30));
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(30);
    expect(chunks.join('')).toBe(text);
  });

  it('never hard-cuts through an emoji surrogate pair', () => {
    const text = 'a' + '😀'.repeat(50);
    const chunks = splitForLimit(text, 30);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(30);
      expect(() => encodeURIComponent(chunk)).not.toThrow();
    }
    expect(chunks.join('')).toBe(text);
  });
});

describe('chatSdkLogger', () => {
  it('warns when queue mode expires an inbound message without logging text', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);

    chatSdkLogger().info('message-expired', {
      threadId: 'telegram:chat-1',
      messageId: 'message-1',
      messageText: 'secret plans',
      extra: { text: 'more secrets' },
    });

    expect(warn).toHaveBeenCalledWith('chat-sdk: message-expired', {
      threadId: 'telegram:chat-1',
      messageId: 'message-1',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it('warns only when a dequeue skips older messages', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const logger = chatSdkLogger();

    logger.info('message-dequeued', { threadId: 't-1', messageId: 'm-1', skippedCount: 0 });
    logger.info('message-queued', { threadId: 't-1', messageId: 'm-2' });
    expect(warn).not.toHaveBeenCalled();

    logger.info('message-dequeued', {
      threadId: 't-1',
      messageId: 'm-3',
      skippedCount: 2,
      text: 'never log me',
    });
    expect(warn).toHaveBeenCalledWith('chat-sdk: message-dequeued', {
      threadId: 't-1',
      messageId: 'm-3',
      skippedCount: 2,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('never log me');
  });

  it('keeps unrelated SDK diagnostics silent and prefixes child loss events', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const logger = chatSdkLogger();

    logger.debug('message text', { text: 'secret' });
    logger.warn('adapter warning', { token: 'secret' });
    logger.error('adapter error', { token: 'secret' });
    expect(warn).not.toHaveBeenCalled();

    logger.child('telegram').info('message-expired', { threadId: 't-1', messageId: 'm-1' });
    expect(warn).toHaveBeenCalledWith('chat-sdk:telegram: message-expired', {
      threadId: 't-1',
      messageId: 'm-1',
    });
  });

  it('never forwards malformed queue event data', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const logger = chatSdkLogger();

    logger.info('message-dequeued', 'secret text');
    expect(warn).not.toHaveBeenCalled();

    logger.info('message-expired', 'secret text');
    expect(warn).toHaveBeenCalledWith('chat-sdk: message-expired', {});
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret text');
  });
});

describe('createChatSdkBridge', () => {
  // The bridge is now transport-only: forward inbound events, relay outbound
  // ops. All per-wiring engage / accumulate / drop / subscribe decisions live
  // in the router (src/router.ts routeInbound / evaluateEngage) and are
  // exercised by host-core.test.ts end-to-end. These tests only cover the
  // bridge's narrow, platform-adjacent surface.

  it('omits openDM when the underlying Chat SDK adapter has none', () => {
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({}),
      supportsThreads: false,
    });
    expect(bridge.openDM).toBeUndefined();
  });

  it('exposes openDM when the underlying adapter has one, and delegates directly', async () => {
    const openDMCalls: string[] = [];
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        openDM: async (userId: string) => {
          openDMCalls.push(userId);
          return `thread::${userId}`;
        },
        channelIdFromThreadId: (threadId: string) => `stub:${threadId.replace(/^thread::/, '')}`,
      }),
      supportsThreads: false,
    });
    expect(bridge.openDM).toBeDefined();
    const platformId = await bridge.openDM!('user-42');
    // Delegation: adapter.openDM → adapter.channelIdFromThreadId, no chat.openDM in between.
    expect(openDMCalls).toEqual(['user-42']);
    expect(platformId).toBe('stub:user-42');
  });

  it('exposes subscribe (lets the router initiate thread subscription on mention-sticky engage)', () => {
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({}),
      supportsThreads: true,
    });
    expect(typeof bridge.subscribe).toBe('function');
  });
});

describe('createChatSdkBridge.deliver — ask_question multi-select', () => {
  it('renders multi-select questions with one vertical action row per option and a Submit action', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
    });

    await bridge.deliver('telegram:42', null, {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q1',
        title: 'Screen Market',
        question: 'Which markets?',
        multiple: true,
        options: ['Japan', 'Europe'],
      },
    });

    expect(calls).toHaveLength(1);
    const msg = calls[0].message as {
      card?: { children?: Array<{ type?: string; children?: Array<{ id?: string; label?: string }> }> };
    };
    const actionsRows = (msg.card?.children ?? []).filter((c) => c.type === 'actions');
    const buttons = actionsRows.flatMap((row) => row.children ?? []);
    expect(buttons.map((b) => b.id)).toEqual(['ncqm:q1:0', 'ncqm:q1:1', 'ncqm:q1:done']);
    expect(buttons.map((b) => b.label)).toEqual(['Japan', 'Europe', 'Submit']);
    expect(actionsRows.map((row) => row.children?.map((b) => b.label))).toEqual([['Japan'], ['Europe'], ['Submit']]);
  });

  it('marks selected multi-select options in the button label without using checkbox glyphs', () => {
    expect(formatMultiSelectOptionLabel('Japan', false)).toBe('Japan');
    expect(formatMultiSelectOptionLabel('Japan', true)).toBe('Japan ✓');
  });

  it('keeps the open multi-select card body stable while marking selected options', () => {
    const card = buildOpenMultiSelectQuestionCard(
      'q1',
      'Screen Market',
      'Which markets?',
      [
        { label: 'Japan', selectedLabel: 'Japan', value: 'Japan' },
        { label: 'Europe', selectedLabel: 'Europe', value: 'Europe' },
      ],
      new Set(['Japan']),
    ) as {
      children?: Array<{ type?: string; content?: string; children?: Array<{ label?: string; style?: string }> }>;
    };

    expect(card.children?.[0]).toMatchObject({ type: 'text', content: 'Which markets?' });
    expect(JSON.stringify(card)).not.toContain('Selected:');
    const actionRows = (card.children ?? []).filter((child) => child.type === 'actions');
    expect(actionRows.map((row) => row.children?.map((button) => button.label))).toEqual([
      ['Japan ✓'],
      ['Europe'],
      ['Submit'],
    ]);
    expect(actionRows[0].children?.[0].style).toBe('primary');
  });

  it('formats submitted multi-select decisions with an explicit Selected prefix', () => {
    expect(formatSelectedQuestionMarkdown('Screen Market', 'Japan, Europe')).toBe(
      'Screen Market\n\nSelected: Japan, Europe',
    );
  });
});

describe('createChatSdkBridge.deliver — choice layouts', () => {
  it('renders vertical flat options as one Telegram action row each', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({ adapter: stubAdapter({ postMessage }), supportsThreads: false });
    await bridge.deliver('telegram:42', null, {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q-layout',
        title: 'Linux Quiz',
        question: 'Pick one',
        layout: 'vertical',
        options: [
          'A — Search recursively and print every matching path in the filesystem',
          'B — Summarize disk usage before sorting the largest entries',
          'C — List directory entries with their human-readable file sizes',
        ],
      },
    });
    const card = (calls[0].message as { card: { children: Array<{ type: string; children?: unknown[] }> } }).card;
    expect(card.children.filter((child) => child.type === 'actions').map((row) => row.children?.length)).toEqual([
      1, 1, 1,
    ]);
  });

  it('keeps existing flat ask_user_question callers on one row', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({ adapter: stubAdapter({ postMessage }), supportsThreads: false });
    await bridge.deliver('telegram:42', null, {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q-flat',
        title: 'Confirm',
        question: 'Continue?',
        options: ['Yes', 'No'],
      },
    });

    const card = (calls[0].message as { card: { children: Array<{ type: string; children?: unknown[] }> } }).card;
    const rows = card.children.filter((child) => child.type === 'actions');
    expect(rows).toHaveLength(1);
    expect(rows[0].children).toHaveLength(2);
  });

  it('renders durable prompts with opaque callback data and explicit rows', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({ adapter: stubAdapter({ postMessage }), supportsThreads: false });
    await bridge.deliver('telegram:42', null, {
      kind: 'chat-sdk',
      content: {
        type: 'choice_prompt',
        callbackToken: 'AbCdEfGhIjKl',
        title: 'Linux Quiz',
        question: 'Pick one',
        options: [
          { id: 'optid001', label: 'A', selectedLabel: 'A', value: 'a very long private value' },
          { id: 'optid002', label: 'B', selectedLabel: 'B', value: 'another long private value' },
        ],
        rows: [[0], [1]],
      },
    });
    const card = (
      calls[0].message as {
        card: { children: Array<{ type: string; children?: Array<{ id: string; value: string }> }> };
      }
    ).card;
    const buttons = card.children.filter((child) => child.type === 'actions').flatMap((row) => row.children ?? []);
    expect(buttons).toEqual([
      expect.objectContaining({ id: 'ncc:AbCdEfGhIjKl:optid001', value: 'optid001' }),
      expect.objectContaining({ id: 'ncc:AbCdEfGhIjKl:optid002', value: 'optid002' }),
    ]);
    for (const button of buttons) {
      const telegramPayload = `chat:${JSON.stringify({ a: button.id, v: button.value })}`;
      expect(Buffer.byteLength(telegramPayload, 'utf8')).toBeLessThanOrEqual(64);
    }
    expect(JSON.stringify(buttons)).not.toContain('private value');
  });

  it('renders durable prompts without row metadata on one fallback row', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({ adapter: stubAdapter({ postMessage }), supportsThreads: false });
    await bridge.deliver('telegram:42', null, {
      kind: 'chat-sdk',
      content: {
        type: 'choice_prompt',
        callbackToken: 'AbCdEfGhIjKl',
        title: 'Linux Quiz',
        question: 'Pick one',
        options: [
          { id: 'optid001', label: 'A', selectedLabel: 'A', value: 'a' },
          { id: 'optid002', label: 'B', selectedLabel: 'B', value: 'b' },
        ],
      },
    });

    const card = (calls[0].message as { card: { children: Array<{ type: string; children?: unknown[] }> } }).card;
    const rows = card.children.filter((child) => child.type === 'actions');
    expect(rows).toHaveLength(1);
    expect(rows[0].children).toHaveLength(2);
  });
});

describe('createChatSdkBridge.deliver — display cards (send_card)', () => {
  // The send_card MCP tool writes outbound rows with `{ type: 'card', card, fallbackText }`.
  // Before this branch existed the bridge silently dropped them: cards have no
  // `text` / `markdown`, so the trailing fallback `if (text)` was false and the
  // function returned without calling the adapter. These tests pin the contract
  // for the dedicated card branch.

  it('renders title, description, and string children, then posts via the adapter', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
    });
    const id = await bridge.deliver('telegram:42', null, {
      kind: 'chat-sdk',
      content: {
        type: 'card',
        card: {
          title: 'Daily',
          description: 'Your plate today',
          children: ['• item one', '• item two'],
        },
        fallbackText: 'Daily: your plate',
      },
    });
    expect(id).toBe('msg-stub');
    expect(calls).toHaveLength(1);
    const msg = calls[0].message as { card?: unknown; fallbackText?: string };
    expect(msg.fallbackText).toBe('Daily: your plate');
    expect(msg.card).toBeDefined();
  });

  it('renders validated fields, tables, charts and dividers with Chat SDK builders', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({ adapter: stubAdapter({ postMessage }), supportsThreads: false });

    await bridge.deliver('telegram:42', null, {
      kind: 'chat-sdk',
      content: {
        type: 'card',
        card: {
          title: 'Market screen',
          children: [
            { type: 'Fields', children: [{ type: 'Field', props: { label: 'Market', value: 'CH' } }] },
            { type: 'Table', props: { headers: ['Ticker', 'Score'], rows: [['NESN', 8.4]] } },
            {
              type: 'Chart',
              props: {
                title: 'Scores',
                chart: { type: 'bar', categories: ['NESN'], series: [{ name: 'Score', values: [8.4] }] },
              },
            },
            { type: 'Divider' },
          ],
        },
      },
    });

    const msg = calls[0].message as { card?: { children?: Array<{ type?: string }> } };
    expect(msg.card?.children?.map((child) => child.type)).toEqual(['fields', 'table', 'chart', 'divider']);
  });

  it('refuses malformed structured parts at the host boundary', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({ adapter: stubAdapter({ postMessage }), supportsThreads: false });

    await expect(
      bridge.deliver('telegram:42', null, {
        kind: 'chat-sdk',
        content: { type: 'card', card: { children: [{ type: 'Button', props: { label: 'Approve' } }] } },
      }),
    ).rejects.toThrow('unknown part "Button"');
    expect(calls).toHaveLength(0);
  });

  it('drops actions without url (send_card is fire-and-forget; non-URL buttons would have nowhere to land)', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
    });
    await bridge.deliver('discord:guild:chan', null, {
      kind: 'chat-sdk',
      content: {
        type: 'card',
        card: {
          title: 'Card',
          description: 'has only label-only actions',
          actions: [{ label: 'Add' }, { label: 'Skip' }],
        },
      },
    });
    expect(calls).toHaveLength(1);
    // Cast through the public Card shape to read the children we set
    const msg = calls[0].message as { card?: { children?: Array<{ type?: string }> } };
    const childTypes = (msg.card?.children ?? []).map((c) => c.type);
    expect(childTypes).not.toContain('actions');
  });

  it('renders url actions as link buttons inside an Actions row', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
    });
    await bridge.deliver('discord:guild:chan', null, {
      kind: 'chat-sdk',
      content: {
        type: 'card',
        card: {
          title: 'Docs',
          actions: [{ label: 'Open', url: 'https://example.com' }, { label: 'No-link' }],
        },
      },
    });
    const msg = calls[0].message as {
      card?: { children?: Array<{ type?: string; children?: Array<{ type?: string; url?: string }> }> };
    };
    const actionsRow = msg.card?.children?.find((c) => c.type === 'actions');
    expect(actionsRow).toBeDefined();
    const buttons = actionsRow?.children ?? [];
    expect(buttons).toHaveLength(1);
    expect(buttons[0].type).toBe('link-button');
    expect(buttons[0].url).toBe('https://example.com');
  });

  it('skips delivery when the card has neither title nor body content', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
    });
    const id = await bridge.deliver('telegram:42', null, {
      kind: 'chat-sdk',
      content: { type: 'card', card: {} },
    });
    expect(id).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('falls through to the text branch for non-card chat-sdk payloads (no regression)', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
    });
    await bridge.deliver('telegram:42', null, {
      kind: 'chat-sdk',
      content: { text: 'plain hello' },
    });
    expect(calls).toHaveLength(1);
    const msg = calls[0].message as { markdown?: string };
    expect(msg.markdown).toBe('plain hello');
  });
});

describe('createChatSdkBridge.deliver — plain-text fallback on formatting rejection', () => {
  // Regression: Telegram rejects messages whose rendered MarkdownV2 has
  // unbalanced entities ("can't parse entities"). Retrying the identical
  // payload can never succeed, so the reply was silently dropped after the
  // delivery retries — the agent believed it had replied. With
  // shouldFallbackToPlainText configured, the bridge re-posts the chunk as
  // raw text instead.
  const entityError = () =>
    new Error("Bad Request: can't parse entities: Can't find end of Underline entity at byte offset 1712");
  const isEntityError = (err: unknown) => err instanceof Error && /can't parse entities/i.test(err.message);

  it('re-posts as raw text when the adapter rejects the formatted message', async () => {
    const calls: PostCall[] = [];
    const postMessage = async (threadId: string, message: AdapterPostableMessage): Promise<RawMessage<unknown>> => {
      calls.push({ threadId, message });
      if (typeof message === 'object' && message !== null && 'markdown' in message) throw entityError();
      return { id: 'msg-plain', threadId, raw: {} };
    };
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
      shouldFallbackToPlainText: isEntityError,
    });
    const id = await bridge.deliver('telegram:42', null, {
      kind: 'chat-sdk',
      content: { text: '*7. *broken nesting**' },
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].message).toEqual({ markdown: '*7. *broken nesting**' });
    expect(calls[1].message).toEqual({ raw: '*7. *broken nesting**' });
    expect(id).toBe('msg-plain');
  });

  it('rethrows non-matching errors so the normal delivery retry path still applies', async () => {
    const postMessage = async (): Promise<RawMessage<unknown>> => {
      throw new Error('socket hang up');
    };
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
      shouldFallbackToPlainText: isEntityError,
    });
    await expect(bridge.deliver('telegram:42', null, { kind: 'chat-sdk', content: { text: 'hello' } })).rejects.toThrow(
      'socket hang up',
    );
  });

  it('rethrows when no fallback predicate is configured (existing behavior)', async () => {
    const postMessage = async (): Promise<RawMessage<unknown>> => {
      throw entityError();
    };
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
    });
    await expect(bridge.deliver('telegram:42', null, { kind: 'chat-sdk', content: { text: 'hello' } })).rejects.toThrow(
      /can't parse entities/,
    );
  });
});
