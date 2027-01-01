#!/usr/bin/env bash
# Prepare a reviewed dependency update in an isolated local Git worktree.
set -Eeuo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
STATE_DIR="$PROJECT_ROOT/data/dependency-updates"
ANCHOR_DATE=2027-01-15 # First eligible Friday; subsequent runs are exactly 14 days apart.

due_on_date() {
  local date_string="$1" anchor_days candidate_days
  [[ "$date_string" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || return 2
  anchor_days=$(( $(date -u -d "$ANCHOR_DATE" +%s) / 86400 ))
  candidate_days=$(( $(date -u -d "$date_string" +%s) / 86400 ))
  (( candidate_days >= anchor_days && (candidate_days - anchor_days) % 14 == 0 ))
}

case "${1:-}" in
  --check-date)
    [[ $# -eq 2 ]] || { echo 'usage: update-dependencies.sh --check-date YYYY-MM-DD' >&2; exit 2; }
    due_on_date "$2"
    exit $?
    ;;
  --scheduled)
    [[ $# -eq 1 ]] || exit 2
    TODAY="$(TZ=Europe/Zurich date +%F)"
    if ! due_on_date "$TODAY"; then
      echo "Dependency update not due on $TODAY (14-day schedule from $ANCHOR_DATE)."
      exit 0
    fi
    ;;
  '') [[ $# -eq 0 ]] || exit 2 ;;
  *) echo 'usage: update-dependencies.sh [--scheduled | --check-date YYYY-MM-DD]' >&2; exit 2 ;;
esac

for tool in git flock pnpm bun node; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done

mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/update.lock"
flock -n 9 || { echo 'Another dependency update is running.' >&2; exit 1; }

cd "$PROJECT_ROOT"
if [[ -n "$(git status --porcelain --untracked-files=normal)" ]]; then
  echo 'Checkout has uncommitted changes; dependency update skipped. Commit or clear them before the next run.' >&2
  exit 1
fi

RUN_DATE="$(TZ=Europe/Zurich date +%Y%m%d)"
BRANCH="dependency-updates/$RUN_DATE"
WORKTREE="$STATE_DIR/$RUN_DATE"
if git show-ref --verify --quiet "refs/heads/$BRANCH" || [[ -e "$WORKTREE" ]]; then
  echo "Candidate already exists: $BRANCH or $WORKTREE. Review it before another run." >&2
  exit 1
fi

git worktree add -b "$BRANCH" "$WORKTREE" HEAD
echo "Preparing $BRANCH in $WORKTREE"
trap 'echo "Update stopped. Candidate remains at $WORKTREE; inspect it and the journal log." >&2' ERR
cd "$WORKTREE"

# Resolve from the committed snapshot. Both managers retain the repository's
# three-day release-age policy; changes remain local until reviewed.
pnpm install --frozen-lockfile
(cd container/agent-runner && bun install --frozen-lockfile)
mapfile -t HOST_PACKAGES < <(node "$PROJECT_ROOT/scripts/dependency-update-targets.mjs" host package.json)
mapfile -t RUNNER_PACKAGES < <(node "$PROJECT_ROOT/scripts/dependency-update-targets.mjs" runner container/agent-runner/package.json)
[[ ${#HOST_PACKAGES[@]} -gt 0 && ${#RUNNER_PACKAGES[@]} -gt 0 ]] || {
  echo 'No eligible packages were selected.' >&2
  exit 1
}
pnpm up --latest "${HOST_PACKAGES[@]}"
(cd container/agent-runner && bun update --latest "${RUNNER_PACKAGES[@]}")

if git diff --quiet -- package.json pnpm-lock.yaml container/agent-runner/package.json container/agent-runner/bun.lock; then
  echo 'No package-tree updates available.'
  cd "$PROJECT_ROOT"
  git worktree remove --force "$WORKTREE"
  git branch -D "$BRANCH"
  trap - ERR
  exit 0
fi

pnpm audit --audit-level moderate
(cd container/agent-runner && bun audit --level moderate)
pnpm run typecheck
pnpm exec tsc -p container/agent-runner/tsconfig.json --noEmit
pnpm run build
pnpm run lint
pnpm run format:check
pnpm test
(cd container/agent-runner && bun test)
git diff --check

git add -- package.json pnpm-lock.yaml container/agent-runner/package.json container/agent-runner/bun.lock
git -c user.name='NanoClaw dependency timer' -c user.email='dependency-timer@localhost' \
  commit -m "chore(deps): prepare dependency refresh $RUN_DATE"
cd "$PROJECT_ROOT"
git worktree remove --force "$WORKTREE"
trap - ERR
echo "Candidate ready on local branch $BRANCH. Review pinned image, CLI, Python, and system packages separately before deployment."
