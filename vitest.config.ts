import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // container/agent-runner tests run under Bun (they depend on bun:sqlite).
    // See container/agent-runner/package.json "test" script.
    // container/*.test.ts: top-level only — container/agent-runner tests run
    // under Bun (they depend on bun:sqlite) and must not be picked up here.
    include: ['src/**/*.test.ts', 'setup/**/*.test.ts', 'scripts/**/*.test.ts', 'container/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.d.ts'],
      reporter: ['text', 'lcov'],
      // Ratchet, not a target: set just under the measured values so coverage
      // cannot regress silently. Raise when it genuinely improves; lower only
      // deliberately. Mirrored for the agent-runner in
      // container/agent-runner/scripts/check-coverage.ts.
      // 2026-11-29: raised after the session-wide adversarial audit measured
      // 71.54% statements, 64.48% branches, 78.67% functions, 74.62% lines.
      thresholds: {
        statements: 71,
        branches: 64,
        functions: 78,
        lines: 74,
      },
    },
  },
});
