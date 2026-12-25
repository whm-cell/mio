import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { onTestFinished } from 'vitest';
import { Journal } from '../../compute/src/adapters/journal.ts';
import { executeMedia } from '../../compute/src/media-executor.ts';
import { MediaWorker } from '../../compute/src/media-worker.ts';
import { ResourceSlots } from '../../compute/src/resource-slots.ts';
import { migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { dramaFixture } from '../drama/fixture.ts';

/** Feed the plugin's captured commands to the worker using the same isolated objects on both sides. */
export async function clipMediaFixture() {
  const f = await dramaFixture({ imports: true, media: true, materials: true });
  onTestFinished(f.close);
  await migrateCanvasSchema(f.database.url);
  await f.reload();
  const root = await mkdtemp(join(tmpdir(), 'mio-canvas-clip-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const journal = new Journal(root, 'canvas-clip', true);
  onTestFinished(() => journal.close());
  const worker = new MediaWorker(
    {
      async downloadMedia(input, files, name, signal) {
        const bytes = await f.objects.readMedia(input.key, input.etag, input.sizeBytes, signal);
        return files.receive(name, Readable.from(bytes), input.sizeBytes, signal);
      },
      async uploadMedia(key, files, name, _expected, contentType, signal) {
        const bytes = await readFile(files.path(name), { signal });
        if (f.stored.has(key)) throw new Error('STORAGE_OBJECT_EXISTS');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const etag = randomUUID();
        f.stored.set(key, { bytes, etag, sha256, contentType });
        return { etag };
      },
      async headMedia(key) {
        const object = f.stored.get(key);
        return object
          ? { sizeBytes: object.bytes.length, etag: object.etag, sha256: object.sha256 }
          : null;
      },
      async verifyMedia(key, etag, size, sha256) {
        const object = f.stored.get(key);
        return object?.etag === etag && object.bytes.length === size && object.sha256 === sha256;
      },
    },
    { publishMedia: f.receiveMedia },
    journal,
    root,
    executeMedia,
    AbortSignal.timeout(60_000),
    new ResourceSlots(),
  );
  onTestFinished(() => worker.close());
  return { f, worker };
}
