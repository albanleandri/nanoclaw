import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

it('advertises and runs the groups step only when the optional module exists', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-setup-'));
  try {
    const setup = path.join(project, 'setup');
    const entry = path.join(setup, 'index.ts');
    fs.mkdirSync(setup);
    fs.mkdirSync(path.join(project, 'src'));
    fs.copyFileSync(new URL('./index.ts', import.meta.url), entry);
    fs.copyFileSync(new URL('./status.ts', import.meta.url), path.join(setup, 'status.ts'));
    fs.writeFileSync(path.join(project, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(project, 'src', 'log.ts'), 'export const log = console;\n');

    const run = (...args: string[]) =>
      spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), entry, ...args], {
        cwd: project,
        encoding: 'utf8',
        timeout: 10_000,
      });

    const missing = run('--step', 'groups');
    expect(missing.status, missing.error?.message ?? missing.stderr).toBe(1);
    expect(missing.stderr).toContain('Unknown step: groups');
    expect(missing.stderr).not.toMatch(/Available steps:.*\bgroups\b/);

    fs.writeFileSync(
      path.join(setup, 'groups.ts'),
      'export function run(args: string[]) { console.log(JSON.stringify(args)); }\n',
    );

    const usage = run();
    expect(usage.stderr).toMatch(/Usage:.*\bgroups\b/);
    const installed = run('--step', 'groups', '--', '--fixture');
    expect(installed.status, installed.error?.message ?? installed.stderr).toBe(0);
    expect(installed.stdout.trim()).toBe('["--fixture"]');
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});
