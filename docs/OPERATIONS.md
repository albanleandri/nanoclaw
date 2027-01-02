# Operations

Canonical operational commands for both Codex and Claude Code live here.
Run them from the repository root. The host uses Node + pnpm; the container
runner uses Bun.

## Optional private broker portfolio synchronization

This checkout may provide a private `stock-market-investing` extension with a
credentialed gateway and separate network-denied importer. It is not part of
the NanoClaw host or Bun agent-runner. When present, follow
`container/skills/custom/stock-market-investing/references/ibkr-private-sync-operations.md`.
Do not improvise a same-user or agent-container fallback. An authorized agent
may receive only the exact sanitized `portfolio-sync.db` file read-only.

## Optional owned-position watch

The private investing skill can use authorized agent snapshots to maintain
research and decisions for held stocks. The private stock skill's
`instructions/owned-positions.md` documents the review and evidence workflow.
Use its `owned_positions.py status` command with the actual mounted investments
DB to see listing identity exceptions, coverage gaps, upcoming catalysts, and
valuation-level flags. Schedule it separately from the broker risk report and
from the daily new-candidate queue. Keep portfolio review delivery within the
stock agent's existing destination grants.

The recurring watch focuses on material changes to company fundamentals and
outside developments that affect a held business. Valuation levels can inform
an investment review. A price move or price-level flag by itself does not
trigger a weekday message.

## Privacy-preserving agent portfolio publication

The host can accept a complete, sanitized relative snapshot from one explicitly
authorized group. Set the absolute host path to the stock-analysis database:

```bash
PORTFOLIO_SNAPSHOT_DB_PATH=/absolute/path/to/investments.db
```

Apply the capability only to the group that owns position truth, then restart
that group so its compiled session plan changes:

```bash
ncl groups config set-capability-grants \
  --id <agent-group-id> \
  --capability-grants '["portfolio.publish-snapshot"]'
ncl groups restart --id <agent-group-id>
```

The tool and host accept only rounded portfolio weights, percentage returns,
per-share average purchase prices, security identity, and bounded change
metadata. Shares, current prices, position/account values, total cost basis,
absolute P&L, notes, arbitrary metadata, partial snapshots, and unknown fields
are rejected. The host re-checks the group grant before writing. A successful
snapshot marks current holdings as portfolio-priority candidates; closed
positions lose that priority.

## Build

```bash
pnpm run build
./container/build.sh
```

`./container/build.sh` also rebuilds every per-group image (groups with their
own packages) on the new base; it does not restart running containers.

## OneCLI gateway maintenance

The gateway and CLI pins are tracked in `versions.json`. For the upgrade to
explicit agent grants, run the policy preflight, back up the vault, and verify
conversion before resuming the service. See [OneCLI grants migration](onecli-upgrades.md).

## Fortnightly dependency review candidate

On this Linux host, install the user-level timer with
`bash scripts/install-dependency-update-timer.sh`. It checks every Friday at
03:00 Europe/Zurich and runs only every second Friday, starting 2027-01-15.
The 2027-01-08 check exits without updating anything.
The timer runs as the current user, using the user systemd manager. Check it
with `systemctl --user list-timers nanoclaw-dependency-update.timer` and read
the last run with
`journalctl --user -u nanoclaw-dependency-update.service -n 100 --no-pager`.
Disable it with `systemctl --user disable --now nanoclaw-dependency-update.timer`.

The script requires a clean checkout, then creates an isolated worktree below
ignored `data/dependency-updates/` from the committed HEAD. It updates the host
pnpm and agent-runner Bun manifests and lockfiles to the latest eligible
versions under their three-day release-age policies. The target selector in
`scripts/dependency-update-targets.mjs` leaves OneCLI, TypeScript and its
parser/types, paired Chat SDK packages, matching host/runner `cron-parser`, and
runner SDKs tied to pinned container CLIs for deliberate coordinated updates.
It runs both audits,
typechecks, host build/lint/format checks, and both test suites. A passing
candidate becomes a **local** `dependency-updates/YYYYMMDD` branch; it is not
pushed or deployed. A failed candidate remains in its worktree for inspection.
If the checkout is dirty or a same-day candidate exists, the service fails
visibly in the journal and leaves the working checkout alone. You can run the
same review workflow manually with `bash scripts/update-dependencies.sh`.

Review release notes, overrides, and contract pins before merging. The timer
does not update the pinned container base, Bun/pnpm/npm/RTK versions, global
CLIs in `container/cli-tools.json`, Python/OS packages, or private submodule
dependencies. Those need deliberate changes. To deploy an accepted candidate,
merge it, run `pnpm run build` and `./container/build.sh`, then restart the
NanoClaw service; running containers keep their previous image until restarted.

## Setup

Use `pnpm run setup:step -- whatsapp-auth` for standalone WhatsApp pairing
after installing the WhatsApp adapter. The optional `groups` step becomes
available when the adapter installer supplies `setup/groups.ts`. The old `pnpm run auth` entry targeted
a removed source file.

```bash
pnpm run setup:bootstrap
pnpm run setup:step -- environment
pnpm run setup:step -- timezone -- --tz <your-timezone>
```

### Telegram bot routing

Configure send-only pool bots with numbered `TELEGRAM_BOT_POOL_<n>_TOKEN`
variables. The host orders them by number and uses the legacy comma-separated
`TELEGRAM_BOT_POOL` only when no numbered tokens are configured. An explicit
`bot_index` selects a pool identity. Set `TELEGRAM_APPROVALS_BOT_TOKEN` to route
admin approval cards to a dedicated approvals bot. The approver needs to open
a DM with that bot before it can send a card.

### Signal foundation and outbound-only destinations

Install the adapter and the host-local `signal-cli` binary independently of
account linking:

```bash
bash setup/add-signal.sh
bash setup/install-signal-cli.sh
```

Account linking is an interactive, private step. Run it only with the account
owner present; it emits a QR link and the linked account identifier:

```bash
pnpm exec tsx setup/index.ts --step signal-auth
```

For a send-only chat, create a `messaging_groups` row and grant it through
`ncl destinations add`; do **not** create a `messaging_group_agents` wiring.
Without a wiring, inbound messages never wake an agent. The Signal daemon still
receives account events at the transport layer. Set `denied_at` on the
messaging-group row if mentions should also stay silent instead of offering a
future channel-registration approval.

Signal group platform IDs use `group:<base64GroupId>`; DMs use the raw phone
number or UUID emitted by `signal-cli`. Scheduled task sessions must call
`send_message` with the destination's explicit local name.

`setup/install-signal-cli.sh` pins signal-cli 0.14.11. Do not go below 0.14.5:
older builds connect but fail to decrypt every incoming envelope
(`getServerGuid(...) must not be null`), so new groups never sync and sends to
them fail.

With `SIGNAL_MANAGE_DAEMON=true` (default), the host owns the `signal-cli
daemon` process and records its PID in `data/signal-cli.pid`. Shutdown sends
SIGTERM and escalates to SIGKILL after 5 s, because the unit's
`KillMode=process` means systemd never signals the daemon itself. On start,
a daemon still recorded in the PID file (left by a crash) is stopped first,
but only if its command line is still `signal-cli … daemon`. If the log says
the port is already in use before spawning, an unrecorded daemon holds the
account: stop the service, kill the `pgrep -x signal-cli` PIDs, then start
it.

## Service

```bash
pnpm run service:status
pnpm run service:restart
```

`service:restart` chooses the best available path in this order:

- `systemctl --user restart nanoclaw`
- `launchctl kickstart -k gui/<uid>/com.nanoclaw`
- `bash start-nanoclaw.sh`

`service:status` checks the best available path in this order:

- `systemctl --user status nanoclaw`
- `launchctl list | grep nanoclaw`
- `ps` lookup of the `start-nanoclaw.sh` fallback process

Host source changes require `pnpm run build` before restart. Agent-runner
source under `container/agent-runner/src/` is bind-mounted into newly spawned
containers; recycle running agent containers to load it. Rebuild the image
only when the Dockerfile, dependencies, global CLIs, or other image contents
change.

RTK changes require both an image rebuild and recycling running agent
containers:

```bash
./container/build.sh
docker run --rm --entrypoint rtk <nanoclaw-image>:latest --version
ncl groups restart --id <group-id>
```

The image build selects the RTK asset from Docker's target architecture,
verifies its pinned SHA-256 digest, and runs `rtk --version` plus `rtk gain`.
Runtime analytics and full-output recovery files persist per agent group under
`data/v2-sessions/<agent-group-id>/.rtk/`. Use `rtk gain` inside an active
agent container when diagnosing adoption; do not treat vendor savings
estimates as measured NanoClaw results.

## Verification

```bash
pnpm run typecheck
pnpm test
pnpm run test:coverage
pnpm run format:check
pnpm run lint

pnpm exec tsc -p container/agent-runner/tsconfig.json --noEmit
cd container/agent-runner && bun test
cd container/agent-runner && bun run test:coverage
```

The host tests exercise routing and delivery with test adapters. The Bun tests
exercise the runner and session DB contract. For a container smoke without a
provider call, run `pnpm run smoke:rtk-shell` after building the agent image.
To verify live channel and provider delivery, send a message through a wired
test channel and confirm the reply arrives there.

For Telegram attachment verification, send a fresh synthetic document to the
wired bot with a unique filename. Compare the original file's byte count and
SHA-256 with the saved file under the session's `inbox/<message_id>/`. Existing
corrupted copies require a fresh upload from the original.

## Trusted-host integrations

Host integration administration is available only to the host operator over
the owner-only local CLI socket. Safe read-only inspection does not reveal a
credential reference or protected value:

```bash
ncl integrations list
ncl integrations get <profile>
ncl integrations grants <profile>
ncl integrations test <profile>
```

New profiles start disabled. Enter and rotate credentials through the
protected-input flow, never a command-line flag, shell expansion, profile
configuration, prompt, or skill:

```bash
ncl integrations credential set <profile>
ncl integrations credential rotate <profile>
```

To stop access without deleting the credential, disable the profile. To remove
the credential, use the revoke command: it disables first and uses the
displayed profile version as its concurrency guard.

```bash
ncl integrations disable <profile> --expected-version <version>
ncl integrations credential revoke <profile> --expected-version <version>
```

The generic `test` command checks local file safety and schema only; it never
contacts upstream. Service-specific live verification belongs in the private
plugin checkout and must emit metadata only. Before restart, verify the
manifest/module ownership and modes, bundle digest, private tests, and that no
durable job is queued or running.

The `systemd` credential-backend value is reserved and unsupported in v1.
See [host-integrations.md](host-integrations.md) for lifecycle, security, and
restore details.

## Runtime Guardrails

- Keep the Claude agent-runner path on `@anthropic-ai/claude-agent-sdk`.
- Do not migrate orchestration to OpenAI Agents SDK, LangGraph, or another framework unless explicitly requested.
- Do not add a TypeScript build step to the agent container; Bun executes the
  bind-mounted source directly.

## Neutral-memory writer ownership

Inspect rollout state and effective access without reading memory bodies:

```bash
ncl memory status --agent-group-id <group-id>
ncl memory writer --agent-group-id <group-id>
```

Validate an OKF tree through the isolated, networkless, read-only operator
container. The report contains bounded paths and classifications, never file
bodies. Validation uses the current reviewed base image rather than a
potentially stale group-derived image, because it requires only the
bind-mounted validator source and the base image's native safe-read helper:

```bash
ncl memory validate --agent-group-id <group-id>
ncl memory validate --agent-group-id <group-id> --json
```

For an isolated local rollout rehearsal, the synthetic canary scripts create a
route-less group, promote it only after validation, and add a non-writer
session for mount-boundary checks. They are idempotent and must not be
substituted for the migration workflow of a group containing real data:

```bash
pnpm exec tsx scripts/create-memory-canary.ts
pnpm exec tsx scripts/promote-memory-canary.ts
pnpm exec tsx scripts/add-memory-canary-reader.ts
pnpm exec tsx scripts/send-memory-canary-message.ts --target writer '<probe>'
pnpm exec tsx scripts/send-memory-canary-message.ts --target reader '<probe>'
```

For maintenance workflows, acquire a durable wake/spawn fence and preserve the
returned token. Releasing the fence requires that exact token:

```bash
ncl memory fence --agent-group-id <group-id> --owner <workflow-label>
ncl memory unfence --agent-group-id <group-id> --token <returned-token>
```

Fence and unfence are approval-gated when requested by an agent. A held fence
leaves inbound and scheduled work durable and pending; inspect status before
releasing a fence owned by another workflow.

For an enabled group, exactly one session is the designated writer. Other
sessions receive read-only nested mounts for `memory/` on both workspace
aliases. To transfer ownership, first stop every container in the group, read
the current version/writer from the status command, then run:

```bash
ncl groups memory writer transfer \
  --id <group-id> \
  --writer-session-id <new-session-id> \
  --expected-writer-session-id <current-session-id> \
  --expected-version <version>
```

The transfer is approval-gated for agent callers. It acquires a temporary
durable maintenance fence, drains in-flight wakes, rejects any running/idle
session, verifies the new session belongs to the group, performs an optimistic
compare-and-swap update, and releases the fence. Omit
`--expected-writer-session-id` only when status reports a null current writer.

For a full legacy cutover, use the resumable migration commands instead of
manually composing fences and state transitions:

```bash
ncl memory migrate-prepare --agent-group-id <group-id> \
  --legacy-paths '["CLAUDE.local.md"]'
ncl memory migrate-status --agent-group-id <group-id>
ncl memory migrate-classify --agent-group-id <group-id> \
  --report-path .memory-classification-<workflow-id>.json
ncl memory migrate-validate --agent-group-id <group-id>
ncl memory migrate-approve --agent-group-id <group-id> \
  --workflow-id <workflow-id> --writer-session-id <session-id>
ncl memory migrate-finish --agent-group-id <group-id>
ncl memory migrate-smoke --agent-group-id <group-id> \
  --report-path .memory-smoke-<workflow-id>.json
```

`migrate-prepare` defaults to the explicit `CLAUDE.local.md` manifest; pass
`[]` to stage nothing. Do not place reports below the reserved
`.nanoclaw-memory-migration/` staging tree. Classification JSON contains the
ledger `workflow_id` and an `entries` array. Every staged source must have at
least one `standing-instruction`, `private-memory`, or `omit` entry.
Materialized entries include a safe workspace-relative `destination` and its
`destination_sha256`; private-memory destinations must be below `memory/`.
Omissions include a reason. Recreating a staged source path is allowed only
when a hashed `standing-instruction` entry names that exact path. Approval
rechecks the report and destination hashes, so later edits fail closed. Final
smoke JSON contains the same `workflow_id` and `checks` with boolean `true`
values for `recall`, `correction`, `clear`, `compact`, and `provider-switch`.
The invoking coding harness produces both reports and treats staged bodies as
untrusted data.

Every mutation is approval-gated and rerunnable. Rollback requires the exact
workflow ID:

```bash
ncl memory migrate-rollback --agent-group-id <group-id> \
  --workflow-id <workflow-id>
```

Before approval rollback refuses overwrites and reverses recorded renames.
After approval it reacquires the fence, stops containers, verifies the backup,
retains the current workspace as `*.rollback-displaced-<workflow-id>`,
restores prior workspace/control state, and resumes only recorded series.

## Shared-resource reconciliation

Shared resources are explicit grants. Every resource is read-only until one
owner completes reconciliation; all non-owners remain read-only afterward.
OKF knowledge resources use the isolated OKF validator. Ordinary shared data
directories use bounded structural validation that rejects symlinks, special
files, and inventories larger than 5,000 nodes.

```bash
ncl shared-resources status --name <resource>
ncl shared-resources reconcile-prepare --name <resource> \
  --owner-agent-group-id <group-id>
ncl shared-resources reconcile-validate --name <resource> \
  --report-path data/shared-resource-reconciliation/<resource>/classification.json
ncl shared-resources reconcile-approve --name <resource> \
  --expected-version <validated-version> --confirm <resource>
ncl shared-resources owner-transfer --name <resource> \
  --new-owner-agent-group-id <new-owner-id> \
  --expected-owner-agent-group-id <current-owner-id> \
  --expected-version <current-version> --confirm <resource>
```

The classification report is bounded JSON containing `resource_name`,
`pilot_markers_removed`, and an `entries` array. Every entry supplies `source`
and one of `private-instruction`, `shared-evidence`, or `omit` as
`classification`. Classified entries require `destination`; omitted entries
require `reason`. The coding harness must compare legacy authorities and keep
private group instructions outside the shared bundle. Approval rejects a
changed report or missing pilot-marker attestation. Restart granted groups
after approval so their new per-resource mount modes take effect.
Reconciled ownership can be transferred between already-granted groups without
reclassifying the resource. Transfer remains approval-gated, rechecks the
classification-report hash, requires every granted-group container to be
stopped, and uses current owner plus version as compare-and-swap guards.

The reproducible image-level neutral-memory filesystem smoke mounts an empty
writable directory at `/workspace/agent`, mounts this checkout read-only at
`/repo`, and runs:

```bash
bun /repo/scripts/memory-container-smoke.ts
```

It uses the installed native helper to scaffold in shadow mode, records a
synthetic fact, rerenders and recalls it, corrects it, then verifies the next
render contains only the correction. It contains no live group data or
provider credentials.

The provider-neutral shell smoke belongs to the same release acceptance pass:

```bash
pnpm run smoke:rtk-shell
```

It runs `scripts/rtk-shell-container-smoke.ts` inside this install's agent
image and verifies that `run_shell` is registered, is audited under the
`runtime.shell` capability, is exposed only when that capability is granted,
round-trips stdout through real RTK rewriting, and propagates a non-zero exit
code. Claude, Codex, and OpenCode reach the tool through the same `mcp:nanoclaw`
entrypoint, so this covers all three native runtimes without a provider call, credentials,
or cost. The wrapper creates its own world-traversable temporary workspace
because the image runs as `node` and the shell executor spawns in
`/workspace/agent`.

## Claude credential reliability

- Set `CLAUDE_ONECLI_SECRET_ID` to the OneCLI secret containing the Claude
  OAuth access token. NanoClaw reconciles the host credential into that secret
  at startup and every five minutes.
- OAuth refresh starts 15 minutes before recorded expiry. This provides at
  least two retry opportunities before expiry and does not require launching
  Claude Code interactively after the initial account authorization.
- A failed refresh never overwrites OneCLI with a known-expired token. Failures
  are logged and retried while the last-known-good vault value is preserved.
- If the host credential has neither an access token nor a refresh token,
  automatic reconciliation cannot recover it. Run `claude` and `/login` on
  the host; the next five-minute reconciliation publishes the new token.
- `nanoclaw-refresh-token.timer`, where installed, is only an additional
  recovery mechanism; the running host owns the primary refresh lifecycle.

## Usage-Limit Replies

- If the provider returns a classified quota/auth error, or a recognized bare
  429/401 result, the runner writes a short user-facing notification instead
  of failing silently.
- OpenCode classifies Proton Lumo error code `2011` / "no API credit remaining"
  as quota before generic HTTP 429 handling, so scheduled occurrences fail and
  back off instead of being acknowledged as successful exceptions.
- For scheduled task fires, credential and quota failures are recorded as
  failed occurrences and the recurrence is re-armed with exponential backoff.
  This prevents an authentication error returned as result text from being
  counted as a successful run or silently consuming the schedule. Other
  non-retryable provider errors, and any failure raised after the agent had
  already acted, ack the fire as completed instead: the schedule advances
  rather than replaying work that may have had side effects.
- Every re-armed failed occurrence writes a line to the series run log naming
  the cause and next attempt. It records either
  `provider unreachable (credential or quota)` or `pre-task script error`, so
  a failing series leaves a history rather than a gap.
- A series that accumulates eight consecutive failed occurrences — from any
  cause, including a prolonged credential outage — is auto-paused at its next
  cron time and must be revived with `ncl tasks resume <series>`. The run-log
  pause note names the last cause and the matching remedy.
- Authentication notices are limited to one per session per 24 hours. A
  successful provider result clears the cooldown. Late authentication errors
  from an already-completed persistent query are ignored so they cannot be
  correlated to an old user message.
- NanoClaw does not maintain a host-side provider cooldown. Later messages are
  processed normally and may receive another provider error.
