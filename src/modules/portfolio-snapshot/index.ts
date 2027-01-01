import type Database from 'better-sqlite3';

import { PORTFOLIO_SNAPSHOT_DB_PATH } from '../../config.js';
import { getContainerConfig } from '../../db/container-configs.js';
import { insertMessage } from '../../db/session-db.js';
import { registerDeliveryAction } from '../../delivery.js';
import { log } from '../../log.js';
import type { Session } from '../../types.js';
import { PortfolioSnapshotRejectedError, publishPortfolioSnapshot, type PortfolioPublishResult } from './publish.js';

/** Answer the waiting tool call. trigger=0: an inline response never wakes the agent. */
function respond(inDb: Database.Database, actionId: unknown, outcome: Record<string, unknown>): void {
  if (typeof actionId !== 'string' || !actionId) return;
  const id = `portfolio-snapshot-response:${actionId}`;
  if (inDb.prepare('SELECT 1 FROM messages_in WHERE id = ?').get(id)) return;
  insertMessage(inDb, {
    id,
    kind: 'system',
    timestamp: new Date().toISOString(),
    platformId: null,
    channelType: null,
    threadId: null,
    content: JSON.stringify({ action: 'publish_portfolio_snapshot_response', requestId: actionId, ...outcome }),
    processAfter: null,
    recurrence: null,
    trigger: 0,
  });
}

registerDeliveryAction(
  'publish_portfolio_snapshot',
  async (content: Record<string, unknown>, session: Session, inDb: Database.Database) => {
    const config = getContainerConfig(session.agent_group_id);
    const grants = JSON.parse(config?.capability_grants ?? '[]') as unknown;
    if (!Array.isArray(grants) || !grants.includes('portfolio.publish-snapshot')) {
      throw new Error(`Agent group ${session.agent_group_id} is not authorized to publish portfolio snapshots`);
    }
    let result: PortfolioPublishResult;
    try {
      result = publishPortfolioSnapshot({
        dbPath: PORTFOLIO_SNAPSHOT_DB_PATH,
        publisherAgentGroupId: session.agent_group_id,
        snapshot: {
          snapshotKey: content.snapshotKey,
          asOf: content.asOf,
          complete: content.complete,
          positions: content.positions,
        },
      });
    } catch (err) {
      // Anything else (database busy or missing) stays a delivery failure so it is retried.
      if (!(err instanceof PortfolioSnapshotRejectedError)) throw err;
      log.warn('Rejected portfolio snapshot', { agentGroupId: session.agent_group_id, reason: err.message });
      respond(inDb, content.actionId, { ok: false, error: err.message });
      return;
    }
    respond(inDb, content.actionId, {
      ok: true,
      positionCount: result.positionCount,
      idempotent: result.idempotent,
    });
    log.info('Accepted sanitized portfolio snapshot', {
      agentGroupId: session.agent_group_id,
      snapshotId: result.snapshotId,
      positionCount: result.positionCount,
      newTickerCount: result.newTickers.length,
      closedTickerCount: result.closedTickers.length,
      idempotent: result.idempotent,
    });
  },
);

export { publishPortfolioSnapshot, validatePortfolioSnapshot } from './publish.js';
