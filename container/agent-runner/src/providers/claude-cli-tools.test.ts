/**
 * Regression (2026-12-21): commit 7da6c876 bumped @anthropic-ai/claude-agent-sdk
 * to 0.3.346 but left the container's Claude Code CLI (cli-tools.json) at
 * 2.1.285. The SDK now delivers MCP servers over stdin, which CLIs older than
 * 2.1.326 cannot read, so every Claude turn ended with "This Claude Code is
 * too old…" and no prompt was processed. The runner pins
 * `pathToClaudeCodeExecutable` to the image's CLI (providers/claude.ts), so the
 * SDK's bundled binary never masks the mismatch.
 *
 * The SDK publishes the CLI version it was built against as
 * `claudeCodeVersion`; keep the image's pin identical to it.
 */
import fs from 'fs';
import path from 'path';

import { describe, expect, it } from 'bun:test';

const manifestPath = path.join(import.meta.dir, '..', '..', '..', 'cli-tools.json');
const sdkPackagePath = path.join(
  import.meta.dir,
  '..',
  '..',
  'node_modules',
  '@anthropic-ai',
  'claude-agent-sdk',
  'package.json',
);

describe('Claude Code CLI installation', () => {
  it('pins the Claude Code CLI to the version the installed Agent SDK was built against', () => {
    const tools = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Array<{
      name: string;
      version: string;
      onlyBuilt?: boolean;
    }>;
    const sdk = JSON.parse(fs.readFileSync(sdkPackagePath, 'utf8')) as { version: string; claudeCodeVersion?: string };

    expect(sdk.claudeCodeVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(tools.find((tool) => tool.name === '@anthropic-ai/claude-code')).toEqual({
      name: '@anthropic-ai/claude-code',
      version: sdk.claudeCodeVersion!,
      onlyBuilt: true,
    });
  });
});
