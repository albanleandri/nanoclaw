/**
 * An approvals-only bot must never reach an agent or raise a
 * channel-registration card; either would spend tokens or spam the approver.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { ChannelAdapter } from './channels/adapter.js';
import { initChannelAdapters, registerChannelAdapter, teardownChannelAdapters } from './channels/channel-registry.js';
import { closeDb, initTestDb, runMigrations } from './db/index.js';
import { getMessagingGroupByPlatform } from './db/messaging-groups.js';
import { routeInbound, setChannelRequestGate } from './router.js';

beforeEach(() => {
  runMigrations(initTestDb());
});

afterEach(async () => {
  await teardownChannelAdapters();
  closeDb();
});

it('drops ordinary messages to an approvals-only channel', async () => {
  const gate = vi.fn(async () => {});
  setChannelRequestGate(gate);
  for (const [channelType, approvalsFor] of [
    ['telegram', undefined],
    ['telegram_approvals', 'telegram'],
  ] as const) {
    const adapter: ChannelAdapter = {
      name: channelType,
      channelType,
      approvalsFor,
      supportsThreads: false,
      async setup() {},
      async teardown() {},
      isConnected: () => true,
      async deliver() {
        return undefined;
      },
    };
    registerChannelAdapter(channelType, { factory: () => adapter });
  }
  await initChannelAdapters(() => ({
    conversations: [],
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  }));
  const send = (channelType: string) =>
    routeInbound({
      channelType,
      platformId: 'telegram:42',
      threadId: null,
      message: {
        id: `m-${channelType}`,
        kind: 'chat-sdk',
        content: JSON.stringify({ text: '/start', author: { userId: '42' } }),
        timestamp: new Date().toISOString(),
        isMention: true,
        isGroup: false,
      },
    });

  await send('telegram_approvals');
  expect(gate).not.toHaveBeenCalled();
  expect(getMessagingGroupByPlatform('telegram_approvals', 'telegram:42')).toBeUndefined();

  await send('telegram');
  expect(gate).toHaveBeenCalledOnce();
});
