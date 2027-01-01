import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

/** Long positions bought on margin can total more than NLV; 2x is a sanity bound. */
const MAX_TOTAL_WEIGHT_BPS = 20_000;
const TICKER = /^[A-Z0-9][A-Z0-9.-]{0,31}$/;
const CURRENCY = /^[A-Z]{3}$/;
const EXCHANGE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,31}$/;
const SNAPSHOT_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const RETURN_QUALITY = new Set(['broker_complete', 'transferred_basis', 'corporate_action_pending', 'missing_basis']);
const CHANGE_TYPE = new Set(['opened', 'increased', 'reduced', 'unchanged']);
const SECURITY_TYPE = new Set(['stock', 'etf']);
const POSITION_KEYS = new Set([
  'ticker',
  'currency',
  'security_type',
  'primary_exchange',
  'weight_bps',
  'average_purchase_price_micros',
  'unrealized_return_tenths_pct',
  'return_quality',
  'change_type',
  'change_observed_date',
]);

export interface SanitizedPortfolioPosition {
  ticker: string;
  currency: string;
  security_type: 'stock' | 'etf';
  primary_exchange: string;
  weight_bps: number;
  average_purchase_price_micros: number | null;
  unrealized_return_tenths_pct: number | null;
  return_quality: 'broker_complete' | 'transferred_basis' | 'corporate_action_pending' | 'missing_basis';
  change_type: 'opened' | 'increased' | 'reduced' | 'unchanged';
  change_observed_date: string;
}

export interface SanitizedPortfolioSnapshot {
  snapshotKey: string;
  asOf: string;
  complete: true;
  positions: SanitizedPortfolioPosition[];
}

export interface PortfolioPublishResult {
  snapshotId: number;
  idempotent: boolean;
  positionCount: number;
  newTickers: string[];
  closedTickers: string[];
}

/** The snapshot itself was refused; retrying the same payload cannot succeed. */
export class PortfolioSnapshotRejectedError extends Error {}

function exactKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  const extra = Object.keys(value).filter((key) => !allowed.has(key));
  if (extra.length)
    throw new PortfolioSnapshotRejectedError(`Portfolio position contains forbidden fields: ${extra.join(', ')}`);
}

function requiredString(value: unknown, name: string, pattern?: RegExp): string {
  if (typeof value !== 'string' || !value.trim())
    throw new PortfolioSnapshotRejectedError(`${name} must be a non-empty string`);
  const normalized = value.trim();
  if (pattern && !pattern.test(normalized)) throw new PortfolioSnapshotRejectedError(`${name} has an invalid format`);
  return normalized;
}

function validDate(value: unknown, name: string): string {
  const date = requiredString(value, name, DATE);
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new PortfolioSnapshotRejectedError(`${name} is not a valid date`);
  }
  return date;
}

function normalizePosition(value: unknown): SanitizedPortfolioPosition {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PortfolioSnapshotRejectedError('Portfolio position must be an object');
  }
  const raw = value as Record<string, unknown>;
  exactKeys(raw, POSITION_KEYS);
  const ticker = requiredString(raw.ticker, 'ticker', TICKER).toUpperCase();
  const currency = requiredString(raw.currency, 'currency', CURRENCY).toUpperCase();
  const securityType = requiredString(raw.security_type, 'security_type');
  if (!SECURITY_TYPE.has(securityType))
    throw new PortfolioSnapshotRejectedError(`Unsupported security_type for ${ticker}`);
  const exchange = requiredString(raw.primary_exchange, 'primary_exchange', EXCHANGE);
  if (!Number.isInteger(raw.weight_bps) || Number(raw.weight_bps) < 0 || Number(raw.weight_bps) > 10_000) {
    throw new PortfolioSnapshotRejectedError(`weight_bps for ${ticker} must be an integer between 0 and 10000`);
  }
  const weight = Number(raw.weight_bps);
  if (weight % 10 !== 0) throw new PortfolioSnapshotRejectedError(`weight_bps for ${ticker} must be rounded to 10 bps`);
  const averagePurchasePriceMicros = raw.average_purchase_price_micros;
  if (
    averagePurchasePriceMicros !== null &&
    (!Number.isSafeInteger(averagePurchasePriceMicros) ||
      Number(averagePurchasePriceMicros) <= 0 ||
      Number(averagePurchasePriceMicros) > 1_000_000_000_000_000)
  ) {
    throw new PortfolioSnapshotRejectedError(`average_purchase_price_micros for ${ticker} is out of range`);
  }
  const returnTenths = raw.unrealized_return_tenths_pct;
  if (
    returnTenths !== null &&
    (!Number.isInteger(returnTenths) || Number(returnTenths) < -1000 || Number(returnTenths) > 100_000)
  ) {
    throw new PortfolioSnapshotRejectedError(`unrealized_return_tenths_pct for ${ticker} is out of range`);
  }
  const returnQuality = requiredString(raw.return_quality, 'return_quality');
  if (!RETURN_QUALITY.has(returnQuality))
    throw new PortfolioSnapshotRejectedError(`Invalid return_quality for ${ticker}`);
  const changeType = requiredString(raw.change_type, 'change_type');
  if (!CHANGE_TYPE.has(changeType)) throw new PortfolioSnapshotRejectedError(`Invalid change_type for ${ticker}`);
  return {
    ticker,
    currency,
    security_type: securityType as SanitizedPortfolioPosition['security_type'],
    primary_exchange: exchange,
    weight_bps: weight,
    average_purchase_price_micros: averagePurchasePriceMicros === null ? null : Number(averagePurchasePriceMicros),
    unrealized_return_tenths_pct: returnTenths === null ? null : Number(returnTenths),
    return_quality: returnQuality as SanitizedPortfolioPosition['return_quality'],
    change_type: changeType as SanitizedPortfolioPosition['change_type'],
    change_observed_date: validDate(raw.change_observed_date, 'change_observed_date'),
  };
}

export function validatePortfolioSnapshot(input: unknown, now = new Date()): SanitizedPortfolioSnapshot {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new PortfolioSnapshotRejectedError('Portfolio snapshot must be an object');
  const raw = input as Record<string, unknown>;
  const snapshotKey = requiredString(raw.snapshotKey, 'snapshotKey', SNAPSHOT_KEY);
  if (raw.complete !== true) throw new PortfolioSnapshotRejectedError('Portfolio snapshot must be complete');
  const asOfRaw = requiredString(raw.asOf, 'asOf');
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(asOfRaw))
    throw new PortfolioSnapshotRejectedError('asOf must include a timezone offset');
  const asOfDate = new Date(asOfRaw);
  if (Number.isNaN(asOfDate.getTime()))
    throw new PortfolioSnapshotRejectedError('asOf must be a valid ISO 8601 instant');
  if (asOfDate.getTime() > now.getTime() + 5 * 60_000)
    throw new PortfolioSnapshotRejectedError('asOf cannot be more than five minutes ahead');
  if (!Array.isArray(raw.positions) || raw.positions.length > 500) {
    throw new PortfolioSnapshotRejectedError('positions must be an array with at most 500 entries');
  }
  const positions = raw.positions.map(normalizePosition).sort((a, b) => a.ticker.localeCompare(b.ticker));
  if (new Set(positions.map((position) => position.ticker)).size !== positions.length) {
    throw new PortfolioSnapshotRejectedError('Portfolio snapshot contains duplicate tickers');
  }
  if (positions.reduce((total, position) => total + position.weight_bps, 0) > MAX_TOTAL_WEIGHT_BPS) {
    throw new PortfolioSnapshotRejectedError('Portfolio position weights exceed 200% of NLV');
  }
  return { snapshotKey, asOf: asOfDate.toISOString(), complete: true, positions };
}

function ensureSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_portfolio_snapshots (
      id                       INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_key             TEXT NOT NULL,
      publisher_agent_group_id TEXT NOT NULL,
      as_of                    TEXT NOT NULL,
      published_at             TEXT NOT NULL,
      payload_sha256           TEXT NOT NULL,
      position_count           INTEGER NOT NULL CHECK(position_count >= 0),
      UNIQUE(publisher_agent_group_id, snapshot_key)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_portfolio_snapshots_latest
      ON agent_portfolio_snapshots(publisher_agent_group_id, as_of DESC, id DESC);
    CREATE TABLE IF NOT EXISTS agent_portfolio_positions (
      snapshot_id                    INTEGER NOT NULL REFERENCES agent_portfolio_snapshots(id) ON DELETE CASCADE,
      ticker                         TEXT NOT NULL,
      currency                       TEXT NOT NULL,
      security_type                  TEXT NOT NULL CHECK(security_type IN ('stock','etf')),
      primary_exchange               TEXT NOT NULL,
      weight_bps                     INTEGER NOT NULL CHECK(weight_bps >= 0 AND weight_bps <= 10000),
      average_purchase_price_micros  INTEGER CHECK(average_purchase_price_micros > 0),
      unrealized_return_tenths_pct   INTEGER,
      return_quality                 TEXT NOT NULL,
      change_type                    TEXT NOT NULL,
      change_observed_date           TEXT NOT NULL,
      PRIMARY KEY(snapshot_id, ticker)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_portfolio_positions_ticker
      ON agent_portfolio_positions(ticker, snapshot_id DESC);
  `);
  const positionColumns = new Set(
    (db.prepare("PRAGMA table_info('agent_portfolio_positions')").all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  );
  if (!positionColumns.has('average_purchase_price_micros')) {
    db.exec(
      'ALTER TABLE agent_portfolio_positions ADD COLUMN average_purchase_price_micros INTEGER ' +
        'CHECK(average_purchase_price_micros > 0)',
    );
  }
  const candidateTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='investment_candidates'")
    .get();
  if (!candidateTable) throw new Error('Portfolio snapshot database is missing investment_candidates');
  const columns = new Set(
    (db.prepare("PRAGMA table_info('investment_candidates')").all() as Array<{ name: string }>).map((row) => row.name),
  );
  const additions: Array<[string, string]> = [
    ['portfolio_priority', 'INTEGER NOT NULL DEFAULT 0'],
    ['portfolio_first_seen_at', 'TEXT'],
    ['portfolio_last_seen_at', 'TEXT'],
    ['portfolio_snapshot_id', 'INTEGER'],
  ];
  for (const [name, definition] of additions) {
    if (!columns.has(name)) db.exec(`ALTER TABLE investment_candidates ADD COLUMN ${name} ${definition}`);
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_investment_candidates_portfolio_priority ' +
      'ON investment_candidates(portfolio_priority, stage, updated_at)',
  );
}

function payloadHash(snapshot: SanitizedPortfolioSnapshot): string {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

function requireDatabaseFile(dbPath: string): string {
  if (!dbPath || !path.isAbsolute(dbPath)) throw new Error('PORTFOLIO_SNAPSHOT_DB_PATH must be an absolute path');
  const stat = fs.statSync(dbPath);
  if (!stat.isFile()) throw new Error('PORTFOLIO_SNAPSHOT_DB_PATH must name a regular file');
  return dbPath;
}

export function publishPortfolioSnapshot(input: {
  dbPath: string;
  publisherAgentGroupId: string;
  snapshot: unknown;
  now?: Date;
}): PortfolioPublishResult {
  const now = input.now ?? new Date();
  const snapshot = validatePortfolioSnapshot(input.snapshot, now);
  const hash = payloadHash(snapshot);
  const db = new Database(requireDatabaseFile(input.dbPath), { fileMustExist: true });
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 10000');
  try {
    ensureSchema(db);
    return db
      .transaction(() => {
        const replay = db
          .prepare(
            `SELECT id,payload_sha256,position_count FROM agent_portfolio_snapshots
           WHERE publisher_agent_group_id=? AND snapshot_key=?`,
          )
          .get(input.publisherAgentGroupId, snapshot.snapshotKey) as
          { id: number; payload_sha256: string; position_count: number } | undefined;
        if (replay) {
          if (replay.payload_sha256 !== hash)
            throw new PortfolioSnapshotRejectedError('Portfolio snapshot idempotency conflict');
          return {
            snapshotId: replay.id,
            idempotent: true,
            positionCount: replay.position_count,
            newTickers: [],
            closedTickers: [],
          };
        }

        const latest = db
          .prepare(
            `SELECT id,as_of FROM agent_portfolio_snapshots
           WHERE publisher_agent_group_id=? ORDER BY as_of DESC,id DESC LIMIT 1`,
          )
          .get(input.publisherAgentGroupId) as { id: number; as_of: string } | undefined;
        if (latest && snapshot.asOf <= latest.as_of)
          throw new PortfolioSnapshotRejectedError('Portfolio snapshot asOf must advance monotonically');
        const previousTickers = latest
          ? new Set(
              (
                db.prepare('SELECT ticker FROM agent_portfolio_positions WHERE snapshot_id=?').all(latest.id) as Array<{
                  ticker: string;
                }>
              ).map((row) => row.ticker),
            )
          : new Set<string>();

        const inserted = db
          .prepare(
            `INSERT INTO agent_portfolio_snapshots
             (snapshot_key,publisher_agent_group_id,as_of,published_at,payload_sha256,position_count)
           VALUES (?,?,?,?,?,?)`,
          )
          .run(
            snapshot.snapshotKey,
            input.publisherAgentGroupId,
            snapshot.asOf,
            now.toISOString(),
            hash,
            snapshot.positions.length,
          );
        const snapshotId = Number(inserted.lastInsertRowid);
        const insertPosition = db.prepare(
          `INSERT INTO agent_portfolio_positions
         (snapshot_id,ticker,currency,security_type,primary_exchange,weight_bps,
          average_purchase_price_micros,unrealized_return_tenths_pct,
          return_quality,change_type,change_observed_date)
         VALUES (@snapshotId,@ticker,@currency,@security_type,@primary_exchange,@weight_bps,
          @average_purchase_price_micros,@unrealized_return_tenths_pct,
          @return_quality,@change_type,@change_observed_date)`,
        );
        for (const position of snapshot.positions) insertPosition.run({ snapshotId, ...position });

        const currentTickers = new Set(snapshot.positions.map((position) => position.ticker));
        const newTickers = [...currentTickers].filter((ticker) => !previousTickers.has(ticker)).sort();
        const closedTickers = [...previousTickers].filter((ticker) => !currentTickers.has(ticker)).sort();
        const firstSeen = new Set(newTickers);
        const selectCandidate = db.prepare(
          'SELECT id,stage,latest_dd_report_id FROM investment_candidates WHERE ticker=?',
        );
        const insertCandidate = db.prepare(
          `INSERT INTO investment_candidates
         (ticker,source,stage,score,screen_name,rationale,status,created_at,updated_at,
          portfolio_priority,portfolio_first_seen_at,portfolio_last_seen_at,portfolio_snapshot_id)
         VALUES (?, 'portfolio', 'opportunity', NULL, 'portfolio_priority',
          'New privately published portfolio position', 'active', ?, ?, 1, ?, ?, ?)`,
        );
        const updateCandidate = db.prepare(
          `UPDATE investment_candidates
         SET portfolio_priority=1,
             portfolio_first_seen_at=COALESCE(portfolio_first_seen_at, ?),
             portfolio_last_seen_at=?, portfolio_snapshot_id=?, status='active',
             stage=CASE
               WHEN latest_dd_report_id IS NULL AND stage IN ('screened','technical_deferred') THEN 'opportunity'
               ELSE stage
             END,
             updated_at=?
         WHERE ticker=?`,
        );
        for (const ticker of currentTickers) {
          const existing = selectCandidate.get(ticker) as
            { id: number; stage: string; latest_dd_report_id: number | null } | undefined;
          if (!existing) {
            insertCandidate.run(ticker, now.toISOString(), now.toISOString(), snapshot.asOf, snapshot.asOf, snapshotId);
          } else {
            updateCandidate.run(
              firstSeen.has(ticker) ? snapshot.asOf : null,
              snapshot.asOf,
              snapshotId,
              now.toISOString(),
              ticker,
            );
          }
        }
        if (closedTickers.length) {
          const placeholders = closedTickers.map(() => '?').join(',');
          db.prepare(
            `UPDATE investment_candidates SET portfolio_priority=0,updated_at=? WHERE ticker IN (${placeholders})`,
          ).run(now.toISOString(), ...closedTickers);
        }
        return {
          snapshotId,
          idempotent: false,
          positionCount: snapshot.positions.length,
          newTickers,
          closedTickers,
        };
      })
      .immediate();
  } finally {
    db.close();
  }
}
