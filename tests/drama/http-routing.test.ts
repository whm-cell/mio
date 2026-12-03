import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { createDramaHandler } from '../../src/drama/http.ts';
import type { DramaService } from '../../src/drama/service.ts';
import { listenLoopback } from '../support/http-server.ts';

it('returns NOT_FOUND for a shot URL whose suffix is outside the registered routes', async () => {
  const identity = vi.fn(async () => null);
  const handler = createDramaHandler({} as DramaService, identity, []);
  const server = createServer(handler);
  const address = await listenLoopback(server);
  try {
    const response = await fetch(
      'http://127.0.0.1:' + address.port + '/api/v1/drama-shots/' + randomUUID() + '/toString',
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(identity).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
