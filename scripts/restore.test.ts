import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('offline backup restore', () => {
  let project: string;
  let backupRoot: string;
  const scripts = fileURLToPath(new URL('.', import.meta.url));

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-restore-test-'));
    backupRoot = path.join(project, 'snapshots');
    fs.mkdirSync(path.join(project, 'scripts'));
    fs.mkdirSync(path.join(project, 'data'));
    for (const file of ['backup.sh', 'backup-files.json', 'backup-dbs.mjs', 'restore.sh', 'restore-backup.mjs']) {
      fs.copyFileSync(path.join(scripts, file), path.join(project, 'scripts', file));
    }
    fs.symlinkSync(path.resolve(scripts, '..', 'node_modules'), path.join(project, 'node_modules'), 'dir');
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
