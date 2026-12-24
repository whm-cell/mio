import { randomUUID } from 'node:crypto';
import { sha256Utf8 } from '@mio/foundation/hash';
import { expect, it, vi } from 'vitest';
import { libraryFixture } from '../asset-library/fixture.ts';
import { snapshot } from '../prompts/fixture.ts';
import { canvasFixture, document, node, serveCanvas } from './fixture.ts';

type Api = Awaited<ReturnType<typeof serveCanvas>>;
const destructive = [
  { scope: 'canvas', action: 'archive' },
  { scope: 'canvas', action: 'purge' },
  { scope: 'project', action: 'archive' },
  { scope: 'project', action: 'purge' },
] as const;
const operations = [{ scope: 'canvas', action: 'rename' }, ...destructive] as const;

async function pair(api: Api) {
  const { projectId, firstCanvasId } = await api.project();
  const second = await api.rawRequest('canvases', 'POST', {
    requestId: randomUUID(),
    projectId,
    title: '第二张',
  });
  expect(second.status).toBe(201);
  const { canvasId }: { canvasId: string } = await second.json();
  // The lower id is the target; a lock on the higher id can pause a project-wide check.
  const [first, other] =
    firstCanvasId < canvasId
      ? ([firstCanvasId, canvasId] as const)
      : ([canvasId, firstCanvasId] as const);
  return { projectId, first, other };
}

function command(
  { scope, action }: (typeof operations)[number],
  { projectId, first }: Awaited<ReturnType<typeof pair>>,
) {
  const path = scope === 'project' ? 'canvas-projects/' + projectId : 'canvases/' + first;
  const requestId = randomUUID();
  if (action === 'rename')
    return [path, 'PATCH', { requestId, baseRevision: 0, title: '新标题' }] as const;
  if (action === 'purge') return [path + '/purge', 'POST', { requestId }] as const;
  return [path, 'DELETE', { requestId }] as const;
}

async function acquire(api: Api, id: string, token: string) {
  const response = await api.rawRequest('canvases/' + id + '/edit-lease', 'POST', {
    action: 'acquire',
    token,
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ granted: true });
}

async function occupied(response: Response) {
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe('CANVAS_EDIT_OCCUPIED');
}

it.each(operations)(
  'guards $scope $action without claiming an idle canvas or bypassing owner checks',
  async (operation) => {
    const f = await canvasFixture();
    const holder = randomUUID();
    for (const held of [false, true]) {
      const target = await pair(f);
      const [path, method, body] = command(operation, target);
      const write = (options: { editor?: string; cookie?: string }) =>
        f.rawRequest(path, method, body, options);
      if (held) {
        await acquire(f, target.first, holder);
        const rows = async () =>
          (
            await f.pool.query('SELECT * FROM mio_canvases WHERE project_id=$1 ORDER BY id', [
              target.projectId,
            ])
          ).rows;
        const before = await rows();
        const project = 'canvas-projects/' + target.projectId;
        const original = await (await f.rawRequest(project)).json();
        expect((await write({ cookie: 'bob', editor: holder })).status).toBe(404);
        for (const options of [{}, { editor: randomUUID() }, { editor: sha256Utf8(holder) }])
          await occupied(await write(options));
        expect(await rows()).toEqual(before);
        expect(await (await f.rawRequest(project)).json()).toEqual(original);
        expect(
          (
            await f.pool.query('SELECT 1 FROM mio_canvas_requests WHERE request_id=$1', [
              body.requestId,
            ])
          ).rowCount,
        ).toBe(0);
      }
      const options = held ? { editor: holder } : {};
      const response = await write(options);
      expect(response.status).toBe(200);
      const receipt = await response.json();
      const id = operation.scope === 'project' ? target.projectId : target.first;
      if (operation.action === 'rename') {
        expect(receipt).toMatchObject({ id, title: '新标题', revision: 1 });
        const { rows } = await f.pool.query('SELECT edit_token FROM mio_canvases WHERE id=$1', [
          id,
        ]);
        expect(rows).toEqual([{ edit_token: held ? holder : null }]);
      } else if (operation.action === 'archive') {
        expect(receipt).toEqual({ id, archivedAt: expect.any(String) });
        const { rows } = await f.pool.query(
          'SELECT edit_token,edit_until FROM mio_canvases WHERE id=$1',
          [target.first],
        );
        expect(rows).toEqual([{ edit_token: null, edit_until: null }]);
      } else {
        expect(receipt).toEqual({ id, purged: true });
        expect((await f.rawRequest('canvases/' + target.first)).status).toBe(404);
      }
      const replay = await write(options);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(receipt);
    }
  },
);

it('lets different editors rename and save independently but rejects a partial project lease', async () => {
  const f = await canvasFixture();
  const target = await pair(f);
  const a = randomUUID(),
    b = randomUUID();
  await Promise.all([acquire(f, target.first, a), acquire(f, target.other, b)]);
  for (const [id, editor] of [
    [target.first, a],
    [target.other, b],
  ] as const) {
    const path = 'canvases/' + id;
    const rename = { requestId: randomUUID(), baseRevision: 0, title: '独立标题' };
    const saved = await f.rawRequest(path, 'PATCH', rename, { editor });
    expect(saved.status).toBe(200);
    await occupied(await f.rawRequest(path, 'PATCH', rename));
    const edit = await f.rawRequest(
      path,
      'PATCH',
      { requestId: randomUUID(), baseRevision: 1, document: document([node('n', 'text')]) },
      { editor },
    );
    expect((await edit.json()).revision).toBe(2);
  }
  for (const operation of destructive.filter((op) => op.scope === 'project')) {
    const [path, method, body] = command(operation, target);
    await occupied(await f.rawRequest(path, method, body, { editor: a }));
  }
  const unrelated = await f.project();
  expect(
    (
      await f.rawRequest('canvas-projects/' + unrelated.projectId, 'DELETE', {
        requestId: randomUUID(),
      })
    ).status,
  ).toBe(200);
  await f.pool.query(
    "UPDATE mio_canvases SET edit_until=clock_timestamp()-interval '1 second' WHERE id=$1",
    [target.other],
  );
  const path = 'canvases/' + target.first;
  const archive = { requestId: randomUUID() };
  const receipt = await f.rawRequest(path, 'DELETE', archive, { editor: a });
  expect(receipt.status).toBe(200);
  await acquire(f, target.other, b);
  const archived = await receipt.json();
  for (const editor of [a, b]) {
    const replay = await f.rawRequest(path, 'DELETE', archive, { editor });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(archived);
  }
});

it.each(['archive', 'purge'] as const)(
  'allows %s of an idle or self-held canvas while a sibling blocks project management',
  async (action) => {
    const f = await canvasFixture();
    for (const editor of [undefined, randomUUID()]) {
      const target = await pair(f);
      const sibling = randomUUID();
      await acquire(f, target.other, sibling);
      if (editor) await acquire(f, target.first, editor);
      const options = editor ? { editor } : {};
      const [project, verb, request] = command({ scope: 'project', action }, target);
      await occupied(await f.rawRequest(project, verb, request, options));

      const [path, method, body] = command({ scope: 'canvas', action }, target);
      const result = await f.rawRequest(path, method, body, options);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual(
        action === 'archive'
          ? { id: target.first, archivedAt: expect.any(String) }
          : { id: target.first, purged: true },
      );
      const renewal = await f.rawRequest('canvases/' + target.other + '/edit-lease', 'POST', {
        action: 'renew',
        token: sibling,
      });
      expect(await renewal.json()).toEqual({ granted: true });
    }
  },
);

it.each(destructive)(
  'serializes $scope $action and acquire in both orders under real project and canvas row locks',
  async (operation) => {
    const f = await canvasFixture();
    const editor = randomUUID();
    for (const leaseFirst of [true, false]) {
      const target = await pair(f);
      const [path, method, body] = command(operation, target);
      const manage = () => f.rawRequest(path, method, body);
      const leaseId = leaseFirst && operation.scope === 'project' ? target.other : target.first;
      const lease = () =>
        f.rawRequest('canvases/' + leaseId + '/edit-lease', 'POST', {
          action: 'acquire',
          token: editor,
        });
      const { management, acquisition } = await f.transaction(async (gate) => {
        const { rows } = await gate.query(
          'SELECT pg_backend_pid() AS pid FROM mio_canvases WHERE id=$1 FOR UPDATE',
          [leaseFirst ? leaseId : target.other],
        );
        const first = leaseFirst ? lease() : manage();
        const waiting = await f.waitForBlocked(rows[0].pid);
        if (!leaseFirst) {
          // Both rows must already be locked FOR UPDATE when management reaches the higher id.
          for (const [table, id] of [
            ['mio_canvas_projects', target.projectId],
            ['mio_canvases', target.first],
          ] as const)
            await expect(
              f.pool.query('SELECT id FROM ' + table + ' WHERE id=$1 FOR KEY SHARE NOWAIT', [id]),
            ).rejects.toMatchObject({ code: '55P03' });
        }
        const second = leaseFirst ? manage() : lease();
        await f.waitForBlocked(waiting);
        return leaseFirst
          ? { acquisition: first, management: second }
          : { management: first, acquisition: second };
      });
      const [result, editorResult] = await Promise.all([management, acquisition]);
      if (leaseFirst) {
        expect(editorResult.status).toBe(200);
        expect(await editorResult.json()).toEqual({ granted: true });
        await occupied(result);
      } else {
        expect(result.status).toBe(200);
        if (operation.action === 'purge') expect(editorResult.status).toBe(404);
        else {
          expect(editorResult.status).toBe(409);
          expect((await editorResult.json()).error.code).toBe(
            operation.scope === 'project' ? 'PROJECT_ARCHIVED' : 'CANVAS_ARCHIVED',
          );
        }
      }
    }
  },
);

it('replays accepted title edits after archive and purge without allowing a fresh edit', async () => {
  const f = await canvasFixture();
  const target = await pair(f);
  const path = 'canvases/' + target.first;
  const rename = { requestId: randomUUID(), baseRevision: 0, title: '保留回执' };
  const saved = await f.rawRequest(path, 'PATCH', rename);
  expect(saved.status).toBe(200);
  const receipt = await saved.json();
  for (const [url, method, freshStatus] of [
    [path, 'DELETE', 409],
    [path + '/purge', 'POST', 404],
  ] as const) {
    expect((await f.rawRequest(url, method, { requestId: randomUUID() })).status).toBe(200);
    const replay = await f.rawRequest(path, 'PATCH', rename);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(receipt);
    const fresh = await f.rawRequest(path, 'PATCH', {
      ...rename,
      baseRevision: 1,
      requestId: randomUUID(),
    });
    expect(fresh.status).toBe(freshStatus);
  }
});

it('clears every editor on project archive and forbids stale cancellation of already admitted work', async () => {
  const f = await libraryFixture();
  const binding = snapshot('openai-chat', { contextWindow: 4096 });
  const ports = {
    provider: { selectChat: async () => binding, resolveChat: async () => binding },
    runtime: { executeTextPrompt: vi.fn() },
  };
  const api = await serveCanvas(
    f.database.url,
    f.actor,
    f.otherId,
    false,
    f,
    undefined,
    undefined,
    { ports, start: false },
  );
  const target = await pair(api);
  const editor = randomUUID();
  await acquire(api, target.first, editor);
  await acquire(api, target.other, editor);
  const path = 'canvases/' + target.first;
  const patch = await api.rawRequest(
    path,
    'PATCH',
    { requestId: randomUUID(), baseRevision: 0, document: document([node('n', 'text')]) },
    { editor },
  );
  expect(patch.status).toBe(200);
  const start = await api.rawRequest(
    path + '/executions',
    'POST',
    {
      requestId: randomUUID(),
      nodeId: 'n',
      baseRevision: 1,
      expectedOutputVersion: 0,
      operation: 'text.generate',
      parameters: { prompt: '先受理，再归档' },
    },
    { editor },
  );
  expect(start.status).toBe(202);
  const { executionId } = await start.json();
  const archived = await api.rawRequest(
    'canvas-projects/' + target.projectId,
    'DELETE',
    { requestId: randomUUID() },
    { editor },
  );
  expect(archived.status).toBe(200);
  const { rows } = await f.pool.query(
    'SELECT edit_token,edit_until FROM mio_canvases WHERE project_id=$1',
    [target.projectId],
  );
  expect(rows).toEqual([
    { edit_token: null, edit_until: null },
    { edit_token: null, edit_until: null },
  ]);
  const cancel = await api.rawRequest(
    path + '/executions/' + executionId + '/cancel',
    'POST',
    { requestId: randomUUID() },
    { editor },
  );
  expect(cancel.status).toBe(409);
  expect((await cancel.json()).error.code).toBe('CANVAS_EDIT_LOST');
  expect(
    (
      await f.pool.query('SELECT status,cancel_requested FROM mio_canvas_executions WHERE id=$1', [
        executionId,
      ])
    ).rows,
  ).toEqual([{ status: 'queued', cancel_requested: false }]);
  expect(ports.runtime.executeTextPrompt).not.toHaveBeenCalled();
});
