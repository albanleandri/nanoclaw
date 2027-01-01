#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
UPDATER="$PROJECT_ROOT/scripts/update-dependencies.sh"

if bash "$UPDATER" --check-date 2027-01-08; then
  echo 'Early Friday was accepted' >&2
  exit 1
fi
bash "$UPDATER" --check-date 2027-01-15
if bash "$UPDATER" --check-date 2027-01-22; then
  echo 'Weekly off-cycle date was accepted' >&2
  exit 1
fi
bash "$UPDATER" --check-date 2027-01-29
bash "$UPDATER" --check-date 2028-01-14 # Crosses the year boundary.

HOST_TARGETS="$(node "$PROJECT_ROOT/scripts/dependency-update-targets.mjs" host "$PROJECT_ROOT/package.json")"
RUNNER_TARGETS="$(node "$PROJECT_ROOT/scripts/dependency-update-targets.mjs" runner "$PROJECT_ROOT/container/agent-runner/package.json")"
[[ "$HOST_TARGETS" == *'better-sqlite3'* && "$RUNNER_TARGETS" == *'@modelcontextprotocol/sdk'* ]]
for protected in '@onecli-sh/sdk' 'typescript' 'typescript-eslint' '@types/node' 'chat' '@chat-adapter/telegram' 'cron-parser'; do
  if grep -Fqx "$protected" <<< "$HOST_TARGETS"; then
    echo "Protected host package selected: $protected" >&2
    exit 1
  fi
done
for protected in '@anthropic-ai/claude-agent-sdk' '@opencode-ai/sdk' '@types/bun' '@types/node' 'typescript' 'cron-parser'; do
  if grep -Fqx "$protected" <<< "$RUNNER_TARGETS"; then
    echo "Protected runner package selected: $protected" >&2
    exit 1
  fi
done

TEST_HOME="$(mktemp -d)"
trap 'rm -rf "$TEST_HOME"' EXIT
mkdir -p "$TEST_HOME/bin"
cat > "$TEST_HOME/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$HOME/systemctl.calls"
EOF
chmod +x "$TEST_HOME/bin/systemctl"
HOME="$TEST_HOME" PATH="$TEST_HOME/bin:$PATH" \
  bash "$PROJECT_ROOT/scripts/install-dependency-update-timer.sh"

UNIT_DIR="$TEST_HOME/.config/systemd/user"
grep -Fq "WorkingDirectory=$PROJECT_ROOT" "$UNIT_DIR/nanoclaw-dependency-update.service"
grep -Fq "ExecStart=/usr/bin/bash $PROJECT_ROOT/scripts/update-dependencies.sh --scheduled" \
  "$UNIT_DIR/nanoclaw-dependency-update.service"
grep -Fq 'OnCalendar=Fri *-*-* 03:00:00 Europe/Zurich' \
  "$UNIT_DIR/nanoclaw-dependency-update.timer"
grep -Fq -- '--user enable --now nanoclaw-dependency-update.timer' "$TEST_HOME/systemctl.calls"
grep -Fq -- '--user restart nanoclaw-dependency-update.timer' "$TEST_HOME/systemctl.calls"

echo 'Dependency update timer tests passed'
