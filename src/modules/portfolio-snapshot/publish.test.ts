import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { publishPortfolioSnapshot, validatePortfolioSnapshot } from './publish.js';

let dir: string;
let dbPath: string;

function snapshot(key: string, asOf: string, tickers = ['AAPL']) {
  return {
    snapshotKey: key,
    asOf,
    complete: true,
    positions: tickers.map((ticker, index) => ({
      ticker,
      currency: 'USD',
      security_type: index % 2 ? 'etf' : 'stock',
      primary_exchange: 'NASDAQ',
      weight_bps: 1000 + index * 100,
      average_purchase_price_micros: 150_125_000,
      unrealized_return_tenths_pct: 125,
      return_quality: 'broker_complete',
      change_type: 'opened',
      change_observed_date: '2026-12-26',
    })),
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-publish-'));
  dbPath = path.join(dir, 'investments.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE investment_candidates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticker TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,
      stage TEXT NOT NULL,
      score REAL,
      screen_name TEXT,
      rationale TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      latest_dd_report_id INTEGER
    );
  `);
  db.close();
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('host portfolio snapshot publisher', () => {
  it('stores only relative fields and prioritizes newly observed tickers', () => {
    const result = publishPortfolioSnapshot({
      dbPath,
      publisherAgentGroupId: 'ag-lumo',
      snapshot: snapshot('snapshot-one', '2026-12-26T08:00:00Z', ['AAPL', 'VOO']),
      now: new Date('2026-12-26T08:01:00Z'),
    });
    expect(result).toMatchObject({ newTickers: ['AAPL', 'VOO'], positionCount: 2, idempotent: false });

    const db = new Database(dbPath, { readonly: true });
    expect(db.prepare('SELECT ticker,portfolio_priority FROM investment_candidates ORDER BY ticker').all()).toEqual([
      { ticker: 'AAPL', portfolio_priority: 1 },
      { ticker: 'VOO', portfolio_priority: 1 },
    ]);
    const columns = (db.prepare("PRAGMA table_info('agent_portfolio_positions')").all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
    expect(columns).not.toContain('shares');
    expect(columns).not.toContain('position_value');
    expect(columns).not.toContain('cost_basis');
    expect(columns).toContain('average_purchase_price_micros');
    db.close();
  });

  it('is idempotent, rejects conflicting replays, and clears closed priority', () => {
    const first = snapshot('snapshot-one', '2026-12-26T08:00:00Z', ['AAPL', 'VOO']);
    const accepted = publishPortfolioSnapshot({
      dbPath,
      publisherAgentGroupId: 'ag-lumo',
      snapshot: first,
      now: new Date('2026-12-26T08:01:00Z'),
    });
    expect(
      publishPortfolioSnapshot({
        dbPath,
        publisherAgentGroupId: 'ag-lumo',
        snapshot: first,
        now: new Date('2026-12-26T08:02:00Z'),
      }),
    ).toMatchObject({ snapshotId: accepted.snapshotId, idempotent: true });
    expect(() =>
      publishPortfolioSnapshot({
        dbPath,
        publisherAgentGroupId: 'ag-lumo',
        snapshot: snapshot('snapshot-one', '2026-12-26T09:00:00Z', ['MSFT']),
        now: new Date('2026-12-26T09:01:00Z'),
      }),
    ).toThrow('idempotency conflict');

    const second = publishPortfolioSnapshot({
      dbPath,
      publisherAgentGroupId: 'ag-lumo',
      snapshot: snapshot('snapshot-two', '2026-12-26T10:00:00Z', ['AAPL', 'MSFT']),
      now: new Date('2026-12-26T10:01:00Z'),
    });
    expect(second.newTickers).toEqual(['MSFT']);
    expect(second.closedTickers).toEqual(['VOO']);
    const db = new Database(dbPath, { readonly: true });
    expect(db.prepare("SELECT portfolio_priority FROM investment_candidates WHERE ticker='VOO'").pluck().get()).toBe(0);
    db.close();
  });

  it('rejects absolute/free-form fields, duplicate tickers, and imprecise weights', () => {
    const valid = snapshot('snapshot-one', '2026-12-26T08:00:00Z');
    expect(() =>
      validatePortfolioSnapshot({
        ...valid,
        positions: [{ ...valid.positions[0], shares: 10 }],
      }),
    ).toThrow('forbidden fields');
    expect(() => validatePortfolioSnapshot({ ...valid, positions: [valid.positions[0], valid.positions[0]] })).toThrow(
      'duplicate tickers',
    );
    expect(() =>
      validatePortfolioSnapshot({ ...valid, positions: [{ ...valid.positions[0], weight_bps: 1001 }] }),
    ).toThrow('rounded to 10 bps');
    expect(() =>
      validatePortfolioSnapshot({
        ...valid,
        positions: [{ ...valid.positions[0], average_purchase_price_micros: -1 }],
      }),
    ).toThrow('average_purchase_price_micros');
  });
});
