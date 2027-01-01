import { execFileSync } from 'child_process';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { recordOneCliModelSecret } from '../src/onecli-grants.js';
import { run as runClaudeAuth } from './auth.js';
import { run as runProviderAuth } from './provider-auth.js';
import { emitStatus } from './status.js';

vi.mock('child_process', () => ({ execFileSync: vi.fn() }));
vi.mock('./status.js', () => ({ emitStatus: vi.fn() }));
vi.mock('../src/onecli-grants.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/onecli-grants.js')>()),
  recordOneCliModelSecret: vi.fn(),
}));

describe('OneCLI provider setup records the created credential', () => {
  beforeEach(() => vi.resetAllMocks());

  it.each([
    {
      provider: 'claude',
      run: runClaudeAuth,
      args: ['--create', '--value', 'fixture-credential', '--force'],
      status: 'AUTH',
    },
    {
      provider: 'codex',
      run: runProviderAuth,
      args: ['codex', '--api-key', 'fixture-credential', '--force'],
      status: 'PROVIDER_AUTH',
    },
  ])(
    'uses the exact ID returned during $provider setup, even when an older secret exists',
    async ({ provider, run, args, status }) => {
      const older = { id: 'existing', name: 'Existing', type: 'anthropic', hostPattern: 'api.openai.com' };
      const created = { ...older, id: 'created', name: 'Created' };
      vi.mocked(execFileSync)
        .mockReturnValueOnce(JSON.stringify({ data: [older] }))
        .mockReturnValueOnce(JSON.stringify({ data: { id: created.id } }))
        .mockReturnValueOnce(JSON.stringify({ data: [older, created] }));
      await run(args);
      expect(recordOneCliModelSecret).toHaveBeenCalledExactlyOnceWith(provider, created.id);
      expect(emitStatus).toHaveBeenCalledWith(
        status,
        expect.objectContaining({ SECRET_ID: created.id, STATUS: 'success' }),
      );
    },
  );
});
