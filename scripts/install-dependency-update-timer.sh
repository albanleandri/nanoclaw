#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="$HOME/.config/systemd/user"
mkdir -p "$UNIT_DIR"

# systemd unit paths cannot contain whitespace without unit-specific escaping.
[[ "$PROJECT_ROOT" != *[[:space:]\|]* ]] || { echo "Unsupported project path: $PROJECT_ROOT" >&2; exit 1; }
sed "s|@PROJECT_ROOT@|$PROJECT_ROOT|g" \
  "$PROJECT_ROOT/scripts/systemd/nanoclaw-dependency-update.service.in" \
  > "$UNIT_DIR/nanoclaw-dependency-update.service"
install -m 0644 "$PROJECT_ROOT/scripts/systemd/nanoclaw-dependency-update.timer" \
  "$UNIT_DIR/nanoclaw-dependency-update.timer"
systemctl --user daemon-reload
systemctl --user enable --now nanoclaw-dependency-update.timer
systemctl --user restart nanoclaw-dependency-update.timer
systemctl --user list-timers nanoclaw-dependency-update.timer --no-pager
