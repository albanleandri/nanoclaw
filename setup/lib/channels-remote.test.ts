import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const helper = join(dirname(fileURLToPath(import.meta.url)), 'channels-remote.sh');
const temporaryDirectories: string[] = [];

function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
}

afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repoWithRemotes(remotes: Record<string, string>): string {
  const cwd = mkdtempSync(join(tmpdir(), 'ncl-channels-remote-'));
  temporaryDirectories.push(cwd);
  git(cwd, 'init', '--quiet');
  for (const [name, url] of Object.entries(remotes)) git(cwd, 'remote', 'add', name, url);
  return cwd;
}

function resolve(cwd: string, env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync('bash', ['-c', 'source "$1"; resolve_channels_remote', '_', helper], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NANOCLAW_CHANNELS_REMOTE: '', ...env },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

function remoteUrl(cwd: string, name: string): string {
  return spawnSync('git', ['remote', 'get-url', name], { cwd, encoding: 'utf8' }).stdout.trim();
}

describe('channels-remote.sh', () => {
  // Regression (2026-12-22): the old `*qwibitai/nanoclaw*` glob matched the
  // separate nanoclaw-telegram repository and fetched the wrong channels branch.
  it('selects the exact NanoClaw remote instead of a similarly prefixed repository', () => {
    const cwd = repoWithRemotes({
      telegram: 'https://github.com/qwibitai/nanoclaw-telegram.git',
      upstream: 'https://github.com/qwibitai/nanoclaw.git',
    });
    expect(resolve(cwd)).toBe('upstream');
  });

  it.each([
    ['https://github.com/nanocoai/nanoclaw', 'nanocoai without .git'],
    ['git@github.com:nanocoai/nanoclaw.git', 'SSH form'],
    ['https://github.com/qwibitai/nanoclaw', 'qwibitai without .git'],
  ])('accepts %s (%s)', (url) => {
    const cwd = repoWithRemotes({ origin: 'https://github.com/someone/fork.git', canonical: url });
    expect(resolve(cwd)).toBe('canonical');
  });

  it('honours NANOCLAW_CHANNELS_REMOTE without inspecting remotes', () => {
    const cwd = repoWithRemotes({ upstream: 'https://github.com/nanocoai/nanoclaw.git' });
    expect(resolve(cwd, { NANOCLAW_CHANNELS_REMOTE: 'mirror' })).toBe('mirror');
  });

  it('adds an upstream remote when only look-alike repositories are configured', () => {
    const cwd = repoWithRemotes({ telegram: 'https://github.com/qwibitai/nanoclaw-telegram.git' });
    expect(resolve(cwd)).toBe('upstream');
    expect(remoteUrl(cwd, 'upstream')).toBe('https://github.com/nanocoai/nanoclaw.git');
  });
});
