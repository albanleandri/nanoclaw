# Migrate OneCLI to explicit agent grants

NanoClaw pins **OneCLI gateway 1.45.0 and CLI 2.11.0** in [`versions.json`](../versions.json). This is the upstream compatibility step from [NanoClaw #4094](https://github.com/nanocoai/nanoclaw/pull/4094). Gateway 1.43 removed `agents set-secrets`. Since 1.44, a new agent starts with no grants. Setup checks the gateway pin. The gateway database conversion takes place on the gateway host and requires a separate maintenance window.

## Before upgrading

1. Record the current NanoClaw revision, OneCLI CLI version, gateway image ID or tag, and Docker Compose configuration. Use the actual `ONECLI_URL` from the service environment or `.env` for `GW`. For a remote gateway, coordinate with its operator and every installation using it.
2. Download the **new** CLI to a temporary directory using the commands under **Upgrade and verify**, stopping before `install`. CLI 2.2.5 does not have the `policy` subcommand. Keep the **old** gateway running and use the temporary 2.11.0 binary for the preflight. If management requires an API key, use an authorized key for that gateway and project. From this checkout:

   ```bash
   PATH="$CLI_DOWNLOAD_DIR:$PATH" GW=http://<onecli-api-host>:10254 sh scripts/onecli-pre-upgrade-check.sh
   ```

   Run it for each OneCLI project. Stop if the check reports a finding or cannot read policy. The conversion can publish pending edits, drop legacy rules, or reset a default block to allow. Review the policy with the operator before any migration. Include deny rules, request limits, approval rules and network policy in the review. On 1.45, catalog app operations can use Ask. Plain vault secrets support on/off grants only, so approvals or limits from old rules may require a different control before proceeding.
3. Record each agent's actual credential access and app approval requirements. Conversion can materialize broad legacy `all` access as explicit grants. Compare the resulting grants with the intended access before resuming the service. Check the OneCLI agent `identifier` against the NanoClaw group ID.
4. Stop the dependent NanoClaw services and drain or stop their agent containers for the maintenance window. Take a private backup of the gateway configuration, encryption/key material, old image and CLI, and a restorable PostgreSQL dump. From the local gateway's Compose directory, example dump command:

   ```bash
   umask 077
   docker compose exec -T postgres sh -c 'pg_dump -U "${POSTGRES_USER:-onecli}" -Fc "${POSTGRES_DB:-onecli}"' > "$ONECLI_BACKUP_DIR/onecli.pgdump"
   docker compose exec -T postgres pg_restore --list < "$ONECLI_BACKUP_DIR/onecli.pgdump" >/dev/null
   ```

   Set `ONECLI_BACKUP_DIR` to an existing private directory first. Verify restoration on a disposable database before relying on the backup.

## Upgrade and verify

1. Install the CLI release pinned in `versions.json`. For Linux use `OS=linux`, for macOS `OS=darwin`, and set `ARCH=amd64` or `arm64`. Install into the same directory as the previous CLI or explicitly put the new binary first on `PATH`.

   ```bash
   CLI_VERSION=$(jq -er '."onecli-cli"' versions.json)
   CLI_DOWNLOAD_DIR=$(mktemp -d)
   curl -fLSs -o "$CLI_DOWNLOAD_DIR/onecli.tgz" \
     "https://github.com/onecli/onecli-cli/releases/download/v${CLI_VERSION}/onecli_${CLI_VERSION}_${OS}_${ARCH}.tar.gz"
   tar -xzf "$CLI_DOWNLOAD_DIR/onecli.tgz" -C "$CLI_DOWNLOAD_DIR"
   install -m 0755 "$CLI_DOWNLOAD_DIR/onecli" <cli-install-directory>/onecli
   onecli version
   onecli agents grants --help
   ```

2. On the gateway host, pin the OneCLI Compose service to `ghcr.io/onecli/onecli:1.45.0`. For a templated image tag, save `ONECLI_VERSION=1.45.0` in the gateway's Compose `.env`. For a literal tag, change the OneCLI service's image line. Keep the existing volumes and binding configuration. Confirm `docker compose config --images` shows the pin, then run `docker compose pull onecli` and `docker compose up -d onecli`. Stick to the pinned image on subsequent restarts.
3. Verify `curl -fsS "$GW/api/health"` reports `1.45.0` and `curl -fsS "$GW/v1/health"` succeeds. On the gateway host, using the new CLI, run:

   ```bash
   GW=http://<onecli-api-host>:10254 sh scripts/onecli-post-upgrade-check.sh
   ```

   Set `ONECLI_GATEWAY_CONTAINER` if the container name differs from `onecli`. Wait for conversion to report zero failures, preemptions, and verification failures. Repeat the check for each project. Verify the gateway proxy is reachable from the agent network and its admin API is confined to the management path. Inspect converted grants and correct permissions before resuming production traffic. Compare any Allow and Ask rules for overlapping paths, since an Allow match takes precedence.
   On a Linux host using bridge networking, bind the management API and PostgreSQL to loopback. Keep the agent proxy published on the bridge address. If `/v1/gateway-url` advertises `localhost:10255`, also publish the proxy on loopback so the host SDK can poll credential approvals. When the management API moves to loopback, update the host's `ONECLI_URL` and CLI `api-host`. Test the admin and database ports from the agent network and use a real model request to verify the proxy path.

4. Build NanoClaw with `pnpm run build` and start it through the normal service procedure. On a disposable group, verify a real Claude reply and, if used, a reply after an OAuth refresh. Check a credentialed non-model request, a denied request under enforced egress, and Telegram Ask behavior for both approval and rejection. Confirm that a fresh group receives only the intended model secret and no tool grants. For OpenCode, Codex host-file mode, and provider profiles, verify the existing provider-specific path.

## Credential grants

NanoClaw attaches its configured Claude or Codex API model credential on spawn. Provider setup records the exact ID returned when it creates a secret in `data/onecli/`. `CLAUDE_ONECLI_SECRET_ID` continues to select the configured Claude OAuth secret for the native Anthropic endpoint. Existing installs without a recorded ID can use a unique `Anthropic` secret on `api.anthropic.com` or a unique generic `Codex` secret on `api.openai.com`. An ambiguous match grants nothing. Use the provider's setup step to record a new ID, or grant an existing secret to the intended groups in OneCLI. Replacing a model secret does not detach its old grants. Review and remove obsolete grants explicitly. An automatically selected model credential will be reattached on the next spawn while it remains configured.

Codex with `CODEX_CHATGPT_AUTH=host-file`, OpenCode, and DB-backed provider profiles receive no automatic vault grant. For an authenticated profile or OpenCode backend, grant its model secret to the intended group directly. For a tool credential, attach or detach exactly the chosen secret. After setup or the first spawn registers the agent, obtain its OneCLI ID from `onecli agents list` by matching `identifier` to the group ID:

```bash
onecli agents grants list --id <agent-id>
onecli agents grants attach-secret --id <agent-id> --secret-id <secret-id>
onecli agents grants detach-secret --id <agent-id> --secret-id <secret-id>
```

Attach connected apps and set per-operation permissions in the agent's **Manage permissions** screen.

## Rollback

The grant conversion changes the database. To roll back after 1.45.0 has started, stop dependent services and the gateway, save a copy of the migrated state, and restore the pre-upgrade dump into an empty PostgreSQL database using the original gateway configuration and key material. Repoint Compose at that restored database before starting the old gateway image. Restore the matching CLI and NanoClaw revision and build it before resuming traffic. Verify a model request and the old policy after rollback. Changes made to OneCLI since the backup will need to be reapplied.
