import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './db/connection.js';
import { getUndeliveredMessages, writeMessageOut } from './db/messages-out.js';
import type { RoutingContext } from './formatter.js';
import { processQuery, runPollLoop } from './poll-loop.js';
import type { AgentProvider, AgentQuery, ProviderEvent } from './providers/types.js';

// Exercise the no-answer nudge through the real poll loop, where follow-ups
// arrive from inbound.db and queue behind the turn currently in flight.

function insertMessage(id: string, threadId: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in
       (id, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
       VALUES (?, 'chat', ?, 'pending', 1, 'channel-1', 'slack', ?, ?)`,
    )
    .run(id, new Date().toISOString(), threadId, JSON.stringify({ sender: 'User', text: id }));
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_500;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for provider progress');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function noAnswerNudges(pushes: string[]): string[] {
  return pushes.filter((prompt) => prompt.includes('ended without a reply'));
}

const CHAT_ROUTING: RoutingContext = {
  platformId: 'channel-1',
  channelType: 'slack',
  threadId: 'thread-a',
  inReplyTo: 'request-a',
  taskFire: false,
};

async function runDirect(
  events: AsyncIterable<ProviderEvent>,
  routing: RoutingContext = CHAT_ROUTING,
  stopSignal?: AbortSignal,
  midTurnCompleteDelivery = true,
): Promise<string[]> {
  const pushes: string[] = [];
  const query: AgentQuery = {
    events,
    push: (prompt) => pushes.push(prompt),
    end: () => {},
    abort: () => {},
  };
  await processQuery(query, routing, ['request-a'], 'mock', {
    stopSignal,
    midTurnCompleteDelivery,
    activePollIntervalMs: 60_000,
  });
  return pushes;
}

beforeEach(() => {
  initTestSessionDb();
  getInboundDb().exec(
    `INSERT INTO destinations (name, display_name, type, channel_type, platform_id)
     VALUES ('main', 'Main', 'channel', 'slack', 'channel-1')`,
  );
});

afterEach(() => closeSessionDb());

async function run(
  events: (pushes: string[], completeFollowUp: () => void) => AsyncGenerator<ProviderEvent>,
): Promise<string[]> {
  insertMessage('request-a', 'thread-a');
  const controller = new AbortController();
  const pushes: string[] = [];
  const followUpAcks: Array<() => void> = [];
  const provider: AgentProvider = {
    supportsNativeSlashCommands: false,
    textDelivery: 'mid-turn-complete',
    isSessionInvalid: () => false,
    query: () => ({
      events: (async function* () {
        yield* events(pushes, () => followUpAcks.shift()?.());
        controller.abort();
      })(),
      push: (prompt, onTurnResult) => {
        pushes.push(prompt);
        if (onTurnResult) followUpAcks.push(onTurnResult);
      },
      end: () => {},
      abort: () => {},
    }),
  };

  await runPollLoop({
    provider,
    providerName: 'mock',
    cwd: '/workspace/agent',
    stopSignal: controller.signal,
  });
  return pushes;
}

describe('no-answer nudge in the poll loop', () => {
  it('nudges one blank initial turn, then delivers the retry to that requester', async () => {
    const pushes = await run(async function* (pushes) {
      yield { type: 'result', text: '   ' };
      await waitFor(() => pushes.length === 1);
      yield { type: 'text', text: '<message to="main">Answered A</message>' };
      yield { type: 'result', text: '' };
    });

    expect(noAnswerNudges(pushes)).toHaveLength(1);
    const replies = getUndeliveredMessages().filter((row) => row.kind === 'chat');
    expect(replies.map((row) => [JSON.parse(row.content).text, row.thread_id, row.in_reply_to])).toEqual([
      ['Answered A', 'thread-a', 'request-a'],
    ]);
  });

  it('does not put a retry behind an already queued follow-up', async () => {
    const pushes = await run(async function* (pushes, completeFollowUp) {
      insertMessage('request-b', 'thread-b');
      await waitFor(() => pushes.length === 1);
      // A ends blank while B is queued; B's turn then supplies the answer.
      yield { type: 'result', text: '' };
      yield { type: 'text', text: '<message to="main">Answered B</message>' };
      yield { type: 'result', text: '' };
      completeFollowUp();
    });

    expect(noAnswerNudges(pushes)).toEqual([]);
    expect(pushes).toHaveLength(1);
    const replies = getUndeliveredMessages().filter((row) => row.kind === 'chat');
    expect(replies.map((row) => [JSON.parse(row.content).text, row.thread_id, row.in_reply_to])).toEqual([
      ['Answered B', 'thread-b', 'request-b'],
    ]);
    const followUp = getOutboundDb()
      .prepare(`SELECT status FROM processing_ack WHERE message_id = 'request-b'`)
      .get() as { status: string };
    expect(followUp.status).toBe('completed');
  });
});

describe('no-answer nudge boundaries', () => {
  it.each([true, false])('nudges at most once when the retry also ends blank (mid-turn: %p)', async (midTurn) => {
    const pushes = await runDirect(
      (async function* () {
        yield { type: 'result', text: '' } as ProviderEvent;
        yield { type: 'result', text: '' } as ProviderEvent;
      })(),
      CHAT_ROUTING,
      undefined,
      midTurn,
    );

    expect(noAnswerNudges(pushes)).toHaveLength(1);
  });

  it.each(['chat', 'chat-sdk'])('does not nudge after a %s reply was already written', async (kind) => {
    const pushes = await runDirect(
      (async function* () {
        writeMessageOut({
          id: `reply-${kind}`,
          kind,
          platform_id: 'channel-1',
          channel_type: 'slack',
          thread_id: 'thread-a',
          content: JSON.stringify({ text: 'already answered' }),
        });
        yield { type: 'result', text: '' } as ProviderEvent;
      })(),
    );

    expect(pushes).toEqual([]);
  });

  it('still nudges when the only send went to another agent', async () => {
    const pushes = await runDirect(
      (async function* () {
        writeMessageOut({
          id: 'reply-helper',
          kind: 'chat',
          platform_id: 'agent-helper',
          channel_type: 'agent',
          thread_id: null,
          content: JSON.stringify({ text: 'Check this' }),
        });
        yield { type: 'result', text: '' } as ProviderEvent;
      })(),
    );

    expect(noAnswerNudges(pushes)).toHaveLength(1);
  });

  it.each([
    ['task run', { ...CHAT_ROUTING, taskFire: true }],
    ['failure-notice wake', { ...CHAT_ROUTING, failureNoticeWake: true }],
  ] as const)('does not nudge a %s', async (_label, routing) => {
    const pushes = await runDirect(
      (async function* () {
        yield { type: 'result', text: '' } as ProviderEvent;
      })(),
      routing,
    );

    expect(pushes).toEqual([]);
  });

  it('does not nudge after the query was aborted', async () => {
    const controller = new AbortController();
    const pushes = await runDirect(
      (async function* () {
        controller.abort();
        yield { type: 'result', text: '' } as ProviderEvent;
      })(),
      CHAT_ROUTING,
      controller.signal,
    );

    expect(pushes).toEqual([]);
  });
});
