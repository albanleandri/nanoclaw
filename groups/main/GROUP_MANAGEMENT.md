# Managing groups

Use `ncl groups list` for agent workspaces, `ncl messaging-groups list` for
chats and channels, and `ncl wirings list` for the links between them. Inspect
effective group configuration with `ncl groups config get --id <agent-group-id>`.

When connecting a channel, confirm the platform ID and whether it should share
a workspace or conversation with an existing group. Use the host
`/manage-channels` workflow for pairing and registration. See the [isolation
model](../../docs/isolation-model.md) for how wiring modes affect sessions.
