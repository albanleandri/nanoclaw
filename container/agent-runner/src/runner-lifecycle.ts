import { runPollLoop, type PollLoopConfig } from './poll-loop.js';

/**
 * Run the poll loop, then end the process.
 *
 * Returning from the loop is not enough: a provider child (OpenCode server,
 * Codex app-server) keeps the event loop alive, and the host treats the
 * lingering container as able to take new messages. The runner is PID 1, so
 * exiting also ends every provider child in the container.
 */
export async function runUntilIdleThenExit(config: PollLoopConfig): Promise<never> {
  await runPollLoop(config);
  process.exit(0);
}
