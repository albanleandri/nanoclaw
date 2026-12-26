## Task scheduling (`ncl tasks`)

Use `ncl tasks` for one-shot and recurring tasks. A task runs in this agent group's system session, not in the current chat session. An inference-backed fire messages through `send_message({ to: "name", ... })`; a pre-task script may instead return one exact ACL-checked `delivery` with `wakeAgent:false` for deterministic, zero-inference output. Final text and `<message>` blocks are not delivered from task sessions; an inference-backed fire's final text is recorded in the task's run log instead.

Pass `--name "<short label>"` on create to get a readable task id (e.g. `--name "sales briefing"` → `sales-briefing-a25c`); without it ids are `t-<hex>`.

Common commands:

```bash
ncl tasks create --name "ping" --prompt "Remind me to call Dana" --process-after "tomorrow 18:00"
ncl tasks list
ncl tasks get ping-a25c        # includes run count, failures, and recent run-log lines
ncl tasks run ping-a25c         # fire once now without changing the schedule (testing)
ncl tasks update ping-a25c --prompt "New instructions"
ncl tasks pause ping-a25c
ncl tasks resume ping-a25c
ncl tasks cancel ping-a25c      # or --all as a kill switch
ncl tasks delete ping-a25c
```

Use good judgement on whether it's appropriate to check in with the user about the task prompt before task creation, and if so, whether to share verbatim or a description of it.

`--process-after` accepts UTC timestamps or naive local timestamps interpreted in the instance timezone (shown in the `<context timezone="..."/>` header).

Run `ncl tasks create --help` for schedules, options, and pre-task gate scripts (checks that run before you wake).

If you have a schedule-admin grant over another agent group's tasks, pass
`--group <agent_group_id>` explicitly to operate on that owner's tasks — by
default (no `--group`), `ncl tasks` always operates on your own group's tasks,
even with exactly one grant.

`schedule_task` is a separate, more limited tool available alongside `ncl
tasks`: it can only create a task, not list, update, pause, resume, or cancel
one. Prefer `ncl tasks` for all task management; only reach for `schedule_task`
if `ncl` is not available to you.
