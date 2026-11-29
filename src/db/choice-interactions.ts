import { getDb } from './connection.js';
import type { ChoiceInteraction, ChoiceInteractionOption } from '../types.js';

type ChoiceRow = Omit<ChoiceInteraction, 'options' | 'metadata'> & {
  options_json: string;
  metadata_json: string;
};

export type ChoiceClaimResult =
  | { outcome: 'accepted'; interaction: ChoiceInteraction; option: ChoiceInteractionOption }
  | { outcome: 'expired'; interaction: ChoiceInteraction }
  | { outcome: 'duplicate'; interaction: ChoiceInteraction }
  | { outcome: 'invalid'; reason: string };

function hydrate(row: ChoiceRow): ChoiceInteraction {
  const { options_json, metadata_json, ...rest } = row;
  return {
    ...rest,
    options: JSON.parse(options_json) as ChoiceInteractionOption[],
    metadata: JSON.parse(metadata_json) as Record<string, unknown>,
  };
}

export function createChoiceInteraction(
  interaction: Omit<
    ChoiceInteraction,
    'status' | 'answered_at' | 'answered_option_id' | 'resolved_at' | 'event_enqueued_at'
  >,
): boolean {
  const result = getDb()
    .prepare(
      `INSERT OR IGNORE INTO choice_interactions
       (callback_token, interaction_id, agent_group_id, session_id, messaging_group_id, user_id,
        message_out_id, platform_message_id, channel_type, platform_id, thread_id, title, question,
        options_json, metadata_json, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    )
    .run(
      interaction.callback_token,
      interaction.interaction_id,
      interaction.agent_group_id,
      interaction.session_id,
      interaction.messaging_group_id,
      interaction.user_id,
      interaction.message_out_id,
      interaction.platform_message_id,
      interaction.channel_type,
      interaction.platform_id,
      interaction.thread_id,
      interaction.title,
      interaction.question,
      JSON.stringify(interaction.options),
      JSON.stringify(interaction.metadata),
      interaction.expires_at,
      interaction.created_at,
    );
  return result.changes === 1;
}

export function getChoiceInteraction(callbackToken: string): ChoiceInteraction | undefined {
  const row = getDb().prepare('SELECT * FROM choice_interactions WHERE callback_token = ?').get(callbackToken) as
    ChoiceRow | undefined;
  return row ? hydrate(row) : undefined;
}

export function getChoiceInteractionByPublicId(
  agentGroupId: string,
  sessionId: string,
  interactionId: string,
): ChoiceInteraction | undefined {
  const row = getDb()
    .prepare(
      `SELECT * FROM choice_interactions
       WHERE agent_group_id = ? AND session_id = ? AND interaction_id = ?
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(agentGroupId, sessionId, interactionId) as ChoiceRow | undefined;
  return row ? hydrate(row) : undefined;
}

export function updateChoicePlatformMessageId(callbackToken: string, platformMessageId: string): void {
  getDb()
    .prepare(
      `UPDATE choice_interactions SET platform_message_id = ?
       WHERE callback_token = ? AND platform_message_id IS NULL`,
    )
    .run(platformMessageId, callbackToken);
}

/** Validate every binding and atomically transition one pending interaction. */
export function claimChoiceInteraction(input: {
  callbackToken: string;
  optionId: string;
  channelType: string;
  platformId: string;
  threadId: string | null;
  userId: string;
  platformMessageId: string | null;
  now: string;
}): ChoiceClaimResult {
  return getDb()
    .transaction((): ChoiceClaimResult => {
      const raw = getDb()
        .prepare('SELECT * FROM choice_interactions WHERE callback_token = ?')
        .get(input.callbackToken) as ChoiceRow | undefined;
      if (!raw) return { outcome: 'invalid', reason: 'unknown-token' };
      const interaction = hydrate(raw);

      if (interaction.channel_type !== input.channelType) return { outcome: 'invalid', reason: 'channel-mismatch' };
      if (interaction.platform_id !== input.platformId) return { outcome: 'invalid', reason: 'chat-mismatch' };
      if (interaction.thread_id !== input.threadId) return { outcome: 'invalid', reason: 'thread-mismatch' };
      if (interaction.user_id !== input.userId) return { outcome: 'invalid', reason: 'user-mismatch' };
      if (
        interaction.platform_message_id &&
        input.platformMessageId &&
        interaction.platform_message_id !== input.platformMessageId
      ) {
        return { outcome: 'invalid', reason: 'message-mismatch' };
      }

      const option = interaction.options.find((candidate) => candidate.id === input.optionId);
      if (!option) return { outcome: 'invalid', reason: 'unknown-option' };
      if (interaction.status === 'answered') return { outcome: 'duplicate', interaction };
      if (interaction.status === 'expired') return { outcome: 'expired', interaction };

      if (Date.parse(interaction.expires_at) <= Date.parse(input.now)) {
        getDb()
          .prepare(
            `UPDATE choice_interactions SET status = 'expired', resolved_at = ?
             WHERE callback_token = ? AND status = 'pending'`,
          )
          .run(input.now, input.callbackToken);
        return {
          outcome: 'expired',
          interaction: { ...interaction, status: 'expired', resolved_at: input.now },
        };
      }

      const claimed = getDb()
        .prepare(
          `UPDATE choice_interactions
           SET status = 'answered', answered_at = ?, answered_option_id = ?, resolved_at = ?,
               platform_message_id = COALESCE(platform_message_id, ?)
           WHERE callback_token = ? AND status = 'pending'`,
        )
        .run(input.now, input.optionId, input.now, input.platformMessageId, input.callbackToken);
      if (claimed.changes !== 1) {
        const latest = getChoiceInteraction(input.callbackToken);
        return latest?.status === 'expired'
          ? { outcome: 'expired', interaction: latest }
          : { outcome: 'duplicate', interaction: latest ?? interaction };
      }

      return {
        outcome: 'accepted',
        interaction: {
          ...interaction,
          status: 'answered',
          answered_at: input.now,
          answered_option_id: input.optionId,
          resolved_at: input.now,
          platform_message_id: interaction.platform_message_id ?? input.platformMessageId,
        },
        option,
      };
    })
    .immediate();
}

export function listUnenqueuedChoiceAnswers(): ChoiceInteraction[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM choice_interactions
         WHERE status = 'answered' AND event_enqueued_at IS NULL
         ORDER BY answered_at ASC`,
      )
      .all() as ChoiceRow[]
  ).map(hydrate);
}

export function markChoiceEventEnqueued(callbackToken: string, at: string): void {
  getDb()
    .prepare(
      `UPDATE choice_interactions SET event_enqueued_at = ?
       WHERE callback_token = ? AND status = 'answered' AND event_enqueued_at IS NULL`,
    )
    .run(at, callbackToken);
}

/** Bound state growth while retaining recent terminal rows for diagnostics. */
export function expireAndPruneChoiceInteractions(now: string, retentionDays = 30): { expired: number; pruned: number } {
  const expired = getDb()
    .prepare(
      `UPDATE choice_interactions SET status = 'expired', resolved_at = ?
       WHERE status = 'pending' AND expires_at <= ?`,
    )
    .run(now, now).changes;
  const cutoff = new Date(Date.parse(now) - retentionDays * 86_400_000).toISOString();
  const pruned = getDb()
    .prepare(`DELETE FROM choice_interactions WHERE status != 'pending' AND resolved_at < ?`)
    .run(cutoff).changes;
  return { expired, pruned };
}
