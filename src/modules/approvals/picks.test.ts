/**
 * Tests for pickApprover + pickApprovalDelivery — the approver-selection
 * half of what used to live in src/access.ts. Moved here in PR #7 alongside
 * the approvals re-tier.
 */
import { beforeEach, afterEach, describe, expect, it } from 'vitest';

import type { ChannelAdapter, OutboundMessage } from '../../channels/adapter.js';
import {
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from '../../channels/channel-registry.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { createUser } from '../permissions/db/users.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { pickApprovalDelivery, pickApprover } from './primitive.js';

function now(): string {
  return new Date().toISOString();
}

beforeEach(() => {
  const db = initTestDb();
  runMigrations(db);
});

afterEach(async () => {
  await teardownChannelAdapters();
  closeDb();
});

async function mountMockAdapter(
  channelType: string,
  openDM?: (handle: string) => Promise<string>,
  approvalsFor?: string,
): Promise<{ delivered: OutboundMessage[]; openDMCalls: string[] }> {
  const delivered: OutboundMessage[] = [];
  const openDMCalls: string[] = [];
  const adapter: ChannelAdapter = {
    name: channelType,
    channelType,
    supportsThreads: false,
    approvalsFor,
    async setup() {},
    async teardown() {},
    isConnected() {
      return true;
    },
    async deliver(_platformId, _threadId, message) {
      delivered.push(message);
      return undefined;
    },
    async setTyping() {},
  };
  if (openDM) {
    adapter.openDM = async (handle: string) => {
      openDMCalls.push(handle);
      return openDM(handle);
    };
  }
  registerChannelAdapter(channelType, { factory: () => adapter });
  await initChannelAdapters(() => ({
    conversations: [],
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  }));
  return { delivered, openDMCalls };
}

function seedAgentGroup(id: string): void {
  createAgentGroup({
    id,
    name: id.toUpperCase(),
    folder: id,
    agent_provider: null,
    created_at: now(),
  });
}

function seedUser(id: string, kind: string): void {
  createUser({ id, kind, display_name: null, created_at: now() });
}

describe('pickApprover', () => {
  beforeEach(() => {
    seedAgentGroup('ag-1');
    seedAgentGroup('ag-2');
  });

  it('prefers scoped admins, then globals, then owners — deduplicated', () => {
    seedUser('u-owner', 'telegram');
    seedUser('u-ga', 'telegram');
    seedUser('u-sa', 'telegram');
    grantRole({ user_id: 'u-owner', role: 'owner', agent_group_id: null, granted_by: null, granted_at: now() });
    grantRole({ user_id: 'u-ga', role: 'admin', agent_group_id: null, granted_by: null, granted_at: now() });
    grantRole({ user_id: 'u-sa', role: 'admin', agent_group_id: 'ag-1', granted_by: null, granted_at: now() });

    expect(pickApprover('ag-1')).toEqual(['u-sa', 'u-ga', 'u-owner']);
    expect(pickApprover('ag-2')).toEqual(['u-ga', 'u-owner']);
    expect(pickApprover(null)).toEqual(['u-ga', 'u-owner']);
  });

  it('returns empty list when nobody is privileged', () => {
    expect(pickApprover('ag-1')).toEqual([]);
  });
});

describe('pickApprovalDelivery', () => {
  beforeEach(() => {
    seedAgentGroup('ag-1');
  });

  it('returns the first reachable approver', async () => {
    await mountMockAdapter('telegram');
    seedUser('telegram:111', 'telegram');
    seedUser('telegram:222', 'telegram');

    const result = await pickApprovalDelivery(['telegram:111', 'telegram:222'], 'telegram');
    expect(result?.userId).toBe('telegram:111');
    expect(result?.messagingGroup.platform_id).toBe('111');
  });

  it('prefers same-channel-kind approver on tie-break', async () => {
    await mountMockAdapter('telegram');
    await mountMockAdapter('discord', async (h) => `dm-${h}`);
    seedUser('telegram:111', 'telegram');
    seedUser('discord:222', 'discord');

    const result = await pickApprovalDelivery(['telegram:111', 'discord:222'], 'discord');
    expect(result?.userId).toBe('discord:222');
  });

  it('falls through to any reachable approver when none match origin', async () => {
    await mountMockAdapter('telegram');
    seedUser('telegram:111', 'telegram');

    const result = await pickApprovalDelivery(['telegram:111'], 'discord');
    expect(result?.userId).toBe('telegram:111');
  });

  it('sends every origin to the dedicated approvals bot, including requests without one', async () => {
    await mountMockAdapter('telegram');
    await mountMockAdapter('telegram_codex');
    await mountMockAdapter('telegram_approvals', async (h) => `telegram:${h}`, 'telegram');
    seedUser('telegram:111', 'telegram');
    seedUser('telegram_codex:111', 'telegram_codex');

    for (const origin of ['telegram', 'telegram_codex', 'telegram_lumo', 'signal', '']) {
      const result = await pickApprovalDelivery(['telegram:111', 'telegram_codex:111'], origin);
      expect(result?.userId).toBe('telegram:111');
      expect(result?.messagingGroup).toMatchObject({
        channel_type: 'telegram_approvals',
        platform_id: 'telegram:111',
      });
    }
  });

  it('reaches an approver stored under a per-bot Telegram identity', async () => {
    await mountMockAdapter('telegram_codex');
    await mountMockAdapter('telegram_approvals', async (h) => `telegram:${h}`, 'telegram');
    seedUser('telegram_codex:111', 'telegram_codex');

    const result = await pickApprovalDelivery(['telegram_codex:111'], 'telegram_codex');
    expect(result?.messagingGroup).toMatchObject({ channel_type: 'telegram_approvals', platform_id: 'telegram:111' });
  });

  it('falls back to ordinary routing when the approvals bot cannot reach the approver', async () => {
    await mountMockAdapter('telegram');
    await mountMockAdapter(
      'telegram_approvals',
      async () => {
        throw new Error('chat not found');
      },
      'telegram',
    );
    seedUser('telegram:111', 'telegram');

    const result = await pickApprovalDelivery(['telegram:111'], 'telegram');
    expect(result?.messagingGroup.channel_type).toBe('telegram');
  });

  it('restores ordinary routing when the approvals bot is removed, despite its cached DM', async () => {
    await mountMockAdapter('telegram');
    await mountMockAdapter('telegram_approvals', async (h) => `telegram:${h}`, 'telegram');
    seedUser('telegram:111', 'telegram');
    const before = await pickApprovalDelivery(['telegram:111'], '');
    expect(before?.messagingGroup.channel_type).toBe('telegram_approvals');

    await teardownChannelAdapters();
    registerChannelAdapter('telegram_approvals', { factory: () => null });
    await mountMockAdapter('telegram');
    const after = await pickApprovalDelivery(['telegram:111'], '');
    expect(after?.messagingGroup.channel_type).toBe('telegram');
  });

  it('does not use the approvals bot for an approver on another platform', async () => {
    await mountMockAdapter('signal');
    await mountMockAdapter('telegram_approvals', async (h) => `telegram:${h}`, 'telegram');
    seedUser('signal:111', 'signal');

    const result = await pickApprovalDelivery(['signal:111'], 'signal');
    expect(result?.messagingGroup.channel_type).toBe('signal');
  });

  it('returns null when nobody is reachable', async () => {
    seedUser('telegram:111', 'telegram');
    expect(await pickApprovalDelivery(['telegram:111'], 'telegram')).toBeNull();
  });
});
