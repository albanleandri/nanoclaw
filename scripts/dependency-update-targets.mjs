import { readFileSync } from 'node:fs';

const [kind, manifestPath] = process.argv.slice(2);
const protectedPackages = {
  host: new Set([
    '@onecli-sh/sdk', // Major 4 removes host APIs; update its 2.x pin deliberately.
    '@types/node', // Keep the host on the Node 22 type line.
    'typescript',
    'typescript-eslint', // Review its supported TypeScript range together.
    'chat',
    '@chat-adapter/telegram', // Chat SDK and adapter are a paired release.
    'cron-parser', // Host and runner use the same pinned version.
  ]),
  runner: new Set([
    '@anthropic-ai/claude-agent-sdk', // Must match the pinned Claude Code CLI.
    '@opencode-ai/sdk', // Must match the pinned OpenCode CLI.
    '@types/bun', // Keep with the pinned Bun runtime.
    '@types/node',
    'typescript',
    'cron-parser', // Host and runner use the same pinned version.
  ]),
};

if (!Object.hasOwn(protectedPackages, kind) || !manifestPath) {
  throw new Error('usage: node dependency-update-targets.mjs host|runner <package.json>');
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const names = ['dependencies', 'devDependencies', 'optionalDependencies']
  .flatMap((section) => Object.keys(manifest[section] ?? {}))
  .filter((name) => !protectedPackages[kind].has(name));

if (names.length === 0) {
  throw new Error(`No eligible ${kind} dependencies found in ${manifestPath}`);
}

process.stdout.write(`${names.join('\n')}\n`);
