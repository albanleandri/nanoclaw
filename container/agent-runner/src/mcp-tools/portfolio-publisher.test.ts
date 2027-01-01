import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from '../db/connection.js';
import { publishPortfolioSnapshot, waitForPublicationOutcome } from './portfolio-publisher.js';

const position = {
  ticker: 'AAPL',
  currency: 'USD',
  security_type: 'stock',
  primary_exchange: 'NASDAQ',
  weight_bps: 1250,
  average_purchase_price_micros: 187_250_000,
  unrealized_return_tenths_pct: 187,
  return_quality: 'broker_complete',
  change_type: 'opened',
  change_observed_date: '2026-12-26',
};

const request = {
  snapshot_key: 'snapshot-20261226-a',
  as_of: '2026-12-26T08:00:00Z',
  complete: true,
  positions: [position],
};

async function queuedActionId(): Promise<string> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    const row = getOutboundDb().prepare('SELECT id FROM messages_out').get() as { id: string } | null;
    if (row) return row.id;
    await Bun.sleep(5);
  }
  throw new Error('snapshot action was not queued');
}

function hostResponds(actionId: string, outcome: Record<string, unknown>): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, content)
       VALUES (?, 2, 'system', datetime('now'), 'pending', 0, ?)`,
    )
    .run(
      `portfolio-snapshot-response:${actionId}`,
      JSON.stringify({ action: 'publish_portfolio_snapshot_response', requestId: actionId, ...outcome }),
    );
}

beforeEach(() => initTestSessionDb());
afterEach(closeSessionDb);

describe('publish_portfolio_snapshot MCP tool', () => {
  it('emits only the sanitized host action', async () => {
    const pending = publishPortfolioSnapshot.handler(request);
    hostResponds(await queuedActionId(), { ok: true, positionCount: 1, idempotent: false });
    const result = await pending;
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toContain('1 position');
    const row = getOutboundDb().prepare('SELECT content FROM messages_out').get() as { content: string };
    expect(JSON.parse(row.content)).toMatchObject({
      action: 'publish_portfolio_snapshot',
      snapshotKey: 'snapshot-20261226-a',
      complete: true,
      positions: [position],
    });
  });

  it('rejects free-form fields that could carry absolute values', async () => {
    const result = await publishPortfolioSnapshot.handler({
      snapshot_key: 'snapshot-20261226-b',
      as_of: '2026-12-26T08:00:00Z',
      complete: true,
      positions: [{ ...position, shares: 12 }],
    });
    expect(result.isError).toBe(true);
    expect(getOutboundDb().prepare('SELECT COUNT(*) AS n FROM messages_out').get()).toEqual({ n: 0 });
  });

  // Regression: the tool used to answer "queued" immediately, so an
  // agent could report a snapshot as published after the host had refused it.
  it('returns the host rejection reason as an error and consumes the response', async () => {
    const pending = publishPortfolioSnapshot.handler(request);
    const actionId = await queuedActionId();
    hostResponds(actionId, { ok: false, error: 'Portfolio position weights exceed 200% of NLV' });
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('weights exceed 200% of NLV');
    expect(result.content[0]?.text).toContain('NOT published');
    expect(getOutboundDb().prepare('SELECT message_id, status FROM processing_ack').all()).toEqual([
      { message_id: `portfolio-snapshot-response:${actionId}`, status: 'completed' },
    ]);
  });

  it('reports a failure when the host gives up without a validation verdict', async () => {
    getInboundDb()
      .prepare("INSERT INTO delivered (message_out_id, status, delivered_at) VALUES ('a', 'failed', datetime('now'))")
      .run();
    expect(await waitForPublicationOutcome('a', 500)).toEqual({ state: 'failed' });
  });

  it('never reports success when the host does not answer', async () => {
    expect(await waitForPublicationOutcome('a', 20)).toEqual({ state: 'unconfirmed' });
  });
});
