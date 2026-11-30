import { sha256Utf8 } from '@mio/foundation/hash';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof fs>()),
  open: vi.fn((await original<typeof fs>()).open),
  mkdir: vi.fn((await original<typeof fs>()).mkdir),
}));
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { createGenerationHandler } from '../../src/generations/http.ts';
import type { GenerationTransports } from '../../src/generations/runner.ts';
import { generationFixture } from './fixture.ts';
import { GenerationFiles } from '../../src/generations/files.ts';
import { listHistory } from '../../src/asset-library/history.ts';

it('holds image and mask positions through uncertainty and releases only confirmed outcomes', async () => {
  const f = await generationFixture();
  try {
    const source = await f.addImageSource();
    const options = {
      operation: 'edit' as const,
      imageAssetId: source.assetId,
      maskAssetId: source.assetId,
    };
    const requestId = randomUUID();
    const unknown = await f.admit(requestId, 'uncertain', options);
    expect((await f.admit(requestId, 'uncertain', options)).jobId).toBe(unknown.jobId);
    const refs = async (jobId: string) =>
      (
        await f.pool.query(
          "SELECT position_key FROM mio_library_references WHERE consumer_kind='image-generation-task' AND resource_id=$1 ORDER BY position_key",
          [jobId],
        )
      ).rows;
    expect(await refs(unknown.jobId)).toEqual([
      { position_key: 'image:0' },
      { position_key: 'mask' },
    ]);
    const first = (await f.store.claim())!;
    await f.store.terminal(first, 'unknown', 'IMAGE_SUBMISSION_UNKNOWN');
    expect(await refs(unknown.jobId)).toHaveLength(2);
    const rejected = await f.admit(randomUUID(), 'rejected', options);
    const second = (await f.store.claim())!;
    await f.store.terminal(second, 'rejected', 'IMAGE_INPUT_INVALID');
    expect(await refs(rejected.jobId)).toHaveLength(0);
    expect(await refs(unknown.jobId)).toHaveLength(2);
    const queryUnknown = await f.admit(randomUUID(), 'query uncertain', options);
    await f.pool.query("UPDATE mio_image_jobs SET upstream_task_id='remote-task' WHERE id=$1", [
      queryUnknown.jobId,
    ]);
    const queried = (await f.store.claim())!;
    await f.store.terminal(queried, 'failed', 'IMAGE_QUERY_UNKNOWN');
    expect(await refs(queryUnknown.jobId)).toHaveLength(2);
    const completed = await f.admit(randomUUID(), 'completed', options);
    const service = await f.start();
    await vi.waitFor(
      async () =>
        expect((await service.getImage(f.actor, completed.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    expect(await refs(completed.jobId)).toHaveLength(0);
    expect(await refs(unknown.jobId)).toHaveLength(2);
  } finally {
    await f.close();
  }
});

it.each(['before-delete', 'after-first-delete'] as const)(
  'cleans confirmed completed files after restart when cleanup failed %s',
  async (failure) => {
    const f = await generationFixture();
    const clean = vi
      .spyOn(GenerationFiles.prototype, 'clean')
      .mockImplementation(async (checkpoint) => {
        if (failure === 'after-first-delete')
          await fs
            .unlink(join(f.directory, checkpoint.images[0]!.file))
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error;
            });
        throw new Error('cleanup unavailable');
      });
    try {
      await f.start();
      const job = await f.service.createImage(f.actor, randomUUID(), f.modelRef, {
        prompt: 'cleanup recovery',
        n: 2,
      });
      await vi.waitFor(
        async () => expect((await f.service.getImage(f.actor, job.jobId)).status).toBe('completed'),
        { timeout: 6000 },
      );
      const before = await f.service.getImage(f.actor, job.jobId);
      expect(
        (await readdir(join(f.directory, job.jobId))).some((file) => file.endsWith('.png')),
      ).toBe(true);
      await f.stop();
      expect(clean).toHaveBeenCalled();
      expect(
        (await readdir(join(f.directory, job.jobId))).filter((file) => file.endsWith('.png')),
      ).toHaveLength(failure === 'before-delete' ? 2 : 1);
      clean.mockRestore();
      await f.start();
      await vi.waitFor(
        async () =>
          expect(
            (await readdir(join(f.directory, job.jobId))).filter((file) => file.endsWith('.png')),
          ).toEqual([]),
        { timeout: 6000 },
      );
      expect(await f.service.getImage(f.actor, job.jobId)).toEqual(before);
      expect(f.transport).toHaveBeenCalledOnce();
      expect(f.asyncTransport.submit).not.toHaveBeenCalled();
      expect(
        (
          await f.pool.query(
            "SELECT checkpoint->'cleaned' AS cleaned FROM mio_image_executions WHERE job_id=$1",
            [job.jobId],
          )
        ).rows[0]?.cleaned,
      ).toBe(true);
    } finally {
      clean.mockRestore();
      await f.close();
    }
  },
);

it.each([
  ['image-kling-v3', undefined, 'failed'],
  ['image-kling-v3', 'other-task', 'failed'],
  ['image-vidu-q2', 'other-task', 'failed'],
  ['image-kling-v3', 'original-task', 'completed'],
  ['image-vidu-q2', 'original-task', 'completed'],
  ['image-vidu-q2', undefined, 'completed'],
] as const)(
  'checks %s query identity %s through the generation service',
  async (model, responseId, expectedStatus) => {
    const f = await generationFixture(model);
    const transport = vi.fn<typeof fetch>().mockImplementation(async (_url, options) =>
      options?.method === 'POST'
        ? Response.json(
            model === 'image-kling-v3'
              ? { code: 0, data: { task_id: 'original-task' } }
              : { task_id: 'original-task' },
          )
        : Response.json(
            model === 'image-kling-v3'
              ? {
                  code: 0,
                  data: {
                    task_id: responseId,
                    task_status: 'succeed',
                    task_result: { images: [{ url: 'https://cdn.kling.example/result.png' }] },
                  },
                }
              : {
                  id: responseId,
                  state: 'success',
                  creations: [{ url: 'https://image01.vidu.zone/result.png' }],
                },
          ),
    );
    const downloadSpy = vi.fn();
    const download: NonNullable<GenerationTransports['download']> = async (
      url,
      _signal,
      consume,
    ) => {
      downloadSpy(url);
      return consume(new Response(f.bytes));
    };
    try {
      const service = await f.start({ transport, download });
      const job = await service.createImage(f.actor, randomUUID(), f.asyncModelRef, {
        prompt: 'identity',
        async: true,
      });
      await vi.waitFor(
        async () =>
          expect((await service.getImage(f.actor, job.jobId)).status).toBe(expectedStatus),
        { timeout: 6000 },
      );
      const result = await service.getImage(f.actor, job.jobId);
      if (expectedStatus === 'failed') {
        expect(result).toMatchObject({
          errorCode: 'IMAGE_QUERY_UNKNOWN',
          assetIds: [],
          outputs: [],
        });
        expect(downloadSpy).not.toHaveBeenCalled();
        expect(f.objects.putImage).not.toHaveBeenCalled();
        expect(
          (await f.pool.query('SELECT id FROM mio_assets WHERE owner_id=$1', [f.actor.userId]))
            .rowCount,
        ).toBe(0);
      } else {
        expect(result.assetIds).toHaveLength(1);
        expect(result.outputs).toHaveLength(1);
        expect(downloadSpy).toHaveBeenCalledOnce();
        expect(f.objects.putImage).toHaveBeenCalledOnce();
      }
      expect(transport.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(
        1,
      );
    } finally {
      await f.close();
    }
  },
  15000,
);

it('keeps image HTTP ownership, idempotency, output order and derived-image editing without B or MQ', async () => {
  const f = await generationFixture();
  const service = await f.start();
  const handler = createGenerationHandler(
    service,
    async (headers) =>
      headers.get('cookie') === 'owner'
        ? f.actor
        : headers.get('cookie') === 'other'
          ? { userId: 'other', sessionId: 'other' }
          : null,
    ['https://app.fixture'],
  );
  const server = createServer((request, response) => void handler(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  const base = 'http://127.0.0.1:' + address.port + '/api/v1/compute/images';
  const requestId = randomUUID();
  const submit = (prompt: string) =>
    fetch(base, {
      method: 'POST',
      headers: {
        origin: 'https://app.fixture',
        cookie: 'owner',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ requestId, modelRef: f.modelRef, parameters: { prompt, n: 2 } }),
    });
  try {
    const accepted = await submit('two original images');
    expect(accepted.status).toBe(202);
    const job = await accepted.json();
    await vi.waitFor(
      async () => expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    const complete = await service.getImage(f.actor, job.jobId);
    expect(complete.outputs.map((output) => output.index)).toEqual([0, 1]);
    expect(complete.assetIds).toHaveLength(2);
    expect((await (await submit('two original images')).json()).jobId).toBe(job.jobId);
    expect((await submit('changed prompt')).status).toBe(409);
    expect((await fetch(base + '/' + job.jobId)).status).toBe(401);
    expect((await fetch(base + '/' + job.jobId, { headers: { cookie: 'other' } })).status).toBe(
      404,
    );
    expect([...f.stored.values()].every((object) => object.bytes.equals(f.bytes))).toBe(true);
    const edited = await service.createImage(f.actor, randomUUID(), f.modelRef, {
      prompt: 'edit prior result',
      operation: 'edit',
      imageAssetId: complete.assetIds[0]!,
    });
    await vi.waitFor(
      async () => expect((await service.getImage(f.actor, edited.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    expect(f.transport).toHaveBeenCalledTimes(2);
    const form = f.transport.mock.calls[1]![1]!.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(f.bytes);
    const history = await listHistory(
      f.pool,
      'history-test-secret',
      f.actor.userId,
      { mediaType: 'image', limit: 30 },
      f.objects,
    );
    expect(history.items).toHaveLength(3);
    expect(history.items.map((item) => item.source)).toEqual([
      { sourceName: '图片编辑' },
      { sourceName: '图片生成' },
      { sourceName: '图片生成' },
    ]);
    expect(new Set(history.items.map((item) => item.assetId))).toEqual(
      new Set([...complete.assetIds, ...(await service.getImage(f.actor, edited.jobId)).assetIds]),
    );
    expect(history.items.every((item) => item.original.downloadUrl !== null)).toBe(true);
    expect(
      (await readdir(join(f.directory, job.jobId))).filter((name) => name.endsWith('.png')),
    ).toEqual([]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await f.close();
  }
}, 15000);

it('keeps legacy OpenAI jobs for generate and edit while rejecting generate with references', async () => {
  const f = await generationFixture();
  const submitting = vi.spyOn(f.store, 'submitting');
  try {
    const secondBytes = await sharp(f.bytes).negate().png().toBuffer();
    const sources = await Promise.all([f.addImageSource(), f.addImageSource(secondBytes)]);
    const imageAssetIds = sources.map((source) => source.assetId);
    await f.pool.query(
      `UPDATE mio_provider_model_routes SET param_spec=param_spec ||
       '{"allowGenerateReferences":true,"allowedAspectRatios":["16:9"]}'::jsonb
       WHERE raw_model_id='gpt-image-2' AND operation='image.generate'`,
    );
    const generate = await f.admit(randomUUID(), 'plain legacy generate', {
      operation: 'generate',
      n: 1,
      aspect_ratio: '16:9',
    });
    const edit = await f.admit(randomUUID(), 'ordered legacy edit', {
      operation: 'edit',
      imageAssetIds,
    });
    const blocked = await f.admit(randomUUID(), 'legacy generate with references');
    await f.pool.query(
      `UPDATE mio_image_jobs SET
       command=jsonb_set(command,'{route,paramSpec,allowGenerateReferences}','true'),
       route_snapshot=jsonb_set(route_snapshot,'{paramSpec,allowGenerateReferences}','true')
       WHERE id=ANY($1::uuid[])`,
      [[generate.jobId, edit.jobId, blocked.jobId]],
    );
    await f.pool.query(
      "UPDATE mio_image_jobs SET command=jsonb_set(command,'{input,images}',$2) WHERE id=$1",
      [blocked.jobId, JSON.stringify(sources)],
    );

    const service = await f.start();
    await vi.waitFor(
      async () => {
        const result = await service.getImage(f.actor, blocked.jobId);
        expect(result.status).not.toBe('accepted');
      },
      { timeout: 6000 },
    );
    expect(await service.getImage(f.actor, blocked.jobId)).toMatchObject({
      status: 'rejected',
      errorCode: 'IMAGE_INPUT_INVALID',
    });
    expect(submitting.mock.calls.map(([row]) => row.id)).not.toContain(blocked.jobId);
    await vi.waitFor(
      async () => {
        expect((await service.getImage(f.actor, generate.jobId)).status).toBe('completed');
        expect((await service.getImage(f.actor, edit.jobId)).status).toBe('completed');
      },
      { timeout: 6000 },
    );
    expect(f.transport).toHaveBeenCalledTimes(2);
    const [generateCall] = f.transport.mock.calls.filter(([url]) =>
      String(url).endsWith('/generations'),
    );
    expect(JSON.parse(String(generateCall?.[1]?.body))).toEqual({
      model: 'gpt-image-2',
      prompt: 'plain legacy generate',
      n: 1,
      aspect_ratio: '16:9',
    });
    const [editCall] = f.transport.mock.calls.filter(([url]) => String(url).endsWith('/edits'));
    const form = editCall?.[1]?.body as FormData;
    expect([...form.keys()]).toEqual(['model', 'prompt', 'response_format', 'image[]', 'image[]']);
    const images = form.getAll('image[]') as File[];
    expect(
      await Promise.all(images.map(async (image) => Buffer.from(await image.arrayBuffer()))),
    ).toEqual([f.bytes, secondBytes]);
    const model = (await f.provider.listImageModels(f.actor)).find(
      (item) => item.modelRef === f.modelRef,
    );
    expect(model).toMatchObject({
      supportedOperations: ['generate', 'edit'],
      allowGenerateReferences: false,
      allowedAspectRatios: ['16:9'],
    });
    await expect(
      service.createImage(f.actor, randomUUID(), f.modelRef, {
        prompt: 'new generate with references',
        operation: 'generate',
        imageAssetIds,
      }),
    ).rejects.toMatchObject({ code: 'IMAGE_OPERATION_UNSUPPORTED' });
    expect(f.transport).toHaveBeenCalledTimes(2);
  } finally {
    submitting.mockRestore();
    await f.close();
  }
}, 15000);

it('resumes a frozen OpenAI edit while rejecting aspect_ratio on new multipart requests', async () => {
  const f = await generationFixture();
  const server = createServer();
  try {
    await f.pool.query(
      `UPDATE mio_provider_model_routes SET param_spec=param_spec || '{
         "supportedOperations":["generate","edit","outpaint"],
         "allowOutpaintGeometry":true,"allowedAspectRatios":["3:2"]
       }'::jsonb, capability_metadata=capability_metadata - 'image'
       WHERE raw_model_id='gpt-image-2' AND operation='image.generate'`,
    );
    const secondBytes = await sharp(f.bytes).negate().png().toBuffer();
    const [first, second, mask] = await Promise.all([
      f.addImageSource(),
      f.addImageSource(secondBytes),
      f.addImageSource(),
    ]);
    const legacyRequestId = randomUUID();
    // Earlier admissions hashed the parameters with these top-level keys sorted.
    const legacyParameters = {
      aspect_ratio: '3:2',
      imageAssetIds: [first.assetId, second.assetId],
      maskAssetId: mask.assetId,
      operation: 'edit' as const,
      prompt: 'frozen edit with aspect ratio',
      size: '1536x1024',
    };
    const { aspect_ratio, ...parameters } = legacyParameters;
    const { jobId } = await f.admit(legacyRequestId, parameters.prompt, parameters);
    // Recreate the old accepted snapshot before starting the current executor.
    await f.pool.query(
      `UPDATE mio_image_jobs SET command=jsonb_set(command,'{input,aspect_ratio}',to_jsonb($2::text)),
       input_hash=$3 WHERE id=$1`,
      [jobId, aspect_ratio, sha256Utf8(JSON.stringify([f.modelRef, legacyParameters]))],
    );
    const readExecution = async () =>
      (
        await f.pool.query(
          `SELECT j.state,e.phase,j.command,j.route_snapshot FROM mio_image_jobs j
           JOIN mio_image_executions e ON e.job_id=j.id WHERE j.id=$1`,
          [jobId],
        )
      ).rows[0];
    const frozen = await readExecution();
    expect(frozen).toMatchObject({
      state: 'accepted',
      phase: 'ready',
      command: { input: { operation: 'edit', size: '1536x1024', aspect_ratio: '3:2' } },
      route_snapshot: { paramSpec: { allowedAspectRatios: ['3:2'] } },
    });
    expect(f.transport).not.toHaveBeenCalled();

    const service = await f.start();
    await vi.waitFor(
      async () =>
        expect(await service.getImage(f.actor, jobId)).toMatchObject({
          status: 'completed',
          errorCode: null,
        }),
      { timeout: 6000 },
    );
    expect(f.transport).toHaveBeenCalledOnce();
    const [url, request] = f.transport.mock.calls[0]!;
    expect(url).toBe('https://api.onelinkai.cloud/v1/images/edits');
    expect(request?.method).toBe('POST');
    const form = await new Response(request?.body).formData();
    expect(form.get('size')).toBe('1536x1024');
    expect(form.has('aspect_ratio')).toBe(false);
    const images = form.getAll('image[]') as File[];
    expect(
      await Promise.all(images.map(async (file) => Buffer.from(await file.arrayBuffer()))),
    ).toEqual([f.bytes, secondBytes]);
    expect(Buffer.from(await (form.get('mask') as File).arrayBuffer())).toEqual(f.bytes);
    expect(await readExecution()).toEqual({ ...frozen, state: 'completed', phase: 'done' });

    const origin = 'https://app.fixture';
    server.on(
      'request',
      createGenerationHandler(service, async () => f.actor, [origin]),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    const submit = (requestId: string, input: object) =>
      fetch(`http://127.0.0.1:${address.port}/api/v1/compute/images`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ requestId, modelRef: f.modelRef, parameters: input }),
      });
    const replay = await submit(legacyRequestId, legacyParameters);
    expect(replay.status).toBe(202);
    expect(await replay.json()).toMatchObject({ jobId, status: 'completed' });
    const geometry = { left: 16, top: 0, right: 0, bottom: 0 };
    for (const input of [
      legacyParameters,
      { ...legacyParameters, operation: 'outpaint', geometry },
    ]) {
      const requestId = randomUUID();
      const rejected = await submit(requestId, input);
      const error = await rejected.json();
      expect(rejected.status, JSON.stringify(error)).toBe(400);
      expect(error).toMatchObject({ error: { code: 'IMAGE_INPUT_INVALID' } });
      expect(
        (await f.pool.query('SELECT 1 FROM mio_image_jobs WHERE request_id=$1', [requestId]))
          .rowCount,
      ).toBe(0);
    }

    await f.stop();
    const claim = vi.spyOn(f.store, 'claim');
    await f.start();
    await vi.waitFor(() => expect(claim).toHaveBeenCalled());
    expect(await claim.mock.results[0]!.value).toBeUndefined();
    expect(f.transport).toHaveBeenCalledOnce();
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
    await f.close();
  }
}, 15000);

it('freezes the first encrypted credential but queries an admitted async task with the current Key', async () => {
  const f = await generationFixture();
  try {
    const sync = await f.admit();
    const async = await f.admit(randomUUID(), 'async', { async: true }, true);
    const before = (
      await f.pool.query('SELECT snapshot FROM mio_image_executions WHERE job_id=$1', [sync.jobId])
    ).rows[0].snapshot;
    expect(JSON.stringify(before)).not.toContain('initial-image-key');
    expect(before.credentialVersion).toBe(1);
    const current = await f.provider.get(f.actor);
    await f.provider.save(f.actor, current!.revision, 'rotated-image-key');
    await f.start();
    await vi.waitFor(
      async () => expect((await f.service.getImage(f.actor, sync.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    await vi.waitFor(
      async () => expect((await f.service.getImage(f.actor, async.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    const headers = f.transport.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(headers.Authorization ?? headers.authorization).toBe('Bearer initial-image-key');
    expect(f.asyncTransport.submit.mock.calls[0]![1]).toBe('initial-image-key');
    expect(f.asyncTransport.query.mock.calls[0]![1]).toBe('rotated-image-key');
    const receipt = await readFile(join(f.directory, async.jobId, 'receipt.json'), 'utf8');
    expect(receipt).not.toContain('image-key');
    const metadata = (
      await f.pool.query('SELECT command,admitted FROM mio_image_jobs WHERE id=$1', [async.jobId])
    ).rows[0];
    expect(JSON.stringify(metadata)).not.toContain('image-key');
  } finally {
    await f.close();
  }
}, 15000);

it.each(['later reference', 'mask'] as const)(
  'rejects a %s with a mismatched signature before writing a submission intent',
  async (fault) => {
    const f = await generationFixture();
    const submitting = vi.spyOn(f.store, 'submitting');
    try {
      const source = await f.addImageSource();
      const jpeg = await sharp(f.bytes).jpeg().toBuffer();
      const mislabeled = await f.addImageSource(jpeg, 'image/png');
      const service = await f.start();
      const job = await service.createImage(
        f.actor,
        randomUUID(),
        fault === 'mask' ? f.modelRef : f.asyncModelRef,
        {
          prompt: 'signature preflight',
          ...(fault === 'mask'
            ? { operation: 'edit', imageAssetId: source.assetId, maskAssetId: mislabeled.assetId }
            : {
                operation: 'generate',
                async: true,
                imageAssetIds: [source.assetId, mislabeled.assetId],
              }),
        },
      );
      await vi.waitFor(
        async () =>
          expect((await service.getImage(f.actor, job.jobId)).status).not.toBe('accepted'),
        { timeout: 6000 },
      );
      expect(submitting.mock.calls.length).toBe(0);
      expect(await service.getImage(f.actor, job.jobId)).toMatchObject({
        status: 'rejected',
        errorCode: 'IMAGE_INPUT_INVALID',
      });
      const reads = vi.mocked(f.objects.readImage!).mock.calls.map(([key]) => key);
      expect(reads).toEqual([source.key, mislabeled.key]);
      expect(f.transport).not.toHaveBeenCalled();
      expect(f.asyncTransport.submit).not.toHaveBeenCalled();
    } finally {
      submitting.mockRestore();
      await f.close();
    }
  },
  15000,
);

it('retries a failed conditional read before submitting verified image and mask bytes once', async () => {
  const f = await generationFixture();
  const release = vi.spyOn(f.store, 'release');
  const submitting = vi.spyOn(f.store, 'submitting');
  const read = vi.mocked(f.objects.readImage!);
  try {
    const source = await f.addImageSource();
    const mask = await f.addImageSource();
    read.mockRejectedValueOnce(
      Object.assign(new Error('ASSET_OBJECT_RESPONSE'), { statusCode: 412 }),
    );
    const service = await f.start();
    const job = await service.createImage(f.actor, randomUUID(), f.modelRef, {
      prompt: 'retry storage read',
      operation: 'edit',
      imageAssetId: source.assetId,
      maskAssetId: mask.assetId,
    });
    await vi.waitFor(
      async () => expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    expect(release).toHaveBeenCalledOnce();
    expect(submitting).toHaveBeenCalledOnce();
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(
      submitting.mock.invocationCallOrder[0]!,
    );
    expect(read.mock.calls.map(([key, etag, size]) => [key, etag, size])).toEqual([
      [source.key, source.etag, source.sizeBytes],
      [source.key, source.etag, source.sizeBytes],
      [mask.key, mask.etag, mask.sizeBytes],
    ]);
    expect(f.transport).toHaveBeenCalledOnce();
  } finally {
    release.mockRestore();
    submitting.mockRestore();
    await f.close();
  }
}, 15000);

it('retains an old submitted task identity and unusable frozen template without regenerating across restart', async () => {
  const f = await generationFixture();
  try {
    const job = await f.admit(randomUUID(), 'previously submitted', { async: true }, true);
    const row = (await f.store.claim())!;
    expect(await f.store.submitting(row)).toBe(true);
    await f.store.submitted(row, 'original-upstream-task');
    const template = row.command.route.queryPathTemplate + '/{task_id}';
    await f.pool.query(
      `UPDATE mio_image_jobs SET
      command=jsonb_set(command,'{route,queryPathTemplate}',to_jsonb($2::text)),
      route_snapshot=jsonb_set(route_snapshot,'{queryPathTemplate}',to_jsonb($2::text)),
      async_max_queries=2,next_query_at=now() WHERE id=$1`,
      [job.jobId, template],
    );
    await f.start();
    await vi.waitFor(
      async () =>
        expect((await f.service.getImage(f.actor, job.jobId)).errorCode).toBe('IMAGE_QUERY_LIMIT'),
      { timeout: 6000 },
    );
    await f.stop();
    await f.start();
    expect(f.transport).not.toHaveBeenCalled();
    expect(f.asyncTransport.submit).not.toHaveBeenCalled();
    expect(f.asyncTransport.query).not.toHaveBeenCalled();
    expect(
      (
        await f.pool.query(
          `SELECT upstream_task_id,
      command#>>'{route,queryPathTemplate}' AS command_template,
      route_snapshot->>'queryPathTemplate' AS snapshot_template
      FROM mio_image_jobs WHERE id=$1`,
          [job.jobId],
        )
      ).rows,
    ).toEqual([
      {
        upstream_task_id: 'original-upstream-task',
        command_template: template,
        snapshot_template: template,
      },
    ]);
  } finally {
    await f.close();
  }
}, 15000);

it('keeps an uncertain submission unknown across restarts and refuses a generation replay', async () => {
  const f = await generationFixture();
  try {
    await f.start();
    const job = await f.service.createImage(f.actor, randomUUID(), f.modelRef, {
      prompt: 'unknown',
    });
    await vi.waitFor(
      async () => expect((await f.service.getImage(f.actor, job.jobId)).status).toBe('unknown'),
      { timeout: 6000 },
    );
    await expect(f.service.recoverImage(f.actor, job.jobId)).rejects.toMatchObject({
      code: 'RESULT_CONFLICT',
    });
    await f.stop();
    await f.start();
    expect((await f.service.getImage(f.actor, job.jobId)).status).toBe('unknown');
    expect(f.transport).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

it('recovers a durable receipt ahead of PG and never submits a persisted intent again', async () => {
  const f = await generationFixture();
  try {
    const returned = await f.admit(randomUUID(), 'receipt before PG checkpoint');
    const first = (await f.store.claim())!;
    expect(await f.store.submitting(first)).toBe(true);
    await f.files.receive(
      first.id,
      first.command.messageId,
      1,
      [{ base64: f.bytes.toString('base64') }],
      'png',
    );
    const unknown = await f.admit(randomUUID(), 'intent without receipt');
    const second = (await f.store.claim())!;
    expect(await f.store.submitting(second)).toBe(true);
    await f.start();
    await vi.waitFor(
      async () =>
        expect((await f.service.getImage(f.actor, returned.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    await vi.waitFor(
      async () => expect((await f.service.getImage(f.actor, unknown.jobId)).status).toBe('unknown'),
      { timeout: 6000 },
    );
    expect(f.transport).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it.each(['404', 'sha256', 'etag'] as const)(
  'keeps a recovered receipt with a %s HEAD failure out of ready assets',
  async (fault) => {
    const f = await generationFixture();
    const release = Promise.withResolvers<void>();
    const accept = vi.spyOn(f.store, 'acceptOutputs').mockImplementation(async () => {
      await release.promise;
      throw new Error('PG unavailable after durable object receipt');
    });
    const ready = () =>
      f.pool.query("SELECT id,raw_key FROM mio_assets WHERE owner_id=$1 AND state='ready'", [
        f.actor.userId,
      ]);
    try {
      const initial = await f.start();
      const job = await initial.createImage(f.actor, randomUUID(), f.modelRef, {
        prompt: 'object receipt before PG outputs',
      });
      await vi.waitFor(() => expect(accept).toHaveBeenCalledTimes(1), { timeout: 6000 });
      const stopping = f.stop();
      release.resolve();
      await stopping;

      const [{ command }] = accept.mock.calls[0]!;
      const persisted = (
        await f.pool.query('SELECT checkpoint FROM mio_image_executions WHERE job_id=$1', [
          job.jobId,
        ])
      ).rows[0].checkpoint;
      const saved = (await f.files.load(job.jobId, command.messageId, 1, persisted))!;
      expect(saved.ref.revision).toBeGreaterThan(persisted.revision);
      expect((await ready()).rows).toEqual([]);
      const output = saved.checkpoint.outputs[0]!;
      const original = f.stored.get(output.key)!;
      if (fault === '404') f.stored.delete(output.key);
      if (fault === 'sha256') f.stored.set(output.key, { ...original, sha256: '0'.repeat(64) });
      if (fault === 'etag') f.stored.set(output.key, { ...original, etag: 'different-etag' });

      const restarted = await f.start();
      await vi.waitFor(
        async () =>
          expect((await restarted.getImage(f.actor, job.jobId)).status).toBe(
            'materialization_failed',
          ),
        { timeout: 6000 },
      );
      expect((await ready()).rows).toEqual([]);
      expect((await restarted.getImage(f.actor, job.jobId)).outputs).toEqual([]);
      expect((await f.pool.query('SELECT 1 FROM mio_library_asset_integrity')).rowCount).toBe(0);
      const exhausted = (await f.files.load(job.jobId, command.messageId, 1))!.checkpoint;
      expect(exhausted.attempts).toBe(3);
      expect(exhausted.outputs[0]).toEqual(output);
      expect(exhausted.attemptedKeys[0]).toEqual([output.key]);
      expect(await f.files.read(job.jobId, exhausted.images[0]!)).toEqual(f.bytes);

      f.stored.set(output.key, original);
      await restarted.recoverImage(f.actor, job.jobId);
      await vi.waitFor(
        async () => expect((await restarted.getImage(f.actor, job.jobId)).status).toBe('completed'),
        { timeout: 6000 },
      );
      const recovered = await restarted.getImage(f.actor, job.jobId);
      expect(recovered.outputs.map((item) => item.index)).toEqual([0]);
      expect((await ready()).rows).toEqual([{ id: recovered.assetIds[0], raw_key: output.key }]);
      expect((await f.pool.query('SELECT * FROM mio_library_asset_integrity')).rows).toEqual([
        {
          asset_id: recovered.assetIds[0],
          owner_id: f.actor.userId,
          object_key: output.key,
          content_type: output.contentType,
          size_bytes: String(output.sizeBytes),
          sha256: createHash('sha256').update(f.bytes).digest('hex'),
          verified_at: expect.any(Date),
        },
      ]);
      expect(f.objects.putImage).toHaveBeenCalledTimes(1);
      expect(f.transport).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      accept.mockRestore();
      await f.close();
    }
  },
  15000,
);

it('retains durable original bytes after COS failure and recovers assets without another generation', async () => {
  const f = await generationFixture();
  try {
    f.setOffline(true);
    await f.start();
    const job = await f.service.createImage(f.actor, randomUUID(), f.modelRef, {
      prompt: 'recover storage',
    });
    await vi.waitFor(
      async () =>
        expect((await f.service.getImage(f.actor, job.jobId)).status).toBe(
          'materialization_failed',
        ),
      { timeout: 6000 },
    );
    const row = (await f.pool.query('SELECT command FROM mio_image_jobs WHERE id=$1', [job.jobId]))
      .rows[0];
    const saved = (await f.files.load(job.jobId, row.command.messageId, 1))!;
    expect(await f.files.read(job.jobId, saved.checkpoint.images[0]!)).toEqual(f.bytes);
    await f.stop();
    f.setOffline(false);
    await f.start();
    await f.service.recoverImage(f.actor, job.jobId);
    await vi.waitFor(
      async () => expect((await f.service.getImage(f.actor, job.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect((await f.service.getImage(f.actor, job.jobId)).assetIds).toHaveLength(1);
    expect(
      (
        await f.pool.query('SELECT count(*) AS count FROM mio_image_outputs WHERE job_id=$1', [
          job.jobId,
        ])
      ).rows[0].count,
    ).toBe('1');
  } finally {
    await f.close();
  }
}, 15000);

it.each(['in-process', 'restart'])(
  'recovers the final async result ahead of PG after %s and deadline expiry',
  async (recovery) => {
    const f = await generationFixture();
    const checkpoint = vi.spyOn(f.store, 'checkpoint');
    try {
      const job = await f.admit(randomUUID(), 'async checkpoint fault', { async: true }, true);
      await f.pool.query('UPDATE mio_image_jobs SET async_max_queries=1 WHERE id=$1', [job.jobId]);
      checkpoint.mockImplementationOnce(async (row) => {
        expect(row.phase).toBe('querying');
        const saved = await f.files.load(row.id, row.command.messageId, 1);
        expect(saved?.checkpoint.receivedAll).toBe(true);
        expect(await f.files.read(row.id, saved!.checkpoint.images[0]!)).toEqual(f.bytes);
        await f.pool.query(
          "UPDATE mio_image_jobs SET async_deadline=now()-interval '1 second' WHERE id=$1",
          [row.id],
        );
        throw new Error('transient PG failure after durable async result');
      });
      await f.start();
      await vi.waitFor(() => expect(checkpoint).toHaveBeenCalled(), { timeout: 6000 });
      if (recovery === 'restart') {
        await f.stop();
        await f.start();
      }
      await vi.waitFor(
        async () => expect((await f.service.getImage(f.actor, job.jobId)).status).toBe('completed'),
        { timeout: 6000 },
      );
      expect((await f.service.getImage(f.actor, job.jobId)).assetIds).toHaveLength(1);
      expect(
        (await f.pool.query('SELECT query_attempt FROM mio_image_jobs WHERE id=$1', [job.jobId]))
          .rows[0].query_attempt,
      ).toBe(1);
      expect(f.asyncTransport.submit).toHaveBeenCalledTimes(1);
      expect(f.asyncTransport.query).toHaveBeenCalledTimes(1);
      expect(f.transport).not.toHaveBeenCalled();
      expect([...f.stored.values()][0]!.bytes).toEqual(f.bytes);
    } finally {
      checkpoint.mockRestore();
      await f.close();
    }
  },
);

it('checks the absolute query deadline after all four execution permits were occupied', async () => {
  const f = await generationFixture();
  const releases: (() => void)[] = [];
  try {
    await f.start();
    const job = await f.service.createImage(f.actor, randomUUID(), f.asyncModelRef, {
      prompt: 'query queue',
      async: true,
    });
    await vi.waitFor(async () =>
      expect((await f.service.getImage(f.actor, job.jobId)).status).toBe('submitted'),
    );
    f.transport.mockImplementation(async () => {
      await new Promise<void>((resolve) => releases.push(resolve));
      return Response.json({ data: [{ b64_json: f.bytes.toString('base64') }] });
    });
    for (let index = 0; index < 4; index++)
      await f.service.createImage(f.actor, randomUUID(), f.modelRef, { prompt: 'occupy ' + index });
    await vi.waitFor(() => expect(releases).toHaveLength(4), { timeout: 6000 });
    await f.pool.query(
      "UPDATE mio_image_jobs SET async_deadline=now()-interval '1 second',next_query_at=now() WHERE id=$1",
      [job.jobId],
    );
    for (const release of releases) release();
    await vi.waitFor(
      async () =>
        expect((await f.service.getImage(f.actor, job.jobId)).errorCode).toBe('IMAGE_QUERY_LIMIT'),
      { timeout: 6000 },
    );
    expect(f.asyncTransport.submit).toHaveBeenCalledTimes(1);
    expect(f.asyncTransport.query).not.toHaveBeenCalled();
  } finally {
    for (const release of releases) release();
    await f.close();
  }
}, 15000);

it('blocks new generation after a real file write exhausts storage, including after restart', async () => {
  const f = await generationFixture();
  const originalOpen = (await vi.importActual<typeof fs>('node:fs/promises')).open;
  const opened = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const file = await originalOpen(...args);
    if (String(args[0]).endsWith('.png'))
      vi.spyOn(file, 'writeFile').mockRejectedValue(
        Object.assign(new Error('disk full'), { code: 'ENOSPC' }),
      );
    return file;
  });
  try {
    await f.start();
    const requestId = randomUUID();
    const job = await f.service.createImage(f.actor, requestId, f.modelRef, {
      prompt: 'disk fault',
    });
    await vi.waitFor(
      async () =>
        expect((await f.service.getImage(f.actor, job.jobId)).status).toBe(
          'materialization_failed',
        ),
      { timeout: 6000 },
    );
    opened.mockRestore();
    await expect(
      f.service.createImage(f.actor, randomUUID(), f.modelRef, { prompt: 'must not generate' }),
    ).rejects.toMatchObject({ code: 'COMPUTE_STORAGE_UNAVAILABLE' });
    expect(
      (await f.service.createImage(f.actor, requestId, f.modelRef, { prompt: 'disk fault' })).jobId,
    ).toBe(job.jobId);
    await f.stop();
    await f.start();
    await expect(
      f.service.createImage(f.actor, randomUUID(), f.modelRef, { prompt: 'still blocked' }),
    ).rejects.toMatchObject({ code: 'COMPUTE_STORAGE_UNAVAILABLE' });
    expect(f.transport).toHaveBeenCalledTimes(1);
    const files = await readdir(join(f.directory, job.jobId));
    expect(files).toContain('receipt.json');
  } finally {
    opened.mockRestore();
    await f.close();
  }
});

it('persists the admission block when the result directory cannot be created', async () => {
  const f = await generationFixture();
  const originalMkdir = (await vi.importActual<typeof fs>('node:fs/promises')).mkdir;
  const mkdir = vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
    if (String(args[0]).startsWith(f.directory + '/'))
      throw Object.assign(new Error('directory quota exhausted'), { code: 'EDQUOT' });
    return originalMkdir(...args);
  });
  try {
    await f.start();
    const job = await f.service.createImage(f.actor, randomUUID(), f.modelRef, {
      prompt: 'directory fault',
    });
    await vi.waitFor(async () =>
      expect(
        (
          await f.pool.query('SELECT storage_failed FROM mio_image_executions WHERE job_id=$1', [
            job.jobId,
          ])
        ).rows[0].storage_failed,
      ).toBe(true),
    );
    mkdir.mockRestore();
    await f.stop();
    await f.start();
    await expect(
      f.service.createImage(f.actor, randomUUID(), f.modelRef, { prompt: 'must remain blocked' }),
    ).rejects.toMatchObject({ code: 'COMPUTE_STORAGE_UNAVAILABLE' });
    expect(f.transport).toHaveBeenCalledTimes(1);
  } finally {
    mkdir.mockRestore();
    await f.close();
  }
});

it('retains a committed output while a recovered second output fails HEAD', async () => {
  const f = await generationFixture();
  const put = f.objects.putImage!;
  const accept = vi.spyOn(f.store, 'acceptOutputs');
  const release = Promise.withResolvers<void>();
  let rejectSecond = true;
  let conflictRolledBack = false;
  f.objects.putImage = vi.fn<typeof put>(async (...args) => {
    if (rejectSecond && args[0].includes('/images/1-'))
      throw new Error('second output unavailable');
    return put(...args);
  });
  try {
    await f.start();
    const job = await f.service.createImage(f.actor, randomUUID(), f.modelRef, {
      prompt: 'partial upload',
      n: 2,
    });
    await vi.waitFor(
      async () =>
        expect((await f.service.getImage(f.actor, job.jobId)).status).toBe(
          'materialization_failed',
        ),
      { timeout: 6000 },
    );
    const partial = await f.service.getImage(f.actor, job.jobId);
    expect(partial.outputs.map((output) => output.index)).toEqual([0]);
    const firstIntegrity = await f.pool.query('SELECT * FROM mio_library_asset_integrity');
    const firstObject = [...f.stored.entries()][0]!;
    expect(firstIntegrity.rows).toEqual([
      {
        asset_id: partial.assetIds[0],
        owner_id: f.actor.userId,
        object_key: firstObject[0],
        content_type: 'image/png',
        size_bytes: String(firstObject[1].bytes.length),
        sha256: createHash('sha256').update(firstObject[1].bytes).digest('hex'),
        verified_at: expect.any(Date),
      },
    ]);
    const firstHistory = await f.pool.query(
      `SELECT h.id,h.asset_id,h.completed_at,h.display_name,h.source_snapshot FROM mio_library_history h
       JOIN mio_library_outputs o ON o.id=h.output_id WHERE o.business_task_id=$1`,
      [job.jobId],
    );
    expect(firstHistory.rows).toHaveLength(1);
    expect(firstHistory.rows[0]).toMatchObject({ asset_id: partial.assetIds[0] });
    expect(firstHistory.rows[0].source_snapshot).toEqual({ sourceName: '图片生成' });
    expect(firstHistory.rows[0].completed_at).toBeInstanceOf(Date);
    expect(firstHistory.rows[0].display_name).toMatch(/^part_\d{8}_\d+\.png$/);
    accept.mockClear().mockImplementationOnce(async () => {
      await release.promise;
      throw new Error('PG unavailable after second object receipt');
    });
    rejectSecond = false;
    await f.service.recoverImage(f.actor, job.jobId);
    await vi.waitFor(() => expect(accept).toHaveBeenCalledTimes(1), { timeout: 6000 });
    const stopping = f.stop();
    release.resolve();
    await stopping;

    const [, outputs] = accept.mock.calls[0]!;
    const first = outputs[0]!;
    const second = outputs[1]!;
    const original = f.stored.get(second.key)!;
    expect(f.stored.delete(second.key)).toBe(true);
    const putCount = vi.mocked(f.objects.putImage).mock.calls.length;
    vi.mocked(f.objects.head).mockClear();
    await f.start();
    await vi.waitFor(
      async () =>
        expect((await f.service.getImage(f.actor, job.jobId)).status).toBe(
          'materialization_failed',
        ),
      { timeout: 6000 },
    );
    expect(f.objects.head).toHaveBeenCalledWith(first.key);
    expect(f.objects.head).toHaveBeenCalledWith(second.key);
    expect((await f.service.getImage(f.actor, job.jobId)).outputs).toEqual(partial.outputs);
    expect(
      (
        await f.pool.query(
          "SELECT id,raw_key FROM mio_assets WHERE owner_id=$1 AND state='ready'",
          [f.actor.userId],
        )
      ).rows,
    ).toEqual([{ id: partial.assetIds[0], raw_key: first.key }]);

    f.stored.set(second.key, original);
    const acceptOutputs = f.store.acceptOutputs.bind(f.store);
    vi.spyOn(f.store, 'acceptOutputs').mockImplementationOnce(async (row, outputs, state, ref) => {
      await expect(
        acceptOutputs(
          row,
          [{ ...outputs[0]!, sha256: '0'.repeat(64) }, ...outputs.slice(1)],
          state,
          ref,
        ),
      ).rejects.toThrow('LIBRARY_INTEGRITY_CONFLICT');
      expect((await f.pool.query('SELECT * FROM mio_library_asset_integrity')).rows).toEqual(
        firstIntegrity.rows,
      );
      expect(
        (await f.pool.query('SELECT asset_id FROM mio_image_outputs WHERE job_id=$1', [job.jobId]))
          .rows,
      ).toEqual([{ asset_id: partial.assetIds[0] }]);
      expect(
        (
          await f.pool.query("SELECT id FROM mio_assets WHERE owner_id=$1 AND state='ready'", [
            f.actor.userId,
          ])
        ).rows,
      ).toEqual([{ id: partial.assetIds[0] }]);
      expect((await f.pool.query('SELECT id FROM mio_library_history')).rows).toEqual([
        { id: firstHistory.rows[0].id },
      ]);
      conflictRolledBack = true;
      return acceptOutputs(row, outputs, state, ref);
    });
    await f.service.recoverImage(f.actor, job.jobId);
    await vi.waitFor(
      async () => expect((await f.service.getImage(f.actor, job.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    const result = await f.service.getImage(f.actor, job.jobId);
    expect(conflictRolledBack).toBe(true);
    expect(result.outputs.map((output) => output.index)).toEqual([0, 1]);
    expect(result.assetIds[0]).toBe(partial.assetIds[0]);
    const finalIntegrity = await f.pool.query(
      'SELECT * FROM mio_library_asset_integrity ORDER BY object_key',
    );
    expect(finalIntegrity.rows).toEqual([
      firstIntegrity.rows[0],
      {
        asset_id: result.assetIds[1],
        owner_id: f.actor.userId,
        object_key: second.key,
        content_type: second.contentType,
        size_bytes: String(second.sizeBytes),
        sha256: second.sha256,
        verified_at: expect.any(Date),
      },
    ]);
    const finalHistory = await f.pool.query(
      `SELECT h.id,h.asset_id,h.completed_at,h.display_name,h.source_snapshot FROM mio_library_history h JOIN mio_library_outputs o ON o.id=h.output_id
       WHERE o.business_task_id=$1 ORDER BY o.output_index`,
      [job.jobId],
    );
    expect(finalHistory.rows).toHaveLength(2);
    expect(finalHistory.rows[0]).toEqual(firstHistory.rows[0]);
    expect(finalHistory.rows[1]).toMatchObject({ asset_id: result.assetIds[1] });
    expect(f.objects.putImage).toHaveBeenCalledTimes(putCount);
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(f.stored.size).toBe(2);
    expect(
      (await f.pool.query('SELECT count(*) FROM mio_image_outputs WHERE job_id=$1', [job.jobId]))
        .rows[0].count,
    ).toBe('2');
  } finally {
    release.resolve();
    accept.mockRestore();
    await f.close();
  }
}, 15000);

it('reconciles an ambiguous successful COS write by its saved physical identity', async () => {
  const f = await generationFixture();
  const put = f.objects.putImage!;
  f.objects.putImage = vi.fn<typeof put>(async (...args) => {
    await put(...args);
    throw new Error('connection lost after COS accepted bytes');
  });
  try {
    await f.start();
    const job = await f.service.createImage(f.actor, randomUUID(), f.modelRef, {
      prompt: 'ambiguous upload',
    });
    await vi.waitFor(
      async () => expect((await f.service.getImage(f.actor, job.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    expect(f.objects.putImage).toHaveBeenCalledTimes(1);
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect((await f.service.getImage(f.actor, job.jobId)).assetIds).toHaveLength(1);
    expect(f.stored.size).toBe(1);
    expect([...f.stored.values()][0]!.bytes).toEqual(f.bytes);
  } finally {
    await f.close();
  }
});
