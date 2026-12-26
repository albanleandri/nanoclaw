import type Database from 'better-sqlite3';

import { PORTFOLIO_SNAPSHOT_DB_PATH } from '../../config.js';
import { getContainerConfig } from '../../db/container-configs.js';
import { registerDeliveryAction } from '../../delivery.js';
import { log } from '../../log.js';
import type { Session } from '../../types.js';
import { publishPortfolioSnapshot } from './publish.js';

registerDeliveryAction(
  'publish_portfolio_snapshot',
  async (content: Record<string, unknown>, session: Session, _inDb: Database.Database) => {
    const config = getContainerConfig(session.agent_group_id);
    const grants = JSON.parse(config?.capability_grants ?? '[]') as unknown;
    if (!Array.isArray(grants) || !grants.includes('portfolio.publish-snapshot')) {
      throw new Error(`Agent group ${session.agent_group_id} is not authorized to publish portfolio snapshots`);
    }
    const result = publishPortfolioSnapshot({
      dbPath: PORTFOLIO_SNAPSHOT_DB_PATH,
      publisherAgentGroupId: session.agent_group_id,
      snapshot: {
        snapshotKey: content.snapshotKey,
        asOf: content.asOf,
        complete: content.complete,
        positions: content.positions,
      },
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
