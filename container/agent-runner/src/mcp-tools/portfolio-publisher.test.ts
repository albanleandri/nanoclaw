import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getOutboundDb, initTestSessionDb } from '../db/connection.js';
import { publishPortfolioSnapshot } from './portfolio-publisher.js';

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

beforeEach(() => initTestSessionDb());
afterEach(closeSessionDb);

describe('publish_portfolio_snapshot MCP tool', () => {
  it('emits only the sanitized host action', async () => {
    const result = await publishPortfolioSnapshot.handler({
      snapshot_key: 'snapshot-20261226-a',
      as_of: '2026-12-26T08:00:00Z',
      complete: true,
      positions: [position],
    });
    expect(result.isError).toBeUndefined();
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
});
