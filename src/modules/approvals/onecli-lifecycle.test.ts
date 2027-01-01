import type { ApprovalRequest } from '@onecli-sh/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, initTestDb, runMigrations } from '../../db/index.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { getPendingApproval, getPendingApprovalsByAction } from '../../db/sessions.js';
import type { ChannelDeliveryAdapter } from '../../delivery.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { upsertUser } from '../permissions/db/users.js';

vi.mock('./primitive.js', () => ({
  pickApprover: () => ['telegram:owner'],
  pickApprovalDelivery: vi.fn().mockResolvedValue({
    userId: 'telegram:owner',
    messagingGroup: {
      id: 'mg-admin',
      channel_type: 'telegram_approvals',
      platform_id: 'admin-dm',
    },
  }),
}));

vi.mock('../../container-runner.js', () => ({ wakeContainer: vi.fn() }));
vi.mock('../../session-manager.js', () => ({ writeSessionMessage: vi.fn() }));

vi.mock('../../config.js', () => ({
  ONECLI_API_KEY: 'test-key',
  ONECLI_URL: 'http://127.0.0.1:1',
}));

import {
  handleOneCLIApprovalRequest,
  ONECLI_ACTION,
  startOneCLIApprovalHandler,
  stopOneCLIApprovalHandler,
} from './onecli-approvals.js';
import { handleApprovalsResponse } from './response-handler.js';

function makeRequest(): ApprovalRequest {
  return {
    id: 'onecli-request-1',
    method: 'GET',
    url: 'https://example.com/private',
    host: 'example.com',
    path: '/private',
    headers: {},
    bodyPreview: null,
    agent: { id: 'agent-1', name: 'Agent', externalId: 'ag-1' },
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    timeoutSeconds: 60,
  };
}

describe('OneCLI approval lifecycle', () => {
  beforeEach(() => {
    const db = initTestDb();
    runMigrations(db);
    createAgentGroup({
      id: 'ag-1',
      name: 'Agent',
      folder: 'agent',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
  });

  afterEach(() => {
    stopOneCLIApprovalHandler();
    vi.unstubAllGlobals();
    closeDb();
  });

  it('persists resolver state before delivery and cleans it up when delivery fails', async () => {
    let approvalId = '';
    const adapter = {
      async deliver(
        _channelType: string,
        _platformId: string,
        _threadId: string | null,
        _kind: string,
        content: string,
      ) {
        const approvalCard = JSON.parse(content) as { questionId: string; layout?: string };
        approvalId = approvalCard.questionId;
        expect(approvalCard.layout).toBe('vertical');
        expect(getPendingApproval(approvalId)?.status).toBe('pending');
        throw new Error('platform unavailable');
      },
    };

    await expect(handleOneCLIApprovalRequest(makeRequest(), adapter)).resolves.toBe('deny');
    expect(approvalId).not.toBe('');
    expect(getPendingApprovalsByAction(ONECLI_ACTION)).toEqual([]);
  });
  it.each([
    { click: 'approve', decision: 'approve' },
    { click: 'reject', decision: 'deny' },
  ])('posts $decision to OneCLI for a $click from the Telegram approvals bot', async ({ click, decision }) => {
    const now = new Date().toISOString();
    upsertUser({ id: 'telegram:owner', kind: 'telegram', display_name: 'Owner', created_at: now });
    grantRole({ user_id: 'telegram:owner', role: 'owner', agent_group_id: null, granted_by: null, granted_at: now });

    const request = makeRequest();
    const gateway = 'http://127.0.0.1:2';
    const recordDecision = vi.fn<(body: { decision: string }) => void>();
    let polled = false;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit): Promise<Response> => {
      if (input === 'http://127.0.0.1:1/v1/gateway-url') return Response.json({ url: gateway });
      if (input === `${gateway}/v1/approvals/pending`) {
        if (!polled) {
          polled = true;
          return Response.json({ requests: [request], timeoutSeconds: 60 });
        }
        // The gateway's next empty poll stays open until handler teardown.
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
      }
      if (input === `${gateway}/v1/approvals/${request.id}/decision` && init?.method === 'POST') {
        recordDecision(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }
      throw new Error('Unexpected OneCLI request in test');
    });
    const deliver = vi.fn<ChannelDeliveryAdapter['deliver']>(async () => 'telegram-card');
    startOneCLIApprovalHandler({ deliver });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
    const [channelType, platformId, threadId, kind, content] = deliver.mock.calls[0];
    expect([channelType, platformId, threadId, kind]).toEqual(['telegram_approvals', 'admin-dm', null, 'chat-sdk']);
    const card = JSON.parse(content) as { questionId: string; options: { value: string }[] };
    expect(card.options.map(({ value }) => value)).toEqual(['approve', 'reject']);
    const response = { questionId: card.questionId, value: click, channelType, platformId, threadId };

    await expect(handleApprovalsResponse({ ...response, userId: 'stranger' })).resolves.toBe(true);
    expect(getPendingApproval(card.questionId)?.status).toBe('pending');
    expect(recordDecision).not.toHaveBeenCalled();

    await expect(handleApprovalsResponse({ ...response, userId: 'owner' })).resolves.toBe(true);
    await vi.waitFor(() => expect(recordDecision).toHaveBeenCalledExactlyOnceWith({ decision }));
    expect(getPendingApproval(card.questionId)).toBeUndefined();
    await expect(handleApprovalsResponse({ ...response, userId: 'owner' })).resolves.toBe(false);
    expect(recordDecision).toHaveBeenCalledOnce();
  });
});
