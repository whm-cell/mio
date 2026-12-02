import { createHash } from 'node:crypto';
import { sha256Bytes } from '@mio/foundation/hash';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { CheckpointRef, ImageCheckpoint, SavedImage } from './execution.ts';
import { matchesImageSignature } from '../../integrations/onelink/shared/index.ts';
import type { ImageResult } from '../../integrations/onelink/shared/index.ts';

async function syncDirectory(directory: string): Promise<void> {
  const file = await open(directory, 'r');
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function durableWrite(path: string, bytes: Uint8Array): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

/** Raw bytes and a credential-free receipt are durable before PG points at them. */
export class GenerationFiles {
  private readonly root: string;

  constructor(directory: string) {
    this.root = resolve(directory);
  }

  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
  }

  private directory(jobId: string): string {
    if (!isUuidV4(jobId)) throw new Error('IMAGE_CHECKPOINT_INVALID');
    return join(this.root, jobId);
  }

  private async prepareDirectory(directory: string): Promise<void> {
    if (await mkdir(directory, { recursive: true, mode: 0o700 })) await syncDirectory(this.root);
  }

  private path(jobId: string, file: string): string {
    const directory = this.directory(jobId);
    const path = resolve(this.root, file);
    if (!path.startsWith(directory + sep)) throw new Error('IMAGE_CHECKPOINT_INVALID');
    return path;
  }

  async save(checkpoint: ImageCheckpoint): Promise<CheckpointRef> {
    const directory = this.directory(checkpoint.jobId);
    const revision = checkpoint.revision + 1;
    const bytes = Buffer.from(JSON.stringify({ ...checkpoint, revision }));
    const temporary = join(directory, 'receipt-' + createId() + '.tmp');
    try {
      await durableWrite(temporary, bytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error;
      await this.prepareDirectory(directory);
      await durableWrite(temporary, bytes);
    }
    await rename(temporary, join(directory, 'receipt.json'));
    await syncDirectory(directory);
    checkpoint.revision = revision;
    return {
      file: join(checkpoint.jobId, 'receipt.json'),
      sha256: sha256Bytes(bytes),
      revision,
    };
  }

  async receive(
    jobId: string,
    commandId: string,
    expectedCount: number,
    images: (ImageResult | null)[],
    defaultFormat: 'png' | 'jpeg' | 'webp',
  ): Promise<{ checkpoint: ImageCheckpoint; ref: CheckpointRef }> {
    const directory = this.directory(jobId);
    const previous = await this.load(jobId, commandId, expectedCount);
    if (previous?.checkpoint.receivedAll) return previous;
    const checkpoint: ImageCheckpoint = previous?.checkpoint ?? {
      version: 1,
      revision: 0,
      jobId,
      commandId,
      expectedCount,
      receivedAll: false,
      images: [],
      invalidIndices: [],
      outputs: {},
      attemptedKeys: {},
      attempts: 0,
      lastRecoverySequence: 0,
    };
    await this.prepareDirectory(directory);
    let ref = previous?.ref;
    const received = new Set(checkpoint.images.map((image) => image.index));
    const missing = Array.from({ length: expectedCount }, (_, index) => index).filter(
      (index) => !received.has(index) && !checkpoint.invalidIndices.includes(index),
    );
    for (const [position, index] of missing.entries()) {
      const image = images[index];
      let saved: SavedImage | undefined;
      if (image && 'download' in image) {
        try {
          saved = await this.receiveDownloadedImage(jobId, index, image.download);
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'IMAGE_DOWNLOAD_FAILED' || !ref)
            throw error;
          return { checkpoint, ref };
        }
      } else if (image) {
        const bytes = Buffer.from(image.base64, 'base64');
        const format = image.format ?? defaultFormat;
        const file = join(jobId, index + '-' + createId() + '.' + format);
        await durableWrite(this.path(jobId, file), bytes);
        saved = { index, file, format, sizeBytes: bytes.length, sha256: sha256Bytes(bytes) };
      }
      if (saved) checkpoint.images.push(saved);
      else checkpoint.invalidIndices.push(index);
      checkpoint.receivedAll = position === missing.length - 1;
      ref = await this.save(checkpoint);
    }
    // A legacy receipt may already describe every position but lack the final marker.
    if (!checkpoint.receivedAll) {
      checkpoint.receivedAll = true;
      ref = await this.save(checkpoint);
    }
    return { checkpoint, ref: ref! };
  }

  private async receiveDownloadedImage(
    jobId: string,
    index: number,
    download: (consume: (response: Response) => Promise<void>) => Promise<void>,
  ): Promise<SavedImage | undefined> {
    const relative = join(jobId, index + '-' + createId() + '.download');
    const path = this.path(jobId, relative);
    const file = await open(path, 'wx', 0o600);
    let saved: SavedImage | undefined;
    let ioFailure: unknown;
    try {
      try {
        await download(async (response) => {
          if (!response.ok || !response.body) {
            await response.body?.cancel().catch(() => {});
            throw new Error('IMAGE_DOWNLOAD_FAILED');
          }
          const reader = response.body.getReader();
          const hash = createHash('sha256');
          const prefix = Buffer.alloc(12);
          let prefixSize = 0;
          let total = 0;
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              total += part.value.byteLength;
              if (total > 128 * 1024 * 1024) return;
              if (prefixSize < prefix.length) {
                const count = Math.min(prefix.length - prefixSize, part.value.byteLength);
                prefix.set(part.value.subarray(0, count), prefixSize);
                prefixSize += count;
              }
              hash.update(part.value);
              await file.writeFile(part.value).catch((error: unknown) => {
                ioFailure = error;
                throw error;
              });
            }
            const format = (['png', 'jpeg', 'webp'] as const).find((candidate) =>
              matchesImageSignature(prefix.subarray(0, prefixSize), `image/${candidate}`),
            );
            if (!format || !total) return;
            await file.sync().catch((error: unknown) => {
              ioFailure = error;
              throw error;
            });
            saved = { index, file: relative, format, sizeBytes: total, sha256: hash.digest('hex') };
          } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        });
      } catch {
        // Complete, durable bytes survive a late transport teardown error.
        if (!saved) throw ioFailure ?? new Error('IMAGE_DOWNLOAD_FAILED');
      }
      return saved;
    } finally {
      await file.close();
      if (!saved) await unlink(path);
    }
  }

  async load(
    jobId: string,
    commandId: string,
    expectedCount: number,
    expected?: CheckpointRef | null,
  ): Promise<{ checkpoint: ImageCheckpoint; ref: CheckpointRef } | undefined> {
    let bytes: Buffer;
    try {
      bytes = await readFile(join(this.directory(jobId), 'receipt.json'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const value = JSON.parse(bytes.toString('utf8')) as ImageCheckpoint;
    const sha256 = sha256Bytes(bytes);
    if (
      value.version !== 1 ||
      value.jobId !== jobId ||
      value.commandId !== commandId ||
      value.expectedCount !== expectedCount ||
      !Number.isSafeInteger(value.revision) ||
      !Array.isArray(value.images) ||
      !Array.isArray(value.invalidIndices) ||
      typeof value.outputs !== 'object' ||
      value.outputs === null ||
      typeof value.attemptedKeys !== 'object' ||
      value.attemptedKeys === null ||
      !Number.isSafeInteger(value.attempts) ||
      !Number.isSafeInteger(value.lastRecoverySequence) ||
      typeof value.receivedAll !== 'boolean' ||
      (expected &&
        (value.revision < expected.revision ||
          (value.revision === expected.revision && sha256 !== expected.sha256)))
    )
      throw new Error('IMAGE_CHECKPOINT_INVALID');
    const indices = new Set<number>();
    for (const image of value.images) {
      if (
        !Number.isSafeInteger(image.index) ||
        image.index < 0 ||
        image.index >= expectedCount ||
        indices.has(image.index) ||
        !['png', 'jpeg', 'webp'].includes(image.format) ||
        !Number.isSafeInteger(image.sizeBytes) ||
        image.sizeBytes < 1 ||
        !/^[a-f0-9]{64}$/.test(image.sha256)
      )
        throw new Error('IMAGE_CHECKPOINT_INVALID');
      this.path(jobId, image.file);
      indices.add(image.index);
    }
    return {
      checkpoint: value,
      ref: { file: join(jobId, 'receipt.json'), sha256, revision: value.revision },
    };
  }

  async read(jobId: string, image: SavedImage): Promise<Buffer> {
    const bytes = await readFile(this.path(jobId, image.file));
    if (bytes.length !== image.sizeBytes) throw new Error('IMAGE_CHECKPOINT_INVALID');
    return bytes;
  }

  async clean(checkpoint: ImageCheckpoint): Promise<void> {
    for (const image of checkpoint.images)
      await unlink(this.path(checkpoint.jobId, image.file)).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        },
      );
    await syncDirectory(this.directory(checkpoint.jobId));
  }
}
