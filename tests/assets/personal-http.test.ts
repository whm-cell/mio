import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { createPersonalFolderHandler } from '../../src/asset-library/personal-http.ts';
import type { PersonalFolders } from '../../src/asset-library/personal-folders.ts';
import type { PersonalUploads } from '../../src/asset-library/personal-uploads.ts';

it.each(
  ['saves', 'moves', 'copies', 'items', 'uploads', 'upload-complete', 'upload-cancel'].flatMap(
    (action) =>
      [
        { label: 'revoked', current: null },
        { label: 'another owner', current: { userId: 'other', sessionId: 'session' } },
        { label: 'replaced session', current: { userId: 'owner', sessionId: 'new-session' } },
      ].map((scenario) => ({ action, ...scenario })),
  ),
)(
  'rejects $label during the $action body read without invoking any mutation',
  async ({ action, current }) => {
    const save = vi.fn();
    const store = {
      save,
      saveSources: save,
      transfer: save,
      renameItem: save,
    } as unknown as PersonalFolders;
    const identity = vi
      .fn()
      .mockResolvedValueOnce({ userId: 'owner', sessionId: 'session' })
      .mockResolvedValueOnce(current);
    const origin = 'http://127.0.0.1:4173';
    const uploads = { create: save, complete: save, cancel: save } as unknown as PersonalUploads;
    const server = createServer(createPersonalFolderHandler(store, identity, [origin], uploads));
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('listener missing');
      const response = await fetch(
        `http://127.0.0.1:${address.port}/api/v1/personal-library/${action.startsWith('upload-') ? 'uploads/' + randomUUID() + (action === 'upload-complete' ? '/complete' : '') : action}${action === 'items' ? '/' + randomUUID() : ''}`,
        {
          method: action === 'items' ? 'PATCH' : action === 'upload-cancel' ? 'DELETE' : 'POST',
          headers: { origin, cookie: 'session=test', 'content-type': 'application/json' },
          body: JSON.stringify({
            requestId: randomUUID(),
            sources: [{ kind: 'generation_history', historyId: randomUUID() }],
          }),
        },
      );
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
      expect(identity).toHaveBeenCalledTimes(2);
      expect(save).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);

it('exposes read-only item location using cookie identity, strict limit and exact routes', async () => {
  const id = randomUUID(),
    locate = vi.fn(async () => ({ locatedItemId: id, items: [], nextCursor: null }));
  const store = { locate } as unknown as PersonalFolders;
  const identity = vi.fn(async (headers: Headers) =>
    headers.get('cookie') ? { userId: 'owner', sessionId: 'session' } : null,
  );
  const server = createServer(
    createPersonalFolderHandler(store, identity, ['https://allowed.invalid']),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing listener');
    const base = `http://127.0.0.1:${address.port}/api/v1/personal-library/items/${id}/location`;
    const read = await fetch(base + '?limit=30', { headers: { cookie: 'test' } });
    expect(read.status).toBe(200);
    expect(read.headers.get('cache-control')).toBe('no-store');
    expect(locate).toHaveBeenCalledWith('owner', id, 30);
    for (const query of [
      '?limit=0',
      '?limit=01',
      '?limit=101',
      '?limit=1&limit=2',
      '?owner=other',
      '?cursor=foo',
    ])
      expect((await fetch(base + query, { headers: { cookie: 'test' } })).status).toBe(400);
    expect((await fetch(base)).status).toBe(401);
    expect(
      (await fetch(base, { headers: { cookie: 'test', origin: 'https://foreign.invalid' } }))
        .status,
    ).toBe(403);
    expect((await fetch(base, { method: 'PATCH', headers: { cookie: 'test' } })).status).toBe(405);
    expect((await fetch(base + '/extra', { headers: { cookie: 'test' } })).status).toBe(404);
    expect(locate).toHaveBeenCalledTimes(1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
