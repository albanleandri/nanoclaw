import type { ChannelAdapter } from './channels/adapter.js';
import { getChannelAdapter } from './channels/channel-registry.js';
import type { ChannelDeliveryAdapter } from './delivery.js';

type DeliveryTarget = Pick<ChannelAdapter, 'deliver' | 'setTyping' | 'supportsCallbackButtons'>;
type AdapterLookup = (channelType: string) => DeliveryTarget | undefined;

function choiceFallback(content: Record<string, unknown>): { text: string } | null {
  if (content.type !== 'ask_question' && content.type !== 'choice_prompt') return null;
  const options = Array.isArray(content.options) ? content.options : [];
  const labels = options
    .map((option) => {
      if (typeof option === 'string') return option;
      if (option && typeof option === 'object' && typeof (option as Record<string, unknown>).label === 'string') {
        return (option as Record<string, string>).label;
      }
      return null;
    })
    .filter((label): label is string => Boolean(label));
  if (labels.length === 0) return null;

  const title = typeof content.title === 'string' && content.title ? content.title : 'Question';
  const question = typeof content.question === 'string' ? content.question : '';
  return {
    text: [
      title,
      question,
      'Choices:',
      ...labels.map((label, index) => `${index + 1}. ${label}`),
      'This channel does not support choice buttons. Reply with the choice label in a new message.',
    ]
      .filter(Boolean)
      .join('\n\n'),
  };
}

/** Bridge session delivery rows to live channel adapters. */
export function createChannelDeliveryBridge(lookup: AdapterLookup = getChannelAdapter): ChannelDeliveryAdapter {
  function requireAdapter(channelType: string): DeliveryTarget {
    const adapter = lookup(channelType);
    if (!adapter) throw new Error(`No active adapter for channel type: ${channelType}`);
    return adapter;
  }

  return {
    async deliver(channelType, platformId, threadId, kind, content, files) {
      const adapter = requireAdapter(channelType);
      const parsed = JSON.parse(content) as Record<string, unknown>;
      const fallback = adapter.supportsCallbackButtons ? null : choiceFallback(parsed);
      return adapter.deliver(platformId, threadId, {
        kind: fallback ? 'chat' : kind,
        content: fallback ?? parsed,
        files,
      });
    },
    async setTyping(channelType, platformId, threadId) {
      await lookup(channelType)?.setTyping?.(platformId, threadId);
    },
    async sendStatus(channelType, platformId, threadId, text) {
      const adapter = requireAdapter(channelType);
      await adapter.deliver(platformId, threadId, { kind: 'chat', content: { text } });
    },
  };
}
