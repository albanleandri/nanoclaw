import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb, initTestDb } from './connection.js';
import { runMigrations } from './migrations/index.js';
import {
  claimChoiceInteraction,
  createChoiceInteraction,
  getChoiceInteraction,
  getChoiceInteractionByPublicId,
  listUnenqueuedChoiceAnswers,
  markChoiceEventEnqueued,
} from './choice-interactions.js';

const createdAt = '2026-11-28T10:00:00.000Z';

beforeEach(() => {
  const db = initTestDb();
  runMigrations(db);
  db.prepare("INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('ag-1', 'Quiz', 'quiz', ?)").run(
    createdAt,
  );
  db.prepare(
    `INSERT INTO messaging_groups (id, channel_type, platform_id, is_group, created_at)
     VALUES ('mg-1', 'telegram', 'telegram:42', 0, ?)`,
  ).run(createdAt);
  db.prepare("INSERT INTO users (id, kind, display_name, created_at) VALUES ('telegram:7', 'telegram', NULL, ?)").run(
    createdAt,
  );
  db.prepare(
    `INSERT INTO sessions
     (id, agent_group_id, messaging_group_id, thread_id, status, container_status, created_at)
     VALUES ('sess-1', 'ag-1', 'mg-1', NULL, 'active', 'stopped', ?)`,
  ).run(createdAt);
});

afterEach(closeDb);

function create(expiresAt = '2026-12-05T10:00:00.000Z') {
  expect(
    createChoiceInteraction({
      callback_token: 'opaque-token',
      interaction_id: 'linux-1',
      agent_group_id: 'ag-1',
      session_id: 'sess-1',
      messaging_group_id: 'mg-1',
      user_id: 'telegram:7',
      message_out_id: 'out-1',
      platform_message_id: 'telegram:42:99',
      channel_type: 'telegram',
      platform_id: 'telegram:42',
      thread_id: null,
      title: 'Linux Quiz',
      question: 'Pick one',
      options: [{ id: 'option-a', label: 'A', selectedLabel: 'A selected', value: 'answer_a' }],
      metadata: { item_id: 'linux-1' },
      expires_at: expiresAt,
      created_at: createdAt,
    }),
  ).toBe(true);
}

function claim(overrides: Partial<Parameters<typeof claimChoiceInteraction>[0]> = {}) {
  return claimChoiceInteraction({
    callbackToken: 'opaque-token',
    optionId: 'option-a',
    channelType: 'telegram',
    platformId: 'telegram:42',
    threadId: null,
    userId: 'telegram:7',
    platformMessageId: 'telegram:42:99',
    now: '2026-11-29T10:00:00.000Z',
    ...overrides,
  });
}

describe('durable choice interactions', () => {
  it('looks up the newest interaction by its public session-scoped id', () => {
    create();
    expect(getChoiceInteractionByPublicId('ag-1', 'sess-1', 'linux-1')).toMatchObject({
      callback_token: 'opaque-token',
      interaction_id: 'linux-1',
    });
    expect(getChoiceInteractionByPublicId('ag-1', 'sess-1', 'missing')).toBeUndefined();
  });

  it('rejects an unknown callback token without touching state', () => {
    expect(claim({ callbackToken: 'unknown-token' })).toEqual({ outcome: 'invalid', reason: 'unknown-token' });
  });

  it('atomically accepts one answer and retains the private value server-side', () => {
    create();
    const result = claim();
    expect(result).toMatchObject({ outcome: 'accepted', option: { value: 'answer_a', label: 'A' } });
    expect(getChoiceInteraction('opaque-token')).toMatchObject({
      status: 'answered',
      answered_option_id: 'option-a',
      event_enqueued_at: null,
    });
    expect(listUnenqueuedChoiceAnswers()).toHaveLength(1);
    markChoiceEventEnqueued('opaque-token', '2026-11-29T10:00:01.000Z');
    expect(listUnenqueuedChoiceAnswers()).toHaveLength(0);
  });

  it('is one-shot under duplicate callback delivery', () => {
    create();
    expect(claim().outcome).toBe('accepted');
    expect(claim().outcome).toBe('duplicate');
  });

  it.each([
    ['wrong channel', { channelType: 'discord' }, 'channel-mismatch'],
    ['cross-user', { userId: 'telegram:8' }, 'user-mismatch'],
    ['cross-chat', { platformId: 'telegram:999' }, 'chat-mismatch'],
    ['cross-thread', { threadId: 'telegram:42:thread' }, 'thread-mismatch'],
    ['forged option', { optionId: 'forged' }, 'unknown-option'],
    ['wrong message', { platformMessageId: 'telegram:42:100' }, 'message-mismatch'],
  ])('rejects %s without changing state', (_, overrides, reason) => {
    create();
    expect(claim(overrides).outcome).toBe('invalid');
    expect(claim(overrides)).toMatchObject({ reason });
    expect(getChoiceInteraction('opaque-token')?.status).toBe('pending');
  });

  it('marks an elapsed interaction expired and never creates an answer', () => {
    create('2026-11-28T10:01:00.000Z');
    expect(claim().outcome).toBe('expired');
    expect(getChoiceInteraction('opaque-token')).toMatchObject({
      status: 'expired',
      answered_at: null,
      answered_option_id: null,
    });
    expect(listUnenqueuedChoiceAnswers()).toHaveLength(0);
  });

  it('returns the durable expired state without trying to claim it again', () => {
    create();
    getDb()
      .prepare("UPDATE choice_interactions SET status = 'expired', resolved_at = ? WHERE callback_token = ?")
      .run('2026-11-29T09:59:00.000Z', 'opaque-token');
    expect(claim()).toMatchObject({ outcome: 'expired', interaction: { status: 'expired' } });
  });

  it('enforces a unique outbound row so delivery retries are idempotent', () => {
    create();
    expect(
      getDb().prepare("SELECT COUNT(*) AS count FROM choice_interactions WHERE message_out_id = 'out-1'").get(),
    ).toEqual({ count: 1 });
  });
});
