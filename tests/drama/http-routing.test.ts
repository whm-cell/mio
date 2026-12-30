import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { createDramaHandler } from '../../src/drama/http.ts';
import type { ScriptInput } from '../../src/drama/contracts.ts';
import type { DramaService } from '../../src/drama/service.ts';
import { listenLoopback } from '../support/http-server.ts';

it('admits 4 MiB JSON only for the manuscript, retaining episode and structure byte limits', async () => {
  const origin = 'https://client.example';
  const actor = { userId: randomUUID(), sessionId: randomUUID() };
  const save = (_owner: string, _id: string, input: ScriptInput) => ({ text: input.text });
  const store = { scripts: { text: save }, episodes: { script: save } };
  const run = (read: (value: typeof store) => unknown) => read(store);
  const handler = createDramaHandler({ run } as unknown as DramaService, async () => actor, [
    origin,
  ]);
  const server = createServer(handler);
  const address = await listenLoopback(server);
  const url = 'http://127.0.0.1:' + address.port + '/api/v1/';
  const workspace = 'drama-projects/' + randomUUID() + '/script';
  const episode = 'drama-episodes/' + randomUUID() + '/script';
  const headers = { origin, cookie: 'session=owner', 'content-type': 'application/json' };
  const request = (path: string, body: string, method = 'PUT') =>
    fetch(url + path, { method, headers, body });
  const revision = { requestId: randomUUID(), baseRevision: 1 };
  const encoded = (text: string) => JSON.stringify({ ...revision, text });
  try {
    const escaped = encoded('🌙').replace('🌙', '\\ud83c\\udf19'.repeat(300_000));
    const full = escaped.padEnd(4 * 1024 * 1024);
    const response = await request(workspace + '/text', full);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: '🌙'.repeat(300_000) });
    const short = encoded('body').padEnd(2 * 1024 * 1024);
    expect((await request(episode, short)).status).toBe(200);
    const exact = '剧'.repeat(87_381) + '!';
    expect((await request(episode, encoded(exact))).status).toBe(200);
    const over = exact + '!';
    const patch = JSON.stringify({
      ...revision,
      operations: [{ op: 'update', itemId: randomUUID(), changes: { text: over } }],
    });
    for (const [path, body, method] of [
      [workspace + '/text', full + ' ', 'PUT'],
      [episode, short + ' ', 'PUT'],
      [episode, encoded(over), 'PUT'],
      [workspace + '/structure', patch, 'PATCH'],
    ] as const) {
      const rejected = await request(path, body, method);
      expect(rejected.status).toBe(413);
      expect(await rejected.json()).toMatchObject({ error: { code: 'BODY_TOO_LARGE' } });
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('parses optional adoption mode and rejects unknown values before dispatch', async () => {
  const origin = 'https://client.example';
  const actor = { userId: randomUUID(), sessionId: randomUUID() };
  const adopt = vi.fn(async (_actor: typeof actor, _id: string, input: unknown) => input);
  const handler = createDramaHandler({ adopt } as unknown as DramaService, async () => actor, [
    origin,
  ]);
  const server = createServer(handler);
  const address = await listenLoopback(server);
  const url =
    'http://127.0.0.1:' +
    address.port +
    '/api/v1/drama-projects/' +
    randomUUID() +
    '/script/adoptions';
  const headers = { origin, cookie: 'session=owner', 'content-type': 'application/json' };
  const base = {
    requestId: randomUUID(),
    baseRevision: 1,
    conversationId: randomUUID(),
    turnRequestId: 'turn-1',
  };
  try {
    const automatic = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(base),
    });
    expect(automatic.status).toBe(201);
    expect(await automatic.json()).toMatchObject({ mode: 'auto' });
    const replace = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...base, requestId: randomUUID(), mode: 'replace' }),
    });
    expect(replace.status).toBe(201);
    expect(await replace.json()).toMatchObject({ mode: 'replace' });
    const invalid = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...base, requestId: randomUUID(), mode: 'overwrite' }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
    expect(adopt).toHaveBeenCalledTimes(2);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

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
