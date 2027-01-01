import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import Database from 'better-sqlite3';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const backupRoot = path.resolve(process.env.NANOCLAW_BACKUP_DIR || path.join(os.homedir(), 'nanoclaw-backups'));
const manifest = JSON.parse(await fs.readFile(new URL('./backup-files.json', import.meta.url), 'utf8'));

const databasePaths = [...manifest.databases, 'store/messages.db', 'store/nanoclaw.db', 'data/nanoclaw.db'];
const statePaths = {
  ...manifest.files,
  'available_groups.json': 'data/ipc/telegram_main/available_groups.json',
  'current_tasks.json': 'data/ipc/telegram_main/current_tasks.json',
};

async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function requireStoppedHost() {
  for (const socket of ['data/ncl.sock', 'data/cli.sock']) {
    if (await exists(path.join(projectRoot, socket))) {
      throw new Error(`Found ${socket}. Stop NanoClaw and resolve any stale socket before restoring.`);
    }
  }
}

async function transfer(source, destination, database) {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  if (database) {
    const db = new Database(source, { readonly: true, fileMustExist: true });
    try {
      await db.backup(destination);
    } finally {
      db.close();
    }
  } else {
    await fs.copyFile(source, destination);
  }
  await fs.chmod(destination, 0o600);
}

async function main() {
  const { values } = parseArgs({
    options: { list: { type: 'boolean' }, backup: { type: 'string' }, yes: { type: 'boolean' } },
  });
  if (values.list) {
    const entries = await fs.readdir(backupRoot, { withFileTypes: true });
    for (const name of entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()) {
      console.log(name);
    }
    return;
  }
  if (!values.backup) throw new Error('Specify --backup <name|latest>, or use --list.');
  const name = values.backup === 'latest' ? await fs.readlink(path.join(backupRoot, 'latest')) : values.backup;
  if (path.basename(name) !== name || name === '.' || name === '..') {
    throw new Error('Backup name must refer to a directory directly inside the backup root.');
  }
  const sourceRoot = path.join(backupRoot, name);
  const stateRoot = path.join(sourceRoot, 'files');
  const structured = await exists(stateRoot);
  const targets = [
    ...databasePaths.map((relative) => ({ relative, name: path.basename(relative), database: true })),
    ...Object.entries(statePaths).map(([name, relative]) => ({ relative, name, database: false })),
  ];
  const entries = [];
  for (const target of targets) {
    const source = structured ? path.join(stateRoot, target.relative) : path.join(sourceRoot, target.name);
    if (await exists(source)) entries.push({ ...target, source });
  }
  if (!entries.length) throw new Error(`No supported backup files found in ${name}.`);
  await requireStoppedHost();

  for (const { source, relative, database } of entries) {
    if (!database) continue;
    const db = new Database(source, { readonly: true, fileMustExist: true });
    try {
      const checks = db.pragma('quick_check');
      if (checks.length !== 1 || checks[0].quick_check !== 'ok')
        throw new Error(`Invalid SQLite backup for ${relative}.`);
    } finally {
      db.close();
    }
  }
  console.log(`[restore] From ${name}: ${entries.map((entry) => entry.relative).join(', ')}`);
  if (!values.yes) {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await terminal.question(
        'Confirm NanoClaw and its writers are stopped and apply this restore? [y/N] ',
      );
      if (!/^y(?:es)?$/i.test(answer.trim())) return;
    } finally {
      terminal.close();
    }
  }

  process.umask(0o077);
  const safetyRoot = await fs.mkdtemp(path.join(backupRoot, 'pre-restore-'));
  const absent = [];
  for (const { relative, database } of entries) {
    const current = path.join(projectRoot, relative);
    if (await exists(current)) {
      await transfer(current, path.join(safetyRoot, 'files', relative), database);
    } else {
      absent.push(relative);
    }
  }
  await fs.writeFile(
    path.join(safetyRoot, 'backup.log'),
    `timestamp=${new Date().toISOString()}\nabsent_before_restore=${JSON.stringify(absent)}\n`,
  );
  console.log(`[restore] Pre-restore state saved in ${safetyRoot}`);

  await requireStoppedHost();
  for (const { source, relative, database } of entries) {
    await transfer(source, path.join(projectRoot, relative), database);
  }
  console.log('[restore] Done. Start NanoClaw when ready.');
}

try {
  await main();
} catch (error) {
  console.error(`[restore] ERROR: ${error.message}`);
  process.exitCode = 1;
}
