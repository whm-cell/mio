import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { uploadSamples } from '../asset-library/uploads-fixture.ts';
import { clipMediaFixture } from './clip-media-fixture.ts';
import { document, node } from './fixture.ts';

async function json(response: Response, status: number) {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json();
}

it('processes saved audio without an editor, reuses its waveform and rechecks the canvas and asset on replay', async () => {
  const { f, worker } = await clipMediaFixture();
  const owner = f.owner.cookie;
  const { projectId, firstCanvasId } = await json(
    await f.api('/api/v1/canvas-projects', { requestId: randomUUID(), name: '剪辑' }, owner),
    201,
  );
  const canvas = '/api/v1/canvases/' + firstCanvasId;
  const wave = (body: object, cookie = owner) => f.api(canvas + '/media-waveforms', body, cookie);
  const audio = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '0.5', '-f', 'wav', '-'],
    { timeout: 10_000 },
  );
  const assetId = await f.uploadOriginal('short.wav', 'audio/wav', audio);
  const png = (await uploadSamples())[2]!;
  const image = await f.uploadOriginal(png.filename, png.contentType, png.bytes);
  const input = { requestId: randomUUID(), assetId };
  for (const body of [{ ...input, peaks: [] }, { ...input, assetId: 'bad' }, { assetId }])
    expect(await json(await wave(body), 400)).toMatchObject({ error: { code: 'BODY_INVALID' } });
  expect(await json(await wave(input), 404)).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
  const token = randomUUID();
  await json(await f.api(canvas + '/edit-lease', { action: 'acquire', token }, owner), 200);
  const patch = (baseRevision: number, records: ReturnType<typeof node>[]) =>
    f.api(
      canvas,
      { requestId: randomUUID(), baseRevision, document: document(records) },
      owner,
      'PATCH',
      { 'X-Canvas-Editor': token },
    );
  const still = node('still', 'image', { assetId: image });
  await json(await patch(0, [node('sound', 'audio', { assetId }), still]), 200);
  expect(await json(await wave({ requestId: randomUUID(), assetId: image }), 400)).toMatchObject({
    error: { code: 'MEDIA_INPUT_INVALID' },
  });
  const waveforms = () => f.mediaCommands.filter((job) => job.operation === 'audio.waveform');
  expect(waveforms()).toHaveLength(0);
  const pending = await json(await wave(input), 202);
  expect(pending).toEqual({
    jobId: expect.any(String),
    assetId,
    state: expect.any(String),
    errorCode: null,
    peaks: null,
    durationSeconds: null,
  });
  expect(await json(await wave(input), 202)).toMatchObject({ jobId: pending.jobId });
  expect(await json(await wave({ ...input, assetId: image }), 409)).toMatchObject({
    error: { code: 'REQUEST_CONFLICT' },
  });
  await expect.poll(waveforms, { timeout: 5_000 }).toHaveLength(1);
  const command = waveforms()[0]!;
  expect(command).toMatchObject({ jobId: pending.jobId, inputs: [{ assetId }] });
  await worker.handle(command, () => {});
  const ready = await json(await wave(input), 200);
  expect(ready).toEqual({
    ...pending,
    state: 'succeeded',
    peaks: Array(1024).fill(0),
    durationSeconds: 0.5,
  });
  const refresh = { requestId: randomUUID(), assetId };
  expect(await json(await wave(refresh), 200)).toEqual(ready);
  expect(await json(await wave(input, f.other.cookie), 404)).toMatchObject({
    error: { code: 'CANVAS_NOT_FOUND' },
  });
  expect(
    await json(await f.api('/api/v1/compute/media/' + ready.jobId, undefined, owner), 404),
  ).toMatchObject({ error: { code: 'JOB_NOT_FOUND' } });
  await json(await patch(1, [still]), 200);
  for (const request of [input, refresh])
    expect(await json(await wave(request), 404)).toMatchObject({
      error: { code: 'ASSET_NOT_FOUND' },
    });
  await json(
    await f.api(
      '/api/v1/canvas-projects/' + projectId,
      { requestId: randomUUID() },
      owner,
      'DELETE',
      { 'X-Canvas-Editor': token },
    ),
    200,
  );
  expect(await json(await wave(input), 409)).toMatchObject({ error: { code: 'PROJECT_ARCHIVED' } });
  expect(waveforms()).toHaveLength(1);
  expect(
    (
      await f.pool.query(
        "SELECT id,business_context FROM mio_media_jobs WHERE operation='audio.waveform'",
      )
    ).rows,
  ).toEqual([
    {
      id: ready.jobId,
      business_context: {
        context: { projectId, contextType: 'canvas', contextId: firstCanvasId },
        output: null,
      },
    },
  ]);
  expect(
    (await f.pool.query('SELECT id FROM mio_asset_history WHERE project_id=$1', [projectId])).rows,
  ).toEqual([]);
}, 45_000);
