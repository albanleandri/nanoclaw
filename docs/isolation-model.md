# Channel Isolation Model

NanoClaw decouples messaging channels from agent groups. Telegram is installed
in this checkout; references to Discord, Slack, GitHub, and other platforms
below are topology examples and apply only when their adapters have been
installed. For every installed channel, you decide how it relates to existing
agents. There are three isolation levels.

## The Three Levels

### 1. Shared Session

Multiple channels feed into the same conversation. The agent sees all messages from all channels in one thread.

**What's shared:** Everything — workspace, memory, CLAUDE.md, and the conversation itself. A GitHub PR comment and a Slack message appear side by side in the agent's context.

**Example:** A Slack channel paired with GitHub webhooks. The agent receives PR review requests via GitHub and discusses them in Slack — all in one session. When someone comments on a PR, the agent can reference the earlier Slack discussion about that feature.

**When to use:** When one channel feeds context into another. Webhook/notification channels (GitHub, Linear) paired with a chat channel (Slack, Discord) are the classic case.

**Technical:** Both messaging groups are wired to the same agent group with `session_mode: 'agent-shared'`. Session resolution looks up by agent group ID only, ignoring the messaging group — so all channels converge on one session.

Replies still follow the chat and thread that started the turn. When a request
asks the agent to post to another chat, the agent can send the content there
and confirm it briefly in the requesting conversation.

---

### 2. Same Agent, Separate Sessions

Multiple channels share the same agent (same workspace, memory, personality) but have independent conversations.

**What's shared:** Workspace, memory, CLAUDE.md, and all persistent state. If you tell the agent something in one session, it can save that to memory and recall it in another. The agent's personality, knowledge, and tools are identical across sessions.

**What's separate:** The conversation thread. Messages from one channel don't appear in the other channel's session. Each channel has its own context window and conversation history.

**Example:** You have three Telegram chats with your agent — one for a side project, one for personal tasks, one for work. All three share the same agent workspace. If you ask it to remember your API key naming convention in the project chat, it may recall that convention in the work chat too. But the conversations themselves are independent.

**When to use:** When you're the primary (or sole) participant across channels and you want a unified agent identity. This is the most common setup for personal use across multiple platforms or multiple groups within one platform.

**Technical:** Multiple messaging groups are wired to the same agent group with `session_mode: 'shared'` (or `'per-thread'`). Each messaging group gets its own session, but they all run in the same agent group folder.

When neutral OKF memory is enabled, these sessions still share one private
memory tree, but they do not share write authority. The DB designates exactly
one writer session. Its group workspace remains writable; every other session
receives read-only nested bind mounts at both `/workspace/agent/memory` and
the compatibility alias `/workspace/group/memory`. Non-writers can recall the
same durable facts but cannot correct them directly. Other files in the shared
group workspace remain concurrent and retain their existing last-writer-wins
semantics.

Writer transfer is an operator action. It temporarily fences new wakes,
drains in-flight wakes, requires every session container in the group to be
stopped, and then changes ownership with version/current-writer
compare-and-swap checks. A running multi-session group is never transferred
in place.

---

### 3. Separate Agent Groups

Each channel gets its own agent with its own workspace, memory, and personality. Nothing is shared.

**What's shared:** Nothing. The agents don't know about each other. Different CLAUDE.md, different memory, different workspace, different conversation history.

**Example:** You have a Telegram group with a friend and a Discord server for a team project. The friend shouldn't know what you discuss with your team, and vice versa. Each gets its own agent with its own memory and personality.

**When to use:** When different people are involved, or when the information in one channel should never leak to another. This is the right choice whenever there's a privacy or confidentiality boundary between channels.

**Technical:** Each channel is wired to a different agent group, each with its own folder under `groups/`. Separate containers, separate session databases, separate everything.

---

## How to Decide

The key question: **Are you okay with any and every piece of information from one channel being available in the other?**

- **No** → Separate agent groups (level 3)
- **Yes, and the channels should see each other's messages** → Shared session (level 1)
- **Yes, but the conversations should be independent** → Same agent, separate sessions (level 2)

### Rules of Thumb

| Scenario                                                     | Recommended Level             |
| ------------------------------------------------------------ | ----------------------------- |
| Just you, multiple platforms (Telegram + Discord + Slack)    | Same agent, separate sessions |
| Just you, multiple groups on one platform (3 Telegram chats) | Same agent, separate sessions |
| Webhook channel + chat channel (GitHub + Slack)              | Shared session                |
| Channel with friend A and channel with friend B              | Separate agent groups         |
| Personal channel and work channel                            | Separate agent groups         |
| Team channel with different access levels                    | Separate agent groups         |

### When in Doubt

If the participants are the same across channels → same agent group is usually fine.

If different people are involved → separate agent groups. Information will cross-pollinate through agent memory if you don't.

Read-only writer enforcement prevents concurrent corruption; it is not a
privacy boundary between sessions in the same agent group. Every session in
that group can still read the shared private memory.

## Entity Model

```
agent_groups (workspace, memory, CLAUDE.md, personality)
    ↕ many-to-many
messaging_groups (a specific channel/chat/group on a platform)
    via
messaging_group_agents
  (engage_mode, engage_pattern, sender_scope,
   ignored_message_policy, session_mode, priority)
```

- **Shared session:** multiple messaging_groups → same agent_group, `session_mode = 'agent-shared'`
- **Same agent, separate sessions:** multiple messaging_groups → same agent_group, `session_mode = 'shared'`
- **Separate agents:** each messaging_group → different agent_group
