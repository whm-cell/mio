import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { HttpError } from '@mio/foundation/errors';
import * as share from '../../src/canvas/share-view.ts';
import { libraryFixture } from '../asset-library/fixture.ts';
import { canvasFixture, document, node, serveCanvas } from './fixture.ts';

it('never returns a private diagnostic on either public share route even with an owner cookie', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const { token } = await (
    await f.request('canvases/' + firstCanvasId + '/share', 'PUT', {
      requestId: randomUUID(),
      enabled: true,
    })
  ).json();
  const error = new HttpError(409, 'SHARE_CONFLICT', 'private diagnostic', {
    publicMessage: '仅本人可见',
  });
  const snapshot = vi.spyOn(share, 'readShareSnapshot').mockRejectedValue(error);
  const asset = vi.spyOn(share, 'signShareAsset').mockRejectedValue(error);
  try {
    for (const suffix of ['', '/assets/' + randomUUID()]) {
      for (const cookie of ['', 'alice']) {
        const response = await f.request(
          'canvas-shares/' + token + suffix,
          'GET',
          undefined,
          cookie,
        );
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({
          error: {
            code: 'SHARE_CONFLICT',
            message: 'SHARE_CONFLICT',
            requestId: expect.any(String),
          },
        });
      }
    }
  } finally {
    snapshot.mockRestore();
    asset.mockRestore();
  }
});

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
        media: {
          create: provider,
          get: provider,
          recover: provider,
          createForBusiness: provider,
          getForBusiness: provider,
          recoverForBusiness: provider,
          findForBusiness: provider,
          findSucceededWaveform: provider,
        },
      },
    },
  );
  await api.stopExecutions();
  const { projectId, firstCanvasId } = await api.project();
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
  const waveform = await bob(recipient + '/media-waveforms', 'POST', {
    requestId: randomUUID(),
    assetId: videoId,
  });
  expect(waveform.status).toBe(404);
  expect(await waveform.json()).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
  const draft = await (await bob(recipient)).json();
  expect(draft.document.records[0]).toMatchObject({ id: 'item-1', props: { assetId: directId } });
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
            node('image-saved', 'image', { attached: { assetId: directId } }),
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
    await execute('image-target', image),
    await execute('image-saved', { ...image, operation: 'image.edit' }),
    await execute('item-1', { ...image, parameters: { prompt, imageAssetIds: [directId] } }),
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

  expect(
    (
      await api.request('canvas-projects/' + projectId + '/purge', 'POST', {
        requestId: randomUUID(),
      })
    ).status,
  ).toBe(200);
  const signed = await bob('assets/resolve', 'POST', { canvasId, assetIds: [directId] });
  expect((await signed.json()).assets[0]).toMatchObject({ available: true, assetId: directId });
  const readOnly = await execute('image-saved', { ...image, operation: 'image.edit' });
  expect(readOnly.status).toBe(409);
  expect(await readOnly.json()).toMatchObject({
    error: { code: 'CANVAS_GRANTED_MEDIA_READ_ONLY' },
  });

  const admitted = async (nodeId: string, input: object) => {
    const response = await execute(nodeId, input);
    expect(response.status, await response.clone().text()).toBe(202);
    const { executionId } = await response.json();
    const { rows } = await f.pool.query(
      'SELECT prepared FROM mio_canvas_executions WHERE owner_id=$1 AND id=$2',
      [f.otherId, executionId],
    );
    return rows[0].prepared;
  };
  for (const nodeId of ['item-1', 'owned', 'image-saved']) {
    const prepared = await admitted(nodeId, image);
    expect(prepared.operation).toBe('image.generate');
    expect(prepared.inputAssetIds).toEqual([]);
    expect(prepared.selectedSlots).toEqual([]);
    expect(prepared.parameters).toEqual({ operation: 'generate' });
  }
  const explicit = await admitted('owned', {
    ...image,
    parameters: { prompt, imageAssetId: ownedId },
  });
  expect(explicit.inputAssetIds).toEqual([ownedId]);
  expect(explicit.parameters).toEqual({ operation: 'generate', imageAssetIds: [ownedId] });
  expect(provider).not.toHaveBeenCalled();
});
