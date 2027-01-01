import fs from 'node:fs';
import path from 'node:path';

import type { OneCLI } from '@onecli-sh/sdk';

import { CLAUDE_ONECLI_SECRET_ID, CODEX_CHATGPT_AUTH, DATA_DIR } from './config.js';
import { log } from './log.js';
import { writePrivateFileAtomicSync } from './private-files.js';
import type { EffectiveProviderConfig } from './providers/effective-provider.js';
import type { OneCliGatewayConfig } from './onecli.js';

type RecordedProvider = 'claude' | 'codex';

function credentialFile(provider: RecordedProvider, dataDir: string): string {
  return path.join(dataDir, 'onecli', `${provider}-model-secret-id`);
}

export function recordOneCliModelSecret(provider: RecordedProvider, id: string, dataDir = DATA_DIR): void {
  if (!id.trim() || /\s/.test(id)) throw new Error('OneCLI secret creation did not return a valid ID');
  const file = credentialFile(provider, dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writePrivateFileAtomicSync(file, `${id}\n`);
}

export function oneCliCreatedSecretId(output: string): string {
  const result = JSON.parse(output) as { id?: unknown; data?: { id?: unknown } } | null;
  const id = result?.id ?? result?.data?.id;
  if (typeof id !== 'string' || !id.trim() || /\s/.test(id)) {
    throw new Error('OneCLI secret creation did not return a valid ID');
  }
  return id;
}

function recordedSecret(provider: RecordedProvider, dataDir: string): string | undefined {
  try {
    const id = fs.readFileSync(credentialFile(provider, dataDir), 'utf8').trim();
    if (!id || /\s/.test(id)) throw new Error(`Invalid recorded OneCLI model secret ID for ${provider}`);
    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export interface OneCliModelGrant {
  id?: string;
  name?: string;
  host?: string;
  type?: string;
  required?: boolean;
}

export function resolveOneCliModelGrant(
  { provider, profile }: Pick<EffectiveProviderConfig, 'provider' | 'profile'>,
  options: { dataDir?: string; claudeSecretId?: string; codexHostFile?: boolean; baseUrl?: string } = {},
): OneCliModelGrant | undefined {
  // Named profiles and OpenCode keep operator-managed per-group grants. A
  // profile reference is descriptive and cannot authorize a vault grant.
  if (profile) return;
  if (provider === 'claude') {
    const host = options.baseUrl ? new URL(options.baseUrl).hostname : 'api.anthropic.com';
    const recorded = recordedSecret('claude', options.dataDir ?? DATA_DIR);
    if (host !== 'api.anthropic.com') return recorded ? { id: recorded, host } : undefined;
    const id = (options.claudeSecretId ?? CLAUDE_ONECLI_SECRET_ID) || recorded;
    if (id) return { id, host, required: true };
    return { name: 'Anthropic', host, type: 'anthropic' };
  }
  if (provider === 'codex' && !(options.codexHostFile ?? CODEX_CHATGPT_AUTH === 'host-file')) {
    const id = recordedSecret('codex', options.dataDir ?? DATA_DIR);
    if (id) return { id, host: 'api.openai.com', required: true };
    return { name: 'Codex', host: 'api.openai.com', type: 'generic' };
  }
}

interface VaultSecret {
  id: string;
  name?: string;
  hostPattern?: string;
  type?: string;
}

function list<T>(body: unknown, label: string): T[] {
  const rows = Array.isArray(body) ? body : (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== 'object')) {
    throw new Error(`OneCLI returned an invalid ${label} list`);
  }
  return rows as T[];
}

const inFlight = new Map<string, Promise<void>>();

/** Attach only the selected model credential, before releasing the container to run. */
export function ensureOneCliAgentWithModelGrant(
  client: Pick<OneCLI, 'ensureAgent'>,
  gateway: OneCliGatewayConfig,
  agent: { identifier: string; name: string },
  model: OneCliModelGrant | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const base = gateway.url.replace(/\/+$/, '');
  const key = JSON.stringify([base, gateway.projectId, agent.identifier, model]);
  const pending = inFlight.get(key);
  if (pending) return pending;

  const setup = (async () => {
    await client.ensureAgent(agent);

    const headers: Record<string, string> = {};
    if (gateway.apiKey) headers.Authorization = `Bearer ${gateway.apiKey}`;
    if (gateway.projectId) headers['X-Project-Id'] = gateway.projectId;
    const request = async (endpoint: string, method = 'GET'): Promise<Response> => {
      const response = await fetchImpl(`${base}${endpoint}`, {
        method,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        throw new Error(`OneCLI ${method} ${endpoint} returned ${response.status}. See docs/onecli-upgrades.md.`);
      }
      return response;
    };

    const agents = list<{ id?: string; identifier?: string; secretMode?: string }>(
      await (await request('/v1/agents')).json(),
      'agent',
    );
    const matches = agents.filter((row) => row.identifier === agent.identifier);
    const target = matches[0];
    if (matches.length !== 1 || typeof target.id !== 'string' || !target.id) {
      throw new Error(`OneCLI agent ${agent.identifier} could not be resolved uniquely`);
    }
    if (target.secretMode === 'all') {
      throw new Error('OneCLI still reports an agent in all mode. See docs/onecli-upgrades.md before spawning.');
    }
    const grantPath = `/v1/agents/${encodeURIComponent(target.id)}/grants`;
    const grants = (await (await request(grantPath)).json()) as { secrets?: Array<{ secretId?: string }> } | null;
    if (!Array.isArray(grants?.secrets) || grants.secrets.some((grant) => typeof grant?.secretId !== 'string')) {
      throw new Error('OneCLI returned an invalid agent secret grant list');
    }
    if (!model) return;
    if (model.id && grants.secrets.some(({ secretId }) => secretId === model.id)) return;

    const secrets = list<VaultSecret>(await (await request('/v1/secrets')).json(), 'vault secret');
    const matchesHost = (secret: VaultSecret) => !model.host || secret.hostPattern === model.host;
    const exact = model.id ? secrets.find((secret) => secret.id === model.id && matchesHost(secret)) : undefined;
    const byName = model.name
      ? secrets.filter(
          (secret) => secret.name === model.name && matchesHost(secret) && (!model.type || secret.type === model.type),
        )
      : [];
    const selected = exact ?? (byName.length === 1 ? byName[0] : undefined);
    if (!selected || typeof selected.id !== 'string' || !selected.id) {
      const message = 'OneCLI could not resolve a unique model secret. See docs/onecli-upgrades.md.';
      if (model.required) throw new Error(message);
      log.warn(message, { agentGroupId: agent.identifier });
      return;
    }
    if (grants.secrets.some(({ secretId }) => secretId === selected.id)) return;
    await request(`${grantPath}/secrets/${encodeURIComponent(selected.id)}`, 'PUT');
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, setup);
  return setup;
}
