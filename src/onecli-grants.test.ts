import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { OneCLI } from '@onecli-sh/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { compileContainerLaunchPlan } from './container-launch-plan.js';
import {
  ensureOneCliAgentWithModelGrant,
  oneCliCreatedSecretId,
  recordOneCliModelSecret,
  resolveOneCliModelGrant,
} from './onecli-grants.js';

const gateway = { url: 'http://vault.test/', apiKey: 'test-management-key', projectId: 'test-project' };
const agent = { identifier: 'ag-1', name: 'Group' };
const target = { id: 'target/id', identifier: agent.identifier, secretMode: 'selective' };
const credential = { id: 'model/id', name: 'Anthropic', hostPattern: 'api.anthropic.com', type: 'anthropic' };
const listURL = '/v1/agents';
const grantsURL = `${listURL}/target%2Fid/grants`;
const addURL = `${grantsURL}/secrets/model%2Fid`;
const model = { name: credential.name, host: credential.hostPattern, type: credential.type };

function fixture(settings: { agents?: unknown; grants?: unknown; secrets?: unknown; putStatus?: number } = {}) {
  const requests: string[] = [];
  const request = vi.fn<typeof fetch>(async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    requests.push(`${init?.method} ${pathname}`);
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer test-management-key');
    expect(headers.get('x-project-id')).toBe('test-project');
    if (init?.method === 'POST' && pathname === listURL) {
      expect(JSON.parse(String(init.body))).toEqual(agent);
      return new Response(null, { status: 409 });
    }
    if (pathname === listURL) return Response.json(settings.agents ?? [target]);
    if (pathname === grantsURL) return Response.json(settings.grants ?? { secrets: [{ secretId: 'existing-tool' }] });
    if (pathname === '/v1/secrets')
      return Response.json(settings.secrets ?? { data: [credential, { id: 'unrelated' }] });
    if (pathname === addURL && init?.method === 'PUT') return new Response(null, { status: settings.putStatus ?? 204 });
    throw new Error(`Unexpected request ${pathname}`);
  });
  vi.stubGlobal('fetch', request);
  const client = new OneCLI({ ...gateway, url: 'http://vault.test' });
  return { requests, request, client, attach: () => ensureOneCliAgentWithModelGrant(client, gateway, agent, model) };
}

afterEach(() => vi.unstubAllGlobals());

describe('OneCLI agent model grants', () => {
  it('uses the SDK agent identity and attaches only the model before applying container configuration', async () => {
    const { attach, requests } = fixture({ agents: { data: [target, { id: 'other', identifier: 'another-group' }] } });
    const applyGateway = vi.fn(async () => {
      expect(requests).toEqual([
        `POST ${listURL}`,
        `GET ${listURL}`,
        `GET ${grantsURL}`,
        'GET /v1/secrets',
        `PUT ${addURL}`,
      ]);
      return true;
    });
    await compileContainerLaunchPlan({
      containerName: 'test-agent',
      installLabel: 'test',
      imageTag: 'test-image',
      timezone: 'UTC',
      mounts: [],
      networkArgs: [],
      agentIdentifier: agent.identifier,
      agentName: agent.name,
      oauthCredentialsAvailable: false,
      ensureAgent: attach,
      applyGateway,
    });
    expect(applyGateway).toHaveBeenCalledOnce();
  });

  it('treats a held exact ID as satisfied and issues no writes to the grant API', async () => {
    const { client, requests } = fixture({ grants: { secrets: [{ secretId: credential.id }, { secretId: 'app' }] } });
    await ensureOneCliAgentWithModelGrant(client, gateway, agent, { id: credential.id, required: true });
    expect(requests).toEqual([`POST ${listURL}`, `GET ${listURL}`, `GET ${grantsURL}`]);
  });

  it('leaves grants unchanged when an operator-managed provider starts', async () => {
    const { client, requests } = fixture();
    await ensureOneCliAgentWithModelGrant(client, gateway, agent, undefined);
    expect(requests).toEqual([`POST ${listURL}`, `GET ${listURL}`, `GET ${grantsURL}`]);
  });

  it('leaves an ambiguous legacy match and existing grants alone', async () => {
    const { attach, requests } = fixture({ secrets: [credential, { ...credential, id: 'same-name' }] });
    await attach();
    expect(requests).not.toContain(`PUT ${addURL}`);
  });

  it('refuses a configured ID with a different host', async () => {
    const { client, requests } = fixture();
    await expect(
      ensureOneCliAgentWithModelGrant(client, gateway, agent, {
        id: credential.id,
        host: 'different.test',
        required: true,
      }),
    ).rejects.toThrow('could not resolve a unique model secret');
    expect(requests).not.toContain(`PUT ${addURL}`);
  });

  it.each([{ rows: [] }, { rows: [{ ...target, id: '' }] }, { rows: [target, target] }])(
    'refuses a missing or ambiguous agent ($rows)',
    async ({ rows }) => {
      const { attach } = fixture({ agents: rows });
      await expect(attach()).rejects.toThrow('could not be resolved uniquely');
    },
  );

  it('refuses an agent still in legacy all mode', async () => {
    const { attach, requests } = fixture({ agents: [{ ...target, secretMode: 'all' }] });
    await expect(attach()).rejects.toThrow('still reports an agent in all mode');
    expect(requests).not.toContain(`GET ${grantsURL}`);
  });

  it.each([null, {}, { secrets: [null] }])('refuses malformed grant metadata (%j)', async (grants) => {
    const { attach } = fixture({ grants: grants ?? [] });
    await expect(attach()).rejects.toThrow('invalid agent secret grant list');
  });

  it('fails a spawn when a grant write fails, shares concurrent work, and retries on a later spawn', async () => {
    const settings = { putStatus: 503 };
    const { attach, requests } = fixture(settings);
    const first = attach();
    expect(attach()).toBe(first);
    await expect(first).rejects.toThrow('503');
    expect(requests.filter((entry) => entry === `PUT ${addURL}`)).toHaveLength(1);
    settings.putStatus = 204;
    await attach();
    expect(requests.filter((entry) => entry === `PUT ${addURL}`)).toHaveLength(2);
  });
});

describe('Resolve a model credential using only install-owned IDs or legacy setup names', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'nanoclaw-model-grant-'));
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it('records exact IDs without exposing keys, and uses the configured OAuth ID first', () => {
    const opts = { dataDir, claudeSecretId: '' };
    expect(resolveOneCliModelGrant({ provider: 'claude' }, opts)).toEqual(model);
    recordOneCliModelSecret('claude', oneCliCreatedSecretId('{"data":{"id":"new-claude"}}'), dataDir);
    recordOneCliModelSecret('codex', oneCliCreatedSecretId('{"id":"new-codex"}'), dataDir);
    expect(statSync(path.join(dataDir, 'onecli', 'claude-model-secret-id')).mode & 0o777).toBe(0o600);
    expect(resolveOneCliModelGrant({ provider: 'claude' }, opts)?.id).toBe('new-claude');
    expect(resolveOneCliModelGrant({ provider: 'claude' }, { ...opts, claudeSecretId: 'oauth' })?.id).toBe('oauth');
    expect(resolveOneCliModelGrant({ provider: 'codex' }, { dataDir, codexHostFile: false })?.id).toBe('new-codex');
  });

  it('leaves OpenCode, DB profiles, and Codex host-file grants under operator control', () => {
    expect(resolveOneCliModelGrant({ provider: 'opencode' }, { dataDir })).toBeUndefined();
    expect(resolveOneCliModelGrant({ provider: 'codex' }, { dataDir, codexHostFile: true })).toBeUndefined();
    expect(
      resolveOneCliModelGrant({
        provider: 'openai-compatible',
        profile: {
          id: 'p',
          name: 'Provider',
          protocol: 'openai-compatible',
          toolStrategy: 'none',
          authMode: 'onecli-secret',
          authRef: 'app',
        },
      }),
    ).toBeUndefined();
  });

  it('keeps custom Claude endpoints away from the standard OAuth grant', () => {
    const config = { provider: 'claude' };
    const opts = { dataDir, baseUrl: 'https://custom.test/', claudeSecretId: 'native-oauth' };
    expect(resolveOneCliModelGrant(config, opts)).toBeUndefined();
    recordOneCliModelSecret('claude', 'custom-secret', dataDir);
    expect(resolveOneCliModelGrant(config, opts)).toEqual({ id: 'custom-secret', host: 'custom.test' });
  });

  it('rejects invalid IDs from setup and malformed recorded metadata', () => {
    expect(() => oneCliCreatedSecretId('{}')).toThrow('valid ID');
    expect(() => recordOneCliModelSecret('claude', 'key\nid', dataDir)).toThrow('valid ID');
    recordOneCliModelSecret('claude', 'valid', dataDir);
    writeFileSync(path.join(dataDir, 'onecli', 'claude-model-secret-id'), '\n');
    expect(() => resolveOneCliModelGrant({ provider: 'claude' }, { dataDir, claudeSecretId: '' })).toThrow(
      'Invalid recorded',
    );
  });
});
