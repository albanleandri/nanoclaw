# NanoClaw Local Backup

## Overview

NanoClaw backs up its central database and group state to a local directory. Up to **3 rotating snapshots** are kept. The backup is typically run nightly via cron.

## Where backups are stored

```
~/nanoclaw-backups/
  2026-06-20T03-00-00Z/      ← timestamped snapshot (chmod 700)
    v2.db                    ← central DB (users, agent groups, wirings, roles, schedules…)
    *.db                     ← configured per-group SQLite databases
    *.json                   ← configured per-group config/state files
    backup.log               ← manifest of this snapshot
  latest -> 2026-06-20T03-00-00Z   ← symlink to most recent
```

Credentials (`.env`, container env, and `data/private-integrations/`) are
**not** included. Recover supported provider credentials from OneCLI Agent
Vault and reprovision trusted-host integration credentials through their
host-only safe-entry flow after a restore.

The directory is created automatically on first run. To change the location, set `NANOCLAW_BACKUP_DIR` in your environment.

## Running a manual backup

```bash
pnpm run backup
# or directly:
bash scripts/backup.sh
```

## Setting up automatic backups (cron)

Run `crontab -e` and add (adjust the path to your install root):

```
0 3 * * * /bin/bash /path/to/nanoclaw-v2/scripts/backup.sh >> ~/nanoclaw-backups/cron.log 2>&1
```

This runs at 03:00 UTC daily. Check the log at `~/nanoclaw-backups/cron.log`.

## What is backed up

| Item                           | Description                                                                                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `data/v2.db`                   | Central DB — the source of truth for persistent state: users, roles, agent groups, messaging groups, wirings, schedules, approvals, and other non-per-session data |
| Configured per-group databases | The database paths listed in `scripts/backup-files.json`; missing optional databases are skipped                                                                  |
| Configured per-group state     | The state paths listed in `scripts/backup-files.json`; missing optional files are skipped                                                                    |

When adding a persistent group database or state file to the rotating
snapshots, add its path to `scripts/backup-files.json`. Both backup and restore
use that manifest.

**What is intentionally not backed up:**

- **Per-session databases.** Queued messages, delivery history, and session
  schedules live under `data/v2-sessions/<agent-group>/<session>/`. If a
  migration touches session files, take separate snapshots with the affected
  writers stopped and include them in the rollback rehearsal.
- **Credentials.** The owner-only `.env` may contain channel tokens and legacy provider credentials. It is not copied into containers or backups; recover supported credentials from OneCLI Agent Vault after a restore. Trusted-host integration credentials under `data/private-integrations/` are also excluded and must be reprovisioned through the host-only safe-entry flow before a restored profile is enabled.

The databases are backed up using the [better-sqlite3 online backup API](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md#backupdestination-options---promise), which is safe to run while the service is live.

## Restore procedure

### Step 1 — List available backups

```bash
bash scripts/restore.sh --list
```

### Step 2 — Stop writers and restore

Stop the host and its agent containers before restoring. Wait for any
separate jobs that write the affected files, such as a scheduled importer.
On the standard Linux user service:

```bash
systemctl --user stop nanoclaw
bash scripts/restore.sh --backup latest
```

Use the installed service's stop command if the checkout uses a different
service manager. Keep the host stopped until the restore finishes. The
restore command refuses to proceed while a host socket path is present. See
the [debug checklist](DEBUG_CHECKLIST.md#quick-status) for stale sockets.

Use `--backup <name>` to select a snapshot listed in step 1. Use `--yes` for
a noninteractive restore after the writers are stopped.

Restore checks the selected SQLite files before replacing any target. It
creates a `pre-restore-*` snapshot of the files it is about to replace. Use
`--backup <pre-restore-name>` to recover those copies if needed. The
`absent_before_restore` entry in that snapshot's manifest identifies any
files created by the restore that did not have prior contents. Review those
files separately if you need to return to the exact earlier state.

### Step 3 — Start and verify the host

On the standard Linux user service:

```bash
systemctl --user start nanoclaw
pnpm run service:status
```

Use the previous code and image when you are restoring as part of a version
rollback. Verify the affected workflow and representative persisted records.

### Step 4 — Recover credentials if needed

Credentials were not included in the backup. After restore, ensure OneCLI Agent Vault is available and re-inject secrets if needed:

```bash
onecli --help
```

The restored central DB may retain `enabled=true` for a trusted-host profile
whose local credential was intentionally not backed up. Invocation fails
closed, but inspect every profile and disable any restored enabled profile
before entering a replacement credential. Use the versions displayed by each
preceding command:

```bash
ncl integrations list
ncl integrations disable <profile> --expected-version <version>
ncl integrations credential set <profile>
ncl integrations test <profile>
ncl integrations enable <profile> --expected-version <new-version>
```

Do not copy a credential into `v2.db`, a backup, an agent workspace, a prompt,
or a skill. See [host-integrations.md](host-integrations.md#restore-behavior).

## Rotation policy

The 3 most recent rotating snapshots are kept. Rotation leaves
`pre-restore-*` snapshots in place. Keep release rollback snapshots outside
the rotating directory until their rollout checks are complete.

## Configuration

| Variable              | Default              | Description               |
| --------------------- | -------------------- | ------------------------- |
| `NANOCLAW_BACKUP_DIR` | `~/nanoclaw-backups` | Where backups are written |

## Security note

Backup directories are created with `chmod 700` and files with `chmod 600`.
Credentials are excluded by design: recover supported provider credentials
from OneCLI Agent Vault and use the host-only safe-entry flow for trusted-host
integrations after a restore.
