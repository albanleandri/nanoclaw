import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ensureSchema } from '../src/db/session-db.js';

describe('offline backup restore', () => {
  let project: string;
  let backupRoot: string;
  const scripts = fileURLToPath(new URL('.', import.meta.url));

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-restore-test-'));
    backupRoot = path.join(project, 'snapshots');
    fs.mkdirSync(path.join(project, 'scripts'));
    fs.mkdirSync(path.join(project, 'data'));
    const files = [
      'backup.sh',
      'backup-files.json',
      'backup-dbs.mjs',
      'backup-state.mjs',
      'restore.sh',
      'restore-backup.mjs',
      'schedule-backup.ts',
    ];
    for (const file of files) {
      fs.copyFileSync(path.join(scripts, file), path.join(project, 'scripts', file));
    }
    fs.symlinkSync(path.resolve(scripts, '..', 'node_modules'), path.join(project, 'node_modules'), 'dir');
    fs.symlinkSync(path.resolve(scripts, '..', 'src'), path.join(project, 'src'), 'dir');
    fs.writeFileSync(path.join(project, 'package.json'), '{"type":"module"}');
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  function run(script: string, ...args: string[]) {
    const result = spawnSync('bash', [path.join(project, 'scripts', script), ...args], {
      env: { ...process.env, NANOCLAW_BACKUP_DIR: backupRoot },
      encoding: 'utf8',
      timeout: 10_000,
    });
    if (result.error) throw result.error;
    return result;
  }

  function seedDb(relative: string, value: string): void {
    const target = path.join(project, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const db = new Database(target);
    try {
      db.pragma('journal_mode = WAL');
      db.exec('CREATE TABLE state (value TEXT)');
      if (path.basename(relative) === 'v2.db') {
        db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_group_id TEXT NOT NULL, status TEXT NOT NULL)');
      }
      db.prepare('INSERT INTO state VALUES (?)').run(value);
    } finally {
      db.close();
    }
  }

  function inspectDb(relative: string): { value: string; migrated: boolean } {
    const db = new Database(path.join(project, relative), { readonly: true });
    try {
      return {
        value: db.prepare('SELECT value FROM state').pluck().get() as string,
        migrated: Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='migrated'").get()),
      };
    } finally {
      db.close();
    }
  }

  it('restores a V2 backup after a schema change and can recover the displaced state', () => {
    const groupDb = 'groups/telegram_main/tips/tips.db';
    const groupConfig = 'groups/telegram_main/tips/config.json';
    seedDb('data/v2.db', 'before migration');
    seedDb(groupDb, 'before upgrade');
    fs.writeFileSync(path.join(project, groupConfig), '{"version":1}');
    fs.writeFileSync(path.join(project, '.env'), 'FIXTURE_ONLY=local');

    const backup = run('backup.sh');
    expect(backup.status, backup.stderr).toBe(0);
    const firstSnapshot = fs.readlinkSync(path.join(backupRoot, 'latest'));
    expect(inspectDb(`snapshots/${firstSnapshot}/v2.db`)).toEqual({ value: 'before migration', migrated: false });

    const central = new Database(path.join(project, 'data/v2.db'));
    central.exec("UPDATE state SET value='after migration'; CREATE TABLE migrated (id INTEGER)");
    central.close();
    const group = new Database(path.join(project, groupDb));
    group.exec("UPDATE state SET value='after upgrade'");
    group.close();
    fs.writeFileSync(path.join(project, groupConfig), '{"version":2}');

    const restore = run('restore.sh', '--backup', 'latest', '--yes');
    expect(restore.status, restore.stderr).toBe(0);
    expect(inspectDb('data/v2.db')).toEqual({ value: 'before migration', migrated: false });
    expect(inspectDb(groupDb).value).toBe('before upgrade');
    expect(fs.readFileSync(path.join(project, groupConfig), 'utf8')).toBe('{"version":1}');

    const snapshot = fs.readdirSync(backupRoot).find((name) => name.startsWith('pre-restore-'));
    expect(snapshot).toBeDefined();
    expect(fs.existsSync(path.join(backupRoot, snapshot!, 'env'))).toBe(false);
    expect(fs.readFileSync(path.join(project, '.env'), 'utf8')).toBe('FIXTURE_ONLY=local');
    expect(inspectDb(`snapshots/${snapshot}/files/data/v2.db`)).toEqual({
      value: 'after migration',
      migrated: true,
    });

    fs.renameSync(path.join(backupRoot, firstSnapshot), path.join(backupRoot, '2020-01-04T00-00-00Z'));
    for (const date of ['2020-01-01', '2020-01-02', '2020-01-03']) {
      fs.mkdirSync(path.join(backupRoot, `${date}T00-00-00Z`));
    }
    const rotation = run('backup.sh');
    expect(rotation.status, rotation.stderr).toBe(0);
    expect(fs.existsSync(path.join(backupRoot, snapshot!))).toBe(true);
    expect(fs.readdirSync(backupRoot).filter((name) => /^\d{4}-/.test(name))).toHaveLength(3);

    const undo = run('restore.sh', '--backup', snapshot!, '--yes');
    expect(undo.status, undo.stderr).toBe(0);
    expect(inspectDb('data/v2.db')).toEqual({ value: 'after migration', migrated: true });
    expect(inspectDb(groupDb).value).toBe('after upgrade');
    expect(fs.readFileSync(path.join(project, groupConfig), 'utf8')).toBe('{"version":2}');
  });

  it('backs up schedule definitions and restores only missing series as paused', () => {
    seedDb('data/v2.db', 'central state');
    const central = new Database(path.join(project, 'data/v2.db'));
    central.exec("INSERT INTO sessions VALUES ('session-1', 'agent-1', 'active')");
    central.close();

    const session = path.join(project, 'data/v2-sessions/agent-1/session-1');
    fs.mkdirSync(session, { recursive: true });
    const inbound = path.join(session, 'inbound.db');
    ensureSchema(inbound, 'inbound');
    const db = new Database(inbound);
    const insert = db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, process_after, recurrence, series_id,
                                channel_type, platform_id, thread_id, content)
       VALUES (?, ?, ?, '2027-01-01T10:00:00Z', ?, '2027-01-01T11:00:00Z', '0 11 * * *', ?,
               'telegram', 'telegram:fixture', 'thread-1', ?)`,
    );
    insert.run('old', 2, 'task', 'pending', 'daily', '{"prompt":"Superseded"}');
    insert.run('current', 4, 'task', 'pending', 'daily', '{"prompt":"Current","script":"echo fixture"}');
    insert.run('kept-paused', 6, 'task', 'paused', 'weekly', '{"prompt":"Paused"}');
    insert.run('cancelled', 8, 'task', 'cancelled', 'cancelled', '{"prompt":"Cancelled"}');
    insert.run('chat', 10, 'chat', 'pending', null, '{"text":"Private conversation fixture"}');
    db.close();

    const backup = run('backup.sh');
    expect(backup.status, backup.stderr).toBe(0);
    const snapshot = path.join(backupRoot, 'latest', 'schedules.json');
    expect(fs.statSync(snapshot).mode & 0o777).toBe(0o600);
    const archived = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
    expect(archived.sessions[0].schedules.map((row: { id: string }) => row.id)).toEqual(['current', 'kept-paused']);

    fs.rmSync(session, { recursive: true, force: true });
    function restoreSchedules() {
      return spawnSync(process.execPath, ['--import', 'tsx', 'scripts/schedule-backup.ts', 'restore', snapshot], {
        cwd: project,
        encoding: 'utf8',
        timeout: 10_000,
      });
    }
    const socket = path.join(project, 'data', 'ncl.sock');
    fs.writeFileSync(socket, '');
    const blocked = restoreSchedules();
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain('Stop NanoClaw');
    expect(fs.existsSync(inbound)).toBe(false);
    fs.unlinkSync(socket);

    const restore = restoreSchedules();
    expect(restore.status, restore.stderr).toBe(0);
    const recovered = new Database(inbound);
    try {
      expect(recovered.prepare('SELECT id, status FROM messages_in ORDER BY seq').all()).toEqual([
        { id: 'current', status: 'paused' },
        { id: 'kept-paused', status: 'paused' },
      ]);
      expect(
        recovered
          .prepare('SELECT process_after, recurrence, content, platform_id, thread_id FROM messages_in WHERE id = ?')
          .get('current'),
      ).toEqual({
        process_after: '2027-01-01T11:00:00Z',
        recurrence: '0 11 * * *',
        content: '{"prompt":"Current","script":"echo fixture"}',
        platform_id: 'telegram:fixture',
        thread_id: 'thread-1',
      });
      recovered.prepare("UPDATE messages_in SET status = 'cancelled' WHERE id = 'current'").run();
    } finally {
      recovered.close();
    }

    const retry = restoreSchedules();
    expect(retry.status, retry.stderr).toBe(0);
    expect(retry.stdout).toContain('Skipped 2 existing');
    const outbound = new Database(path.join(session, 'outbound.db'), { readonly: true });
    try {
      expect(outbound.prepare('SELECT COUNT(*) FROM messages_out').pluck().get()).toBe(0);
    } finally {
      outbound.close();
    }
  });

  it('refuses to write when a host socket path exists', () => {
    seedDb('data/v2.db', 'current');
    seedDb('snapshots/example/v2.db', 'older');
    fs.writeFileSync(path.join(project, 'data', 'ncl.sock'), '');

    const restore = run('restore.sh', '--backup', 'example', '--yes');
    expect(restore.status).toBe(1);
    expect(restore.stderr).toContain('Stop NanoClaw');
    expect(inspectDb('data/v2.db').value).toBe('current');
    expect(fs.readdirSync(backupRoot)).toEqual(['example']);
  });

  it('verifies all SQLite inputs before applying any replacement', () => {
    seedDb('data/v2.db', 'current');
    seedDb('snapshots/example/v2.db', 'older');
    fs.writeFileSync(path.join(backupRoot, 'example', 'tips.db'), 'invalid sqlite');

    const restore = run('restore.sh', '--backup', 'example', '--yes');
    expect(restore.status).toBe(1);
    expect(inspectDb('data/v2.db').value).toBe('current');
    expect(fs.readdirSync(backupRoot)).toEqual(['example']);
  });

  it('retains the legacy layout and snapshots each prior destination distinctly', () => {
    seedDb('data/nanoclaw.db', 'data copy');
    seedDb('store/nanoclaw.db', 'store copy');
    seedDb('snapshots/legacy/nanoclaw.db', 'legacy backup');

    const restore = run('restore.sh', '--backup', 'legacy', '--yes');
    expect(restore.status, restore.stderr).toBe(0);
    expect(inspectDb('data/nanoclaw.db').value).toBe('legacy backup');
    expect(inspectDb('store/nanoclaw.db').value).toBe('legacy backup');

    const snapshot = fs.readdirSync(backupRoot).find((name) => name.startsWith('pre-restore-'));
    expect(snapshot).toBeDefined();
    expect(inspectDb(`snapshots/${snapshot}/files/data/nanoclaw.db`).value).toBe('data copy');
    expect(inspectDb(`snapshots/${snapshot}/files/store/nanoclaw.db`).value).toBe('store copy');
  });
});
