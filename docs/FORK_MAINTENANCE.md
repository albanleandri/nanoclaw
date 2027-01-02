# Fork Maintenance

This fork is structured in three layers:

## Public layer

- Upstream-trackable NanoClaw code
- Generic workflow improvements
- Public-safe collaboration docs and scripts

Keep this layer generic. It should not reveal private use cases, local environment details, or domain-specific personalization.

## Private layer

- Private container skills
- Domain-specific extensions
- Personal prompts, workflows, and other sensitive customization

This fork keeps private skills in the `container/skills/custom` submodule.

## Runtime tool and skill loading

Use the [group diagnostics in AGENTS.md](../AGENTS.md#repository-map)
and check [container skill provenance](skills-as-branches.md#container-skill-provenance).

## Upstream review checklist

- Preserve the DB-backed skill selection and capability grants, and review
  changes to effective runtime plans and provider tool exposure.
- For upstream tool changes, review the host manifests in `src/capabilities/` and the runner registry in `container/agent-runner/src/mcp-tools/` with their tests.
- Preserve the recurrence guard in `src/cli/resources/tasks.ts`. Changing either the recurrence or its gate script must recheck the frequency limit.

## Local-only layer

- `.env`
- `data/`, `logs/`, `store/`, `dist/`
- `docs/HANDOFF.local.md`
- Any machine-specific notes or runtime state

These files must remain ignored and untracked.

## Upstream sync guidance

- Use the [fork's upstream review workflow](BRANCH-FORK-MAINTENANCE.md#reviewing-upstream-for-this-fork).
- Review private-layer updates separately when upstream changes require them.
- Keep public-safe maintenance changes separate from private domain changes.

## Public-safe checklist

- No secrets, tokens, auth files, or runtime databases
- No personal repo URLs in tracked config
- No local timezone, machine path, or group-name traces in tracked docs unless intentionally generic
- No domain-specific private use-case notes in tracked collaboration files
