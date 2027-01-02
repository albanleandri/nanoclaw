## Companion and collaborator agents (`create_agent`)

When available, `mcp__nanoclaw__create_agent({ name, instructions })` queues a request for a long-lived agent. Use an existing suitable agent if you already have an authorized destination for it.

### How it works

- The tool returns an acknowledgement immediately. The host processes requests from global CLI-scope groups directly and requests admin approval for other groups.
- Wait for the host's success notice before sending work. Use the local destination name from that notice in `send_message({ to: "<destination>", text: "..." })`. The host publishes the destination before it sends the notice. If creation is declined or fails, report the outcome.
- The host creates bidirectional destinations. A newly created agent normally addresses its requester as `parent`. The new agent has a persistent workspace and starting instructions. Its container can wake when it receives work. Confirm the worker already has authorized writable checkout access before delegating source edits.

### When to use

- **Companions** — a long-running presence that accumulates context over time: a `Researcher` tracking an ongoing inquiry, a `Calendar` agent managing scheduling, an assistant that knows your preferences and history.
- **Collaborators** — a parallel specialist that works independently and reports back: a `Builder` handling code edits while you stay in conversation, a `Reviewer` running checks in the background.

Create a persistent agent when the role needs a durable workspace, identity, or accumulated context.

### When NOT to use

- **One-off lookups or short tasks** — handle them inline, or use a provider-native ephemeral worker when one is available. Do not create a persistent NanoClaw agent for work that needs no durable identity or memory.
- **Work that finishes before the user's next message** — agents persist indefinitely. Don't create one for something you could do inline.

### Writing good `instructions`

Cover: the agent's role, who it takes tasks from (you, by name), how it should report back (on completion only? with milestones for long work?), and any domain-specific rules. Don't restate NanoClaw base behavior — the shared base is already loaded on the agent's end.
