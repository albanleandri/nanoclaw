/**
 * Channel registration through a dedicated approvals bot, with the real DM
 * resolver, router and permission hooks. Sibling suites mock user-dm.js, so
 * only this one catches a follow-up card or name prompt sent to the wrong bot,
 * or the approvals-only router drop swallowing the approver's name reply.
 */
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelAdapter } from '../../channels/adapter.js';
import {
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from '../../channels/channel-registry.js';
import { createAgentGroup, getAllAgentGroups } from '../../db/agent-groups.js';
import { getDb } from '../../db/connection.js';
import { closeDb, initTestDb, runMigrations } from '../../db/index.js';
import { getMessagingGroupAgents, getMessagingGroupByPlatform } from '../../db/messaging-groups.js';
import { getResponseHandlers } from '../../response-registry.js';
import { routeInbound } from '../../router.js';
import { grantRole } from './db/user-roles.js';
import { upsertUser } from './db/users.js';
import './index.js';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

const { deliver } = vi.hoisted(() => ({ deliver: vi.fn() }));
vi.mock('../../delivery.js', () => ({ getDeliveryAdapter: () => ({ deliver }) }));

vi.mock('../../config.js', async () => ({
  ...(await vi.importActual('../../config.js')),
  DATA_DIR: '/tmp/nanoclaw-test-approvals-bot-flow/data',
  GROUPS_DIR: '/tmp/nanoclaw-test-approvals-bot-flow/groups',
}));

const TEST_DIR = '/tmp/nanoclaw-test-approvals-bot-flow';
const OWNER_DM = ['telegram_approvals', 'telegram:42'];

function now(): string {
  return new Date().toISOString();
}

function mount(channelType: string, extra: Partial<ChannelAdapter> = {}): void {
  const adapter: ChannelAdapter = {
    name: channelType,
    channelType,
    supportsThreads: false,
    async setup() {},
    async teardown() {},
    isConnected: () => true,
    async deliver() {
      return undefined;
    },
    openDM: async (handle) => `telegram:${handle}`,
    ...extra,
  };
  registerChannelAdapter(channelType, { factory: () => adapter });
}

function message(channelType: string, userId: string, text: string) {
  return routeInbound({
    channelType,
    platformId: `telegram:${userId}`,
    threadId: null,
    message: {
      id: `msg-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'chat-sdk',
      content: JSON.stringify({ text, author: { userId, fullName: `User ${userId}` } }),
      timestamp: now(),
      isMention: true,
      isGroup: false,
    },
  });
}

async function click(value: string, userId = '42'): Promise<void> {
  const questionId = getMessagingGroupByPlatform('telegram', 'telegram:777')!.id;
  for (const handler of getResponseHandlers()) {
    const claimed = await handler({
      questionId,
      value,
      userId,
      channelType: 'telegram_approvals',
      platformId: `telegram:${userId}`,
      threadId: null,
    });
    if (claimed) return;
  }
  throw new Error('click was not claimed');
}

function sent(): Array<{ to: string[]; body: { text?: string; title?: string } }> {
  return deliver.mock.calls.map(([channel, platformId, , , content]) => ({
    to: [channel, platformId],
    body: JSON.parse(content as string),
  }));
}

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  runMigrations(initTestDb());
  deliver.mockReset().mockResolvedValue('platform-message');

  createAgentGroup({ id: 'ag-1', name: 'Andy', folder: 'andy', agent_provider: null, created_at: now() });
  upsertUser({ id: 'telegram:42', kind: 'telegram', display_name: 'Owner', created_at: now() });
  grantRole({ user_id: 'telegram:42', role: 'owner', agent_group_id: null, granted_by: null, granted_at: now() });

  mount('telegram');
  mount('telegram_approvals', { approvalsFor: 'telegram' });
  await initChannelAdapters(() => ({
    conversations: [],
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  }));

  // A stranger DMs the main bot, which raises the registration card.
  await message('telegram', '777', 'hello');
  await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
});

afterEach(async () => {
  await teardownChannelAdapters();
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('channel registration through the approvals bot', () => {
  it('sends the card and the agent-selection follow-up to the approvals bot', async () => {
    await click('choose_existing');

    expect(sent().map((s) => s.to)).toEqual([OWNER_DM, OWNER_DM]);
    expect(sent()[1].body.title).toContain('Choose an agent');
  });

  it('creates an agent from a name typed to the approvals bot', async () => {
    await click('new_agent');
    await message('telegram_approvals', '42', 'Research Helper');

    const created = getAllAgentGroups().find((g) => g.name === 'Research Helper');
    expect(created).toBeDefined();
    const origin = getMessagingGroupByPlatform('telegram', 'telegram:777')!;
    expect(getMessagingGroupAgents(origin.id).map((a) => a.agent_group_id)).toEqual([created!.id]);
    expect(sent().map((s) => s.to)).toEqual([OWNER_DM, OWNER_DM, OWNER_DM]);
    expect(sent()[2].body.text).toContain('Research Helper');

    // The prompt is one-shot: later text goes nowhere.
    await message('telegram_approvals', '42', 'Another Name');
    expect(getAllAgentGroups()).toHaveLength(2);
    expect(deliver).toHaveBeenCalledTimes(3);
  });

  it('ignores clicks and name replies from anyone but the approver', async () => {
    await click('new_agent', '777');
    expect(deliver).toHaveBeenCalledTimes(1);

    await click('new_agent');
    await message('telegram_approvals', '777', 'Hijacked');

    expect(getAllAgentGroups().map((g) => g.id)).toEqual(['ag-1']);
    expect(getMessagingGroupByPlatform('telegram_approvals', 'telegram:777')).toBeUndefined();
    const pending = getDb().prepare('SELECT COUNT(*) AS c FROM pending_channel_approvals').get() as { c: number };
    expect(pending.c).toBe(1);
  });
});
