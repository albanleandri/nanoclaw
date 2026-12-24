import { afterEach, describe, expect, it, vi } from 'vitest';

import { getRegisteredChannelNames } from './channel-registry.js';
import { openApprovalsDm } from './telegram.js';

afterEach(() => vi.unstubAllGlobals());

describe('Telegram channel registration', () => {
  it('registers the dedicated Claude, Codex, Lumo, and approvals adapters', () => {
    expect(getRegisteredChannelNames()).toEqual(
      expect.arrayContaining(['telegram', 'telegram_codex', 'telegram_lumo', 'telegram_approvals']),
    );
  });

  // If this stopped throwing, cards would go to a chat Telegram refuses, instead of falling back.
  it('rejects an approvals DM the approver has not opened yet', async () => {
    const respond = (ok: boolean) => vi.fn(async () => new Response(JSON.stringify({ ok })));
    vi.stubGlobal('fetch', respond(false));
    await expect(openApprovalsDm('token', '42')).rejects.toThrow('must message the bot first');
    vi.stubGlobal('fetch', respond(true));
    await expect(openApprovalsDm('token', '42')).resolves.toBe('telegram:42');
  });
});
