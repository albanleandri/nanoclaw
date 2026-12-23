/**
 * NanoClaw — main entry point.
 *
 * Thin orchestrator: init DB, run migrations, start channel adapters,
 * start delivery polls, start sweep, handle shutdown.
 */
import path from 'path';

import { backfillContainerConfigs } from './backfill-container-configs.js';
import { createChannelDeliveryBridge } from './channel-delivery-bridge.js';
import { DATA_DIR } from './config.js';
import { enforceStartupBackoff, resetCircuitBreaker } from './circuit-breaker.js';
import { migrateGroupsToClaudeLocal } from './claude-md-compose.js';
import { startClaudeTokenMaintenance, stopClaudeTokenMaintenance } from './claude-token-maintenance.js';
import { initDb } from './db/connection.js';
import { runMigrations } from './db/migrations/index.js';
import { reconcileInterruptedIntegrationInvocations } from './db/integration-invocations.js';
import { listIntegrationProfileRows } from './db/integration-profiles.js';
import { ensureContainerRuntimeRunning, cleanupOrphans } from './container-runtime.js';
import { startActiveDeliveryPoll, startSweepDeliveryPoll, setDeliveryAdapter, stopDeliveryPolls } from './delivery.js';
import { startJobDeliveryPoll, stopJobDeliveryPoll } from './jobs/delivery.js';
import { reconcileInterruptedJobs } from './jobs/runner.js';
import { startHostSweep, stopHostSweep } from './host-sweep.js';
import { assertAccessEnforcementWired, routeInbound } from './router.js';
import { installProcessErrorHandlers, log } from './log.js';
import { hardenProjectSecretFiles } from './private-files.js';
import { assertEnabledIntegrationPluginsAvailable, loadHostIntegrationPlugins } from './integrations/plugin-loader.js';

installProcessErrorHandlers();

// Response + shutdown registries live in response-registry.ts to break the
// circular import cycle: src/index.ts imports src/modules/index.js for side
// effects, and the modules call registerResponseHandler/onShutdown at top
// level — which would hit a TDZ error if the arrays lived here. Re-exported
// here so existing callers see the same surface.
import {
  registerResponseHandler,
  getResponseHandlers,
  onShutdown,
  getShutdownCallbacks,
  type ResponsePayload,
  type ResponseHandler,
} from './response-registry.js';
export { registerResponseHandler, onShutdown };
export type { ResponsePayload, ResponseHandler };

async function dispatchResponse(payload: ResponsePayload): Promise<void> {
  for (const handler of getResponseHandlers()) {
    try {
      const claimed = await handler(payload);
      if (claimed) return;
      // eslint-disable-next-line no-catch-all/no-catch-all -- response handlers are isolated so one module cannot block later claimants
    } catch (err) {
      log.error('Response handler threw', { questionId: payload.questionId, err });
    }
  }
  log.warn('Unclaimed response', { questionId: payload.questionId, value: payload.value });
}

// Channel barrel — each enabled channel self-registers on import.
// Channel skills uncomment lines in channels/index.ts to enable them.
import './channels/index.js';

// Modules barrel — default modules (typing, mount-security) ship here; skills
// append registry-based modules. Imported for side effects (registrations).
import './modules/index.js';

// CLI command barrel — populates the `ncl` registry before the CLI server
// accepts connections.
import './cli/commands/index.js';
import './cli/delivery-action.js';
import './jobs/stock-market-screen.js';
import './jobs/actions.js';
import './jobs/agent-task-actions.js';
import './session-search/action.js';
import './audit/host-bridge.js';
import './orchestration/host-bridge.js';
import { assertNoLiveCliServer, startCliServer, stopCliServer } from './cli/socket-server.js';

import type { ChannelAdapter, ChannelSetup } from './channels/adapter.js';
import { initChannelAdapters, teardownChannelAdapters } from './channels/channel-registry.js';
import { reconcileDurableChoiceResponses } from './modules/interactive/index.js';

async function main(): Promise<void> {
  hardenProjectSecretFiles(process.cwd());
  log.info('NanoClaw starting');

  // Before any side effect: a second host in this checkout must not run
  // migrations, reap the live host's containers, or start a second delivery
  // loop. The ncl socket is the liveness signal.
  await assertNoLiveCliServer();

  // 0. Circuit breaker — backoff on rapid restarts
  await enforceStartupBackoff();

  // Trusted host plugins are selected only by the fixed operator manifest.
  // Profiles, agents, and invocation input can never provide module paths.
  const loadedIntegrationPlugins = await loadHostIntegrationPlugins();
  if (loadedIntegrationPlugins > 0) {
    log.info('Trusted host integration plugins loaded', { count: loadedIntegrationPlugins });
  }

  // 1. Init central DB
  const dbPath = path.join(DATA_DIR, 'v2.db');
  const db = initDb(dbPath);
  runMigrations(db);
  assertEnabledIntegrationPluginsAvailable(listIntegrationProfileRows());
  log.info('Central DB ready', { path: dbPath });
  const interruptedJobs = reconcileInterruptedJobs();
  if (interruptedJobs > 0) log.warn('Closed interrupted durable jobs after startup', { count: interruptedJobs });
  const interruptedIntegrations = reconcileInterruptedIntegrationInvocations();
  if (interruptedIntegrations > 0) {
    log.warn('Closed interrupted host integration invocations after startup', { count: interruptedIntegrations });
  }

  // 1a. Fail closed on a half-installed permissions state (see the helper's
  // doc comment). Count both roles and membership rows; zero of both is the
  // intended single-user allow-all.
  const privilegedRows =
    (db.prepare('SELECT COUNT(*) AS n FROM user_roles').get() as { n: number }).n +
    (db.prepare('SELECT COUNT(*) AS n FROM agent_group_members').get() as { n: number }).n;
  assertAccessEnforcementWired(privilegedRows);

  // 1b. Backfill container_configs from legacy container.json files.
  // Idempotent — skips groups that already have a config row.
  backfillContainerConfigs();

  // 1c. One-time filesystem cutover — idempotent, no-op after first run.
  migrateGroupsToClaudeLocal();

  // 2. Container runtime
  ensureContainerRuntimeRunning();
  cleanupOrphans();
  const choiceRecovery = reconcileDurableChoiceResponses();
  if (choiceRecovery.enqueued > 0 || choiceRecovery.expired > 0 || choiceRecovery.pruned > 0) {
    log.info('Reconciled durable choice interactions', choiceRecovery);
  }

  // Keep the host OAuth credential refreshed and reconciled into OneCLI.
  // This is runtime infrastructure; it must not depend on launching Claude CLI.
  startClaudeTokenMaintenance();

  // 3. Channel adapters
  await initChannelAdapters((adapter: ChannelAdapter): ChannelSetup => {
    return {
      onInbound(platformId, threadId, message) {
        routeInbound({
          channelType: adapter.channelType,
          platformId,
          threadId,
          message: {
            id: message.id,
            kind: message.kind,
            content: JSON.stringify(message.content),
            timestamp: message.timestamp,
            isMention: message.isMention,
            isGroup: message.isGroup,
          },
        }).catch((err) => {
          log.error('Failed to route inbound message', { channelType: adapter.channelType, err });
        });
      },
      onInboundEvent(event) {
        routeInbound(event).catch((err) => {
          log.error('Failed to route inbound event', {
            sourceAdapter: adapter.channelType,
            targetChannelType: event.channelType,
            err,
          });
        });
      },
      onMetadata(platformId, name, isGroup) {
        log.info('Channel metadata discovered', {
          channelType: adapter.channelType,
          platformId,
          name,
          isGroup,
        });
      },
      onAction(questionId, selectedOption, userId, context) {
        dispatchResponse({
          questionId,
          value: selectedOption,
          userId,
          channelType: adapter.channelType,
          platformId: context?.platformId ?? '',
          threadId: context?.threadId ?? null,
          messageId: context?.messageId ?? null,
        }).catch((err) => {
          log.error('Failed to handle question response', { questionId, err });
        });
      },
    };
  });

  // 4. Delivery adapter bridge — dispatches to channel adapters
  setDeliveryAdapter(createChannelDeliveryBridge());

  // 5. Start delivery polls
  startActiveDeliveryPoll();
  startSweepDeliveryPoll();
  startJobDeliveryPoll();
  log.info('Delivery polls started');

  // 6. Start host sweep
  startHostSweep();
  log.info('Host sweep started');

  // 7. Start the `ncl` CLI socket server (data/ncl.sock).
  await startCliServer();

  log.info('NanoClaw running');
}

/** Graceful shutdown. */
async function shutdown(signal: string): Promise<void> {
  log.info('Shutdown signal received', { signal });
  for (const cb of getShutdownCallbacks()) {
    try {
      await cb();
      // eslint-disable-next-line no-catch-all/no-catch-all -- shutdown continues through all registered cleanup callbacks
    } catch (err) {
      log.error('Shutdown callback threw', { err });
    }
  }
  stopDeliveryPolls();
  stopJobDeliveryPoll();
  stopHostSweep();
  stopClaudeTokenMaintenance();
  await stopCliServer();
  try {
    await teardownChannelAdapters();
  } finally {
    // Always reset on graceful shutdown — even if teardown threw, we got here
    // via SIGTERM/SIGINT, not a crash, so the next start shouldn't be counted
    // as one.
    resetCircuitBreaker();
    process.exit(0);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

main().catch((err) => {
  log.fatal('Startup failed', { err });
  process.exit(1);
});
