import { openInboundDb } from '../db/connection.js';
import { markCompleted } from '../db/messages-in.js';
import { writeMessageOut } from '../db/messages-out.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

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

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function err(text: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${text}` }], isError: true };
}

export type PublicationOutcome =
  | { state: 'published'; positionCount: number }
  | { state: 'rejected'; reason: string }
  | { state: 'failed' }
  | { state: 'unconfirmed' };

/** Wait for the host's verdict on a queued snapshot. */
export async function waitForPublicationOutcome(actionId: string, timeoutMs = 20_000): Promise<PublicationOutcome> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const db = openInboundDb();
    try {
      const row = db
        .prepare('SELECT id, content FROM messages_in WHERE id = ?')
        .get(`portfolio-snapshot-response:${actionId}`) as { id: string; content: string } | null;
      if (row) {
        markCompleted([row.id]);
        const response = JSON.parse(row.content) as { ok?: boolean; positionCount?: number; error?: string };
        return response.ok === true
          ? { state: 'published', positionCount: response.positionCount ?? 0 }
          : { state: 'rejected', reason: response.error ?? 'no reason given' };
      }
      // The host exhausted its retries without reaching a verdict.
      if (db.prepare("SELECT 1 FROM delivered WHERE message_out_id = ? AND status = 'failed'").get(actionId)) {
        return { state: 'failed' };
      }
    } finally {
      db.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { state: 'unconfirmed' };
}

/**
 * Deliberately narrow publication surface. No arbitrary metadata or notes are
 * accepted because they could smuggle quantities or absolute monetary values
 * across the privacy boundary.
 */
export const publishPortfolioSnapshot: McpToolDefinition = {
  tool: {
    name: 'publish_portfolio_snapshot',
    description:
      'Publish one complete privacy-preserving portfolio snapshot. Rounded relative weights, percentage returns, and per-share average purchase prices are accepted; quantities and aggregate monetary values are forbidden.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        snapshot_key: {
          type: 'string',
          description: 'Stable idempotency key for this snapshot (UUID or similarly opaque token).',
        },
        as_of: { type: 'string', description: 'ISO 8601 instant when the complete position set was observed.' },
        complete: { type: 'boolean', description: 'Must be true; partial snapshots are rejected.' },
        positions: {
          type: 'array',
          maxItems: 500,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ticker: { type: 'string' },
              currency: { type: 'string' },
              security_type: { type: 'string', enum: ['stock', 'etf'] },
              primary_exchange: { type: 'string' },
              weight_bps: {
                type: 'integer',
                description: 'Position weight in basis points of account NLV, rounded to 10 bps (0.1%).',
              },
              average_purchase_price_micros: {
                type: ['integer', 'null'],
                minimum: 1,
                maximum: 1_000_000_000_000_000,
                description:
                  'Average purchase price per share in millionths of the position currency, or null when the basis is unavailable.',
              },
              unrealized_return_tenths_pct: {
                type: ['integer', 'null'],
                description: 'Unrealized percentage return in tenths of a percent, or null.',
              },
              return_quality: {
                type: 'string',
                enum: ['broker_complete', 'transferred_basis', 'corporate_action_pending', 'missing_basis'],
              },
              change_type: { type: 'string', enum: ['opened', 'increased', 'reduced', 'unchanged'] },
              change_observed_date: { type: 'string' },
            },
            required: [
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
            ],
          },
        },
      },
      required: ['snapshot_key', 'as_of', 'complete', 'positions'],
    },
  },
  async handler(args) {
    if (args.complete !== true) return err('complete must be true');
    if (typeof args.snapshot_key !== 'string' || !args.snapshot_key.trim()) return err('snapshot_key is required');
    if (typeof args.as_of !== 'string' || !args.as_of.trim()) return err('as_of is required');
    if (!Array.isArray(args.positions)) return err('positions must be an array');
    for (const raw of args.positions) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return err('each position must be an object');
      const extra = Object.keys(raw).filter((key) => !POSITION_KEYS.has(key));
      if (extra.length) return err(`position contains forbidden fields: ${extra.join(', ')}`);
    }

    const actionId = `portfolio-snapshot-${crypto.randomUUID()}`;
    writeMessageOut({
      id: actionId,
      kind: 'system',
      content: JSON.stringify({
        action: 'publish_portfolio_snapshot',
        actionId,
        snapshotKey: args.snapshot_key,
        asOf: args.as_of,
        complete: true,
        positions: args.positions,
      }),
    });
    const outcome = await waitForPublicationOutcome(actionId);
    switch (outcome.state) {
      case 'published':
        return ok(`Portfolio snapshot published: ${outcome.positionCount} position(s) (key: ${args.snapshot_key}).`);
      case 'rejected':
        return err(
          `snapshot NOT published. The host rejected it: ${outcome.reason}. ` +
            'Correct genuine mistakes only; never alter true values to pass validation. Otherwise tell the user this reason.',
        );
      case 'failed':
        return err('snapshot NOT published. The host could not store it; tell the user to check the host error log.');
      case 'unconfirmed':
        return err('publication is unconfirmed: the host did not answer in time. Do not report it as published.');
    }
  },
};

registerTools([publishPortfolioSnapshot]);
