import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { libraryFixture } from '../asset-library/fixture.ts';
import { document, node, serveCanvas } from './fixture.ts';

it('rejects granted media consumption before admission and keeps recipient-owned inputs usable', async () => {
  const f = await libraryFixture();
  const provider = vi.fn(async () => {
    throw new Error('fixture execution port must not be called');
  });
  const api = await serveCanvas(
    f.database.url,
    f.actor,
    f.otherId,
    false,
    f,
    {
      createImage: provider,
      createBusinessImage: provider,
      getImage: provider,
      recoverImage: provider,
    },
    undefined,
    undefined,
    {
      start: false,
      ports: {
        video: {
          create: provider,
          createForBusiness: provider,
          get: provider,
          recover: provider,
          preflightForBusiness: provider,
          reserveForBusiness: provider,
        },
        media: { create: provider, get: provider, recover: provider },
      },
    },
  );
  await api.stopExecutions();
  const { firstCanvasId } = await api.project();
  const root = 'canvases/' + firstCanvasId;
  const directId = await f.asset();
  const linkedId = await f.asset();
  const videoId = await f.asset(f.ownerId, 'video/mp4');
  const ownedId = await f.asset(f.otherId);
  expect(
    (
      await api.request(root, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: document([
          node('direct', 'image', { assetId: directId }),
          node('linked', 'image'),
          node('video', 'video'),
        ]),
      })
    ).status,
  ).toBe(200);
  for (const [source, assetId] of [
    ['linked', linkedId],
    ['video', videoId],
  ]) {
    expect(
      (
        await api.request(root + '/nodes/' + source + '/results', 'POST', {
          requestId: randomUUID(),
          expectedOutputVersion: 0,
          assetId,
        })
      ).status,
    ).toBe(201);
  }
  const { token } = await (
    await api.request(root + '/share', 'PUT', {
      requestId: randomUUID(),
      enabled: true,
    })
  ).json();
  const bob = (route: string, method = 'GET', value?: unknown) =>
    api.request(route, method, value, 'bob');
  const accepted = await bob('canvas-shares/' + token + '/imports', 'POST', {
    requestId: randomUUID(),
  });
  expect(accepted.status).toBe(202);
  const { operationId } = await accepted.json();
  const operation = async () => (await bob('canvas-operations/' + operationId)).json();
  await expect.poll(async () => (await operation()).status, { timeout: 6000 }).toBe('succeeded');
  const { canvasId } = (await operation()).result;
  const recipient = 'canvases/' + canvasId;
  const draft = await (await bob(recipient)).json();
  const binds = [
    {
      id: 'image-link',
      fromId: 'item-2',
      toId: 'image-target',
      role: 'reference',
      order: 0,
      enabled: true,
    },
    {
      id: 'video-link',
      fromId: 'item-2',
      toId: 'video-linked',
      role: 'reference',
      order: 0,
      enabled: true,
    },
  ];
  expect(
    (
      await bob(recipient, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: {
          ...draft.document,
          records: [
            ...draft.document.records,
            node('image-target', 'image'),
            node('video-linked', 'video'),
            node('video-saved', 'video', { attached: { assetId: directId } }),
            node('video-explicit', 'video'),
            node('owned', 'image', { assetId: ownedId }),
          ],
          businessBindings: binds,
        },
      })
    ).status,
  ).toBe(200);
  const modelRef = 'onelink:model:00000000-0000-4000-8000-000000000013';
  const prompt = '用户输入文本';
  const video = {
    operation: 'video.generate',
    modelRef,
    expectedCapabilitiesVersion: 'fixture-capabilities',
  };
  const image = { operation: 'image.generate', modelRef, parameters: { prompt } };
  const execute = (nodeId: string, input: object, outputVersion = 0) =>
    bob(recipient + '/executions', 'POST', {
      requestId: randomUUID(),
      nodeId,
      baseRevision: 1,
      expectedOutputVersion: outputVersion,
      ...input,
    });

  for (const response of [
    await execute('item-1', image),
    await execute('image-target', image),
    await execute('owned', {
      ...image,
      operation: 'image.edit',
      parameters: { prompt, imageAssetId: linkedId },
    }),
    await execute('video-linked', { ...video, parameters: { mode: 'full', prompt } }),
    await execute('video-saved', { ...video, parameters: { mode: 'full', prompt } }),
    await execute('video-explicit', {
      ...video,
      parameters: { mode: 'full', prompt, references: [{ assetId: linkedId, mediaType: 'image' }] },
    }),
    await execute('image-target', {
      operation: 'image.transform',
      parameters: { sourceAssetId: linkedId, assetId: ownedId },
    }),
    await execute(
      'item-3',
      {
        operation: 'video.trim',
        parameters: { targetNodeId: 'trimmed', startSeconds: 0, endSeconds: 1 },
      },
      1,
    ),
    await execute(
      'item-3',
      {
        operation: 'video.extract_frame',
        parameters: { targetNodeId: 'frame', timestampSeconds: 0 },
      },
      1,
    ),
  ]) {
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'CANVAS_GRANTED_MEDIA_READ_ONLY' },
    });
  }
  expect(provider).not.toHaveBeenCalled();
  expect(
    (await f.pool.query('SELECT id FROM mio_canvas_executions WHERE owner_id=$1', [f.otherId]))
      .rowCount,
  ).toBe(0);
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='canvas_execution'",
        [f.otherId],
      )
    ).rowCount,
  ).toBe(0);

  const submitted = await execute('owned', image);
  expect(submitted.status).toBe(202);
  expect(
    (
      await f.pool.query('SELECT prepared FROM mio_canvas_executions WHERE owner_id=$1', [
        f.otherId,
      ])
    ).rows,
  ).toMatchObject([
    { prepared: { inputAssetIds: [ownedId], parameters: { imageAssetIds: [ownedId] } } },
  ]);
});
