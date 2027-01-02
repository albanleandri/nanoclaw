<p align="center">
  <img src="assets/nanoclaw-logo.png" alt="NanoClaw" width="200">
</p>

<p align="center">
  An AI assistant that runs agents securely in their own containers. Lightweight, built to be easily understood and completely customized for your needs.
</p>

<p align="center">
  <em>An unofficial fork of <a href="https://github.com/qwibitai/nanoclaw">NanoClaw</a>, with its own mascot artwork.</em>
</p>

<p align="center">
  <a href="https://nanoclaw.dev">nanoclaw.dev</a>&nbsp; • &nbsp;
  <a href="https://docs.nanoclaw.dev">docs</a>&nbsp; • &nbsp;
  <a href="https://discord.gg/VDdww8qS42"><img src="https://img.shields.io/discord/1470188214710046894?label=Discord&logo=discord&v=2" alt="Discord" valign="middle"></a>&nbsp; • &nbsp;
  <a href="repo-tokens"><img src="repo-tokens/badge.svg" alt="repo tokens" valign="middle"></a>
</p>

---

## Why I Built NanoClaw

[OpenClaw](https://github.com/openclaw/openclaw) is an impressive project, but I wouldn't have been able to sleep if I had given complex software I didn't understand full access to my life. OpenClaw has nearly half a million lines of code, 53 config files, and 70+ dependencies. Its security is at the application level (allowlists, pairing codes) rather than true OS-level isolation. Everything runs in one Node process with shared memory.

NanoClaw provides that same core functionality, but in a codebase small enough to understand: one host process, one container-side runner, and a small set of explicit boundaries. Agents run in their own Linux containers with filesystem isolation, not merely behind permission checks.

## Quick Start

```bash
git clone https://github.com/nanocoai/nanoclaw.git nanoclaw-v2
cd nanoclaw-v2
bash nanoclaw.sh
```

`nanoclaw.sh` walks you from a fresh machine to a named agent you can message. It installs Node, pnpm, and Docker if missing, registers the initial Claude credential with OneCLI, builds the agent container, and pairs your first channel (Telegram, Signal, Discord, WhatsApp, or a local CLI). If a step fails, Claude Code is invoked automatically to diagnose and resume from where it broke.

## Philosophy

**Small enough to understand.** One process, a few source files and no microservices. If you want to understand the full NanoClaw codebase, just ask Claude Code to walk you through it.

**Secure by isolation.** Agents run in Linux containers and can only see
what is explicitly mounted. Bash executes inside that boundary rather than
directly on the host; it can still modify writable mounts and reach allowed
external services, so least privilege still matters.

**Built for the individual user.** NanoClaw isn't a monolithic framework; it's software that fits each user's exact needs. Instead of becoming bloatware, NanoClaw is designed to be bespoke. You make your own fork and have Claude Code modify it to match your needs.

**Customization = code changes.** NanoClaw avoids a large configuration surface. Runtime choices such as provider, model, skills, MCP servers, CLI scope, and shared resources are DB-backed and materialized at spawn; deeper behavior changes are ordinary code changes in a small codebase.

**AI-native, hybrid by design.** The install and onboarding flow is an optimized scripted path, fast and deterministic. When a step needs judgment, whether a failed install, a guided decision, or a customization, control hands off to Claude Code seamlessly. Beyond setup there's no monitoring dashboard or debugging UI either: describe the problem in chat and Claude Code handles it.

**Skills over features.** Trunk stays focused on the registry, orchestration, and the provider/runtime paths that are part of the base system. Optional channel adapters and provider integrations are installed by skills from long-lived branches such as `channels` and `providers`. You run `/add-telegram`, `/add-opencode`, etc. and the skill copies exactly the module(s) you need into your fork. No feature you didn't ask for.

**Provider runtimes.** The shared container runner runs on Bun. Claude is the default provider and uses `@anthropic-ai/claude-agent-sdk`. Codex, OpenCode, and OpenAI-compatible profiles use their own registered runtimes. Each agent group selects a provider, model, effort, skills, MCP servers, and shared resources. The host materializes these settings into a neutral agent profile and provider-native project docs. The host resolves the runtime and its descriptor together to compile capability bindings, vet delegated work, and evaluate fallback candidates.

## What It Supports

- **Multi-channel messaging** — channel adapters are installed on demand with `/add-<channel>` skills. Telegram and Signal support are present in this tree; other adapters such as Discord, Slack, WhatsApp, GitHub, Linear, Matrix, Google Chat, Webex, WeChat, Microsoft Teams, iMessage, and email belong to channel skills or forks.
- **Flexible isolation** — connect each channel to its own agent for full privacy, share one agent across many channels for unified memory with separate conversations, or fold multiple channels into a single shared session so one conversation spans many surfaces. Pick per channel via `/manage-channels`. See [docs/isolation-model.md](docs/isolation-model.md).
- **Per-agent workspace** — each agent group has a durable workspace, while effective provider-native docs (`CLAUDE.md` for Claude, `AGENTS.md` for Codex) are composed per session from that group's selected skills/resources and compiled capabilities. The host keeps a group-level `container.json` snapshot and mounts an effective per-session `container.runtime.json`, including the neutral `agentProfile`, into the container. Nothing crosses the boundary unless you wire it to.
- **Single-writer neutral memory** — enabled OKF memory designates one writer session, mounts the same private tree read-only into every other session, and delivers bounded runner-rendered context at each provider's safe lifecycle boundary; isolated validation, fence/status/writer inspection, and an approval-gated resumable migration/rollback workflow are available through `ncl memory`.
- **Owned shared knowledge** — explicit per-group grants expose only selected shared resources. Pilot resources and non-owner grants are filesystem read-only; one approved owner receives write access only after classification and reconciliation approval. Eligible granted groups can exchange sole-writer ownership through a stopped-container, approval-gated, compare-and-swap transfer.
- **Privacy-preserving portfolio publication** — an explicitly granted agent can publish complete snapshots containing only rounded relative weights, percentage returns, per-share average purchase prices, and security identity. Quantities, aggregate values, total cost basis, absolute P&L, and free-form fields are rejected at both the tool and host boundary; other groups do not receive the capability.
- **Optional owned-position reviews** — the private investing skill can use an authorized relative snapshot to prioritize research by holding weight, track position decisions and supporting evidence, and check valuation levels against recent listing quotes.
- **Scheduled tasks** — one-shot or recurring jobs that can wake the selected provider or enqueue one exact ACL-checked script result without inference; credential, quota, and declared script failures remain visible failed runs, recurring work backs off instead of being counted as successful, and unreadable persisted schedules pause with a repair note instead of failing every sweep
- **Durable agent delegation** — authorized agents can delegate correlated work to another agent, receive progress and files, and cancel it without sharing credentials or privileges
- **Scoped session search** — agents can search normalized text from their own prior sessions through SQLite FTS5; results carry source IDs and never cross agent-group boundaries
- **Structured display cards** — agents can send validated fields, tables, and pie/bar/line/area charts through the same channel bridge, with bounded text fallbacks where a platform has no native rendering
- **Durable choice prompts** — agents can post layout-aware Telegram choices that remain answerable for hours or days; one-shot responses are bound to the originating chat, user, group, and session, then wake the agent with a structured event
- **Provider-neutral shared to-dos** — every agent granted the shared `knowledge` resource manages the same Markdown list through host-serialized `ncl todos` operations; the file is mounted read-only in every agent, including the knowledge owner, so providers cannot create a second writer path. See [docs/todos.md](docs/todos.md)
- **Auxiliary model routing foundation** — typed review, classification, compression, vision, memory, and reference-analysis roles resolve explicitly to the current runtime, a provider profile, another authorized agent, or disabled
- **Skill provenance and capability audit** — optional strict container-skill manifests bind reviewed content hashes to capability/runtime requirements, while canonical tool calls emit redacted, correlated lifecycle events
- **Durable direct orchestration seam** — normal engaged messages compile to a versioned `direct@1` model→delivery plan, with dependency-ready leases, timeout recovery, cancellation, source-derived host-action authorization, provider usage, and delivery completion; restricted pre-tool fallback can dispatch through an isolated provider-profile session, but its code-owned policy remains default-off
- **Web access** — search and fetch content from the web
- **Provider-neutral token-efficient shell** — Claude, Codex, and OpenCode/Lumo can execute
  bounded shell commands through the same audited NanoClaw MCP tool, with RTK
  rewriting/output filtering and persistent per-agent-group recovery output;
  Claude's native Bash hook remains as a compatibility path
- **Container isolation** — agents are sandboxed in Docker (macOS/Linux/WSL2), with optional per-container CPU/memory caps, optional OneCLI-only egress lockdown, or optional [Docker Sandboxes](docs/docker-sandboxes.md) micro-VM isolation
- **Credential security** — provider API-key traffic routes through [OneCLI's Agent Vault](https://github.com/onecli/onecli), which injects credentials at request time using per-agent grants. Connected apps support per-operation approval. Existing gateway installs follow the [OneCLI grants migration](docs/onecli-upgrades.md). A profile-gated [trusted-host plugin framework](docs/host-integrations.md) exists for reviewed bespoke authentication flows that OneCLI cannot support; NanoClaw supplies only generic loading, policy, credential, grant, audit, and invocation infrastructure, while service-specific code stays in private host-only checkouts. It does not replace or bypass OneCLI for ordinary APIs. Explicit opt-ins such as Codex host-file ChatGPT auth or `CONTAINER_SECRET_*` mount credentials inside the container and should be treated accordingly.

## This Fork vs Upstream

This fork ships Telegram and Signal adapters and includes Claude, Codex, and
OpenCode runtime paths. DB-backed group profiles govern providers, tools,
skills, and shared resources. Private extensions can live in the
`container/skills/custom` submodule.

See the [fork maintenance guide](docs/BRANCH-FORK-MAINTENANCE.md) for upstream
ports and [operations](docs/OPERATIONS.md) for local setup and service commands.

## Usage

Talk to your assistant with the trigger word (default: `@Andy`):

```
@Andy send an overview of the sales pipeline every weekday morning at 9am (has access to my Obsidian vault folder)
@Andy review the git history for the past week each Friday and update the README if there's drift
@Andy every Monday at 8am, compile news on AI developments from Hacker News and TechCrunch and message me a briefing
```

From a channel you own or administer, you can manage groups and tasks:

```
@Andy list all scheduled tasks across groups
@Andy pause the Monday briefing task
@Andy join the Family Chat group
```

## Customizing

NanoClaw keeps configuration deliberately small. For behavior changes, tell Claude Code what you want:

- "Change the trigger word to @Bob"
- "Remember in the future to make responses shorter and more direct"
- "Add a custom greeting when I say good morning"
- "Store conversation summaries weekly"

Or run `/customize` for guided changes.

The codebase is small enough that Claude can safely modify it.

## Contributing

**Upstream contributions favor skills for new features.**

If you want to add a new channel or optional agent provider, prefer a skill. New channel adapters land on the `channels` branch; optional providers land on `providers`. Users install them in their own fork with `/add-<name>` skills, which copy the relevant module(s) into the standard paths, wire the registration, and pin dependencies.

See [Contributing](CONTRIBUTING.md) for upstream policy and the [fork maintenance guide](docs/BRANCH-FORK-MAINTENANCE.md) for local development.

## Requirements

- macOS or Linux (Windows via WSL2)
- Node.js 22.23.4+, 24.22.1+ or 26.12.1+ and pnpm 10+ (the installer will install or update both if needed)
- [Docker Desktop](https://docker.com/products/docker-desktop) (macOS/Windows) or Docker Engine (Linux)
- [Claude Code](https://claude.ai/download) for `/customize`, `/debug`, error recovery during setup, and all `/add-<channel>` skills

## Architecture

```
messaging apps → host process (router) → inbound.db → container (Bun agent-runner, selected provider) → outbound.db → host process (delivery) → messaging apps
```

A single Node host orchestrates per-session agent containers. When a message arrives, the host routes it via the entity model (user → messaging group → agent group → session), writes it to the session's `inbound.db`, and wakes the container. Before spawn, the host maps the effective provider configuration to a runtime descriptor, resolves the requested capability set, and removes MCP configuration from tool-less runtimes. The Bun agent-runner inside the container polls `inbound.db`, invokes the selected provider, and writes responses to `outbound.db`. The host polls `outbound.db` and delivers back through the channel adapter.

The host normally writes the inbound database, and the runner writes the outbound database. See the [session database reference](docs/db-session.md) for ownership and maintenance exceptions. Channel and provider adapters register at startup.

For the full architecture writeup see [docs/architecture.md](docs/architecture.md); for the three-level isolation model see [docs/isolation-model.md](docs/isolation-model.md).

For the source map, setup internals, and verification commands, see the
[fork documentation index](docs/README.md).

## FAQ

**Why Docker?**

Docker provides cross-platform support (macOS, Linux and Windows via WSL2) and a mature ecosystem. See the [historical Apple Container notes](.claude/skills/convert-to-apple-container/SKILL.md) for older macOS ports. For additional isolation, [Docker Sandboxes](docs/docker-sandboxes.md) run each container inside a micro VM.

**Can I run this on Linux or Windows?**

Yes. Docker is the default runtime and works on macOS, Linux, and Windows (via WSL2). Just run `bash nanoclaw.sh`.

**Is this secure?**

Agents run in containers, not behind application-level permission checks. They can only access explicitly mounted directories. Provider API keys normally stay behind [OneCLI's Agent Vault](https://github.com/onecli/onecli), which injects authentication at the proxy level and enforces per-agent grants. Explicit direct-secret or host-auth modes are readable inside their container. Reviewed trusted-host plugins keep credentials on the host and expose only exact granted operations through the generic policy-enforced invocation surface. Installed plugins are trusted host code and must remain outside container mounts. You should still review what you're running, but the codebase is small enough that you actually can. See [docs/SECURITY.md](docs/SECURITY.md) for this fork's security model.

**Why no configuration files?**

We don't want configuration sprawl. NanoClaw has DB-backed runtime config for providers, models, skills, MCP servers, CLI scope, shared resources, and mounts, but broader behavior is meant to be customized in code rather than hidden behind a generic dashboard. If you prefer additional config files, you can tell Claude Code to add them.

**Can I use third-party or open-source models?**

Yes. Provider is configurable per agent group. Claude, Codex, and OpenCode are installed in this checkout. OpenCode can route an agent through an OpenAI-compatible service such as Proton Lumo while keeping the API key in OneCLI. OpenAI-compatible endpoints can also be configured as DB-backed provider profiles without copying brand-specific runtime code. Generic profiles are text-only by default; endpoints that pass `ncl providers verify-tools` can use the bounded canonical NanoClaw tool loop. Use `ncl providers list` to inspect installed descriptors and see [docs/providers.md](docs/providers.md) for profile creation, verification, capability limits, and native-provider configuration.

Local runtimes such as Ollama should use an OpenAI-compatible profile when they expose that protocol; otherwise they need a small native adapter.

For one-off Claude-compatible endpoint experiments, `.env` can override the Anthropic endpoint:

```bash
ANTHROPIC_BASE_URL=https://your-api-endpoint.com
ANTHROPIC_AUTH_TOKEN=your-token-here
```

**How do I debug issues?**

Ask Claude Code. "Why isn't the scheduler running?" "What's in the recent logs?" "Why did this message not get a response?" That's the AI-native approach that underlies NanoClaw.

**Why isn't the setup working for me?**

If a step fails, `nanoclaw.sh` hands off to Claude Code to diagnose and resume. If that doesn't resolve it, run `claude`, then `/debug`. If Claude identifies an issue likely to affect other users, open a PR against the relevant setup step or skill.

**What changes are accepted upstream?**

Only security fixes, bug fixes, and clear improvements will be accepted to the base configuration. That's all.

Everything else (new capabilities, OS compatibility, hardware support, enhancements) should be contributed as skills. Optional channel and provider payloads live in the `channels` and `providers` registries.

This keeps the base system minimal and lets every user customize their installation without inheriting features they don't want.

## Community

Questions? Ideas? [Join the Discord](https://discord.gg/VDdww8qS42).

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for breaking changes, or the [full release history](https://docs.nanoclaw.dev/changelog) on the documentation site.

## License

MIT

<img referrerpolicy="no-referrer-when-downgrade" src="https://static.scarf.sh/a.png?x-pxid=47894bd5-353b-42fe-bb97-74144e6df0bf" />
