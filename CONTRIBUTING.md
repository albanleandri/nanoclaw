# Contributing

The contribution policy below applies to changes proposed to upstream NanoClaw.
Local fork development follows [AGENTS.md](AGENTS.md) and the
[fork maintenance guide](docs/BRANCH-FORK-MAINTENANCE.md).

## Before You Start

1. **Check for existing work.** Search open PRs and issues before starting:

   ```bash
   gh pr list --repo qwibitai/nanoclaw --search "<your feature>"
   gh issue list --repo qwibitai/nanoclaw --search "<your feature>"
   ```

   If a related PR or issue exists, build on it rather than duplicating effort.

2. **Check alignment.** Read the [Philosophy section in README.md](README.md#philosophy). Source code changes should only be things 90%+ of users need. Skills can be more niche, but should still be useful beyond a single person's setup.

3. **One thing per PR.** Each PR should do one thing — one bug fix, one skill, one simplification. Don't mix unrelated changes in a single PR.

## Upstream Source Code Changes

**Accepted:** Bug fixes, security fixes, simplifications, reducing code.

**Not accepted:** Features, capabilities, compatibility, enhancements. These should be skills.

## Breaking Changes

Breaking changes are allowed; **silent** ones are not. NanoClaw does not migrate user installs at runtime — the user's coding agent is the migrator, so every breaking change must ship a migration path that agent can execute without a human reverse-engineering the diff:

1. **Every `[BREAKING]` CHANGELOG entry must reference its migration path** — either a skill to run (`Run /<skill-name> to <action>`) or a `docs/` page covering **detect / why / fix / verify / rollback** (see [docs/onecli-upgrades.md](docs/onecli-upgrades.md) for the shape). `/update-nanoclaw` surfaces these entries after every update and walks the user through them.
2. **If the change moves an external component's sanctioned version** (gateway, pinned CLI binary, …), update its pin in [`versions.json`](versions.json). The changelog stays human-narrative; `versions.json` is the machine-checkable signal — `/update-nanoclaw` diffs it across the update and routes the user to the linked doc for any pin that moved.

## Skills

NanoClaw uses [Claude Code skills](https://code.claude.com/docs/en/skills) — markdown files with optional supporting files that teach Claude how to do something. There are four types of skills in NanoClaw, each serving a different purpose.

### Why skills?

Every user should have clean and minimal code that does exactly what they need. Skills let users selectively add features to their fork without inheriting code for features they don't want.

### Skill types

#### 1. Feature skills (registry-backed)

Add an optional channel or provider through an installation skill in
`.claude/skills/<name>/SKILL.md`. The skill copies its declared source files
and tests from the `channels` or `providers` registry, wires registration,
installs pinned dependencies, and guides setup as needed.

See the [installation workflow](docs/BRANCH-FORK-MAINTENANCE.md#installing-optional-modules)
and the existing [channel](.claude/skills/add-telegram/SKILL.md) and
[provider](.claude/skills/add-codex/SKILL.md) recipes for examples. In an
upstream proposal, include the registry payload and focused tests, together
with the installation instructions for that payload. Test the recipe on a
fresh checkout. Registry branch maintenance follows the
[maintainer procedure](docs/BRANCH-FORK-MAINTENANCE.md#maintaining-registry-branches).

#### 2. Utility skills (with code files)

Standalone tools that ship code files alongside the SKILL.md. The SKILL.md tells Claude how to install the tool; the code lives in the skill directory itself (e.g. in a `scripts/` subfolder).

**Location:** `.claude/skills/<name>/` with supporting files

**Examples:** a self-contained CLI or helper shipped in a `scripts/` subfolder of the skill.

**Installation:** The code is self-contained in the skill directory and gets copied into place during installation.

**Guidelines:**

- Put code in separate files, not inline in the SKILL.md
- Use `${CLAUDE_SKILL_DIR}` to reference files in the skill directory
- SKILL.md contains installation instructions, usage docs, and troubleshooting

#### 3. Operational skills (instruction-only)

Workflows and guides with no code changes. The SKILL.md is the entire skill — Claude follows the instructions to perform a task.

**Location:** `.claude/skills/` on `main`

**Examples:** `/setup`, `/debug`, `/customize`, `/update-nanoclaw`, `/update-skills`

**Guidelines:**

- Keep the workflow in the instruction file
- Use `AskUserQuestion` for interactive prompts
- These stay on `main` and are always available to every user

#### 4. Container skills (agent runtime)

Skills that run inside the agent container, not on the host. These teach the container agent how to use tools, format output, or perform tasks. The host resolves the selected skills when a container starts. See [container skill provenance](docs/skills-as-branches.md#container-skill-provenance).

**Location:** `container/skills/<name>/`

**Examples:** `agent-browser` (web browsing), `capabilities` (/capabilities command), `status` (/status command), `slack-formatting` (Slack mrkdwn syntax)

**Key difference:** These are NOT invoked by the user on the host. They're loaded by Claude Code inside the container and influence how the agent behaves.

**Guidelines:**

- Follow the same SKILL.md + frontmatter format
- Check runtime requirements and tool availability against the [agent profile](docs/agent-profile.md) and [skill provenance](docs/skills-as-branches.md#container-skill-provenance).
- Keep them focused — the agent's context window is shared across all container skills

### SKILL.md format

All skills use the [Claude Code skills standard](https://code.claude.com/docs/en/skills):

```markdown
---
name: my-skill
description: What this skill does and when to use it.
---

Instructions here...
```

**Rules:**

- Keep SKILL.md **under 500 lines** — move detail to separate reference files
- `name`: lowercase, alphanumeric + hyphens, max 64 chars
- `description`: required — Claude uses this to decide when to invoke the skill
- Put code in separate files, not inline in the markdown
- See the [skills standard](https://code.claude.com/docs/en/skills) for all available frontmatter fields

## Testing

Test your contribution on a fresh clone before submitting. For skills, run the skill end-to-end and verify it works.

## Pull Requests

### Before opening

1. **Link related issues.** If your PR resolves an open issue, include `Closes #123` in the description so it's auto-closed on merge.
2. **Test thoroughly.** Run the feature yourself. For skills, test on a fresh clone.
3. **Check for installation-specific files.** Before creating a PR, verify no installation-specific files are in your diff using the [PR hygiene checklist](#pr-hygiene).
4. **Check the right box** in the [PR template](.github/PULL_REQUEST_TEMPLATE.md). Labels are auto-applied based on your selection:

| Checkbox                    | Label                       |
| --------------------------- | --------------------------- |
| Feature skill               | `PR: Skill` + `PR: Feature` |
| Utility skill               | `PR: Skill`                 |
| Operational/container skill | `PR: Skill`                 |
| Fix                         | `PR: Fix`                   |
| Simplification              | `PR: Refactor`              |
| Documentation               | `PR: Docs`                  |

### PR hygiene

For an upstream PR, review the proposed diff and commit list against its target
branch. For example, with `upstream/main` as the base:

```bash
git diff upstream/main...HEAD --stat
git diff upstream/main...HEAD
git log upstream/main..HEAD --oneline
```

Check for installation-specific files such as group files, `.claude/settings.json`,
and local configs. Apply the [fork’s public-safe checklist](docs/FORK_MAINTENANCE.md#public-safe-checklist)
to anything leaving this fork. Show the proposed changes and wait for approval
before opening the PR.

### PR description

Keep it concise. Remove any template sections that don't apply. The description should cover:

- **What** — what the PR adds or changes
- **Why** — the motivation
- **How it works** — brief explanation of the approach
- **How it was tested** — what you did to verify it works
- **Usage** — how the user invokes it (for skills)

Don't pad the description. A few clear sentences are better than lengthy paragraphs.
