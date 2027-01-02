# NanoClaw Documentation

For this fork, the current implementation references in this directory are
authoritative. The upstream public site at
[docs.nanoclaw.dev](https://docs.nanoclaw.dev) may not describe fork-specific
provider, Telegram, orchestration, or operator behavior.

## Documentation ownership

This directory documents the parent NanoClaw repository: host and runner
architecture, databases, setup, security, operations, providers, and behavior
implemented by parent-owned code or group configuration.

`container/skills/custom` is a separate, private Git submodule. Its own `docs/`
directory travels with that repository and contains custom-skill and private
project documentation. Public-safe implementation documentation belongs here;
sensitive, operator-specific, or domain-specific material stays in the private
submodule (or an ignored `*.local.md` file), even when it discusses parent
runtime integration. Do not merge the two documentation trees merely because
the submodule is checked out inside this repository.

## Start here

| Task                                         | Reference                                                                                                                                      | Code entry point                                                                 |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Trace a message through the host             | [Architecture](architecture.md), [diagrams](architecture-diagram.md), [message contracts](api-details.md)                                      | `src/index.ts`, `src/router.ts`, `src/delivery.ts`                               |
| Trace a provider turn or MCP tool            | [Runner lifecycle](agent-runner-details.md), [providers](providers.md), [agent profile](agent-profile.md)                                      | `container/agent-runner/src/index.ts`, `container/agent-runner/src/poll-loop.ts` |
| Inspect routing, session data, or migrations | [Database overview](db.md), [central schema](db-central.md), [session schemas](db-session.md), [isolation](isolation-model.md)                 | `src/db/`, `src/session-manager.ts`, `contracts/session-db-schema.json`          |
| Change onboarding or channel setup           | [Setup flow](setup-flow.md), [optional module installation](BRANCH-FORK-MAINTENANCE.md#installing-optional-modules)                            | `nanoclaw.sh`, `setup/auto.ts`, `setup/index.ts`, `src/channels/index.ts`        |
| Build, test, or operate a checkout           | [Operations](OPERATIONS.md), [build and runtime](build-and-runtime.md), [debug checklist](DEBUG_CHECKLIST.md), [backup and restore](backup.md) | `package.json`, `container/agent-runner/package.json`                            |
| Review access, mounts, or credentials        | [Security](SECURITY.md), [trusted-host integrations](host-integrations.md)                                                                     | `src/container-launch-plan.ts`, `src/capabilities/`, `src/integrations/`         |

For runtime skill activation and approvals, see
[container skill provenance](skills-as-branches.md#container-skill-provenance).

The repository working agreement lives in [AGENTS.md](../AGENTS.md).
The [root README](../README.md) lists the fork's capabilities. For effective
runtime state, check installed registrations and DB-backed group configuration.

## Design history

[SPEC.md](SPEC.md), [REQUIREMENTS.md](REQUIREMENTS.md),
[SDK_DEEP_DIVE.md](SDK_DEEP_DIVE.md), and [plans](plans/) record earlier designs
and decisions. The [merge-based skill design](skills-as-branches.md#historical-merge-based-design) records the former distribution model. Use the current references above for implementation details.
