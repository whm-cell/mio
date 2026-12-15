import COS from 'cos-nodejs-sdk-v5';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createCosStorage } from '../../src/integrations/cos.ts';
import { generationFixture } from './fixture.ts';

it.each(['valid', 'thumbnail', 'length', 'digest', 'etag', 'key', 'status'])(
  'adopts only matching successful COS PUT receipts without HEAD: %s',
  async (mutation) => {
    const f = await generationFixture();
    const accept = f.store.acceptOutputs.bind(f.store);
    const first = Promise.withResolvers<Parameters<typeof accept>>();
    const release = Promise.withResolvers<void>();
    const checkpoint = vi
      .spyOn(f.store, 'acceptOutputs')
      .mockImplementationOnce(async (...args) => {
        first.resolve(args);
        await release.promise;
        return accept(...args);
      });
    const objects = new Map<string, { bytes: Buffer; sha256: string }>();
    const put = vi.spyOn(COS.prototype, 'putObject').mockImplementation(async (parameters) => {
      const chunks: Buffer[] = [];
      for await (const chunk of parameters.Body as Readable) chunks.push(Buffer.from(chunk));
      objects.set(parameters.Key, {
        bytes: Buffer.concat(chunks),
        sha256: parameters['x-cos-meta-sha256']!,
      });
      if (mutation === 'thumbnail' && parameters.Key.startsWith('mio/thumbnails/'))
        throw new Error('thumbnail PUT acknowledgement lost');
      return {
        statusCode: mutation === 'status' ? 201 : 200,
        ETag: mutation === 'etag' ? '"invalid etag"' : '"actual-put-etag"',
        Location: '',
      };
    });
    const head = vi.spyOn(COS.prototype, 'headObject').mockImplementation(async ({ Key }) => {
      const object = objects.get(Key)!;
      return {
        ETag: '"actual-put-etag"',
        headers: {
          'content-length': String(object.bytes.length),
          'x-cos-meta-sha256': object.sha256,
        },
      };
    });
    const storage = createCosStorage({
      databaseURL: 'postgresql://fixture.invalid/media',
      bucket: 'mio-test-1234567890',
      region: 'ap-shanghai',
      secretId: 'fixture',
      secretKey: 'fixture',
    });
    f.objects.head = storage.head;
    f.objects.putImage = async (...args) => {
      const output = await storage.putImage!(...args);
      return {
        ...output,
        ...(mutation === 'key' ? { key: 'unexpected-key' } : {}),
        ...(mutation === 'length' ? { sizeBytes: output.sizeBytes + 1 } : {}),
        ...(mutation === 'digest' ? { sha256: '0'.repeat(64) } : {}),
      };
    };
    try {
      const service = await f.start();
      const job = await service.createImage(f.actor, randomUUID(), f.modelRef, {
        prompt: 'two originals',
        n: 2,
      });
      await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce(), { timeout: 6000 });
      const [, outputs, state] = await first.promise;
      const published = mutation === 'valid' || mutation === 'thumbnail';
      expect(state).toBe(published ? 'completed' : 'materializing');
      expect(f.transport).toHaveBeenCalledTimes(1);
      if (published) {
        expect(outputs).toHaveLength(2);
        expect(put).toHaveBeenCalledTimes(4);
        expect(put.mock.calls.filter(([p]) => p.Key.startsWith('mio/derived/'))).toHaveLength(2);
        expect(
          put.mock.calls.filter(
            ([p]) =>
              p.Key.startsWith('mio/thumbnails/') &&
              p.ACL === 'private' &&
              p.ContentType === 'image/webp',
          ),
        ).toHaveLength(2);
        expect(f.objects.readImage).not.toHaveBeenCalled();
        expect(outputs.map(({ width, height, etag }) => ({ width, height, etag }))).toEqual([
          { width: 3, height: 2, etag: '"actual-put-etag"' },
          { width: 3, height: 2, etag: '"actual-put-etag"' },
        ]);
      } else {
        expect(outputs).toEqual([]);
        expect(
          (
            await f.pool.query(
              "SELECT count(*) FROM mio_assets WHERE owner_id=$1 AND state='ready'",
              [f.actor.userId],
            )
          ).rows[0].count,
        ).toBe('0');
      }
      expect(head).not.toHaveBeenCalled();
      // Stop before a recovery pass can reconcile the recorded keys.
      const closing = service.close();
      release.resolve();
      await closing;
      expect(
        (await f.pool.query('SELECT count(*) FROM mio_image_outputs WHERE job_id=$1', [job.jobId]))
          .rows[0].count,
      ).toBe(published ? '2' : '0');
      expect((await f.pool.query('SELECT * FROM mio_asset_thumbnails')).rowCount).toBe(
        mutation === 'valid' ? 2 : 0,
      );
    } finally {
      release.resolve();
      await f.close();
      put.mockRestore();
      head.mockRestore();
    }
  },
  15000,
);
