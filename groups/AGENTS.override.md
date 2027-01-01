# Groups Override

- This directory contains per-group memory and template files, not application source code.
- The host generates provider instructions at session spawn from `container/runtime/` and selected capability, skill, and MCP instructions. The group initializer creates `CLAUDE.local.md` for persistent per-group instructions.
- Live group folders (e.g. `groups/telegram_main/`) are runtime state. Do not edit them to fix bugs — fix the templates or the code that copies them.
- Do not add logic or imports here; this is configuration/memory only.
