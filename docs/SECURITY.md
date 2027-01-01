# NanoClaw Security Model

NanoClaw treats model/provider output as untrusted. Containers reduce the
filesystem and process impact of a compromised or mistaken agent; host-side
authorization remains authoritative for identity, capabilities, routing, and
external side effects.

This document describes the current implementation, not a claim that
containers make arbitrary model execution risk-free.

## Optional private broker boundary

Private broker synchronization, when installed from the private skills
submodule, is an external deterministic system-service boundary. Raw responses,
credentials, account identity, absolute values, and quantities remain
inaccessible to NanoClaw and agents. Only a signature-verified sanitized
relative-exposure database may be mounted, and that exact file is read-only.

The scale-hiding guarantee is conditional: one real quantity or absolute
portfolio anchor can permit inference from public prices and relative weights.
Broker-relative workflows therefore refuse to store absolute anchors. The
private operations reference defines the direct OS access and live-validation
gates.

## Trust boundaries

```text
messaging platform / user input          untrusted
provider/model output                    untrusted
agent container                          isolated execution domain
session DB rows from the container       untrusted requests
host process                             trusted policy enforcement
central DB                               trusted admin/durable state
OneCLI gateway                           trusted credential boundary
host integration credential store        trusted host-secret boundary
```

The host does not grant authority because a prompt or model response says it
has authority. It derives the source session, user, agent group, wiring,
compiled capability authorization, and destination from host-owned state.

## Container isolation

Each active session runs in its own Docker container by default. Apple
Container and Docker Sandboxes are optional runtime choices documented
separately.

The container receives explicit mounts only:

- its session folder at `/workspace`;
- its agent-group workspace at `/workspace/agent` and compatibility alias
  `/workspace/group`;
- the effective session runtime JSON as read-only nested mounts;
- agent-runner source, enabled skills, selected shared resources, and docs;
- provider-specific state/auth stubs contributed by installed provider code;
- operator-approved additional mounts.

The repository root and central `data/v2.db` are not mounted by the standard
launch path. Additional mounts are normalized and validated before spawn, and
duplicate container destinations are rejected so a later nested mount cannot
silently shadow a security-relevant mount.

The agent-group workspace is intentionally writable: it is the agent's durable
memory and work area. Sessions for the same agent group share it. Different
agent groups use different folders and provider-state roots.

Neutral private-memory reads and scaffold creation use a small native helper
inside the container rather than host path resolution. It walks from an
absolute root using directory file descriptors, rejects symlinks and
non-regular files, and enforces safe ownership plus `0700`-equivalent modes
from the final memory root downward. Workspace ancestors remain writable by
design but are never followed through symlinks. New directories/files use
`0700`/`0600` modes and exclusive creation. Memory bodies remain
outside central/session databases and ordinary logs. The host never reads or
embeds them in provider project documents. The runner injects a bounded body
only at the selected provider's safe lifecycle boundary and excludes it from
persisted OpenAI-compatible transcript state. Enabled non-writer
sessions receive read-only nested mounts on both workspace aliases. Launch
fails before Docker if the source is missing, symlinked, unsafely owned or
writable, non-canonical, or if another mount targets the protected subtree.
Writer transfer fences wakes and requires all group sessions to be stopped.

`ncl memory validate` resolves group metadata on the host but never opens a
memory body there. It launches the reviewed runner validator in the selected
agent image with no network, a read-only root filesystem, and only the group
workspace plus runner source mounted read-only. The validator opens Markdown
through the descriptor-anchored helper and emits at most 256 bounded,
content-redacted path/classification findings. The model-neutral audit skips
memory bodies even under `--details` and reports that tree as a distinct
metadata-only, non-blocking surface.

Optional `CONTAINER_CPU_LIMIT` and `CONTAINER_MEMORY_LIMIT` become Docker
resource limits. They constrain resource use; they are not authorization
controls.

## Database isolation

Every session owns two SQLite files:

- `inbound.db`: host writer, container read-only;
- `outbound.db`: container writer, host reader.

Each file has one writer and uses DELETE journaling across the bind mount.
The container cannot mark its own outbound message delivered or directly
change inbound status. Instead:

- processing state is reported through `outbound.db.processing_ack`;
- delivery outcome is written by the host to `inbound.db.delivered`;
- liveness is a `.heartbeat` file touch;
- host sweep reconciles acknowledgements and stale work.

The central DB is host-only. Container requests to modify central state are
structured outbound system actions processed by registered host handlers.

## Session attachment writes

The session folder is writable by the container, but channel adapters and peer
agents can cause the host to materialize attachment bytes under
`inbox/<message-id>/`. Every such host write uses the shared
`ensureContainedInboxDir()` guard:

- the `inbox` root and per-message directory are rejected if either is a
  symlink or non-directory;
- their resolved paths must remain inside the session inbox;
- filenames and message IDs are basename-validated;
- channel writes use exclusive creation and peer-agent copies use
  `COPYFILE_EXCL`, so an existing file or symlink is never followed or
  overwritten.

These checks are required even though the destination is under the session
tree: a compromised runner can pre-place filesystem entries in that writable
tree before the host receives a later attachment.

## Identity and permissions

Messaging identities are normalized into namespaced users. Privilege is
user-level:

- `owner` is global;
- `admin` may be global or scoped to an agent group;
- unprivileged access requires agent-group membership.

`messaging_group_agents` wiring declares which agent handles a platform chat
and its engagement/session behavior. Unknown-sender policy is stored on the
messaging group (`strict`, `request_approval`, or `public`).

The router checks identity, role/membership, engagement rules, command
authority, and wiring before writing an inbound row. Agent instructions cannot
override these checks.

Host-initiated cold DMs use the `user_dms` cache for approvals, pairing, and
other privileged delivery. Resolution logs deliberately retain only stable
event text and, where useful, the channel type. They omit user identities,
handles, messaging-group and platform identifiers, and raw adapter errors or
stacks. This is unconditional in `ensureUserDm()`, so a future caller cannot
silently opt back into sensitive ordinary logs.

## Destination authorization

Allowed channel and peer-agent destinations are projected into each session's
`inbound.db.destinations` table for local name resolution. This projection is
not the final security decision.

Before external delivery or agent-to-agent routing, the host revalidates the
destination against central wiring/ACL state. A stale or forged session row
therefore cannot create a new destination. Agent-to-agent replies use a
host-derived source-session return path.

Different sessions of the same agent group share workspace trust. Use separate
agent groups whenever participants or confidentiality boundaries differ. See
[isolation-model.md](isolation-model.md).

## Capability and tool authorization

Before spawn, the host compiles code-owned capability manifests against:

- the selected runtime/provider profile;
- deterministic local availability;
- session policy and CLI scope;
- active orchestration-step requirements;
- enabled skill requirements and approval/provenance state.

Required unsupported capabilities fail before the container starts.
Tool-less runtimes receive no MCP configuration. Installed manifested skills
that are unapproved, drifted, incompatible, or missing requirements fail
closed. A configured skill that is no longer installed is omitted with a
warning rather than preventing all startup.

Native providers receive the compiled plan in their runtime JSON. The built-in
NanoClaw MCP server exposes and invokes only tools whose capability IDs are in
that plan; configured external MCP servers require the compiled external-MCP
grant. This is enforced in the server process, not only in model instructions.
Generic OpenAI-compatible profiles remain text-only until function calling is
verified through the real endpoint/credential route. Verified generic
profiles receive only compiled canonical NanoClaw tools with strict argument
validation, bounded iterations/calls/results, and duplicate-call suppression.
Verification does not enable arbitrary MCP discovery.

Canonical tool invocations emit redacted audit lifecycle events. The audit
stores capability/version, source correlation, state, and a hash of validated
non-sensitive arguments—not raw prompts, model output, tool arguments, or
secrets.

## Host actions

Agent tools request host behavior by writing structured `system` rows to
`outbound.db`. Host handlers:

1. identify the source session and agent group;
2. validate the action schema;
3. derive the correlated user/orchestration context;
4. check role, destination, and compiled capability authorization;
5. perform the bounded host operation;
6. return a structured response through `inbound.db` when needed.

Every non-internal action requires a code-owned host-action capability manifest
and that capability in the session's compiled authorization snapshot.
Correlated actions additionally require an active source-derived orchestration
run. Unknown, late, or cancelled actions fail closed.

Durable job routes are not trusted from container action payloads. The host
resolves the channel/platform pair to a messaging group, applies the same
origin-or-destination ACL as ordinary delivery, stores the canonical route,
and revalidates it against the source session before every progress/final
delivery.

## Orchestration safety

Direct engaged messages use a host-owned versioned plan and central step
attempts. Provider output cannot choose a run ID: correlation is carried in a
host-written nullable inbound column.

User-facing correlated delivery waits while its model attempt is active and
is suppressed after cancellation or loss of delivery ownership. The runner
writes terminal orchestration metadata before the reply, so authorization
does not depend on provider stream shutdown.

Restricted fallback is default-off. Even when a policy names candidates, it
is allowed only for reconstructable input and a failure proven to occur
before tool/host/artifact/delivery side effects. Runtime/protocol,
capabilities, concrete tool schema, credentials, cancellation, and attempt
budgets are rechecked at dispatch. Unknown side-effect state fails closed.

## Credential boundary

Provider API-key credentials normally use OneCLI and are not stored in
`container.json`, prompts, or the central DB. Before Docker spawn, the host:

1. ensures the stable OneCLI agent identity using the agent-group ID;
2. reconciles the configured native Claude or Codex model secret grant, then requests gateway policy and credential mounts and environment;
3. refuses to spawn if the gateway contribution fails;
4. points `REQUESTS_CA_BUNDLE` and `CURL_CA_BUNDLE` at the gateway CA bundle
   OneCLI sets as `SSL_CERT_FILE` (Python `requests` and pip ignore
   `SSL_CERT_FILE`), unless they are already set;
5. supplies placeholder SDK auth values where the native SDK requires them.

The gateway injects the real credential on an authorized outbound request.
The supported gateway version is pinned exactly in `versions.json`; see
[onecli-upgrades.md](onecli-upgrades.md) for why the pin is neither lower nor
higher.
Provider profiles store only a secret reference. Profile, OpenCode, and tool credentials require explicit operator grants.

`CONTAINER_SECRET_*` variables are an explicit exception: values are forwarded
directly into the container environment for integrations that cannot use the
gateway. Any process in that container can read them. Prefer OneCLI or another
scoped proxy whenever possible.

`CODEX_CHATGPT_AUTH=host-file` is another explicit exception. It copies the
host Codex ChatGPT `auth.json` into the selected agent group's private
`.codex-shared` directory. The Codex process can read those subscription
tokens; use this mode only for agent groups that should receive that authority.

Provider-native local state such as `.claude-shared` and `.codex-shared` is
scoped per agent group. DB-backed runtime/profile keys further prevent one
endpoint profile from resuming another profile's continuation state.

Reviewed trusted-host integrations are a narrower exception for services that
cannot use OneCLI request injection. Their protected payloads are stored as
owner-only local files under `data/private-integrations/v1/`; central profiles
contain only generated opaque references. The files are never backed up or
mounted into agent containers, and status commands return only
`available`/`missing`/`unsafe`/`unsupported` rather than the reference or
payload.

The host-only administration resource is reachable only through the
owner-only local CLI socket. Agent invocation uses a distinct generic resource
that accepts no URL, method, credential, or module path. It selects only an
enabled exact-version profile with an exact agent-group operation grant.
Authorization runs before credential or adapter access and before
distinguishable profile errors. Adapters come only from an owner-controlled,
hash-pinned startup manifest; installed plugins are trusted host code and stay
outside container mounts. They own exact origins, paths, methods, redirects,
retries, deadlines, content types, schemas, and bounds. Invocation audit is
metadata-only and excludes inputs, outputs, configuration, credential
references, renderer output, and raw errors. See
[host-integrations.md](host-integrations.md).

## Network controls

By default, a container can use Docker's normal outbound network. This is
necessary for provider APIs and web/tool access but means container isolation
alone is not an egress allowlist.

With `NANOCLAW_EGRESS_LOCKDOWN=true`, NanoClaw creates an internal Docker
network and routes the permitted gateway through OneCLI. Direct host services
such as a local Ollama endpoint are not reachable in that mode unless an
explicitly reviewed gateway route is added.

Docker `--add-host=host.docker.internal:host-gateway` is added on Linux in
normal mode for cross-platform host addressing.

Polling channel adapters (Telegram) open no inbound listener. The Chat SDK
bridge registers a route on the shared webhook server only for adapters that
receive webhooks; registering one for a polling adapter would bind
`0.0.0.0:3000` and accept unsigned updates under any sender ID when no adapter
webhook secret is configured.

Gateway-backed adapters use a separate ephemeral loopback receiver for raw
forwarded events. It requires the configured bot token in the gateway header
before reading the request body or dispatching an event, and closes on adapter
teardown; loopback reachability alone grants no trust.

Trusted-host integration traffic originates in the host process, not an agent
container, so container egress lockdown does not govern it. Its network
boundary is the reviewed plugin's exact HTTPS origin/path/query/method policy
and the core runtime's bounded cookie, redirect, response, retry, deadline, and
cancellation handling.

## Supply-chain controls

The host uses pnpm with:

- committed `pnpm-lock.yaml`;
- a three-day `minimumReleaseAge`, set at the top level of
  `pnpm-workspace.yaml` (pnpm ignores it under a nested `pnpm:` key);
- an `onlyBuiltDependencies` allowlist for install scripts.

The runner has a separate committed Bun lockfile and applies a three-day
`minimumReleaseAge` in `container/agent-runner/bunfig.toml`. Runtime dependency
updates still require deliberate review.
The container image pins Bun and global CLI versions in the Dockerfile. RTK
uses architecture-specific release assets with repository-pinned SHA-256
digests and an image-build version check.

The host and runner pin the same `cron-parser` version, whose parser rejects
oversized expressions before allocating unbounded work. The agent image pins
Bun 1.4.5. Prompt framing also neutralizes structural delimiters in task,
webhook, system-response, and attachment metadata before provider dispatch.

The `runtime.shell` capability does not expand the container boundary: Claude,
Codex, and OpenCode already have unrestricted native shell execution inside their
container. It provides a common audited and bounded execution path. RTK
rewriting is invoked without a shell, deny/ask verdicts fail closed, command
output and duration are bounded, and timeout termination targets the command
process group. Generic protocol profiles are deliberately excluded because
granting them this tool would widen their bounded canonical contract.

CI installs both trees with frozen lockfiles, typechecks host and runner, runs
host and runner tests plus coverage, and checks formatting.

## Operational guidance

- Keep `.env` and generated `groups/*/container.json` files owner-only
  (`0600`). Startup repairs older installations and removes the obsolete
  `data/env/env` secret mirror; no host environment file is mounted into an
  agent container.
- Keep `.env`, OneCLI state, local handoffs, DB backups, and private skills
  out of the public repository.
- Enter or rotate trusted-host integration credentials only through
  `ncl integrations credential set|rotate`; do not place them in flags, shell
  expansion, profile configuration, prompts, or skills.
- Use `pnpm run backup` before writable maintenance.
- Inspect SQLite with the read-only wrapper documented in [db.md](db.md).
- Rebuild host TypeScript before restarting after `src/` changes.
- Recycle running agent containers after runner-source or mounted-skill
  changes.
- Review additional mounts and direct container secrets as security changes,
  not convenience configuration.
- Treat a provider/tool verification result as scoped to its fingerprint;
  endpoint/model/protocol changes require re-verification.

## Known limits

- Writable agent workspaces allow the model to change its own durable files.
- Sessions in the same agent group intentionally share those files.
- Default Docker networking permits general egress unless lockdown is enabled.
- Local-file trusted-host credentials are plaintext at rest unless the host
  disk is encrypted; root or compromise of the NanoClaw Unix account can read
  them.
- Containers reduce host exposure but do not protect data deliberately mounted
  into them.
- A tool with external side effects can still make a bad authorized decision;
  isolation and validation do not replace least privilege or human approval.
- Runtime and provider CLIs are substantial dependencies and must be kept
  patched and reviewed.

Security-sensitive implementation changes should include tests at both sides
of the boundary: runner emission and host authorization/delivery.
