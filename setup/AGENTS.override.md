# Setup Override

- Setup logic is dispatched via `pnpm run setup:step -- <step>` (e.g. `environment`, `container`, `register`, `service`, `verify`).
- Do not free-edit individual setup step files without understanding the dispatcher in `setup/index.ts`.
- Setup tests live under `setup/`. Run them from the repo root with `pnpm exec vitest run setup/`.
- Register new built-in steps in `setup/index.ts` and add a matching test. The dispatcher discovers the optional `groups` step when an installer supplies `setup/groups.ts`.
