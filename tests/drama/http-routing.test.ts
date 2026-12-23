import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { createDramaHandler } from '../../src/drama/http.ts';
import type { DramaService } from '../../src/drama/service.ts';
import { listenLoopback } from '../support/http-server.ts';

it('validates a candidates batch before dispatch and caps distinct shot IDs at 100', async () => {
  const origin = 'https://client.example';
  const actor = { userId: randomUUID(), sessionId: randomUUID() };
  const batchCandidates = vi.fn(async () => ({ shots: {} }));
  const store = { storyboardEditor: { batchCandidates } };
  const run = vi.fn((read: (value: typeof store) => unknown) => read(store));
  const handler = createDramaHandler(
    { run } as unknown as DramaService,
    async (headers) => (headers.has('cookie') ? actor : null),
    [origin],
  );
  const server = createServer(handler);
  const address = await listenLoopback(server);
  const url = 'http://127.0.0.1:' + address.port + '/api/v1/drama-shots/candidates/batch';
  const headers = { origin, cookie: 'session=owner', 'content-type': 'application/json' };
  const post = (body: unknown) =>
    fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  try {
    const ids = Array.from({ length: 100 }, () => randomUUID());
    const valid = { shotIds: [...ids, ...ids] };
    expect((await fetch(url, { headers })).status).toBe(405);
    expect((await fetch(url, { method: 'POST' })).status).toBe(403);
    expect(
      (
        await fetch(url, {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
        })
      ).status,
    ).toBe(401);
    expect((await fetch(url + '?limit=1', { method: 'POST', headers })).status).toBe(400);
    for (const body of [
      {},
      { shotIds: ids[0] },
      { shotIds: [] },
      { ...valid, ownerId: actor.userId },
      { shotIds: [ids[0], null] },
      { shotIds: [...ids, 'invalid'] },
      { shotIds: ['00000000-0000-1000-8000-000000000000'] },
      { shotIds: [...ids, randomUUID()] },
    ]) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
    }
    expect(run).not.toHaveBeenCalled();
    const response = await post(valid);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ shots: {} });
    expect(batchCandidates).toHaveBeenCalledExactlyOnceWith(actor.userId, ids);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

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
