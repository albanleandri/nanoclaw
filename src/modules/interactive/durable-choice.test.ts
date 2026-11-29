import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  dataDir: '/tmp/nanoclaw-durable-choice-test',
  wake: vi.fn(async () => true),
  deliver: vi.fn(async () => undefined),
}));

vi.mock('../../config.js', () => ({ DATA_DIR: mocks.dataDir }));
vi.mock('../../container-runner.js', () => ({ wakeContainer: mocks.wake }));
vi.mock('../../delivery.js', () => ({
  getDeliveryAdapter: () => ({ deliver: mocks.deliver }),
}));

import { closeDb, getDb, initDb } from '../../db/connection.js';
import { createChoiceInteraction, getChoiceInteraction } from '../../db/choice-interactions.js';
import { runMigrations } from '../../db/migrations/index.js';
import { initSessionFolder, openInboundDb } from '../../session-manager.js';
import { getResponseHandlers } from '../../response-registry.js';
import './index.js';

const createdAt = '2026-11-28T10:00:00.000Z';

beforeEach(() => {
  fs.rmSync(mocks.dataDir, { recursive: true, force: true });
  mocks.wake.mockClear();
  mocks.deliver.mockClear();
  const db = initDb(path.join(mocks.dataDir, 'v2.db'));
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
  initSessionFolder('ag-1', 'sess-1');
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
    metadata: { subject: 'linux' },
    expires_at: '2099-12-05T10:00:00.000Z',
    created_at: createdAt,
  });
});

afterEach(() => {
  closeDb();
  fs.rmSync(mocks.dataDir, { recursive: true, force: true });
});

async function dispatch(overrides: Record<string, unknown> = {}) {
  const payload = {
    questionId: 'ncc:opaque-token',
    value: 'option-a',
    userId: '7',
    channelType: 'telegram',
    platformId: 'telegram:42',
    threadId: null,
    messageId: 'telegram:42:99',
    ...overrides,
  };
  for (const handler of getResponseHandlers()) {
    if (await handler(payload as never)) return true;
  }
  return false;
}

describe('durable choice callback routing', () => {
  it('edits, enqueues one structured event, and wakes the originating session', async () => {
    expect(await dispatch()).toBe(true);
    const db = openInboundDb('ag-1', 'sess-1');
    const rows = db
      .prepare("SELECT id, kind, trigger, content FROM messages_in WHERE id LIKE 'choice-response-%'")
      .all() as Array<{ id: string; kind: string; trigger: number; content: string }>;
    db.close();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'choice-response-opaque-token', kind: 'chat', trigger: 1 });
    expect(JSON.parse(rows[0].content)).toEqual({
      type: 'choice_response',
      interaction_id: 'linux-1',
      value: 'answer_a',
      label: 'A',
      metadata: { subject: 'linux' },
      answered_at: expect.any(String),
    });
    expect(mocks.deliver).toHaveBeenCalledWith(
      'telegram',
      'telegram:42',
      null,
      'chat-sdk',
      expect.stringContaining('A selected'),
    );
    expect(mocks.wake).toHaveBeenCalledTimes(1);
    expect(getChoiceInteraction('opaque-token')?.event_enqueued_at).toBeTruthy();

    expect(await dispatch()).toBe(true);
    expect(mocks.wake).toHaveBeenCalledTimes(1);
  });

  it('accepts a response 12 hours later and wakes only the originating session', async () => {
    const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
    getDb()
      .prepare('UPDATE choice_interactions SET created_at = ?, expires_at = ? WHERE callback_token = ?')
      .run(twelveHoursAgo, new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(), 'opaque-token');

    expect(await dispatch()).toBe(true);
    expect(mocks.wake).toHaveBeenCalledTimes(1);
    expect(mocks.wake).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-1', agent_group_id: 'ag-1' }));
  });

  it('still enqueues and wakes when editing the original prompt fails', async () => {
    mocks.deliver.mockRejectedValueOnce(new Error('edit unavailable'));

    expect(await dispatch()).toBe(true);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    expect(mocks.wake).toHaveBeenCalledTimes(1);
    expect(getChoiceInteraction('opaque-token')).toMatchObject({
      status: 'answered',
      event_enqueued_at: expect.any(String),
    });
  });

  it('survives a host database close and reopen before the answer', async () => {
    closeDb();
    const reopened = initDb(path.join(mocks.dataDir, 'v2.db'));
    runMigrations(reopened);

    expect(getChoiceInteraction('opaque-token')?.status).toBe('pending');
    expect(await dispatch()).toBe(true);
    expect(mocks.wake).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-1' }));
  });

  it('rejects a cross-user click without editing, enqueueing, or waking', async () => {
    expect(await dispatch({ userId: '8' })).toBe(true);
    expect(getChoiceInteraction('opaque-token')?.status).toBe('pending');
    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(mocks.wake).not.toHaveBeenCalled();
  });

  it('rejects a cross-chat click without editing, enqueueing, or waking', async () => {
    expect(await dispatch({ platformId: 'telegram:999' })).toBe(true);
    expect(getChoiceInteraction('opaque-token')?.status).toBe('pending');
    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(mocks.wake).not.toHaveBeenCalled();
  });

  it('shows a friendly expired state without waking the agent', async () => {
    getDb()
      .prepare("UPDATE choice_interactions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE callback_token = ?")
      .run('opaque-token');
    expect(await dispatch()).toBe(true);
    expect(mocks.deliver).toHaveBeenCalledWith(
      'telegram',
      'telegram:42',
      null,
      'chat-sdk',
      expect.stringContaining('This question has expired'),
    );
    expect(mocks.wake).not.toHaveBeenCalled();
  });
});
