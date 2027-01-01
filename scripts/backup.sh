#!/bin/bash
# NanoClaw local backup — 3 rotating timestamped snapshots.
#
# Run automatically via cron (see docs/backup.md for setup).
# Manual: bash scripts/backup.sh
#
# What is backed up:
#   - SQLite databases and state files listed in backup-files.json
#   - SQLite uses the online backup API while the service runs
#
# Credentials (.env, container env) are intentionally excluded — they are
# managed by OneCLI Agent Vault and do not need to be in the backup.
#
# Backup location (override with NANOCLAW_BACKUP_DIR):
#   ~/nanoclaw-backups/
#     <timestamp>/   (chmod 700)
#     latest         (symlink to most recent)
#
# Up to 3 backups are kept. The oldest is removed automatically.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

BACKUP_ROOT="${NANOCLAW_BACKUP_DIR:-$HOME/nanoclaw-backups}"
KEEP=3

TIMESTAMP="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
DEST="$BACKUP_ROOT/$TIMESTAMP"

log() { echo "[backup] $*"; }
log "Starting backup → $DEST"

mkdir -p "$DEST"
chmod 700 "$DEST"

# --- SQLite databases (online backup, safe while live) ---
# The manifest is shared by backup and restore. Session databases are outside
# this rotating snapshot.
MANIFEST="$SCRIPT_DIR/backup-files.json"
database_paths="$(node -p "require(process.argv[1]).databases.join('\n')" "$MANIFEST")"
mapfile -t DATABASES <<< "$database_paths"
DATABASES=("${DATABASES[@]/#/$PROJECT_ROOT/}")
node "$SCRIPT_DIR/backup-dbs.mjs" --dest "$DEST" "${DATABASES[@]}"

# --- Config and state files ---

state_paths="$(node -p "Object.entries(require(process.argv[1]).files).map(pair => pair.join('\t')).join('\n')" "$MANIFEST")"
while IFS=$'\t' read -r backup_name relative_path; do
  [[ -n "$backup_name" ]] || continue
  if [[ -f "$PROJECT_ROOT/$relative_path" ]]; then
    cp "$PROJECT_ROOT/$relative_path" "$DEST/$backup_name"
    log "copied: $backup_name"
  else
    log "SKIP: $backup_name (not found)"
  fi
done <<< "$state_paths"

# Write a short manifest
{
  echo "timestamp=$TIMESTAMP"
  echo "project_root=$PROJECT_ROOT"
  ls -1 "$DEST" | grep -v backup.log
} > "$DEST/backup.log"

# Protect all files (including backup.log)
chmod 600 "$DEST"/* 2>/dev/null || true

# --- Update 'latest' symlink ---

ln -sfn "$TIMESTAMP" "$BACKUP_ROOT/latest"
log "latest → $TIMESTAMP"

# --- Rotate: keep at most KEEP backups ---

mapfile -t ALL_BACKUPS < <(
  find "$BACKUP_ROOT" -maxdepth 1 -mindepth 1 -type d -name '????-??-??T??-??-??Z' | sort
)

EXCESS=$(( ${#ALL_BACKUPS[@]} - KEEP ))
if [ "$EXCESS" -gt 0 ]; then
  for old in "${ALL_BACKUPS[@]:0:$EXCESS}"; do
    log "rotating out: $(basename "$old")"
    rm -rf "$old"
  done
fi

log "Done. Rotating snapshots kept: $(( ${#ALL_BACKUPS[@]} - (EXCESS > 0 ? EXCESS : 0) ))"
