import { describe, expect, it, vi } from 'vitest';

import { resolveRuntimeForSpawn } from './container-runner.js';
import type { EffectiveProviderConfig } from './providers/effective-provider.js';

describe('resolveRuntimeForSpawn', () => {
  it('returns the selection and descriptor and logs the selection', () => {
    const config: EffectiveProviderConfig = { provider: 'claude', model: 'opus', runtimeStateKey: 'claude' };
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const resolved = resolveRuntimeForSpawn(config, logger);
    expect(resolved?.selection.runtimeId).toBe('claude-sdk');
    expect(resolved?.descriptor.id).toBe('claude-sdk');
    expect(logger.debug).toHaveBeenCalledWith(
      'runtime selection',
      expect.objectContaining({ runtimeId: 'claude-sdk' }),
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns when a legacy provider has no runtime descriptor', () => {
    const config: EffectiveProviderConfig = { provider: 'unknown-xyz', runtimeStateKey: 'unknown-xyz' };
    const logger = { debug: vi.fn(), warn: vi.fn() };
    expect(resolveRuntimeForSpawn(config, logger)).toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });
});
