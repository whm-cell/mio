import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { libraryFixture } from './fixture.ts';

const script = 'scripts/service/backfill-history-metadata.ts';
const query = { mediaType: null, cursor: null, limit: 20 };

function apply(databaseURL: string) {
  return spawnSync(process.execPath, [script, '--apply'], {
    env: { MIO_ASSETS_DATABASE_URL: databaseURL },
    encoding: 'utf8',
    timeout: 10000,
  });
}

it('previews the complete, fenced transaction without database configuration', () => {
  const result = spawnSync(process.execPath, [script], { env: {}, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toMatch(/^BEGIN;\s+SET LOCAL lock_timeout = '5s';/);
  expect(result.stdout.match(/UPDATE mio_asset_history h/g)).toHaveLength(4);
  expect(
    result.stdout.match(
      /NOT EXISTS \(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id = h.owner_id\)/g,
    ),
  ).toHaveLength(4);
  expect(result.stdout.trim()).toMatch(/COMMIT;$/);
});

it('fills safe generation parameters once, respecting snapshots, ownership and closed accounts', async () => {
  const f = await libraryFixture();
  await f.pool.query(generationSchemaSQL);
  await f.canvas();
  async function job(kind: 'image' | 'video', command: object, owner = f.ownerId) {
    const id = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_${kind}_jobs(id,owner_id,request_id,input_hash,command,admitted,state)
       VALUES($1,$2,gen_random_uuid(),'old',$3,'{"modelRef":"admitted"}','completed')`,
      [id, owner, command],
    );
    return id;
  }
  const input = {
    n: 2,
    aspect_ratio: '3:2',
    size: '2K',
    prompt: '<data_block>private</data_block>',
    images: [{ assetId: randomUUID() }],
  };
  const image = await job('image', { input });
  const first = await f.history({ businessTaskId: image });
  const second = await f.history({
    businessTaskId: image,
    outputIndex: 1,
    sourceSnapshot: { modelRef: 'frozen' },
  });
  const minimal = await f.history({ businessTaskId: await job('image', { input: {} }) });
  const sceneKey = 'image.smart_upscale';
  const scene = await f.history({
    businessTaskId: await job('image', {
      input,
      sceneRouting: { sceneKey, requestedAspectRatio: '9:16' },
    }),
  });
  const oldScene = await f.history({
    businessTaskId: await job('image', { input, sceneRouting: { sceneKey } }),
    sourceSnapshot: { sceneKey: 'frozen-scene' },
  });
  const scalars = {
    mode: 'full',
    ratio: '16:9',
    resolution: '1080p',
    durationSeconds: 5,
    generateAudio: false,
    cameraFixed: true,
    seed: 0,
    watermark: false,
  };
  const video = await job('video', {
    providerPrompt: 'private',
    request: {
      parameters: {
        ...scalars,
        prompt: 'private',
        references: input.images,
        subjects: input.images,
        firstFrame: input.images[0],
        lastFrame: input.images[0],
        multiframeSegments: [{ keyImage: input.images[0], prompt: 'private' }],
        shots: [{ prompt: 'private' }],
        extra: 'unknown',
        audioType: null,
        audioSetting: { assetId: randomUUID() },
      },
    },
  });
  const movie = await f.history({
    businessTaskId: video,
    producerKind: 'video',
    mediaType: 'video',
    assetId: await f.asset(f.ownerId, 'video/mp4'),
    context: { contextType: 'drama_shot', contextId: randomUUID(), projectId: randomUUID() },
  });
  const saved = await f.history({
    businessTaskId: video,
    producerKind: 'video',
    outputIndex: 1,
    sourceSnapshot: { parameters: { resolution: '720p' } },
  });
  const workbench = await f.history({
    businessTaskId: await job('image', { input }),
    context: { contextType: 'workbench' },
  });
  const foreign = await f.history({ businessTaskId: image, ownerId: randomUUID() });
  const closed = await f.history({
    businessTaskId: await job('image', { input }, f.otherId),
    ownerId: f.otherId,
  });
  await f.pool.query('INSERT INTO mio_closed_accounts VALUES ($1,now())', [f.otherId]);

  const result = apply(f.database.url);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe('image: 5\nvideo: 1\naudio: 0\ncompute.media: 0');
  const { items } = await f.service.history(f.actor, query);
  const snapshots = new Map(
    items.map(({ historyId, sourceSnapshot }) => [historyId, sourceSnapshot]),
  );
  const parameters = { n: 2, aspect_ratio: '3:2', size: '2K' };
  expect(snapshots.get(first.historyId)).toEqual({
    name: '角色甲',
    modelRef: 'admitted',
    parameters,
  });
  expect(snapshots.get(second.historyId)).toEqual({ modelRef: 'frozen', parameters });
  expect(snapshots.get(minimal.historyId)).toEqual({
    name: '角色甲',
    modelRef: 'admitted',
    parameters: { n: 1 },
  });
  expect(snapshots.get(scene.historyId)).toEqual({
    name: '角色甲',
    sceneKey,
    parameters: { size: '2K', aspect_ratio: '9:16' },
  });
  expect(snapshots.get(oldScene.historyId)).toEqual({
    sceneKey: 'frozen-scene',
    parameters: { size: '2K' },
  });
  expect(snapshots.get(movie.historyId)).toEqual({ name: '角色甲', parameters: scalars });
  expect(snapshots.get(saved.historyId)).toEqual(saved.input.sourceSnapshot);
  expect(snapshots.get(workbench.historyId)).toEqual(workbench.input.sourceSnapshot);
  expect(
    (
      await f.pool.query('SELECT source_snapshot FROM mio_asset_history WHERE id=ANY($1::uuid[])', [
        [foreign.historyId, closed.historyId],
      ])
    ).rows,
  ).toEqual([
    { source_snapshot: foreign.input.sourceSnapshot },
    { source_snapshot: closed.input.sourceSnapshot },
  ]);
  const replay = apply(f.database.url);
  expect(replay.status, replay.stderr).toBe(0);
  expect(replay.stdout.trim()).toBe('image: 0\nvideo: 0\naudio: 0\ncompute.media: 0');
});

it('rebuilds canvas audio and edit history from frozen requests, atomically and idempotently', async () => {
  const f = await libraryFixture();
  await f.pool.query(generationSchemaSQL);
  const canvas = await f.canvas();
  const projectId = (
    await f.pool.query<{ project_id: string }>('SELECT project_id FROM mio_canvases WHERE id=$1', [
      canvas.id,
    ])
  ).rows[0]!.project_id;
  const context = { contextId: canvas.id, contextType: 'canvas', projectId };
  const usedInputs = [{ nodeId: 'input', resultId: randomUUID(), outputVersion: 2 }];
  const common = {
    canvasTitle: 'canvas',
    projectId,
    context: canvas,
    nodeId: 'source',
    usedInputs,
  };
  const audio = { kind: 'tts', modelRef: 'speech', voiceRef: randomUUID() };
  const destination = { nodeId: 'target' };
  const options = { speed: 1.2, pitch: 0 };
  const admitted = { ...audio, parameters: { ...options, volume: 1, format: 'wav' } };
  const trim = { startSeconds: 0, endSeconds: 4.25 };
  const cases = [
    {
      operation: 'audio.generate',
      mediaType: 'audio',
      contentType: 'audio/mpeg',
      snapshot: audio,
      request: {
        modelRef: 'requested',
        voiceRef: audio.voiceRef,
        text: 'private',
        parameters: options,
      },
      expected: { ...audio, parameters: options },
    },
    {
      operation: 'audio.generate',
      mediaType: 'audio',
      contentType: 'audio/mpeg',
      snapshot: admitted,
      request: {
        modelRef: audio.modelRef,
        voiceRef: audio.voiceRef,
        text: 'private',
        parameters: options,
      },
      expected: admitted,
    },
    {
      operation: 'audio.generate',
      mediaType: 'audio',
      contentType: 'audio/mpeg',
      snapshot: audio,
      request: { modelRef: audio.modelRef, voiceRef: audio.voiceRef, text: 'private' },
      expected: audio,
    },
    {
      operation: 'video.extract_frame',
      mediaType: 'image',
      contentType: 'image/jpeg',
      snapshot: { name: '抽帧', operation: 'frames.extract' },
      request: { operation: 'frames.extract', parameters: { mode: 'timestamps', timestamps: [0] } },
      expected: { name: '抽帧', targetNodeId: 'target', parameters: { timestampSeconds: 0 } },
    },
    {
      operation: 'video.trim',
      mediaType: 'video',
      contentType: 'video/mp4',
      snapshot: { name: '裁剪', operation: 'video.trim' },
      request: { operation: 'video.trim', parameters: trim },
      expected: { name: '裁剪', targetNodeId: 'target', parameters: trim },
    },
  ] as const;
  const expected = [];
  for (const { operation, mediaType, contentType, snapshot, request, expected: fields } of cases) {
    const id = randomUUID();
    const prepared = {
      operation,
      request,
      ...(mediaType === 'audio' ? {} : { destination, inputAssetIds: [randomUUID()] }),
    };
    await f.pool.query(
      `INSERT INTO mio_canvas_executions(id,owner_id,canvas_id,node_id,node_generation,
        expected_output_version,prepared,used_inputs,status,downstream_id)
       VALUES(gen_random_uuid(),$1,$2,'source',1,0,$3,$4,'succeeded',$5)`,
      [f.ownerId, canvas.id, prepared, JSON.stringify(usedInputs), id],
    );
    const { historyId } = await f.history({
      businessTaskId: id,
      producerKind: mediaType === 'audio' ? 'audio' : 'compute.media',
      mediaType,
      assetId: await f.asset(f.ownerId, contentType),
      sourceSnapshot: snapshot,
    });
    expected.unshift({ historyId, sourceSnapshot: { ...common, ...fields, operation } });
  }
  await f.history({ producerKind: 'audio', mediaType: 'audio', sourceSnapshot: audio });
  const readCanvas = async () =>
    (await f.service.contextHistory(f.actor, query, context)).items.map(
      ({ historyId, sourceSnapshot }) => ({ historyId, sourceSnapshot }),
    );

  await f.pool.query(`ALTER TABLE mio_asset_history ADD CONSTRAINT reject_edit
    CHECK(producer_kind <> 'compute.media' OR context_type IS NULL)`);
  const failed = apply(f.database.url);
  expect(failed.status).toBe(1);
  expect(failed.stderr).toContain('reject_edit');
  expect(failed.stdout).toBe('');
  expect(await readCanvas()).toEqual([]);
  await f.pool.query('ALTER TABLE mio_asset_history DROP CONSTRAINT reject_edit');

  const result = apply(f.database.url);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe('image: 0\nvideo: 0\naudio: 3\ncompute.media: 2');
  expect(await readCanvas()).toEqual(expected);
  const replay = apply(f.database.url);
  expect(replay.status, replay.stderr).toBe(0);
  expect(replay.stdout.trim()).toBe('image: 0\nvideo: 0\naudio: 0\ncompute.media: 0');
  expect(await readCanvas()).toEqual(expected);
});
