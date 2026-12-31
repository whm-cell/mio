import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { CanvasDocument, CanvasRecord, ClipSegment } from '../../src/canvas/contracts.ts';
import { uploadSamples } from '../asset-library/uploads-fixture.ts';
import { document, node } from './fixture.ts';
import { expect, onTestFinished } from 'vitest';
import { Journal } from '../../compute/src/adapters/journal.ts';
import { executeMedia } from '../../compute/src/media-executor.ts';
import { MediaWorker } from '../../compute/src/media-worker.ts';
import { ResourceSlots } from '../../compute/src/resource-slots.ts';
import { migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { dramaFixture } from '../drama/fixture.ts';

/** Feed the plugin's captured commands to the worker using the same isolated objects on both sides. */
export async function clipMediaFixture(archives = false) {
  const f = await dramaFixture({ imports: true, media: true, materials: true, exports: archives });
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

export const photo = {
  id: 'one',
  sourceId: 'photo',
  type: 'image',
  track: 'V1',
  start: 0,
  duration: 0.4,
} as const;
export const caption = {
  id: 'caption',
  sourceId: null,
  type: 'subtitle',
  track: 'S1',
  start: 0,
  duration: 0.8,
  text: 'Title',
} as const;
export function draft(
  inputs: [CanvasRecord, string][],
  segments: readonly ClipSegment[],
  aspectRatio: '5:4' | '1:1' = '5:4',
): CanvasDocument {
  const sources = inputs.map(([{ id }, key]) => ({ sourceId: id, key }));
  return {
    ...document([
      ...inputs.map(([record]) => record),
      node('cut', 'clip', {
        clip: { sources, segments, aspectRatio, resolution: '720p' },
        referenceInputs: sources.map(({ sourceId }, slot) => ({ sourceId, slot })),
      }),
    ]),
    businessBindings: inputs.map(([{ id, props }], order) => ({
      id,
      fromId: id,
      toId: 'cut',
      order,
      enabled: true,
      role: props.nodeType === 'text' ? 'prompt' : 'reference',
    })),
  };
}

export async function json(pending: Promise<Response>, status = 200) {
  const response = await pending;
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json();
}

type ClipFixture = Awaited<ReturnType<typeof clipMediaFixture>>['f'];
export async function editor(f: ClipFixture, firstCanvasId: string, owner: string) {
  const canvas = '/api/v1/canvases/' + firstCanvasId;
  const token = randomUUID();
  expect(await json(f.api(canvas + '/edit-lease', { action: 'acquire', token }, owner))).toEqual({
    granted: true,
  });
  const read = (path = '') => json(f.api(canvas + path, undefined, owner));
  const write = (path: string, body: unknown, method = 'POST') =>
    f.api(canvas + path, body, owner, method, { 'X-Canvas-Editor': token });
  const patch = (baseRevision: number, doc: CanvasDocument) =>
    json(write('', { requestId: randomUUID(), baseRevision, document: doc }, 'PATCH'));
  return { canvas, read, write, patch };
}

export async function project(archives = false) {
  const { f, worker } = await clipMediaFixture(archives);
  const owner = f.owner.cookie;
  const { projectId, firstCanvasId } = await json(
    f.api('/api/v1/canvas-projects', { requestId: randomUUID(), name: '剪辑' }, owner),
    201,
  );
  const renders = () =>
    f.mediaCommands.filter((command) => command.operation === 'composition.render');
  const png = (await uploadSamples())[2]!;
  const assetId = await f.uploadOriginal(png.filename, png.contentType, png.bytes);
  return {
    f,
    worker,
    owner,
    projectId,
    firstCanvasId,
    renders,
    assetId,
    ...(await editor(f, firstCanvasId, owner)),
  };
}
