/**
 * Interactive module — generic ask_user_question flow.
 *
 * Container-side `ask_user_question` writes a chat-sdk card to outbound.db +
 * polls inbound.db for a `question_response` system message. On the host side
 * this module handles the button-click response: look up the pending_questions
 * row, write the response into the session's inbound.db, wake the container.
 *
 * The `createPendingQuestion` call in `deliverMessage` (delivery.ts) stays
 * inline in core — it's 15 lines guarded by `hasTable('pending_questions')`,
 * modularizing it adds more registry surface than it saves.
 */
import { getDb, hasTable } from '../../db/connection.js';
import { deletePendingQuestion, getPendingQuestion, getSession } from '../../db/sessions.js';
import {
  claimChoiceInteraction,
  expireAndPruneChoiceInteractions,
  listUnenqueuedChoiceAnswers,
  markChoiceEventEnqueued,
} from '../../db/choice-interactions.js';
import { wakeContainer } from '../../container-runner.js';
import { registerResponseHandler, type ResponsePayload } from '../../response-registry.js';
import { log } from '../../log.js';
import { writeSessionMessage, writeSessionMessageIfAbsent } from '../../session-manager.js';
import { namespacedUserId } from '../../platform-id.js';
import { getDeliveryAdapter } from '../../delivery.js';
import type { ChoiceInteraction } from '../../types.js';

const EXPIRED_MESSAGE = 'This question has expired. Start or continue the quiz to reopen it.';

function choiceResponseContent(interaction: ChoiceInteraction): string {
  const option = interaction.options.find((candidate) => candidate.id === interaction.answered_option_id);
  if (!option || !interaction.answered_at)
    throw new Error(`Answered choice ${interaction.callback_token} has no answer`);
  return JSON.stringify({
    type: 'choice_response',
    interaction_id: interaction.interaction_id,
    value: option.value,
    label: option.label,
    metadata: interaction.metadata,
    answered_at: interaction.answered_at,
  });
}

function enqueueChoiceResponse(interaction: ChoiceInteraction): boolean {
  const inserted = writeSessionMessageIfAbsent(interaction.agent_group_id, interaction.session_id, {
    id: `choice-response-${interaction.callback_token}`,
    kind: 'chat',
    timestamp: interaction.answered_at as string,
    platformId: interaction.platform_id,
    channelType: interaction.channel_type,
    threadId: interaction.thread_id,
    trigger: 1,
    content: choiceResponseContent(interaction),
  });
  markChoiceEventEnqueued(interaction.callback_token, new Date().toISOString());
  return inserted;
}

async function editChoiceMessage(
  interaction: ChoiceInteraction,
  messageId: string | null,
  text: string,
): Promise<void> {
  if (!messageId) return;
  const adapter = getDeliveryAdapter();
  if (!adapter) return;
  try {
    await adapter.deliver(
      interaction.channel_type,
      interaction.platform_id,
      interaction.thread_id,
      'chat-sdk',
      JSON.stringify({ operation: 'edit', messageId, text }),
    );
    // eslint-disable-next-line no-catch-all/no-catch-all -- answer state is durable even when the cosmetic prompt edit fails
  } catch (err) {
    log.warn('Failed to update durable choice prompt', { callbackToken: interaction.callback_token, err });
  }
}

async function handleDurableChoiceResponse(payload: ResponsePayload): Promise<boolean> {
  if (!payload.questionId.startsWith('ncc:')) return false;
  const callbackToken = payload.questionId.slice(4);
  if (!callbackToken || !payload.value) return true;
  const canonicalUser = payload.userId ? namespacedUserId(payload.channelType, payload.userId) : '';
  const result = claimChoiceInteraction({
    callbackToken,
    optionId: payload.value,
    channelType: payload.channelType,
    platformId: payload.platformId,
    threadId: payload.threadId,
    userId: canonicalUser,
    platformMessageId: payload.messageId ?? null,
    now: new Date().toISOString(),
  });
  if (result.outcome === 'invalid') {
    log.warn('Durable choice callback rejected', { callbackToken, reason: result.reason });
    return true;
  }
  if (result.outcome === 'duplicate') {
    log.debug('Duplicate durable choice callback ignored', { callbackToken });
    return true;
  }
  if (result.outcome === 'expired') {
    await editChoiceMessage(
      result.interaction,
      payload.messageId ?? result.interaction.platform_message_id,
      `${result.interaction.title}\n\n${EXPIRED_MESSAGE}`,
    );
    log.info('Expired durable choice callback acknowledged', { callbackToken });
    return true;
  }

  await editChoiceMessage(
    result.interaction,
    payload.messageId ?? result.interaction.platform_message_id,
    `${result.interaction.title}\n\n${result.interaction.question}\n\nSelected: ${result.option.selectedLabel}`,
  );
  const inserted = enqueueChoiceResponse(result.interaction);
  const session = getSession(result.interaction.session_id);
  if (inserted && session) await wakeContainer(session);
  if (!session) {
    log.warn('Session missing for durable choice response', {
      callbackToken,
      sessionId: result.interaction.session_id,
    });
  }
  log.info('Durable choice response routed', {
    callbackToken,
    sessionId: result.interaction.session_id,
  });
  return true;
}

async function handleInteractiveResponse(payload: ResponsePayload): Promise<boolean> {
  if (await handleDurableChoiceResponse(payload)) return true;
  if (!hasTable(getDb(), 'pending_questions')) return false;

  const pq = getPendingQuestion(payload.questionId);
  if (!pq) return false;

  const session = getSession(pq.session_id);
  if (!session) {
    log.warn('Session not found for pending question', { questionId: payload.questionId, sessionId: pq.session_id });
    deletePendingQuestion(payload.questionId);
    return true; // claimed — we owned this questionId even though the session is gone
  }

  writeSessionMessage(session.agent_group_id, session.id, {
    id: `qr-${payload.questionId}-${Date.now()}`,
    kind: 'system',
    timestamp: new Date().toISOString(),
    platformId: pq.platform_id,
    channelType: pq.channel_type,
    threadId: pq.thread_id,
    trigger: 0,
    content: JSON.stringify({
      type: 'question_response',
      questionId: payload.questionId,
      selectedOption: payload.value,
      userId: payload.userId ?? '',
    }),
  });

  deletePendingQuestion(payload.questionId);
  log.info('Question response routed', {
    questionId: payload.questionId,
    selectedOption: payload.value,
    sessionId: session.id,
  });

  await wakeContainer(session);
  return true;
}

/** Recover an answer claimed before a host crash but not yet written to the session DB. */
export function reconcileDurableChoiceResponses(): { enqueued: number; expired: number; pruned: number } {
  const maintenance = expireAndPruneChoiceInteractions(new Date().toISOString());
  let enqueued = 0;
  for (const interaction of listUnenqueuedChoiceAnswers()) {
    try {
      if (enqueueChoiceResponse(interaction)) enqueued++;
      // eslint-disable-next-line no-catch-all/no-catch-all -- reconciliation isolates corrupt/stale interactions and continues with the remainder
    } catch (err) {
      log.warn('Failed to reconcile durable choice response', { callbackToken: interaction.callback_token, err });
    }
  }
  return { enqueued, ...maintenance };
}

registerResponseHandler(handleInteractiveResponse);
