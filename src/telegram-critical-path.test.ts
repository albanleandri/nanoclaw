import { createTelegramAdapter } from '@chat-adapter/telegram';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DIR, mockWakeContainer, mockIsContainerRunning } = vi.hoisted(() => ({
  TEST_DIR: '/tmp/nanoclaw-test-telegram-critical-path',
  mockWakeContainer: vi.fn(),
  mockIsContainerRunning: vi.fn(),
}));

vi.mock('./container-runner.js', () => ({
  wakeContainer: (...args: unknown[]) => mockWakeContainer(...args),
  isContainerRunning: (...args: unknown[]) => mockIsContainerRunning(...args),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});

vi.mock('./webhook-server.js', () => ({ registerWebhookAdapter: vi.fn() }));

import { createChatSdkBridge } from './channels/chat-sdk-bridge.js';
import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  initTestDb,
  runMigrations,
} from './db/index.js';
import { getSession, updateSession } from './db/sessions.js';
import { grantRole } from './modules/permissions/db/user-roles.js';
import { getUser, upsertUser } from './modules/permissions/db/users.js';
import { deliverSessionMessages, setDeliveryAdapter } from './delivery.js';
import { _sweepSessionForTesting } from './host-sweep.js';
import { resetCommandInterceptorForTesting, routeInbound, setCommandInterceptor } from './router.js';
import { inboundDbPath, outboundDbPath, resolveSession, sessionDir } from './session-manager.js';
import { log } from './log.js';

function now(): string {
  return new Date().toISOString();
}

function seedTelegramMain(channelType = 'telegram', platformId = '6413334350'): void {
  createAgentGroup({
    id: 'ag-telegram',
    name: 'Telegram Main',
    folder: 'telegram-main',
    agent_provider: null,
    created_at: now(),
  });
  createMessagingGroup({
    id: 'mg-telegram',
    channel_type: channelType,
    platform_id: platformId,
    name: 'Main Telegram',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  createMessagingGroupAgent({
    id: 'mga-telegram',
    messaging_group_id: 'mg-telegram',
    agent_group_id: 'ag-telegram',
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: 'shared',
    priority: 0,
    created_at: now(),
  });
}

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = initTestDb();
  runMigrations(db);
  mockWakeContainer.mockReset();
  mockWakeContainer.mockResolvedValue(true);
  mockIsContainerRunning.mockReset();
  mockIsContainerRunning.mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetCommandInterceptorForTesting();
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

async function receiveTelegramDocument(filename: string, download: () => Response) {
  const channelType = 'telegram_codex';
  seedTelegramMain(channelType, 'telegram:42');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.endsWith('/getMe')) {
        return Response.json({ ok: true, result: { id: 1, is_bot: true, username: 'test_bot' } });
      }
      if (url.endsWith('/getFile')) {
        return Response.json({ ok: true, result: { file_path: 'documents/fixture' } });
      }
      if (url.endsWith('/documents/fixture')) return download();
      if (url.endsWith('/sendChatAction')) return Response.json({ ok: true, result: true });
      throw new Error('Unexpected request in Telegram fixture');
    }),
  );
  const adapter = createTelegramAdapter({ botToken: 'test-token', mode: 'webhook', secretToken: 'test-secret' });
  const bridge = createChatSdkBridge({ adapter, supportsThreads: false });
  await bridge.setup({
    onInbound: (platformId, threadId, message) =>
      routeInbound({
        channelType,
        platformId,
        threadId,
        message: { ...message, content: JSON.stringify(message.content) },
      }),
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  });
  try {
    const pending: Promise<unknown>[] = [];
    const response = await adapter.handleWebhook(
      new Request('https://example.test/telegram', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'test-secret' },
        body: JSON.stringify({
          update_id: 1,
          message: {
            message_id: 2,
            date: 1700000000,
            chat: { id: 42, type: 'private' },
            from: { id: 42, is_bot: false, first_name: 'Tester' },
            caption: 'Attachment regression fixture',
            document: { file_id: 'fixture', file_unique_id: 'fixture', file_name: filename },
          },
        }),
      }),
      { waitUntil: (task) => pending.push(task) },
    );
    expect(response.ok).toBe(true);
    for (const task of pending) await task;
    expect(mockWakeContainer).toHaveBeenCalledOnce();

    const [{ id, agent_group_id }] = mockWakeContainer.mock.calls[0];
    const db = new Database(inboundDbPath(agent_group_id, id), { readonly: true });
    try {
      const row = db.prepare('SELECT content FROM messages_in WHERE channel_type = ?').get(channelType) as {
        content: string;
      };
      return { workspace: sessionDir(agent_group_id, id), content: JSON.parse(row.content) };
    } finally {
      db.close();
    }
  } finally {
    await bridge.teardown();
  }
}

describe('Telegram Codex attachment ingress', () => {
  it.each([
    ['fixture.md', Buffer.from('# Attachment fixture\r\n\r\nGrüezi 🌍\r\n'.repeat(100))],
    ['fixture.bin', Buffer.from([0x00, 0x7f, 0x80, 0xff, 0x0d, 0x0a])],
  ])('persists %s byte for byte from the Telegram download', async (filename, bytes) => {
    const { workspace, content } = await receiveTelegramDocument(filename, () => new Response(Uint8Array.from(bytes)));
    const [attachment] = content.attachments;
    expect(attachment.name).toBe(filename);
    expect(attachment.localPath).toMatch(/^inbox\//);
    expect(attachment).not.toHaveProperty('data');
    const saved = fs.readFileSync(path.join(workspace, attachment.localPath));
    expect(saved).toEqual(bytes);
  });

  const backing = Uint8Array.of(0xee, 0xee, 0x00, 0x80, 0xff, 0x0d, 0xee, 0xee);
  it.each([
    ['Buffer', Buffer.from(backing.buffer, 2, 4)],
    ['Uint8Array', backing.subarray(2, 6)],
    ['Uint16Array', new Uint16Array(backing.buffer, 2, 2)],
    ['DataView', new DataView(backing.buffer, 2, 4)],
  ])('persists only the visible bytes of a %s payload', async (_label, payload) => {
    const { workspace, content } = await receiveTelegramDocument('view.bin', () => {
      // Inject an alternate adapter result via the SDK's body-less response path.
      const response = new Response(null);
      vi.spyOn(response, 'arrayBuffer').mockResolvedValue(payload as unknown as ArrayBuffer);
      return response;
    });
    const saved = fs.readFileSync(path.join(workspace, content.attachments[0].localPath));
    expect(saved).toEqual(Buffer.from([0x00, 0x80, 0xff, 0x0d]));
  });

  it.each([
    ['an untagged string that looks like base64', () => 'AAEC/w=='],
    ['an object with a toString method', () => ({ toString: () => 'AAEC/w==' })],
    ['a null payload', () => null],
    [
      'a failed download',
      () => {
        throw new Error('test-only credential-bearing URL and response content');
      },
    ],
  ])('keeps the message and skips the file for %s', async (_label, payload) => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const { workspace, content } = await receiveTelegramDocument('rejected.bin', () => {
      const response = new Response(null);
      vi.spyOn(response, 'arrayBuffer').mockImplementation(async () => payload() as ArrayBuffer);
      return response;
    });
    expect(content.text).toBe('Attachment regression fixture');
    expect(content.attachments).toEqual([{ name: 'rejected.bin', type: 'file' }]);
    expect(fs.existsSync(path.join(workspace, 'inbox'))).toBe(false);
    const attachmentWarnings = warn.mock.calls.filter(([message]) => String(message).includes('attachment'));
    expect(attachmentWarnings).toEqual([['Failed to download or encode attachment', { type: 'file' }]]);
  });

  it('does not save a Telegram file rejected by the download size limit', async () => {
    const { workspace, content } = await receiveTelegramDocument(
      'oversized.bin',
      () => new Response(null, { headers: { 'content-length': String(25 * 1024 * 1024 + 1) } }),
    );
    expect(content.attachments).toEqual([{ name: 'oversized.bin', type: 'file' }]);
    expect(fs.existsSync(path.join(workspace, 'inbox'))).toBe(false);
  });
});

describe('Telegram main receive/reply critical path', () => {
  it('treats a dedicated Telegram bot alias as the same known owner identity', async () => {
    createAgentGroup({
      id: 'ag-lumo',
      name: 'Telegram Lumo',
      folder: 'telegram-lumo',
      agent_provider: 'opencode',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-lumo',
      channel_type: 'telegram_lumo',
      platform_id: 'telegram:6413334350',
      name: 'Lumo Telegram',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    createMessagingGroupAgent({
      id: 'mga-lumo',
      messaging_group_id: 'mg-lumo',
      agent_group_id: 'ag-lumo',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'known',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });
    upsertUser({ id: 'telegram:6413334350', kind: 'telegram', display_name: 'Owner', created_at: now() });
    grantRole({
      user_id: 'telegram:6413334350',
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    await routeInbound({
      channelType: 'telegram_lumo',
      platformId: 'telegram:6413334350',
      threadId: null,
      message: {
        id: '6413334350:3001',
        kind: 'chat-sdk',
        content: JSON.stringify({
          text: 'test',
          senderId: 'telegram_lumo:6413334350',
          senderName: 'Owner',
          author: { userId: 'telegram_lumo:6413334350', fullName: 'Owner' },
        }),
        timestamp: now(),
        isMention: true,
        isGroup: false,
      },
    });

    expect(mockWakeContainer).toHaveBeenCalledOnce();
    expect(getUser('telegram:6413334350')).toMatchObject({ kind: 'telegram' });
    expect(getUser('telegram_lumo:6413334350')).toBeUndefined();
    const session = getSession((mockWakeContainer.mock.calls[0]?.[0] as { id: string }).id);
    expect(session?.agent_group_id).toBe('ag-lumo');
  });

  it('routes an inbound Telegram message into the session DB and wakes the agent', async () => {
    seedTelegramMain();

    await routeInbound({
      channelType: 'telegram',
      platformId: '6413334350',
      threadId: null,
      message: {
        id: '6413334350:2001',
        kind: 'chat-sdk',
        content: JSON.stringify({ text: '/screen-market' }),
        timestamp: now(),
      },
    });

    const session = getSession((mockWakeContainer.mock.calls[0]?.[0] as { id: string }).id);
    expect(session).toBeDefined();
    expect(session?.thread_id).toBeNull();
    expect(mockWakeContainer).toHaveBeenCalledOnce();

    const db = new Database(inboundDbPath('ag-telegram', session!.id), { readonly: true });
    const row = db
      .prepare('SELECT id, kind, status, channel_type, platform_id, thread_id, trigger FROM messages_in')
      .get() as {
      id: string;
      kind: string;
      status: string;
      channel_type: string | null;
      platform_id: string | null;
      thread_id: string | null;
      trigger: number;
    };
    db.close();

    const outDb = new Database(outboundDbPath('ag-telegram', session!.id), { readonly: true });
    const ack = outDb.prepare('SELECT kind, channel_type, platform_id, thread_id, content FROM messages_out').get() as {
      kind: string;
      channel_type: string | null;
      platform_id: string | null;
      thread_id: string | null;
      content: string;
    };
    outDb.close();
    expect(ack).toMatchObject({
      kind: 'chat',
      channel_type: 'telegram',
      platform_id: '6413334350',
      thread_id: null,
    });
    expect(JSON.parse(ack.content).text).toBe('Opening screen-market options...');

    expect(row).toMatchObject({
      id: '6413334350:2001:ag-telegram',
      kind: 'chat-sdk',
      status: 'pending',
      channel_type: 'telegram',
      platform_id: '6413334350',
      thread_id: null,
      trigger: 1,
    });
  });

  it('lets a host command interceptor consume exact /screen-market before inbound write or wake', async () => {
    seedTelegramMain();
    const consumed: string[] = [];
    setCommandInterceptor(async ({ text }) => {
      if (text.trim().toLowerCase() !== '/screen-market') return false;
      consumed.push(text);
      return true;
    });

    await routeInbound({
      channelType: 'telegram',
      platformId: '6413334350',
      threadId: null,
      message: {
        id: '6413334350:2001-host-guided',
        kind: 'chat-sdk',
        content: JSON.stringify({ text: '/screen-market' }),
        timestamp: now(),
      },
    });

    const session = getSession(resolveSession('ag-telegram', 'mg-telegram', null, 'shared').session.id);
    expect(session).toBeDefined();
    expect(consumed).toEqual(['/screen-market']);
    expect(mockWakeContainer).not.toHaveBeenCalled();

    const db = new Database(inboundDbPath('ag-telegram', session!.id), { readonly: true });
    const inboundCount = (db.prepare('SELECT COUNT(*) AS count FROM messages_in').get() as { count: number }).count;
    db.close();
    expect(inboundCount).toBe(0);

    const outDb = new Database(outboundDbPath('ag-telegram', session!.id), { readonly: true });
    const outboundCount = (outDb.prepare('SELECT COUNT(*) AS count FROM messages_out').get() as { count: number })
      .count;
    outDb.close();
    expect(outboundCount).toBe(0);
  });

  it('does not write a host-side screen acknowledgement while the container is already running', async () => {
    seedTelegramMain();
    mockIsContainerRunning.mockReturnValue(true);

    await routeInbound({
      channelType: 'telegram',
      platformId: '6413334350',
      threadId: null,
      message: {
        id: '6413334350:2002',
        kind: 'chat-sdk',
        content: JSON.stringify({ text: '/screen-market' }),
        timestamp: now(),
      },
    });

    const session = getSession((mockWakeContainer.mock.calls[0]?.[0] as { id: string }).id);
    expect(session).toBeDefined();

    const outDb = new Database(outboundDbPath('ag-telegram', session!.id), { readonly: true });
    const count = (outDb.prepare('SELECT COUNT(*) AS count FROM messages_out').get() as { count: number }).count;
    outDb.close();

    expect(count).toBe(0);
  });

  it('host sweep wakes due Telegram work even when central DB has stale container_status=running', async () => {
    seedTelegramMain();
    const { session } = resolveSession('ag-telegram', 'mg-telegram', null, 'shared');
    updateSession(session.id, { container_status: 'running' });

    const inDb = new Database(inboundDbPath('ag-telegram', session.id));
    inDb
      .prepare(
        "INSERT INTO messages_in (id, seq, kind, timestamp, status, content, trigger) VALUES ('tg-pending:ag-telegram', 2, 'chat-sdk', datetime('now'), 'pending', ?, 1)",
      )
      .run(JSON.stringify({ text: 'are you there?' }));
    inDb.close();

    const staleSession = getSession(session.id)!;
    expect(staleSession.container_status).toBe('running');
    mockIsContainerRunning.mockReturnValue(false);

    await _sweepSessionForTesting(staleSession);

    expect(mockIsContainerRunning).toHaveBeenCalledWith(session.id);
    expect(mockWakeContainer).toHaveBeenCalledWith(expect.objectContaining({ id: session.id }));
  });

  it('delivers a Telegram reply and records the platform message id to prevent duplicate sends', async () => {
    seedTelegramMain();
    const { session } = resolveSession('ag-telegram', 'mg-telegram', null, 'shared');
    const outDb = new Database(outboundDbPath('ag-telegram', session.id));
    outDb
      .prepare(
        "INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, thread_id, content) VALUES ('out-tg-1', datetime('now'), 'chat', '6413334350', 'telegram', NULL, ?)",
      )
      .run(JSON.stringify({ text: 'I am here' }));
    outDb.close();

    const delivered: string[] = [];
    setDeliveryAdapter({
      async deliver(channelType, platformId, threadId, kind, content) {
        delivered.push(JSON.stringify({ channelType, platformId, threadId, kind, content }));
        return '6413334350:2002';
      },
    });

    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    expect(delivered).toHaveLength(1);
    const inDb = new Database(inboundDbPath('ag-telegram', session.id), { readonly: true });
    const delivery = inDb.prepare('SELECT * FROM delivered WHERE message_out_id = ?').get('out-tg-1') as {
      platform_message_id: string;
      status: string;
    };
    inDb.close();
    expect(delivery).toMatchObject({ platform_message_id: '6413334350:2002', status: 'delivered' });
  });
});
