import { describe, expect, it, vi } from 'vitest';
import { TelegramAdapter, type TelegramCallbackQuery } from '@chat-adapter/telegram';
import type { ChatInstance } from 'chat';

class CallbackTestAdapter extends TelegramAdapter {
  readonly apiCalls: Array<{ method: string; payload?: Record<string, unknown> | FormData }> = [];

  attachChat(chat: Pick<ChatInstance, 'processAction'>): void {
    this.chat = chat as ChatInstance;
  }

  click(callbackQuery: TelegramCallbackQuery): void {
    this.handleCallbackQuery(callbackQuery);
  }

  protected override async telegramFetch<TResult>(
    method: string,
    payload?: Record<string, unknown> | FormData,
  ): Promise<TResult> {
    this.apiCalls.push({ method, payload });
    return { ok: true } as TResult;
  }
}

describe('Telegram callback acknowledgement', () => {
  it('acknowledges the callback without waiting for action processing', () => {
    const adapter = new CallbackTestAdapter({
      botToken: 'test-token',
      mode: 'webhook',
      // This unit test calls the callback handler directly; no webhook request
      // crosses a trust boundary here.
      allowUnverifiedWebhooks: true,
    });
    const neverSettles = new Promise<void>(() => {});
    const processAction = vi.fn(() => neverSettles);
    adapter.attachChat({ processAction } as Pick<ChatInstance, 'processAction'>);

    adapter.click({
      id: 'callback-1',
      from: { id: 7, is_bot: false, first_name: 'Quiz User' },
      message: {
        message_id: 99,
        date: 1,
        chat: { id: 42, type: 'private', first_name: 'Quiz User' },
        text: 'Linux Quiz',
      },
      chat_instance: 'chat-instance',
      data: `chat:${JSON.stringify({ a: 'ncc:AbCdEfGhIjKl:optid001', v: 'optid001' })}`,
    } as TelegramCallbackQuery);

    expect(processAction).toHaveBeenCalledTimes(1);
    expect(adapter.apiCalls).toEqual([{ method: 'answerCallbackQuery', payload: { callback_query_id: 'callback-1' } }]);
  });
});
