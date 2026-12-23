import { sha256Utf8 } from '@mio/foundation/hash';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readdir } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof fs>()),
  open: vi.fn((await original<typeof fs>()).open),
  mkdir: vi.fn((await original<typeof fs>()).mkdir),
}));
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { createGenerationHandler } from '../../src/generations/image/http.ts';
import type { GenerationTransports } from '../../src/generations/image/runner.ts';
import { generationFixture } from './fixture.ts';
import { GenerationFiles } from '../../src/generations/image/files.ts';
import { imageOutputKey } from '../../src/generations/image/contracts.ts';

it('closes image admission while a legacy HEAD is hung without creating a job', async () => {
  const f = await generationFixture();
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<{ size: number; etag: string }>();
  try {
    const source = await f.addImageSource();
    const service = await f.start();
    vi.mocked(f.objects.head).mockImplementationOnce(async (key: string) => {
      expect(key).toBe(source.key);
      started.resolve();
      return reply.promise;
    });
    const result = service
      .createImage(f.actor, randomUUID(), f.modelRef, {
        operation: 'edit',
        prompt: 'edit after asset validation',
        imageAssetId: source.assetId,
      })
      .catch((error: unknown) => error);
    await started.promise;
    const closed = vi.fn();
    const closing = service.close().then(closed);
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    await closing;
    expect(await result).toMatchObject({ status: 503, code: 'COMPUTE_STORAGE_UNAVAILABLE' });
    reply.resolve({ size: source.sizeBytes, etag: source.etag });
    await reply.promise;
    expect((await f.pool.query('SELECT count(*) FROM mio_image_jobs')).rows[0].count).toBe('0');
    expect(f.transport).not.toHaveBeenCalled();
  } finally {
    reply.resolve({ size: 1, etag: 'cleanup' });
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
  ['image-kling-v3', undefined, 'unknown'],
  ['image-kling-v3', 'other-task', 'unknown'],
  ['image-vidu-q2', 'other-task', 'unknown'],
  ['image-kling-v3', 'original-task', 'completed'],
  ['image-vidu-q2', 'original-task', 'completed'],
  ['image-vidu-q2', undefined, 'completed'],
  ['image-kling-v3', 'original-task', 'failed'],
] as const)(
  'settles %s query identity %s as %s through the generation service',
  async (model, responseId, expectedStatus) => {
    const f = await generationFixture(model);
    let taskId = responseId;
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
                    task_id: taskId,
                    task_status: expectedStatus === 'failed' ? 'failed' : 'succeed',
                    task_result: { images: [{ url: 'https://cdn.kling.example/result.png' }] },
                  },
                }
              : {
                  id: taskId,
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
      const { rows: events } = await f.pool.query(
        'SELECT event_kind FROM mio_creation_logs WHERE job_id=$1',
        [job.jobId],
      );
      expect(events).toEqual(expectedStatus === 'unknown' ? [] : [{ event_kind: expectedStatus }]);
      if (expectedStatus === 'completed') {
        expect(result.assetIds).toHaveLength(1);
        expect(result.outputs).toHaveLength(1);
        expect(downloadSpy).toHaveBeenCalledOnce();
        expect(f.objects.putImage).toHaveBeenCalledTimes(2);
        expect(vi.mocked(f.objects.putImage!).mock.calls.map(([key]) => key.split('/')[1])).toEqual(
          ['derived', 'thumbnails'],
        );
      } else {
        expect(result).toMatchObject({
          errorCode: expectedStatus === 'unknown' ? 'IMAGE_QUERY_UNKNOWN' : 'IMAGE_QUERY_FAILED',
          recoverable: true,
          assetIds: [],
          outputs: [],
        });
        expect(downloadSpy).not.toHaveBeenCalled();
        expect(f.objects.putImage).not.toHaveBeenCalled();
        expect(
          (await f.pool.query('SELECT id FROM mio_assets WHERE owner_id=$1', [f.actor.userId]))
            .rowCount,
        ).toBe(0);
      }
      expect(transport.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET']);
      if (
        expectedStatus === 'unknown' &&
        model === 'image-kling-v3' &&
        responseId === 'other-task'
      ) {
        const { rows } = await f.pool.query(
          'SELECT upstream_task_id,query_attempt,next_query_at FROM mio_image_jobs WHERE id=$1',
          [job.jobId],
        );
        expect(rows).toEqual([
          { upstream_task_id: 'original-task', query_attempt: 1, next_query_at: null },
        ]);
        taskId = 'original-task';
        await service.recoverImage(f.actor, job.jobId);
        await vi.waitFor(
          async () => expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
          { timeout: 6000 },
        );
        expect(transport.mock.calls.map(([, options]) => options?.method)).toEqual([
          'POST',
          'GET',
          'GET',
        ]);
        expect(transport.mock.calls[2]![0]).toBe(transport.mock.calls[1]![0]);
      }
    } finally {
      await f.close();
    }
  },
  15000,
);

it('continues Kling running and a transient query error against the original task with a single POST', async () => {
  const f = await generationFixture('image-kling-v3');
  const taskId = 'original-task';
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: 0, data: { task_id: taskId } }))
    .mockResolvedValueOnce(
      Response.json({ code: 0, data: { task_id: taskId, task_status: 'running' } }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({
        code: 0,
        data: {
          task_id: taskId,
          task_status: 'succeed',
          task_result: { images: [{ url: 'https://cdn.kling.example/result.png' }] },
        },
      }),
    );
  try {
    const service = await f.start({
      transport,
      download: async (_url, _signal, consume) => consume(new Response(f.bytes)),
    });
    const job = await service.createImage(f.actor, randomUUID(), f.asyncModelRef, {
      prompt: 'running stays recoverable',
      async: true,
    });
    for (const [queryAttempt, errorCode] of [
      [1, null],
      [2, 'IMAGE_QUERY_UNKNOWN'],
    ] as const) {
      await vi.waitFor(
        async () => {
          const { rows } = await f.pool.query(
            `SELECT j.state,j.query_attempt,j.error_code,j.next_query_at,e.phase
           FROM mio_image_jobs j JOIN mio_image_executions e ON e.job_id=j.id WHERE j.id=$1`,
            [job.jobId],
          );
          expect(rows).toEqual([
            {
              state: 'processing',
              query_attempt: queryAttempt,
              error_code: errorCode,
              next_query_at: expect.any(Date),
              phase: 'waiting',
            },
          ]);
        },
        { timeout: 7000 },
      );
      await f.pool.query('UPDATE mio_image_jobs SET next_query_at=now() WHERE id=$1', [job.jobId]);
    }
    await vi.waitFor(
      async () => expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    expect(transport.mock.calls.map(([, options]) => options?.method)).toEqual([
      'POST',
      'GET',
      'GET',
      'GET',
    ]);
    const queryUrls = transport.mock.calls.slice(1).map(([url]) => String(url));
    expect(new Set(queryUrls)).toEqual(new Set([queryUrls[0]]));
    expect(queryUrls[0]).toContain('/' + taskId);
    expect(f.objects.putImage).toHaveBeenCalledTimes(2);
    expect(vi.mocked(f.objects.putImage!).mock.calls.map(([key]) => key.split('/')[1])).toEqual([
      'derived',
      'thumbnails',
    ]);
    const { rows } = await f.pool.query(
      'SELECT event_kind FROM mio_creation_logs WHERE job_id=$1',
      [job.jobId],
    );
    expect(rows).toEqual([{ event_kind: 'completed' }]);
  } finally {
    await f.close();
  }
}, 15000);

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
    expect(
      [...f.stored]
        .filter(([key]) => key.startsWith('mio/derived/'))
        .map(([, object]) => object.bytes),
    ).toEqual([f.bytes, f.bytes]);
    for (const id of complete.assetIds)
      expect(f.stored.has(`mio/thumbnails/${id}.webp`)).toBe(true);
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
      errorMessage: '当前图片模型不支持带参考图生图，请切换模型或移除参考图',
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
      { ...legacyParameters, operation: 'outpaint' as const, geometry },
    ]) {
      const requestId = randomUUID();
      await expect(
        service.createImage(f.actor, requestId, f.modelRef, input, {
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ status: 400, code: 'IMAGE_INPUT_INVALID' });
      expect(
        (await f.pool.query('SELECT 1 FROM mio_image_jobs WHERE request_id=$1', [requestId]))
          .rowCount,
      ).toBe(0);
    }

    const single = await service.createImage(
      f.actor,
      randomUUID(),
      f.modelRef,
      {
        prompt: 'expand the owner fixture',
        operation: 'outpaint',
        imageAssetId: first.assetId,
        geometry,
      },
      { signal: new AbortController().signal },
    );
    await vi.waitFor(async () =>
      expect(await service.getImage(f.actor, single.jobId)).toMatchObject({
        status: 'completed',
        assetIds: [expect.any(String)],
      }),
    );
    expect(f.transport).toHaveBeenCalledTimes(2);
    const [outpaintUrl, outpaintRequest] = f.transport.mock.calls[1]!;
    expect(outpaintUrl).toBe('https://api.onelinkai.cloud/v1/images/edits');
    expect(outpaintRequest?.method).toBe('POST');
    const outpaint = await new Response(outpaintRequest?.body).formData();
    expect(outpaint.getAll('image[]')).toEqual([]);
    expect(outpaint.getAll('image')).toHaveLength(1);
    expect(Buffer.from(await (outpaint.get('image') as File).arrayBuffer())).toEqual(f.bytes);
    expect(JSON.parse(String(outpaint.get('geometry')))).toEqual(geometry);

    await f.stop();
    const claim = vi.spyOn(f.store, 'claim');
    await f.start();
    await vi.waitFor(() => expect(claim).toHaveBeenCalled());
    expect(await claim.mock.results[0]!.value).toBeUndefined();
    expect(f.transport).toHaveBeenCalledTimes(2);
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
    expect(await readdir(f.directory)).not.toContain(async.jobId);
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
    const releaseFirst = Promise.withResolvers<void>();
    try {
      const source = await f.addImageSource();
      const jpeg = await sharp(f.bytes).jpeg().toBuffer();
      const mislabeled = await f.addImageSource(jpeg, 'image/png');
      const read = vi.mocked(f.objects.readImage!);
      const original = read.getMockImplementation()!;
      read.mockImplementationOnce(async (...args) => {
        await releaseFirst.promise;
        return original(...args);
      });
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
      await vi.waitFor(() =>
        expect(read.mock.calls.map(([key]) => key)).toEqual([source.key, mislabeled.key]),
      );
      expect(submitting).not.toHaveBeenCalled();
      releaseFirst.resolve();
      await vi.waitFor(
        async () =>
          expect((await service.getImage(f.actor, job.jobId)).status).not.toBe('accepted'),
        { timeout: 6000 },
      );
      expect(submitting.mock.calls.length).toBe(0);
      expect(await service.getImage(f.actor, job.jobId)).toMatchObject({
        status: 'rejected',
        errorCode: 'IMAGE_INPUT_INVALID',
        errorMessage: '参考图片文件内容与格式不匹配或已损坏，请重新上传',
      });
      const reads = vi.mocked(f.objects.readImage!).mock.calls.map(([key]) => key);
      expect(reads).toEqual([source.key, mislabeled.key]);
      expect(f.transport).not.toHaveBeenCalled();
      expect(f.asyncTransport.submit).not.toHaveBeenCalled();
    } finally {
      releaseFirst.resolve();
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
      [mask.key, mask.etag, mask.sizeBytes],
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
    await f.start({ transport: f.transport });
    await vi.waitFor(
      async () =>
        expect((await f.service.getImage(f.actor, job.jobId)).errorCode).toBe(
          'IMAGE_QUERY_UNKNOWN',
        ),
      { timeout: 6000 },
    );
    await f.stop();
    await f.start({ transport: f.transport });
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

it.each([
  [404, 'rejected', 'IMAGE_MODEL_NOT_FOUND', 'req-onelink-404'],
  [404, 'unknown', 'IMAGE_SUBMISSION_UNKNOWN', 'initial-image-key'],
  [200, 'unknown', 'IMAGE_SUBMISSION_UNKNOWN', 'req-onelink-malformed'],
] as const)(
  'logs one redacted HTTP %i sync submission and settles the public job as %s',
  async (httpStatus, status, errorCode, requestId) => {
    const f = await generationFixture();
    const logs = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const prompt = 'private image prompt';
      const message = '模型 upstream-private-name 不存在';
      const body =
        status === 'rejected'
          ? JSON.stringify({ error: { code: 'ola_api_error', message } })
          : message;
      f.transport.mockResolvedValueOnce(
        new Response(body, { status: httpStatus, headers: { 'x-request-id': requestId } }),
      );
      const service = await f.start();
      const { jobId } = await service.createImage(f.actor, randomUUID(), f.modelRef, { prompt });
      await vi.waitFor(async () => {
        const view = await service.getImage(f.actor, jobId);
        const { errorMessage, ...rest } = view;
        expect(rest).toMatchObject({ status, errorCode });
        expect(errorMessage).toBe(status === 'rejected' ? message : null);
        expect(JSON.stringify(rest)).not.toMatch(
          /initial-image-key|upstream-private-name|private image prompt/,
        );
      });
      const diagnostic = logs.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes(jobId));
      expect(diagnostic).toHaveLength(1);
      expect(JSON.parse(diagnostic[0]!)).toEqual({
        timestamp: expect.any(String),
        level: 'warn',
        service: 'app',
        component: 'generation-executor',
        event: 'IMAGE_SYNC_SUBMIT_FAILED',
        jobId,
        driver: 'openai-images',
        httpStatus,
        errorCode,
        ...(requestId === 'initial-image-key' ? {} : { requestId }),
      });
      expect(f.transport).toHaveBeenCalledOnce();
    } finally {
      logs.mockRestore();
      await f.close();
    }
  },
);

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
      expect(f.objects.putImage).toHaveBeenCalledTimes(2);
      expect(vi.mocked(f.objects.putImage!).mock.calls.map(([key]) => key.split('/')[1])).toEqual([
        'derived',
        'thumbnails',
      ]);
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

it.each(['materializing', 'materialization_failed'] as const)(
  'recovers a historical async %s checkpoint after the query deadline without another POST or GET',
  async (state) => {
    const f = await generationFixture();
    try {
      const job = await f.admit(randomUUID(), 'historical async receipt', { async: true }, true);
      const ready = (await f.store.claim())!;
      await f.store.submitting(ready);
      await f.store.submitted(ready, 'original-upstream-task');
      await f.pool.query('UPDATE mio_image_jobs SET next_query_at=now() WHERE id=$1', [job.jobId]);
      const waiting = (await f.store.claim())!;
      const row = (await f.store.beginQuery(waiting))!;
      const saved = await f.files.receive(
        row.id,
        row.command.messageId,
        1,
        [{ base64: f.bytes.toString('base64') }],
        'png',
      );
      await f.store.checkpoint(row, saved.ref);
      if (state === 'materialization_failed') await f.store.terminal(row, state, null, null);
      await f.pool.query(
        "UPDATE mio_image_jobs SET async_deadline=now()-interval '1 second' WHERE id=$1",
        [row.id],
      );
      const service = await f.start();
      if (state === 'materialization_failed') {
        expect((await service.getImage(f.actor, job.jobId)).recoverable).toBe(true);
        await service.recoverImage(f.actor, job.jobId);
      }
      await vi.waitFor(
        async () => expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
        { timeout: 6000 },
      );
      expect((await service.getImage(f.actor, job.jobId)).assetIds).toHaveLength(1);
      expect(
        (await f.pool.query('SELECT query_attempt FROM mio_image_jobs WHERE id=$1', [job.jobId]))
          .rows[0].query_attempt,
      ).toBe(1);
      expect(f.asyncTransport.submit).not.toHaveBeenCalled();
      expect(f.asyncTransport.query).not.toHaveBeenCalled();
      expect(f.transport).not.toHaveBeenCalled();
      expect([...f.stored.values()][0]!.bytes).toEqual(f.bytes);
    } finally {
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

it.each(['file', 'directory'] as const)(
  'a synchronous %s I/O failure affects only its own job',
  async (failure) => {
    const f = await generationFixture();
    const original = await vi.importActual<typeof fs>('node:fs/promises');
    const diskError = Object.assign(new Error('fixture disk fault'), { code: 'ENOSPC' });
    let failed = false;
    const opened = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const file = await original.open(...args);
      if (failure === 'file' && !failed && String(args[0]).endsWith('.png')) {
        failed = true;
        vi.spyOn(file, 'writeFile').mockRejectedValueOnce(diskError);
      }
      return file;
    });
    const mkdir = vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
      if (failure === 'directory' && !failed && String(args[0]).startsWith(f.directory + '/')) {
        failed = true;
        throw diskError;
      }
      return original.mkdir(...args);
    });
    try {
      const service = await f.start();
      const requestId = randomUUID();
      const job = await service.createImage(f.actor, requestId, f.modelRef, {
        prompt: 'disk fault',
      });
      await vi.waitFor(
        async () =>
          expect(await service.getImage(f.actor, job.jobId)).toMatchObject({
            status: 'failed',
            errorCode: 'IMAGE_STORAGE_UNAVAILABLE',
            recoverable: false,
          }),
        { timeout: 6000 },
      );
      expect(failed).toBe(true);
      expect(
        (await service.createImage(f.actor, requestId, f.modelRef, { prompt: 'disk fault' })).jobId,
      ).toBe(job.jobId);
      // A flag written by the prior release no longer blocks any admissions.
      await f.pool.query('UPDATE mio_image_executions SET storage_failed=true WHERE job_id=$1', [
        job.jobId,
      ]);
      const next = await service.createImage(f.actor, randomUUID(), f.modelRef, {
        prompt: 'subsequent',
      });
      await vi.waitFor(
        async () => expect((await service.getImage(f.actor, next.jobId)).status).toBe('completed'),
        { timeout: 6000 },
      );
      await f.stop();
      const restarted = await f.start();
      const after = await restarted.createImage(f.actor, randomUUID(), f.modelRef, {
        prompt: 'after restart',
      });
      await vi.waitFor(
        async () =>
          expect((await restarted.getImage(f.actor, after.jobId)).status).toBe('completed'),
        { timeout: 6000 },
      );
      expect(f.transport).toHaveBeenCalledTimes(3);
      expect(opened.mock.calls.some(([key]) => String(key).includes('.write-'))).toBe(false);
    } finally {
      opened.mockRestore();
      mkdir.mockRestore();
      await f.close();
    }
  },
);

it('retains a committed output while a recovered second output fails HEAD', async () => {
  const f = await generationFixture();
  const put = f.objects.putImage!;
  const accept = vi.spyOn(f.store, 'acceptOutputs');
  const release = Promise.withResolvers<void>();
  let rejectSecond = true;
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
    expect(f.objects.head).toHaveBeenCalledWith(first.key, expect.any(AbortSignal));
    expect(f.objects.head).toHaveBeenCalledWith(second.key, expect.any(AbortSignal));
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
    await f.service.recoverImage(f.actor, job.jobId);
    await vi.waitFor(
      async () => expect((await f.service.getImage(f.actor, job.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    const result = await f.service.getImage(f.actor, job.jobId);
    expect(result.outputs.map((output) => output.index)).toEqual([0, 1]);
    expect(result.assetIds[0]).toBe(partial.assetIds[0]);
    expect(f.objects.putImage).toHaveBeenCalledTimes(putCount);
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(f.stored.size).toBe(4);
    expect([...f.stored.keys()].filter((key) => key.startsWith('mio/derived/'))).toHaveLength(2);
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
    expect(f.objects.putImage).toHaveBeenCalledTimes(2);
    expect(vi.mocked(f.objects.putImage!).mock.calls.map(([key]) => key.split('/')[1])).toEqual([
      'derived',
      'thumbnails',
    ]);
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect((await f.service.getImage(f.actor, job.jobId)).assetIds).toHaveLength(1);
    expect(f.stored.size).toBe(2);
    expect((await f.pool.query('SELECT 1 FROM mio_asset_thumbnails')).rowCount).toBe(0);
    expect([...f.stored.values()][0]!.bytes).toEqual(f.bytes);
  } finally {
    await f.close();
  }
});

it.each(['async', 'sync-json', 'multipart'] as const)(
  'sends one physical %s image POST when Fetch sees a 421 response',
  async (mode) => {
    const f = await generationFixture('image-kling-v3');
    const received: { method?: string; contentType?: string; body: Buffer }[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      received.push({
        method: request.method!,
        contentType: request.headers['content-type']!,
        body: Buffer.concat(chunks),
      });
      response.writeHead(421).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    const actualFetch = globalThis.fetch;
    const native = vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
      expect(new URL(String(url)).origin).toBe('https://api.onelinkai.cloud');
      return actualFetch('http://127.0.0.1:' + address.port, options);
    });
    try {
      const source = mode === 'multipart' ? await f.addImageSource() : undefined;
      const service = await f.start({});
      const prompt = 'strictly one generation POST';
      const job = await service.createImage(
        f.actor,
        randomUUID(),
        mode === 'async' ? f.asyncModelRef : f.modelRef,
        {
          prompt,
          ...(mode === 'async' ? { async: true } : {}),
          ...(source ? { operation: 'edit', imageAssetId: source.assetId } : {}),
        },
      );
      await vi.waitFor(async () =>
        expect(await service.getImage(f.actor, job.jobId)).toMatchObject({
          status: 'unknown',
          errorCode: 'IMAGE_SUBMISSION_UNKNOWN',
          recoverable: false,
        }),
      );
      expect(native).toHaveBeenCalledOnce();
      expect(received).toHaveLength(1);
      const post = received[0]!;
      expect(post.method).toBe('POST');
      if (mode === 'multipart') {
        expect(post.contentType).toMatch(/^multipart\/form-data; boundary=/);
        const response = new Response(new Uint8Array(post.body), {
          headers: { 'content-type': post.contentType! },
        });
        const form = await response.formData();
        expect(form.get('prompt')).toBe(prompt);
        expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(f.bytes);
      } else {
        expect(post.contentType).toBe('application/json');
        expect(JSON.parse(post.body.toString()).prompt).toBe(prompt);
      }
      await f.stop();
      await f.start({});
      await expect(f.service.recoverImage(f.actor, job.jobId)).rejects.toMatchObject({
        code: 'RESULT_CONFLICT',
      });
      expect(received).toHaveLength(1);
    } finally {
      native.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await f.close();
    }
  },
);

it('adopts an exact historical COS receipt even when its original local file is missing', async () => {
  const f = await generationFixture();
  try {
    const job = await f.admit(randomUUID(), 'legacy confirmed receipt');
    const row = (await f.store.claim())!;
    const { checkpoint } = await f.files.receive(
      row.id,
      row.command.messageId,
      1,
      [{ base64: f.bytes.toString('base64') }],
      'png',
    );
    const key = imageOutputKey(row.id, 0, randomUUID(), 'png');
    const sha256 = checkpoint.images[0]!.sha256;
    const signal = AbortSignal.timeout(1000);
    checkpoint.outputs[0] = await f.objects.putImage!(key, f.bytes, 'png', sha256, signal);
    checkpoint.attemptedKeys[0] = [key];
    const ref = await f.files.save(checkpoint);
    await f.store.checkpoint(row, ref);
    await f.store.terminal(row, 'materialization_failed', null, null);
    await fs.unlink(join(f.directory, checkpoint.images[0]!.file));
    const service = await f.start();
    expect((await service.getImage(f.actor, job.jobId)).recoverable).toBe(true);
    await service.recoverImage(f.actor, job.jobId);
    await vi.waitFor(async () =>
      expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
    );
    expect(f.objects.head).toHaveBeenCalledWith(key, expect.any(AbortSignal));
    expect(f.objects.putImage).toHaveBeenCalledOnce();
    expect(f.transport).not.toHaveBeenCalled();
    expect(
      (
        await f.pool.query('SELECT width,height FROM mio_asset_history WHERE business_task_id=$1', [
          job.jobId,
        ])
      ).rows,
    ).toEqual([{ width: null, height: null }]);
  } finally {
    await f.close();
  }
});
