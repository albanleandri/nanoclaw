import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let bin: string;
const repo = path.resolve(import.meta.dirname, '..');

function stub(name: string, script: string): void {
  writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
}

function check(phase: 'pre' | 'post', env: Record<string, string> = {}) {
  return spawnSync('sh', [path.join(repo, 'scripts', `onecli-${phase}-upgrade-check.sh`)], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GW: 'http://fake-gateway:10254', ...env },
    encoding: 'utf8',
  });
}

beforeEach(() => {
  bin = mkdtempSync(path.join(tmpdir(), 'nanoclaw-onecli-checks-'));
  stub(
    'onecli',
    `
    case "$*" in
      'policy rules list --status draft') printf '%s\\n' "\${DRAFT:-[]}" ;;
      'policy rules list --status published') printf '%s\\n' "\${PUBLISHED:-[]}" ;;
      'policy default get --status '*) printf '{"action":"%s"}\\n' "\${DEFAULT_ACTION:-allow}" ;;
      'agents list --max 0') printf '%s\\n' "\${AGENTS:-[]}" ;;
      *) exit 99 ;;
    esac`,
  );
  stub('curl', `printf '{"version":"%s"}\\n' "\${VERSION:-1.45.0}"`);
  stub(
    'docker',
    `
    case "$1" in
      inspect) echo 2026-10-22T00:00:00.000000000Z ;;
      logs) [ "$3" = '2026-10-22T00:00:00.000000000Z' ] || exit 99
            printf '%s\\n' "\${CONVERSION:-[grant-conversion] 1 converted, 0 failed, 0 preempted, 0 verify-failed}" ;;
      *) exit 99 ;;
    esac`,
  );
});
afterEach(() => rmSync(bin, { recursive: true, force: true }));

describe('OneCLI grant conversion runbook checks', () => {
  it('passes preflight on an unchanged, compatible policy', () => {
    const result = check('pre');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('conversion deletes nothing');
  });

  it('stops for secret rules that require approval and unpublished changes', () => {
    const result = check('pre', {
      DRAFT: JSON.stringify([
        { name: 'write approvals', action: 'allow', requireApproval: true, targets: [{ kind: 'secret' }] },
      ]),
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('write approvals');
    expect(result.stdout).toContain('unpublished changes');
  });

  it('refuses to proceed when policy cannot be decoded', () => {
    expect(check('pre', { DRAFT: '{}' }).status).toBe(2);
  });

  it('refuses a legacy default block that would become allow', () => {
    const result = check('pre', { DEFAULT_ACTION: 'block' });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('reset to allow');
  });

  it('checks the current boot and refuses failed verification or leftover all mode', () => {
    expect(check('post').status).toBe(0);
    const failed = check('post', { CONVERSION: '[grant-conversion] 0 failed, 0 preempted, 1 verify-failed' });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('verify-failed');
    const legacy = check('post', { AGENTS: '{"data":[{"secretMode":"all"}]}' });
    expect(legacy.status).toBe(1);
    expect(legacy.stderr).toContain('still in all mode');
    expect(check('post', { VERSION: '1.42.0' }).status).toBe(1);
  });
});
