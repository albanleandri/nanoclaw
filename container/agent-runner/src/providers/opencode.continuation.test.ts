import { describe, expect, it } from 'bun:test';

import { OpenCodeContinuationInvalidError, OpenCodeProvider, toOpenCodeContinuationInvalidError } from './opencode.js';

describe('OpenCode continuation invalidation', () => {
  it('marks a terminal post-acceptance API error as unsafe to resume', () => {
    const provider = new OpenCodeProvider();
    const error = toOpenCodeContinuationInvalidError(new Error('Unauthorized: API keys must use /v1/chat/completions'));

    expect(error).toBeInstanceOf(OpenCodeContinuationInvalidError);
    expect(error.name).toBe('OpenCodeContinuationInvalidError');
    expect(error.message).toContain('API keys must use /v1/chat/completions');
    expect(provider.isSessionInvalid(error)).toBe(true);
  });

  it('does not double-wrap an already classified failure', () => {
    const error = new OpenCodeContinuationInvalidError('OpenCode session error');
    expect(toOpenCodeContinuationInvalidError(error)).toBe(error);
  });

  it('keeps stale-session heuristics without treating every API error as invalid', () => {
    const provider = new OpenCodeProvider();

    expect(provider.isSessionInvalid(new Error('session not found'))).toBe(true);
    expect(provider.isSessionInvalid(new Error('API rate limit exceeded'))).toBe(false);
    expect(toOpenCodeContinuationInvalidError('stream failed').message).toBe('stream failed');
  });
});
