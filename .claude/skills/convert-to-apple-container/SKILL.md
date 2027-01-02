---
name: convert-to-apple-container
description: Historical reference for checkouts that already carry an Apple Container port.
---

# Apple Container conversion history

This checkout's host runtime uses Docker. The former Apple Container
conversion was distributed on a legacy feature branch. See the
[fork maintenance guide](../../../docs/BRANCH-FORK-MAINTENANCE.md#branch-model)
for current distribution and review practices. Request a reviewed host-side
port if you need Apple Container support in this fork.

The following notes describe networking for historical checkouts that already
carry the port.

## Historical credential proxy network binding

Apple Container uses a bridge network (bridge100) that only exists while containers are running. The credential proxy must start before any container, so it cannot bind to the bridge IP. It must bind to `0.0.0.0`, which exposes port 3001 on all network interfaces — anyone on your local network could route API requests through the proxy using your credentials.

Use AskUserQuestion to ask the user:

**"The credential proxy needs to bind to all interfaces (0.0.0.0). Is this Mac on a trusted private network?"**

Options:

1. **Yes, private/home network** — description: "No firewall rule needed."
2. **No, shared/public network** — description: "Add a macOS firewall rule to block external access to port 3001."

For both options, add `CREDENTIAL_PROXY_HOST=0.0.0.0` to `.env`:

```bash
grep -q 'CREDENTIAL_PROXY_HOST' .env 2>/dev/null || echo 'CREDENTIAL_PROXY_HOST=0.0.0.0' >> .env
```

If they chose the public network option, set up and persist the firewall rule:

```bash
echo "block in on en0 proto tcp to any port 3001" | sudo pfctl -ef -
```

```bash
grep -q 'nanoclaw proxy' /etc/pf.conf 2>/dev/null || echo '# nanoclaw proxy — block LAN access to credential proxy
block in on en0 proto tcp to any port 3001' | sudo tee -a /etc/pf.conf > /dev/null
```

Verify the rule is working:

```bash
curl -sf http://$(ipconfig getifaddr en0):3001 && echo "EXPOSED — rule not working" || echo "BLOCKED — rule active"
```

If the verification shows "EXPOSED", warn the user and retry. If "BLOCKED", confirm success and continue.

## Phase 4: Verify

### Ensure Apple Container runtime is running

```bash
container system status || container system start
```

### Build the container image

```bash
npm run container:build
```

### Test basic execution

```bash
echo '{}' | container run -i --entrypoint /bin/echo nanoclaw-agent:latest "Container OK"
```

### Test readonly mounts

```bash
mkdir -p /tmp/test-ro && echo "test" > /tmp/test-ro/file.txt
container run --rm --entrypoint /bin/bash \
  --mount type=bind,source=/tmp/test-ro,target=/test,readonly \
  nanoclaw-agent:latest \
  -c "cat /test/file.txt && touch /test/new.txt 2>&1 || echo 'Write blocked (expected)'"
rm -rf /tmp/test-ro
```

Expected: Read succeeds, write fails with "Read-only file system".

### Test read-write mounts

```bash
mkdir -p /tmp/test-rw
container run --rm --entrypoint /bin/bash \
  -v /tmp/test-rw:/test \
  nanoclaw-agent:latest \
  -c "echo 'test write' > /test/new.txt && cat /test/new.txt"
cat /tmp/test-rw/new.txt && rm -rf /tmp/test-rw
```

Expected: Both operations succeed.

### Full integration test

Run from your NanoClaw project root:

```bash
pnpm run build
source setup/lib/install-slug.sh
launchctl kickstart -k gui/$(id -u)/$(launchd_label)
```

Send a message via WhatsApp and verify the agent responds.

## Troubleshooting

**Apple Container not found:**

- Download from https://github.com/apple/container/releases
- Install the `.pkg` file
- Verify: `container --version`

**Runtime won't start:**

```bash
container system start
container system status
```

**Image build fails:**

```bash
# Clean rebuild — Apple Container caches aggressively
container builder stop && container builder rm && container builder start
npm run container:build
```

**Container can't write to mounted directories:**
Check directory permissions on the host. The container runs as uid 1000.

## Summary of Changed Files

| File                            | Type of Change                                                               |
| ------------------------------- | ---------------------------------------------------------------------------- |
| `src/container-runtime.ts`      | Full replacement — Docker → Apple Container API                              |
| `src/container-runtime.test.ts` | Full replacement — tests for Apple Container behavior                        |
| `src/container-runner.ts`       | .env shadow mount removed, main containers start as root with privilege drop |
| `container/Dockerfile`          | Entrypoint: `mount --bind` for .env shadowing, `setpriv` privilege drop      |
| `container/build.sh`            | Default runtime: `docker` → `container`                                      |
