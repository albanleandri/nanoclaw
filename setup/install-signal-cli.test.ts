/**
 * Regression (2026-12-22, AsamK/signal-cli#2059/#2070): signal-cli 0.14.3 and
 * 0.14.4.1 throw `getServerGuid(...) must not be null` on every incoming
 * sealed-sender envelope since a June 2026 Signal server change. The daemon
 * stays "connected" but processes nothing, so new groups never sync to the
 * linked device and sends to them fail. Downgrading the pin below 0.14.5
 * silently reintroduces that outage.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const script = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'install-signal-cli.sh'),
  'utf-8',
);

describe('install-signal-cli.sh', () => {
  it('pins an exact signal-cli version at or above 0.14.5', () => {
    const match = script.match(/^VERSION="(\d+)\.(\d+)\.(\d+)"$/m);
    expect(match, 'VERSION="x.y.z" pin not found').not.toBeNull();
    const [major, minor, patch] = match!.slice(1).map(Number);
    expect(major * 1e6 + minor * 1e3 + patch).toBeGreaterThanOrEqual(14_005);
  });

  it('downloads the pinned release rather than "latest"', () => {
    expect(script).toContain('releases/download/v${VERSION}/');
    expect(script).not.toContain('/releases/latest');
  });
});
