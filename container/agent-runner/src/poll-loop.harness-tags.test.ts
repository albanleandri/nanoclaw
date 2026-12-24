import { describe, expect, it } from 'bun:test';

import { stripHarnessTagArtifacts } from './poll-loop.js';

describe('stripHarnessTagArtifacts', () => {
  it('strips harness tags whose closing bracket follows whitespace', () => {
    expect(stripHarnessTagArtifacts('ok\n<invoke name="Bash" >\n</parameter\n>')).toBe('ok');
  });

  it('handles a crafted sequence without catastrophic backtracking', () => {
    const text = '<invoke ' + ' ><invoke '.repeat(200);
    const started = performance.now();
    expect(stripHarnessTagArtifacts(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
