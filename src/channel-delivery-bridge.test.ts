import { describe, expect, it, vi } from 'vitest';

import { createChannelDeliveryBridge } from './channel-delivery-bridge.js';

describe('channel delivery bridge', () => {
  it('throws when the requested channel adapter is inactive', async () => {
    const bridge = createChannelDeliveryBridge(() => undefined);

    await expect(bridge.deliver('missing-channel', 'destination', null, 'chat', '{"text":"hello"}')).rejects.toThrow(
      /no active adapter.*missing-channel/i,
    );
  });

  it('parses content and delegates to the active adapter', async () => {
    const deliver = vi.fn().mockResolvedValue('platform-id');
    const bridge = createChannelDeliveryBridge(() => ({ deliver }));

    await expect(bridge.deliver('discord', 'destination', 'thread', 'chat', '{"text":"hello"}')).resolves.toBe(
      'platform-id',
    );
    expect(deliver).toHaveBeenCalledWith('destination', 'thread', {
      kind: 'chat',
      content: { text: 'hello' },
      files: undefined,
    });
  });

  it('renders a readable numbered fallback when callback buttons are unavailable', async () => {
    const deliver = vi.fn().mockResolvedValue('platform-id');
    const bridge = createChannelDeliveryBridge(() => ({ deliver, supportsCallbackButtons: false }));

    await bridge.deliver(
      'cli',
      'local',
      null,
      'chat-sdk',
      JSON.stringify({
        type: 'choice_prompt',
        title: 'Linux Quiz',
        question: 'Which command?',
        options: [{ label: 'A — find' }, { label: 'B — du' }, { label: 'C — ls' }],
      }),
    );

    expect(deliver).toHaveBeenCalledWith('local', null, {
      kind: 'chat',
      content: {
        text: expect.stringMatching(
          /Linux Quiz[\s\S]*Which command\?[\s\S]*1\. A — find[\s\S]*2\. B — du[\s\S]*3\. C — ls[\s\S]*does not support choice buttons/i,
        ),
      },
      files: undefined,
    });
  });

  it('preserves callback-capable delivery payloads unchanged', async () => {
    const deliver = vi.fn().mockResolvedValue('platform-id');
    const bridge = createChannelDeliveryBridge(() => ({ deliver, supportsCallbackButtons: true }));
    const content = { type: 'choice_prompt', title: 'Quiz', question: 'Pick', options: ['A'] };

    await bridge.deliver('telegram', 'telegram:42', null, 'chat-sdk', JSON.stringify(content));

    expect(deliver).toHaveBeenCalledWith('telegram:42', null, {
      kind: 'chat-sdk',
      content,
      files: undefined,
    });
  });

  it('ignores malformed fallback options but keeps valid string and object labels', async () => {
    const deliver = vi.fn().mockResolvedValue('platform-id');
    const bridge = createChannelDeliveryBridge(() => ({ deliver, supportsCallbackButtons: false }));

    await bridge.deliver(
      'cli',
      'local',
      null,
      'chat-sdk',
      JSON.stringify({
        type: 'choice_prompt',
        title: 'Quiz',
        question: 'Pick',
        options: [null, 42, {}, 'A', { label: 'B' }],
      }),
    );

    expect(deliver).toHaveBeenCalledWith('local', null, {
      kind: 'chat',
      content: { text: expect.stringMatching(/1\. A[\s\S]*2\. B/) },
      files: undefined,
    });
  });

  it('preserves a choice payload when no usable fallback labels remain', async () => {
    const deliver = vi.fn().mockResolvedValue('platform-id');
    const bridge = createChannelDeliveryBridge(() => ({ deliver, supportsCallbackButtons: false }));
    const content = { type: 'choice_prompt', title: 'Quiz', question: 'Pick', options: [null, {}] };

    await bridge.deliver('cli', 'local', null, 'chat-sdk', JSON.stringify(content));

    expect(deliver).toHaveBeenCalledWith('local', null, {
      kind: 'chat-sdk',
      content,
      files: undefined,
    });
  });
});
