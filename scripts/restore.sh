#!/bin/bash
# Restore a backup into a stopped NanoClaw checkout.
# Usage: bash scripts/restore.sh --list
#        bash scripts/restore.sh --backup <name|latest> [--yes]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec node "$SCRIPT_DIR/restore-backup.mjs" "$@"
