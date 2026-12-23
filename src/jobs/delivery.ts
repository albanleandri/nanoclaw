import {
  getJobDeliveries,
  getJobEvents,
  listRecentJobs,
  markJobEventDelivered,
  type JobEventRecord,
  type JobRecord,
} from '../db/jobs.js';
import { getDeliveryAdapter } from '../delivery.js';
import { log } from '../log.js';
import { getSession } from '../db/sessions.js';
import { authorizeChannelDestination } from '../channel-destination-auth.js';
import { getJobType } from './registry.js';

export const JOB_DELIVERY_DEFAULT_POLL_MS = 10_000;
export const JOB_DELIVERY_DEFAULT_PROGRESS_INTERVAL_MS = 60 * 1000;

let polling = false;
let pollMs = JOB_DELIVERY_DEFAULT_POLL_MS;
let progressIntervalMs = JOB_DELIVERY_DEFAULT_PROGRESS_INTERVAL_MS;

function parseTime(value: string): number {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

function formatEvent(job: JobRecord, event: JobEventRecord, events: JobEventRecord[]): string {
  const definition = getJobType(job.type);
  if (event.level === 'progress') {
    const formatted = definition?.formatProgress?.(event);
    if (formatted) return formatted;
    if (event.message) return event.message;
    const current = job.progress_current ?? '?';
    const total = job.progress_total ?? '?';
    return `Progress: ${current}/${total}`;
  }
  if (event.level === 'final') {
    const formatted = definition?.formatFinal?.(job, events);
    if (formatted) return formatted;
    return event.message ?? `Job ${job.status}.`;
  }
  if (event.level === 'error') return event.message ?? `Job failed. Reference: ${job.id}`;
  return event.message ?? event.event_type;
}

function isTerminal(event: JobEventRecord): boolean {
  return event.level === 'final' || event.level === 'error';
}

function shouldDeliverEvent(
  event: JobEventRecord,
  delivered: ReturnType<typeof getJobDeliveries>,
  events: JobEventRecord[],
): boolean {
  if (event.level === 'progress' && events.some((e) => isTerminal(e) && e.seq > event.seq)) return false;
  if (event.level === 'progress' && events.some((e) => e.level === 'progress' && e.seq > event.seq)) return false;
  if (delivered.some((d) => d.event_seq === event.seq)) return false;
  if (isTerminal(event)) return true;
  if (event.level !== 'progress') return false;

  const lastProgressDelivery = delivered
    .map((d) => parseTime(d.delivered_at))
    .filter((t) => t > 0)
    .sort((a, b) => b - a)[0];
  if (!lastProgressDelivery) return true;
  return Date.now() - lastProgressDelivery >= progressIntervalMs;
}

export async function deliverJobEventsOnce(): Promise<void> {
  const adapter = getDeliveryAdapter();
  if (!adapter) return;

  const jobs = listRecentJobs({ limit: 100 }).filter((job) => job.channel_type && job.platform_id);
  for (const job of jobs) {
    let route: { channelType: string; platformId: string };
    try {
      if (!job.session_id) throw new Error('job has no source session');
      const session = getSession(job.session_id);
      if (!session || session.agent_group_id !== job.agent_group_id) {
        throw new Error('job source session is missing or belongs to another agent');
      }
      const messagingGroup = authorizeChannelDestination(session, job.channel_type!, job.platform_id!);
      if (job.messaging_group_id && job.messaging_group_id !== messagingGroup.id) {
        throw new Error('job messaging-group route does not match its channel route');
      }
      route = { channelType: messagingGroup.channel_type, platformId: messagingGroup.platform_id };
      // eslint-disable-next-line no-catch-all/no-catch-all -- unauthorized/invalid routes stay pending without blocking other jobs
    } catch (err) {
      log.warn('Job event route authorization failed; leaving events pending', { jobId: job.id, err });
      continue;
    }
    const delivered = getJobDeliveries(job.id);
    const events = getJobEvents(job.id, { limit: 500 });
    for (const event of events) {
      if (!shouldDeliverEvent(event, delivered, events)) continue;
      try {
        const platformMessageId = await adapter.deliver(
          route.channelType,
          route.platformId,
          job.thread_id,
          'chat',
          JSON.stringify({ text: formatEvent(job, event, events) }),
        );
        markJobEventDelivered(job.id, event.seq, { platformMessageId });
        delivered.push({
          job_id: job.id,
          event_seq: event.seq,
          message_out_id: null,
          platform_message_id: platformMessageId ?? null,
          delivered_at: new Date().toISOString(),
        });
        // eslint-disable-next-line no-catch-all/no-catch-all -- durable pending event remains available for the next delivery retry
      } catch (err) {
        log.warn('Job event delivery failed, will retry', { jobId: job.id, eventSeq: event.seq, err });
      }
    }
  }
}

export function startJobDeliveryPoll(options: { pollMs?: number; progressIntervalMs?: number } = {}): void {
  if (polling) return;
  polling = true;
  pollMs = options.pollMs ?? JOB_DELIVERY_DEFAULT_POLL_MS;
  progressIntervalMs = options.progressIntervalMs ?? JOB_DELIVERY_DEFAULT_PROGRESS_INTERVAL_MS;
  void poll();
}

export function stopJobDeliveryPoll(): void {
  polling = false;
}

async function poll(): Promise<void> {
  if (!polling) return;
  try {
    await deliverJobEventsOnce();
    // eslint-disable-next-line no-catch-all/no-catch-all -- recurring poll logs and re-arms after any tick failure
  } catch (err) {
    log.error('Job delivery poll error', { err });
  }
  setTimeout(poll, pollMs);
}

export function setJobDeliveryProgressIntervalForTesting(ms: number): void {
  progressIntervalMs = ms;
}
