import { describe, expect, it } from 'vitest';
import { resolveTelegramPoolTokens } from './telegram-pool-config.js';

describe('resolveTelegramPoolTokens', () => {
  it('keeps the legacy list when no numbered bots are configured', () => {
    expect(resolveTelegramPoolTokens(' first , second, ', {})).toEqual(['first', 'second']);
  });

  it('uses numbered bots in numeric order when the legacy list is removed', () => {
    expect(
      resolveTelegramPoolTokens(undefined, {
        TELEGRAM_BOT_POOL_10_TOKEN: ' tenth ',
        TELEGRAM_BOT_POOL_2_TOKEN: 'second',
        TELEGRAM_BOT_POOL_1_TOKEN: 'first',
      }),
    ).toEqual(['first', 'second', 'tenth']);
  });

  it('uses numbered bots instead of the legacy list without duplicating them', () => {
    expect(resolveTelegramPoolTokens('old, bots', { TELEGRAM_BOT_POOL_1_TOKEN: 'new' })).toEqual(['new']);
  });

  it('ignores empty and non-numbered entries', () => {
    expect(
      resolveTelegramPoolTokens('legacy', {
        TELEGRAM_BOT_POOL_1_TOKEN: '',
        TELEGRAM_BOT_POOL_0_TOKEN: 'invalid',
        TELEGRAM_BOT_POOL_EXTRA: 'invalid',
        TELEGRAM_BOT_POOL_2: 'invalid',
      }),
    ).toEqual(['legacy']);
  });
});
