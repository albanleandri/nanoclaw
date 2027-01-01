import { describe, expect, it, vi } from 'vitest';

import { readVersionPin } from './lib/version-pins.js';
import { verifyGatewayVersion } from './onecli.js';

const pin = readVersionPin('onecli-gateway');

describe('verifyGatewayVersion', () => {
  it('requires the pinned health version and the v1 API', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ version: pin }));
    request.mockResolvedValueOnce(new Response(null));
    await verifyGatewayVersion('http://gateway/', request);
    expect(request.mock.calls.map(([url]) => url)).toEqual(['http://gateway/api/health', 'http://gateway/v1/health']);
  });

  it.each(['1.42.0', '2.0.0', 'unknown', undefined])(
    'rejects gateway version %s before probing v1',
    async (version) => {
      const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ version }));
      await expect(verifyGatewayVersion('http://gateway', request)).rejects.toThrow(pin);
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects a gateway that reports the version but cannot serve v1', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ version: pin }));
    request.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(verifyGatewayVersion('http://gateway', request)).rejects.toThrow('/v1 API');
  });

  it('rejects unreachable gateways', async () => {
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(verifyGatewayVersion('http://gateway', request)).rejects.toThrow('ECONNREFUSED');
  });
});
