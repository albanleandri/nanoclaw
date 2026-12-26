/**
 * Shared text-message enqueue path for model tools and deterministic task gates.
 *
 * Destination resolution uses the container-visible ACL projection. The host
 * re-authorizes the resolved route before external delivery.
 */
import { getCurrentInReplyTo } from './current-batch.js';
import { findByName, getAllDestinations } from './destinations.js';
import { writeMessageOut } from './db/messages-out.js';
import { getSessionRouting } from './db/session-routing.js';
import { stripInternalTags } from './formatter.js';

function generateId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function destinationList(): string {
  const all = getAllDestinations();
  return all.length === 0 ? '(none)' : all.map((destination) => destination.name).join(', ');
}

export interface TextMessageInput {
  to?: string;
  text: string;
  sender?: string;
  botIndex?: number;
}

export type TextMessageResult =
  { ok: true; seq?: number; resolvedName?: string; suppressed?: true } | { ok: false; error: string };

export function resolveTextRouting(
  to: string | undefined,
): { channelType: string; platformId: string; threadId: string | null; resolvedName: string } | { error: string } {
  if (!to) {
    const session = getSessionRouting();
    if (session.is_task === 1 || session.thread_id?.startsWith('system:tasks')) {
      return { error: `This is a task session — pass to=<destination> explicitly. Options: ${destinationList()}` };
    }
    if (session.channel_type && session.platform_id) {
      return {
        channelType: session.channel_type,
        platformId: session.platform_id,
        threadId: session.thread_id,
        resolvedName: '(current conversation)',
      };
    }
    const all = getAllDestinations();
    if (all.length === 0) return { error: 'No destinations configured.' };
    if (all.length > 1) {
      return { error: `You have multiple destinations — specify "to". Options: ${destinationList()}` };
    }
    to = all[0].name;
  }

  const destination = findByName(to);
  if (!destination) return { error: `Unknown destination "${to}". Known: ${destinationList()}` };
  if (destination.type === 'channel') {
    if (!destination.channelType || !destination.platformId) {
      return { error: `Destination "${to}" has incomplete channel routing.` };
    }
    const session = getSessionRouting();
    return {
      channelType: destination.channelType,
      platformId: destination.platformId,
      threadId:
        session.channel_type === destination.channelType && session.platform_id === destination.platformId
          ? session.thread_id
          : null,
      resolvedName: to,
    };
  }
  if (!destination.agentGroupId) return { error: `Destination "${to}" has incomplete agent routing.` };
  return { channelType: 'agent', platformId: destination.agentGroupId, threadId: null, resolvedName: to };
}

export function enqueueTextMessage(input: TextMessageInput): TextMessageResult {
  if (!input.text) return { ok: false, error: 'text is required' };
  const text = stripInternalTags(input.text);
  if (!text) return { ok: true, suppressed: true };

  const routing = resolveTextRouting(input.to);
  if ('error' in routing) return { ok: false, error: routing.error };

  const content: Record<string, unknown> = { text };
  if (input.sender !== undefined) content.sender = input.sender;
  if (input.botIndex !== undefined) content.bot_index = input.botIndex;
  const seq = writeMessageOut({
    id: generateId(),
    in_reply_to: getCurrentInReplyTo(),
    kind: 'chat',
    platform_id: routing.platformId,
    channel_type: routing.channelType,
    thread_id: routing.threadId,
    content: JSON.stringify(content),
  });
  return { ok: true, seq, resolvedName: routing.resolvedName };
}
