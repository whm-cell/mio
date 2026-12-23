import { randomUUID } from 'node:crypto';
import { readFile, readdir, rmdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { collectDeletedAccountAssets } from '../../src/assets/account-deletion.ts';
import { createAssetGc } from '../../src/assets/gc.ts';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { generationFixture } from './fixture.ts';
import type { ImageResult } from '../../src/integrations/onelink/shared/index.ts';
import type { GenerationTransports } from '../../src/generations/image/runner.ts';

function imageResult(bytes: Uint8Array): ImageResult {
  return { download: async (consume) => consume(new Response(Buffer.from(bytes))) };
}

it.each([1, 4])(
  'streams %i async images with a two-image concurrency cap and no usable disk',
  async (requested) => {
    const f = await generationFixture('image-kling-v3', { discover: requested > 1 });
    const downloadGate = Promise.withResolvers<void>();
    const putGate = Promise.withResolvers<void>();
    let downloading = 0;
    let uploading = 0;
    let peakDownloads = 0;
    let peakPuts = 0;
    try {
      const sizes = Array.from({ length: requested }, (_, index) => ({
        width: index + 2,
        height: index + 7,
      }));
      const bytes = await Promise.all(
        sizes.map(({ width, height }) =>
          sharp({ create: { width, height, channels: 3, background: 'blue' } })
            .png()
            .toBuffer(),
        ),
      );
      f.asyncTransport.query.mockResolvedValue({
        state: 'returned',
        upstreamTaskId: 'original-upstream-task',
        images: bytes.map((image) => ({
          download: async (consume) => {
            peakDownloads = Math.max(peakDownloads, ++downloading);
            try {
              await downloadGate.promise;
              await consume(new Response(new Uint8Array(image)));
            } finally {
              downloading--;
            }
          },
        })),
      });
      const put = f.objects.putImage!;
      f.objects.putImage = vi.fn<typeof put>(async (...args) => {
        peakPuts = Math.max(peakPuts, ++uploading);
        try {
          await putGate.promise;
          return await put(...args);
        } finally {
          uploading--;
        }
      });
      const service = await f.start();
      // Any per-job local read or write now fails; the valid async path must ignore the volume.
      await rmdir(f.directory);
      await writeFile(f.directory, 'disk fault fixture');
      const job = await service.createImage(
        f.actor,
        randomUUID(),
        requested === 1 ? 'onelink:image:image-kling-v3' : f.asyncModelRef,
        { prompt: 'direct original', n: requested },
        'workbench',
      );
      expect(job.recoverable).toBe(false);
      const concurrency = Math.min(2, requested);
      await vi.waitFor(() => expect(downloading).toBe(concurrency), { timeout: 7000 });
      downloadGate.resolve();
      await vi.waitFor(() => expect(uploading).toBe(concurrency));
      putGate.resolve();
      await vi.waitFor(
        async () => expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
        { timeout: 7000 },
      );
      expect(peakDownloads).toBe(concurrency);
      expect(peakPuts).toBe(concurrency);
      expect(await readFile(f.directory, 'utf8')).toBe('disk fault fixture');
      expect(f.objects.head).not.toHaveBeenCalled();
      expect(f.objects.putImage).toHaveBeenCalledTimes(requested * 2);
      expect(f.objects.readImage).not.toHaveBeenCalled();
      const thumbnails = await f.pool.query(
        `SELECT t.width,t.height FROM mio_asset_thumbnails t JOIN mio_image_outputs o ON t.asset_id=o.asset_id
         WHERE o.job_id=$1 AND t.thumbnail_key='mio/thumbnails/'||o.asset_id||'.webp' ORDER BY o.output_index`,
        [job.jobId],
      );
      expect(thumbnails.rows).toEqual(sizes);
      for (const [, , , , , acl] of vi.mocked(f.objects.putImage!).mock.calls)
        expect(acl).toBe('private');
      expect(f.asyncTransport.submit).toHaveBeenCalledOnce();
      expect(f.asyncTransport.query).toHaveBeenCalledOnce();
      const result = await f.pool.query(
        'SELECT width,height FROM mio_asset_history WHERE business_task_id=$1 ORDER BY output_index',
        [job.jobId],
      );
      expect(result.rows).toEqual(sizes);
      if (requested === 1) {
        // The platform model is usable before the owner discovers it, including runtime verification.
        expect((await f.pool.query('SELECT 1 FROM mio_provider_models')).rowCount).toBe(0);
        const { rows } = await f.pool.query(
          `SELECT source_snapshot->>'modelRef' AS model_ref
           FROM mio_asset_history WHERE business_task_id=$1`,
          [job.jobId],
        );
        expect(rows).toEqual([{ model_ref: f.asyncModelRef }]);
        await vi.waitFor(async () => {
          const actual = await f.pool.query(
            `SELECT v.raw_model_id,v.verification_status,v.tested_tuple
             FROM mio_provider_model_verifications v JOIN mio_provider_configs c ON c.id=v.provider_id
             WHERE c.owner_id=$1 AND v.operation='image.generate'`,
            [f.actor.userId],
          );
          expect(actual.rows).toMatchObject([
            {
              raw_model_id: 'image-kling-v3',
              verification_status: 'verified',
              tested_tuple: { catalogVersion: null, profile: 'kling-images' },
            },
          ]);
        });
      }
      expect(
        [...f.stored]
          .filter(([key]) => key.startsWith('mio/derived/'))
          .map(([, image]) => image.bytes),
      ).toEqual(bytes);
    } finally {
      downloadGate.resolve();
      putGate.resolve();
      await f.close();
    }
  },
);

it.each([
  [1, 'partial', null],
  [0, 'failed', 'IMAGE_DOWNLOAD_FAILED'],
] as const)(
  'settles an exhausted download budget with %i registered images and no checkpoint',
  async (successes, status, errorCode) => {
    const f = await generationFixture('image-kling-v3');
    const broken: ImageResult = {
      download: async (consume) =>
        consume(
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error('download interrupted'));
              },
            }),
          ),
        ),
    };
    f.asyncTransport.query.mockResolvedValueOnce({
      state: 'returned',
      upstreamTaskId: 'original-upstream-task',
      images: [successes ? imageResult(f.bytes) : broken, broken],
    });
    const job = await f.admit(randomUUID(), 'bounded partial stream', { async: true, n: 2 }, true);
    await f.pool.query('UPDATE mio_image_jobs SET async_max_queries=1 WHERE id=$1', [job.jobId]);
    try {
      const service = await f.start();
      await vi.waitFor(
        async () => {
          const view = await service.getImage(f.actor, job.jobId);
          expect(view).toMatchObject({ status, errorCode, recoverable: false });
          expect(view.outputs).toHaveLength(successes);
        },
        { timeout: 7000 },
      );
      expect(f.asyncTransport.submit).toHaveBeenCalledOnce();
      expect(f.asyncTransport.query).toHaveBeenCalledOnce();
      expect(await readdir(f.directory)).toEqual([]);
      expect(f.objects.head).not.toHaveBeenCalled();
      expect(
        (
          await f.pool.query('SELECT phase,checkpoint FROM mio_image_executions WHERE job_id=$1', [
            job.jobId,
          ])
        ).rows,
      ).toEqual([{ phase: 'done', checkpoint: null }]);
    } finally {
      await f.close();
    }
  },
);

it.each(['download', 'upload'] as const)(
  'retries a default Kling %s in three seconds and skips registered indices across restart',
  async (fault) => {
    const f = await generationFixture('image-kling-v3');
    const transport = vi.fn<typeof fetch>().mockImplementation(async (_url, options) =>
      options?.method === 'POST'
        ? Response.json({ code: 0, data: { task_id: 'original-task' } })
        : Response.json({
            code: 0,
            data: {
              task_id: 'original-task',
              task_status: 'succeed',
              task_result: {
                images: [
                  { url: 'https://cdn.kling.example/first.png' },
                  { url: 'https://cdn.kling.example/second.png' },
                ],
              },
            },
          }),
    );
    let interrupted = true;
    const downloaded = vi.fn();
    const logs = vi.spyOn(process.stdout, 'write');
    const download: NonNullable<GenerationTransports['download']> = async (
      url,
      _signal,
      consume,
    ) => {
      downloaded(url);
      await delay(30);
      return consume(
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              await delay(60);
              if (fault === 'download' && url.pathname.endsWith('/second.png') && interrupted) {
                controller.error(new Error('second download interrupted'));
                return;
              }
              controller.enqueue(f.bytes);
              controller.close();
            },
          }),
        ),
      );
    };
    if (fault === 'upload') {
      const put = f.objects.putImage!;
      f.objects.putImage = vi.fn<typeof put>(async (...args) => {
        if (args[0].includes('/images/1-') && interrupted) throw new Error('fixture COS outage');
        return put(...args);
      });
    }
    const job = await f.admit(randomUUID(), 'default URL restart', { async: true, n: 2 }, true);
    try {
      await f.pool.query(
        "UPDATE mio_image_jobs SET created_at=now()-interval '90 seconds' WHERE id=$1",
        [job.jobId],
      );
      await f.start({ transport, download });
      await vi.waitFor(
        async () => {
          expect(downloaded).toHaveBeenCalledTimes(2);
          const first = (
            await f.pool.query(
              `SELECT j.state,j.error_code,e.phase,e.checkpoint,
            extract(epoch FROM (j.next_query_at-statement_timestamp()))::double precision AS wait_seconds
            FROM mio_image_jobs j JOIN mio_image_executions e ON e.job_id=j.id WHERE j.id=$1`,
              [job.jobId],
            )
          ).rows[0];
          expect(first).toMatchObject({
            state: 'processing',
            phase: 'waiting',
            checkpoint: null,
            error_code:
              fault === 'download' ? 'IMAGE_DOWNLOAD_FAILED' : 'IMAGE_STORAGE_UNAVAILABLE',
          });
          expect(first.wait_seconds).toBeGreaterThan(2);
          expect(first.wait_seconds).toBeLessThanOrEqual(3);
          expect(
            (await f.service.getImage(f.actor, job.jobId)).outputs.map(({ index }) => index),
          ).toEqual([0]);
        },
        { timeout: 5000 },
      );
      const firstStep = logs.mock.calls
        .map(([line]) => String(line))
        .find((line) => line.includes('"event":"IMAGE_ASYNC_STEP"') && line.includes(job.jobId));
      expect(firstStep).toBeDefined();
      const diagnostics = JSON.parse(firstStep!);
      expect(diagnostics).toMatchObject({
        jobId: job.jobId,
        queryAttempt: 1,
        httpStatus: 200,
        upstreamCode: 0,
        queryOutcome: 'returned',
        totalBytes: f.bytes.length * (fault === 'download' ? 1 : 2),
      });
      for (const name of ['queryMs', 'downloadMs', 'downloadTtfbMs', 'downloadBodyMs', 'cosPutMs'])
        expect(Number.isSafeInteger(diagnostics[name]) && diagnostics[name] >= 0).toBe(true);
      expect(diagnostics.downloadTtfbMs).toBeGreaterThanOrEqual(50);
      expect(diagnostics.downloadBodyMs).toBeGreaterThanOrEqual(110);
      expect(firstStep).not.toMatch(
        /https:|original-task|initial-image-key|default URL restart|interrupted/,
      );
      await f.stop();
      interrupted = false;
      await f.pool.query('UPDATE mio_image_jobs SET next_query_at=now() WHERE id=$1', [job.jobId]);
      const service = await f.start({ transport, download });
      await vi.waitFor(
        async () => expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
        { timeout: 10000 },
      );
      const result = await service.getImage(f.actor, job.jobId);
      expect(result.outputs).toHaveLength(2);
      expect(downloaded.mock.calls.map(([url]) => String(url))).toEqual([
        'https://cdn.kling.example/first.png',
        'https://cdn.kling.example/second.png',
        'https://cdn.kling.example/second.png',
      ]);
      expect(transport.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(
        1,
      );
      expect(
        [...f.stored]
          .filter(([key]) => key.startsWith('mio/derived/'))
          .map(([, image]) => image.bytes),
      ).toEqual([f.bytes, f.bytes]);
      expect(await readdir(f.directory)).toEqual([]);
      expect(f.objects.head).not.toHaveBeenCalled();
    } finally {
      logs.mockRestore();
      await f.close();
    }
  },
  15000,
);

it.each(['image-kling-v3', 'image-vidu-q2'] as const)(
  'preserves a valid sparse %s result when another URL returns malformed bytes',
  async (model) => {
    const f = await generationFixture(model);
    const kling = model === 'image-kling-v3';
    const results = [
      { url: 'https://cdn.example/invalid.png' },
      { url: 'https://cdn.example/valid.png' },
    ];
    const query = kling
      ? {
          code: 0,
          data: {
            task_id: 'original-task',
            task_status: 'success',
            task_result: { images: results },
          },
        }
      : { id: 'original-task', state: 'success', creations: results };
    const transport = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, options) =>
        Response.json(
          options?.method === 'POST'
            ? kling
              ? { code: 0, data: { task_id: 'original-task' } }
              : { task_id: 'original-task' }
            : query,
        ),
      );
    const downloaded = vi.fn();
    const download: NonNullable<GenerationTransports['download']> = async (
      url,
      _signal,
      consume,
    ) => {
      downloaded(url.href);
      return consume(new Response(url.pathname === '/valid.png' ? f.bytes : 'not image bytes'));
    };
    try {
      await f.pool.query(
        `UPDATE mio_provider_model_routes SET param_spec=param_spec||'{"maxN":2,"allowExplicitN":true}'
          WHERE raw_model_id=$1 AND operation='image.generate'`,
        [model],
      );
      const job = await f.admit(undefined, 'sparse result', { async: true, n: 2 }, true);
      const service = await f.start({ transport, download });
      await vi.waitFor(
        async () => {
          const view = await service.getImage(f.actor, job.jobId);
          expect(view).toMatchObject({ status: 'partial', recoverable: false });
          expect(view.outputs.map(({ index }) => index)).toEqual([1]);
        },
        { timeout: 7000 },
      );
      expect(transport.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET']);
      expect(downloaded.mock.calls.map(([url]) => url)).toEqual([
        'https://cdn.example/invalid.png',
        'https://cdn.example/valid.png',
      ]);
      expect(f.objects.putImage).toHaveBeenCalledTimes(2);
      expect([...f.stored.keys()].filter((key) => key.startsWith('mio/derived/'))).toHaveLength(1);
      expect(f.objects.head).not.toHaveBeenCalled();
      expect(await readdir(f.directory)).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

it.each(['PUT receipt', 'PG registration'] as const)(
  'hands an unregistered async COS key to exact-key deletion after a lost %s',
  async (fault) => {
    const f = await generationFixture();
    const put = f.objects.putImage!;
    if (fault === 'PUT receipt')
      f.objects.putImage = vi.fn<typeof put>(async (...args) => {
        await put(...args);
        throw new Error('acknowledgement lost');
      });
    const accept = vi.spyOn(f.store, 'acceptQueryOutputs');
    if (fault === 'PG registration') accept.mockRejectedValueOnce(new Error('PG unavailable'));
    try {
      const job = await f.admit(undefined, 'unregistered direct key', { async: true }, true);
      await f.pool.query('UPDATE mio_image_jobs SET async_max_queries=1 WHERE id=$1', [job.jobId]);
      const service = await f.start();
      await vi.waitFor(
        async () => expect((await service.getImage(f.actor, job.jobId)).status).toBe('failed'),
        { timeout: 9000 },
      );
      const view = await service.getImage(f.actor, job.jobId);
      expect(view).toMatchObject({ recoverable: false, assetIds: [], outputs: [] });
      expect(await readdir(f.directory)).toEqual([]);
      expect(f.objects.head).not.toHaveBeenCalled();
      expect(f.asyncTransport.submit).toHaveBeenCalledOnce();
      expect(f.asyncTransport.query).toHaveBeenCalledOnce();
      const [key] = f.stored.keys();
      expect(f.stored.size).toBe(fault === 'PUT receipt' ? 1 : 2);
      const unregistered = [...f.stored.keys()].filter((k) => k.startsWith('mio/thumbnails/'));
      expect(unregistered).toHaveLength(fault === 'PG registration' ? 1 : 0);
      expect(
        (
          await f.pool.query(
            'SELECT object_key,state FROM mio_asset_gc_objects WHERE owner_id=$1 ORDER BY object_key',
            [f.actor.userId],
          )
        ).rows,
      ).toEqual([
        { object_key: key, state: 'held' },
        ...unregistered.map((object_key) => ({ object_key, state: 'pending' })),
      ]);
      const finalized = new Date();
      await f.pool.query('INSERT INTO mio_closed_accounts(user_id,finalized_at) VALUES($1,$2)', [
        f.actor.userId,
        finalized,
      ]);
      const store = new AccountDomainStore(f.pool);
      const gc = createAssetGc(store, f.objects, false);
      await collectDeletedAccountAssets(
        store,
        gc,
        f.actor.userId,
        finalized,
        AbortSignal.timeout(3000),
        async () => {},
        () => service.drainAccount(f.actor.userId),
      );
      expect(
        (
          await f.pool.query('SELECT object_key FROM mio_asset_gc_requests WHERE owner_id=$1', [
            f.actor.userId,
          ])
        ).rows,
      ).toEqual([{ object_key: key }]);
      expect(
        (await f.pool.query('SELECT state FROM mio_asset_gc_objects WHERE object_key=$1', [key]))
          .rows,
      ).toEqual([{ state: 'pending' }]);
    } finally {
      accept.mockRestore();
      await f.close();
    }
  },
);
