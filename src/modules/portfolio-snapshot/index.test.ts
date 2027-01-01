import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const configured = vi.hoisted(() => ({ dbPath: '' }));
vi.mock('../../config.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../config.js')>();
  return Object.defineProperty({ ...original }, 'PORTFOLIO_SNAPSHOT_DB_PATH', { get: () => configured.dbPath });
});

import { ensureContainerConfig, updateContainerConfigJson } from '../../db/container-configs.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { INBOUND_SCHEMA } from '../../db/schema.js';
import { getDeliveryAction } from '../../delivery.js';
import type { Session } from '../../types.js';
import './index.js';

const session: Session = {
  id: 'session-a',
  agent_group_id: 'a',
  messaging_group_id: null,
  thread_id: null,
  agent_provider: null,
  status: 'active',
  container_status: 'running',
  last_active: null,
  created_at: '2026-01-01T00:00:00Z',
};

let dir: string;
let inbound: Database.Database;

function content(weights: number[], actionId = 'portfolio-snapshot-1') {
  return {
    action: 'publish_portfolio_snapshot',
    actionId,
    snapshotKey: 'snapshot-one',
    asOf: '2026-12-26T08:00:00Z',
    complete: true,
    positions: weights.map((weight_bps, index) => ({
      ticker: `T${index}`,
      currency: 'USD',
      security_type: 'stock',
      primary_exchange: 'NASDAQ',
      weight_bps,
      average_purchase_price_micros: null,
      unrealized_return_tenths_pct: null,
      return_quality: 'missing_basis',
      change_type: 'opened',
      change_observed_date: '2026-12-26',
    })),
  };
}

async function publish(body: Record<string, unknown>): Promise<void> {
  await getDeliveryAction('publish_portfolio_snapshot')!(body, session, inbound);
}

function responses() {
  const rows = inbound.prepare('SELECT id, kind, trigger, content FROM messages_in').all() as Array<{
    id: string;
    kind: string;
    trigger: number;
    content: string;
  }>;
  return rows.map((row) => ({ ...row, content: JSON.parse(row.content) as Record<string, unknown> }));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-action-'));
  configured.dbPath = path.join(dir, 'investments.db');
  const investments = new Database(configured.dbPath);
  investments.exec(`CREATE TABLE investment_candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ticker TEXT NOT NULL UNIQUE, source TEXT NOT NULL, stage TEXT NOT NULL,
    score REAL, screen_name TEXT, rationale TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, latest_dd_report_id INTEGER)`);
  investments.close();
  runMigrations(initTestDb());
  createAgentGroup({ id: 'a', name: 'a', folder: 'a', agent_provider: null, created_at: session.created_at });
  ensureContainerConfig('a');
  updateContainerConfigJson('a', 'capability_grants', ['portfolio.publish-snapshot']);
  inbound = new Database(':memory:');
  inbound.exec(INBOUND_SCHEMA);
});

afterEach(() => {
  inbound.close();
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('publish_portfolio_snapshot host action', () => {
  // Regression: rejections were only logged host-side, so an agent could
  // report refused snapshots as published.
  it('answers a rejected snapshot with the reason instead of throwing into delivery retries', async () => {
    await publish(content([8000, 8000, 4010]));
    expect(responses()).toEqual([
      {
        id: 'portfolio-snapshot-response:portfolio-snapshot-1',
        kind: 'system',
        trigger: 0,
        content: {
          action: 'publish_portfolio_snapshot_response',
          requestId: 'portfolio-snapshot-1',
          ok: false,
          error: 'Portfolio position weights exceed 200% of NLV',
        },
      },
    ]);
  });

  it('confirms an accepted snapshot once across delivery replays', async () => {
    await publish(content([1000, 2000]));
    await publish(content([1000, 2000]));
    expect(responses().map((row) => row.content)).toEqual([
      {
        action: 'publish_portfolio_snapshot_response',
        requestId: 'portfolio-snapshot-1',
        ok: true,
        positionCount: 2,
        idempotent: false,
      },
    ]);
  });

  // Margin accounts hold long positions worth more than NLV; a 100% cap
  // refused every snapshot of such an account.
  it('accepts a leveraged total up to 200% of NLV', async () => {
    await publish(content([8000, 8000, 4000]));
    expect(responses()[0]?.content).toMatchObject({ ok: true, positionCount: 3 });
  });

  it('answers a stale as_of with a rejection', async () => {
    await publish(content([1000]));
    await publish({ ...content([1000], 'portfolio-snapshot-2'), snapshotKey: 'snapshot-two' });
    expect(responses()[1]?.content).toMatchObject({ ok: false, error: expect.stringContaining('advance') });
  });

  it('still throws infrastructure failures so delivery retries them', async () => {
    configured.dbPath = path.join(dir, 'missing.db');
    await expect(publish(content([1000]))).rejects.toThrow();
    expect(responses()).toEqual([]);
  });
});
