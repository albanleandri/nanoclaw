/**
 * create_agent only writes the outbound request; the host authorizes it. The
 * requestId inside the content must equal the row id. The host publishes the
 * destination before sending its separate readiness notice.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getInboundDb, initTestSessionDb } from '../db/connection.js';
import { getUndeliveredMessages } from '../db/messages-out.js';
import { createAgent } from './agents.js';
import { sendMessage } from './core.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

describe('create_agent', () => {
  it('requires a name', async () => {
    const result = (await createAgent.handler({})) as { isError?: boolean };
    expect(result.isError).toBe(true);
    expect(getUndeliveredMessages()).toEqual([]);
  });

  it('writes a create_agent request correlated by its row id', async () => {
    await createAgent.handler({ name: 'Researcher', instructions: 'Find sources.' });
    const [row] = getUndeliveredMessages();
    expect(row.kind).toBe('system');
    expect(JSON.parse(row.content)).toEqual({
      action: 'create_agent',
      requestId: row.id,
      name: 'Researcher',
      instructions: 'Find sources.',
    });
  });

  it('rejects sending to the new agent until the host projects its destination', async () => {
    const acknowledgement = await createAgent.handler({ name: 'Research Scout!' });
    expect(acknowledgement.content).toEqual([
      { type: 'text', text: expect.stringContaining('You will be notified when it is ready.') },
    ]);

    const message = { to: 'research-scout', text: 'Find sources.' };
    expect((await sendMessage.handler(message)).isError).toBe(true);
    expect(getUndeliveredMessages()).toHaveLength(1);

    // Simulate the host updating the caller's inbound destination projection.
    getInboundDb()
      .prepare("INSERT INTO destinations (name, type, agent_group_id) VALUES (?, 'agent', ?)")
      .run('research-scout', 'ag-scout');

    expect((await sendMessage.handler(message)).isError).toBeUndefined();
    const rows = getUndeliveredMessages();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.kind === 'chat')).toMatchObject({
      channel_type: 'agent',
      platform_id: 'ag-scout',
      content: JSON.stringify({ text: message.text }),
    });
  });

  it('stores missing instructions as null', async () => {
    await createAgent.handler({ name: 'Helper' });
    expect(JSON.parse(getUndeliveredMessages()[0].content).instructions).toBeNull();
  });
});
