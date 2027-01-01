/**
 * The bot token is the only switch for approvals routing. If the factory lost
 * the `approvalsFor` marker, cards would silently return to the agent chats and
 * messages to this bot would start reaching agents.
 */
import { afterEach, expect, it, vi } from 'vitest';

const { env } = vi.hoisted(() => ({ env: {} as Record<string, string> }));
vi.mock('../env.js', () => ({
  readEnvFile: (keys: string[]) => Object.fromEntries(keys.filter((k) => env[k]).map((k) => [k, env[k]])),
  readEnvFileByPrefix: (prefix: string) =>
    Object.fromEntries(Object.entries(env).filter(([key, value]) => key.startsWith(prefix) && value)),
}));
vi.mock('./chat-sdk-bridge.js', () => ({
  createChatSdkBridge: () => ({
    name: 'stub',
    channelType: 'stub',
    supportsThreads: false,
    setup: async () => {},
    teardown: async () => {},
    isConnected: () => true,
    deliver: async () => undefined,
    openDM: async (handle: string) => `telegram:${handle}`,
  }),
}));

import {
  getActiveAdapters,
  getChannelAdapter,
  initChannelAdapters,
  teardownChannelAdapters,
} from './channel-registry.js';
import './telegram.js';

const start = () =>
  initChannelAdapters(() => ({
    conversations: [],
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  }));

afterEach(async () => {
  await teardownChannelAdapters();
  for (const key of Object.keys(env)) delete env[key];
  vi.unstubAllGlobals();
});

it('marks only the approvals bot as approvals-only and checks its chat before use', async () => {
  const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify({ ok: false })));
  vi.stubGlobal('fetch', fetchMock);
  env.TELEGRAM_CLAUDE_BOT_TOKEN = '1:main';
  env.TELEGRAM_APPROVALS_BOT_TOKEN = '2:approvals';
  await start();

  expect(getActiveAdapters().map((a) => [a.channelType, a.approvalsFor])).toEqual([
    ['telegram', undefined],
    ['telegram_approvals', 'telegram'],
  ]);
  await expect(getChannelAdapter('telegram_approvals')!.openDM!('42')).rejects.toThrow('must message the bot first');
  expect(fetchMock.mock.calls.at(-1)![0]).toBe('https://api.telegram.org/bot2:approvals/getChat');
});

it('stays inactive without its token', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ ok: true, result: {} }))),
  );
  env.TELEGRAM_CLAUDE_BOT_TOKEN = '1:main';
  await start();
  expect(getChannelAdapter('telegram')).toBeDefined();
  expect(getChannelAdapter('telegram_approvals')).toBeUndefined();
});
