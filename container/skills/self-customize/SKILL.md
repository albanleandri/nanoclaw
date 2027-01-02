---
name: self-customize
description: Customize your agent's workspace, tools, or behavior. Use when asked to add a capability, install a package, add an MCP server, or request a source change.
---

# Self-Customization

## Choose the scope

- **Workspace files or local instructions** — Make authorized edits in the writable workspace at `/workspace/agent/`. For Claude, put local instructions in `CLAUDE.local.md`. The composed `CLAUDE.md` is regenerated on spawn.
- **System package (apt) or global npm package** — If available, use `install_packages`. On admin approval, the host updates the requesting group's packages and rebuilds its image. A successful build recycles the requesting session. Verify availability after it wakes and report any failure.
- **MCP server** — If available, use `add_mcp_server` for a reviewed server. On admin approval the host updates the requesting group's configuration and recycles the requesting session. If the server needs an executable or library, verify that dependency separately.
- **Repository source or Dockerfile** — Follow the workflow below.

## Repository changes

1. Define the intended behavior, likely files, acceptance checks, and deployment follow-up. Prefer an existing suitable worker with an authorized named destination. For a short task, prepare the change request inline or use an available ephemeral worker for analysis.
2. Before assigning source edits, confirm that the worker already has authorized writable access to the intended host checkout and paths. A destination grants messaging access. The standard runner mount at `/app/src` is read-only. If checkout access is absent or unconfirmed, give the user or host-side maintainer a change request covering the scope, files, checks, and deployment steps. Keep the existing access boundaries.
3. For an ongoing role that warrants its own workspace and history, consider `create_agent({ name, instructions })` if the tool is available. The tool acknowledges a queued request. The host processes global CLI-scope groups directly and requests admin approval for other groups. Wait for the host's success notice with the normalized destination name before trying to send work. Creation sets up bidirectional destinations. Confirm authorized checkout access separately before sending an edit assignment.
4. Send the assignment with `send_message({ to: "<destination>", text: "<scope, files, and checks>" })`. Ask the worker to reply with `send_message` to its authorized return destination (normally `parent` for a newly created agent) and include changed files, verification results, skipped checks and why, and deployment follow-up. Review the report with the requester before activation.

## Deployment follow-up

Include these distinctions in the host-side change request or worker report. The host operator procedures are in [Operations](../../../docs/OPERATIONS.md#service) and [Build & Runtime](../../../docs/build-and-runtime.md#updating-dependencies).

| Change                                            | Host deployment                                                                                                                                                     |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runner source under `container/agent-runner/src/` | Recycle affected containers so Bun loads the bind-mounted source on spawn. Source-only changes require no image rebuild.                                            |
| Host source under `src/`                          | Run `pnpm run build` and restart the host service. For host dependency changes, update the pnpm manifest and lockfile and install the dependencies before building. |
| Runner dependencies                               | Update the runner's Bun manifest and lockfile, rebuild the image, then recycle affected containers. The Dockerfile installs runner dependencies from the lockfile.  |
| Dockerfile, image packages, or pinned global CLIs | Rebuild the relevant base and derived images, then recycle affected containers.                                                                                     |

Packages installed in a builder's workspace or its group image are scoped to that builder. If the requesting agent needs a package at runtime, include it in the requesting group's approved package install or in the reviewed image change for the requesting group.

## Example

A user asks for an RSS tool. Check for an available or reviewable MCP server first. If the work needs a source change, send the RSS tool proposal to an existing authorized worker after confirming checkout access. If that access cannot be confirmed, give the host operator a change request with the proposed runner and capability registration changes, tests, and whether a dependency or image change is needed.
