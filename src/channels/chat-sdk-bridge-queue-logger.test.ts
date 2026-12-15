/** Drive the real Chat SDK queue so its loss events cross the bridge logger. */
import { Message, type Adapter } from 'chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log } from '../log.js';
import type { ChannelSetup } from './adapter.js';
import { createChatSdkBridge } from './chat-sdk-bridge.js';

vi.mock('../webhook-server.js', () => ({
  registerWebhookAdapter: vi.fn(),
}));

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

interface ChatDriver {
  processMessage(adapter: Adapter, threadId: string, message: Message): Promise<void>;
}

function makeStubAdapter(): { adapter: Adapter; chat: () => ChatDriver } {
  let captured: ChatDriver | null = null;
  const adapter = {
    name: 'queue-test',
    initialize: async (chat: ChatDriver) => {
      captured = chat;
    },
    channelIdFromThreadId: (threadId: string) => threadId,
  } as unknown as Adapter;
  return {
    adapter,
    chat: () => {
      if (!captured) throw new Error('adapter not initialized');
      return captured;
    },
  };
}

function queuedMessage(id: string, threadId: string, text: string): Message {
  return new Message({
    id,
    threadId,
    text,
    formatted: { type: 'root', children: [] },
    raw: {},
    author: { userId: 'U1', userName: 'human', fullName: 'A Human', isBot: false, isMe: false },
    metadata: { dateSent: new Date('2026-01-01T00:00:00.000Z'), edited: false },
    attachments: [],
    isMention: false,
  });
}

function holdingHost() {
  const seen: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let started = () => {};
  const firstStarted = new Promise<void>((resolve) => (started = resolve));
  const host: ChannelSetup = {
    onInbound: async (_platformId, _threadId, message) => {
      seen.push(message.id);
      if (seen.length > 1) return;
      started();
      await held;
    },
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  };
  return { host, seen, firstStarted, release: () => release() };
}

beforeEach(async () => {
  vi.mocked(log.warn).mockClear();
  const { initTestDb } = await import('../db/connection.js');
  const { runMigrations } = await import('../db/migrations/index.js');
  await runMigrations(await initTestDb());
});

afterEach(async () => {
  vi.useRealTimers();
  const { closeDb } = await import('../db/connection.js');
  await closeDb();
});

describe('Chat SDK queue loss logging', () => {
  const threadId = 'queue-test:room-1';

  it('warns when older held messages are passed over for the newest', async () => {
    const { adapter, chat } = makeStubAdapter();
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, concurrency: 'queue' });
    const { host, seen, firstStarted, release } = holdingHost();
    await bridge.setup(host);

    const first = chat().processMessage(adapter, threadId, queuedMessage('m1', threadId, 'first secret'));
    await firstStarted;
    await chat().processMessage(adapter, threadId, queuedMessage('m2', threadId, 'second secret'));
    await chat().processMessage(adapter, threadId, queuedMessage('m3', threadId, 'third secret'));
    release();
    await first;

    expect(seen).toEqual(['m1', 'm3']);
    expect(log.warn).toHaveBeenCalledWith('chat-sdk: message-dequeued', {
      threadId,
      messageId: 'm3',
      skippedCount: 1,
    });
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain('secret');
    await bridge.teardown();
  });

  it('warns when a held message expires', async () => {
    const { adapter, chat } = makeStubAdapter();
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, concurrency: 'queue' });
    const { host, seen, firstStarted, release } = holdingHost();
    await bridge.setup(host);
    vi.useFakeTimers();

    const first = chat().processMessage(adapter, threadId, queuedMessage('m1', threadId, 'first secret'));
    await firstStarted;
    await chat().processMessage(adapter, threadId, queuedMessage('m2', threadId, 'second secret'));
    // Chat SDK 4.47 renews the held queue lock every 10 seconds and refuses
    // to drain after ownership lapses. Advance the heartbeat timers as well
    // as the clock so the queued entry expires under a still-owned lock.
    await vi.advanceTimersByTimeAsync(90_001);
    release();
    await first;

    expect(seen).toEqual(['m1']);
    expect(log.warn).toHaveBeenCalledWith('chat-sdk: message-expired', {
      threadId,
      messageId: 'm2',
    });
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain('secret');
    await bridge.teardown();
  });
});
