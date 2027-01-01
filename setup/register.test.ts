import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const setup = fileURLToPath(new URL('./index.ts', import.meta.url));

describe('setup register', () => {
  let project: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-register-'));
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  function register(folder: string, ...args: string[]) {
    const env = { ...process.env };
    delete env.NANOCLAW_AGENT_PROVIDER;
    delete env.NANOCLAW_PROVIDER_PROFILE;
    return spawnSync(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        setup,
        '--step',
        'register',
        '--',
        '--platform-id',
        '12345',
        '--name',
        "O'Brien's chat",
        '--folder',
        folder,
        '--channel',
        'telegram',
        '--assistant-name',
        'Scout',
        '--provider',
        'claude',
        ...args,
      ],
      { cwd: project, env, encoding: 'utf8', timeout: 10_000 },
    );
  }

  it('creates and reuses the group, channel, destination, and onboarding session', () => {
    const first = register('scout');
    expect(first.status, first.error?.message ?? first.stderr).toBe(0);
    expect(first.stdout).toContain('STATUS: success');

    const workspace = path.join(project, 'groups', 'scout');
    const instructions = path.join(workspace, 'CLAUDE.local.md');
    expect(fs.existsSync(instructions)).toBe(true);
    fs.writeFileSync(instructions, 'Keep these instructions.\n');

    const second = register('scout');
    expect(second.status, second.error?.message ?? second.stderr).toBe(0);
    expect(second.stdout).toContain('STATUS: success');
    expect(fs.readFileSync(instructions, 'utf8')).toBe('Keep these instructions.\n');

    const central = new Database(path.join(project, 'data', 'v2.db'), { readonly: true });
    try {
      expect(central.prepare('SELECT name, folder FROM agent_groups').all()).toEqual([
        { name: 'Scout', folder: 'scout' },
      ]);
      expect(central.prepare('SELECT channel_type, platform_id, name FROM messaging_groups').all()).toEqual([
        { channel_type: 'telegram', platform_id: 'telegram:12345', name: "O'Brien's chat" },
      ]);
      expect(central.prepare('SELECT engage_mode, session_mode FROM messaging_group_agents').all()).toEqual([
        { engage_mode: 'mention', session_mode: 'shared' },
      ]);
      expect(central.prepare('SELECT provider FROM container_configs').all()).toEqual([{ provider: 'claude' }]);
      expect(central.prepare('SELECT COUNT(*) AS count FROM agent_destinations').get()).toEqual({ count: 1 });

      const sessions = central.prepare('SELECT id, agent_group_id FROM sessions').all() as {
        id: string;
        agent_group_id: string;
      }[];
      expect(sessions).toHaveLength(1);
      const [session] = sessions;
      const inbound = new Database(
        path.join(project, 'data', 'v2-sessions', session.agent_group_id, session.id, 'inbound.db'),
        { readonly: true },
      );
      try {
        expect(inbound.prepare('SELECT kind, platform_id, channel_type FROM messages_in').all()).toEqual([
          { kind: 'task', platform_id: 'telegram:12345', channel_type: 'telegram' },
        ]);
      } finally {
        inbound.close();
      }
    } finally {
      central.close();
    }
  });

  it('rejects an invalid folder before initializing the database or workspace', () => {
    const result = register('../outside');
    expect(result.status, result.error?.message ?? result.stderr).toBe(4);
    expect(result.stdout).toContain('ERROR: invalid_folder');
    expect(fs.existsSync(path.join(project, 'data'))).toBe(false);
    expect(fs.existsSync(path.join(project, 'groups'))).toBe(false);
  });
});
