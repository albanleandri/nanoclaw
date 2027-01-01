import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('runUntilIdleThenExit', () => {
  // Regression: an idle runner logged "exiting runner" but its OpenCode
  // server child kept the event loop alive. The host saw a running
  // container, so the next chat message waited 10 minutes for the
  // pending-stuck kill. A provider child must never outlive the poll loop.
  it('exits the process even while a provider child is still running', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-lifecycle-'));
    dirs.push(dir);
    const script = path.join(dir, 'runner.ts');
    fs.writeFileSync(
      script,
      `
      import { spawn } from 'node:child_process';
      import { initTestSessionDb } from ${JSON.stringify(path.join(import.meta.dir, 'db/connection.ts'))};
      import { MockProvider } from ${JSON.stringify(path.join(import.meta.dir, 'providers/mock.ts'))};
      import { runUntilIdleThenExit } from ${JSON.stringify(path.join(import.meta.dir, 'runner-lifecycle.ts'))};
      initTestSessionDb();
      const child = spawn('sleep', ['8']);
      child.stdout.on('data', () => {});
      await runUntilIdleThenExit({
        provider: new MockProvider(), providerName: 'mock', cwd: process.cwd(), idleExitMs: 0,
      });
      console.log('loop returned without exiting');
      `,
    );
    const proc = Bun.spawn(['bun', 'run', script], { stdout: 'pipe', stderr: 'pipe' });
    const outcome = await Promise.race([proc.exited, Bun.sleep(4_000).then(() => 'still running' as const)]);
    proc.kill('SIGKILL');
    expect(outcome).toBe(0);
  }, 10_000);
});
