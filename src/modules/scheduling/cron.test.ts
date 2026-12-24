import { describe, expect, it } from 'vitest';

import { parseCronExpression } from './cron.js';

const REF = new Date('2026-06-01T00:00:00.000Z');

function nextRuns(expression: string, count = 4): string[] {
  const interval = parseCronExpression(expression, { tz: 'UTC', currentDate: REF });
  return Array.from({ length: count }, () => interval.next().toISOString()!);
}

describe('parseCronExpression', () => {
  it.each([
    ['0 9 * * 0,7', '0 9 * * 0'],
    ['0,*/15 * * * *', '*/15 * * * *'],
    ['/15 * * * *', '0 * * * *'],
  ])('preserves the cadence of legacy schedule %s', (legacy, canonical) => {
    expect(nextRuns(legacy)).toEqual(nextRuns(canonical));
  });

  it.each(['not a cron', '0 9 * * 8', '0 9 * * 1,,2', '0 9 * * */0', `${'0,'.repeat(600)}0 * * * *`])(
    'still rejects invalid schedule %s',
    (invalid) => expect(() => parseCronExpression(invalid, { tz: 'UTC' })).toThrow(),
  );
});
