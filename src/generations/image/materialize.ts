import { createHash } from 'node:crypto';
import { monotonicMs } from '@mio/foundation/time';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import { validObjectETag, waitForObjectHead } from '../../assets/contracts.ts';
import {
  matchesImageSignature,
  retryableImageHttpStatus,
} from '../../integrations/onelink/shared/index.ts';
import type { ImageResult } from '../../integrations/onelink/shared/index.ts';
import { imageOutputIndex, imageOutputKey } from './contracts.ts';
import type { GenerationFiles } from './files.ts';
import type { GenerationStore, MaterializedImage } from './store.ts';
import type { createImageDecoder } from './decode.ts';

type DecodeImage = ReturnType<typeof createImageDecoder>;
type ImageFormat = SavedImage['format'];

const MAX_IMAGE_BYTES = 128 * 1024 * 1024;
import type {
  GeneratedObject,
  CheckpointRef,
  GenerationExecution,
  GenerationObjects,
  ImageCheckpoint,
  ImageQueryOutcome,
  SavedImage,
} from './execution.ts';

const log = createLogger('app', 'generation-executor');

function warnAspectRatioMismatch(
  row: GenerationExecution,
  { width: actualWidth, height: actualHeight }: Pick<GeneratedObject, 'width' | 'height'>,
): void {
  const { model, aspect_ratio: requestedAspectRatio, size } = row.command.input;
  if (
    typeof requestedAspectRatio !== 'string' ||
    actualWidth === undefined ||
    actualHeight === undefined
  )
    return;
  const ratio = /^(\d*)(?:\.(\d+))?:(\d*)(?:\.(\d+))?$/.exec(requestedAspectRatio);
  if (!ratio) return;
  const [, wholeWidth = '', fractionWidth = '', wholeHeight = '', fractionHeight = ''] = ratio;
  const precision = Math.max(fractionWidth.length, fractionHeight.length);
  const requestedWidth = BigInt(wholeWidth + fractionWidth.padEnd(precision, '0'));
  const requestedHeight = BigInt(wholeHeight + fractionHeight.padEnd(precision, '0'));
  if (requestedWidth === 0n || requestedHeight === 0n) return;
  // Cross-multiply with exact integers to include both 15% boundaries in the tolerance.
  const actual = BigInt(actualWidth) * requestedHeight * 100n;
  const expected = BigInt(actualHeight) * requestedWidth;
  if (actual < expected * 85n || actual > expected * 115n)
    log.warn('IMAGE_OUTPUT_ASPECT_RATIO_MISMATCH', {
      jobId: row.id,
      model,
      requestedAspectRatio,
      requestedSize: size ?? null,
      actualWidth,
      actualHeight,
    });
}

async function cleanConfirmedFiles(
  id: string,
  checkpoint: ImageCheckpoint,
  ref: CheckpointRef,
  store: GenerationStore,
  files: GenerationFiles,
): Promise<void> {
  if (Object.values(checkpoint.attemptedKeys).some((keys) => keys.length > 1)) return;
  await files.clean(checkpoint);
  await store.markFilesCleaned(id, ref);
}

/** Rechecks the exact completed receipt before removing files left by an interrupted cleanup. */
export async function cleanCompletedGeneration(
  row: GenerationExecution,
  store: GenerationStore,
  files: GenerationFiles,
  head: GenerationObjects['head'],
  signal: AbortSignal,
): Promise<void> {
  if (!row.checkpoint) return;
  const saved = await files.load(
    row.id,
    row.command.messageId,
    row.command.input.n ?? 1,
    row.checkpoint,
  );
  if (
    !saved ||
    saved.ref.revision !== row.checkpoint.revision ||
    saved.ref.sha256 !== row.checkpoint.sha256 ||
    !saved.checkpoint.receivedAll ||
    saved.checkpoint.images.length !== saved.checkpoint.expectedCount ||
    saved.checkpoint.invalidIndices.length ||
    Object.keys(saved.checkpoint.outputs).length !== saved.checkpoint.expectedCount ||
    Object.values(saved.checkpoint.attemptedKeys).some((keys) => keys.length > 1)
  )
    return;
  for (const image of saved.checkpoint.images) {
    signal.throwIfAborted();
    const output = saved.checkpoint.outputs[image.index];
    if (
      !output ||
      imageOutputIndex(row.id, output.key, output.contentType) !== image.index ||
      output.sizeBytes !== image.sizeBytes ||
      output.sha256 !== image.sha256
    )
      return;
    // New receipts have dimensions from the same immutable bytes confirmed by PUT.
    if (output.width !== undefined && output.height !== undefined) continue;
    try {
      if (!matches(await head(output.key, signal), image, output.etag)) return;
    } catch (error) {
      signal.throwIfAborted();
      if (
        (error as { statusCode?: number } | null)?.statusCode !== HTTP_STATUS.NOT_FOUND ||
        !(await store.isOutputDeleted(row.owner_id, output.key))
      )
        throw error;
    }
  }
  signal.throwIfAborted();
  await cleanConfirmedFiles(row.id, saved.checkpoint, saved.ref, store, files);
}

function matches(
  actual: Awaited<ReturnType<GenerationObjects['head']>> | undefined,
  image: SavedImage,
  etag?: string,
): boolean {
  return (
    actual?.size === image.sizeBytes &&
    actual.sha256 === image.sha256 &&
    validObjectETag(actual.etag) &&
    (etag === undefined || actual.etag === etag)
  );
}

async function findAttempt(
  objects: GenerationObjects,
  keys: readonly string[],
  image: SavedImage,
  signal: AbortSignal,
): Promise<GeneratedObject | undefined> {
  for (const key of keys) {
    try {
      const head = await waitForObjectHead(() => objects.head(key, signal), signal);
      signal.throwIfAborted();
      if (!head) continue;
      if (!matches(head, image)) throw new Error('IMAGE_OUTPUT_MISMATCH');
      return {
        key,
        sizeBytes: image.sizeBytes,
        sha256: image.sha256,
        etag: head.etag,
        contentType: 'image/' + image.format,
      };
    } catch (error) {
      signal.throwIfAborted();
      if ((error as { statusCode?: number }).statusCode !== 404) throw error;
    }
  }
  return undefined;
}

async function putImage(
  objects: GenerationObjects,
  key: string,
  bytes: Buffer,
  format: ImageFormat,
  sha256: string,
  signal: AbortSignal,
): Promise<GeneratedObject> {
  signal.throwIfAborted();
  const uploaded = await objects.putImage!(key, bytes, format, sha256, signal, 'private');
  if (
    uploaded.key !== key ||
    uploaded.sizeBytes !== bytes.length ||
    uploaded.sha256 !== sha256 ||
    uploaded.contentType !== `image/${format}` ||
    !validObjectETag(uploaded.etag)
  )
    throw new Error('IMAGE_OUTPUT_MISMATCH');
  signal.throwIfAborted();
  return uploaded;
}

async function materializeImage(
  store: GenerationStore,
  owner: string,
  objects: GenerationObjects,
  files: GenerationFiles,
  checkpoint: ImageCheckpoint,
  image: SavedImage,
  key: string | undefined,
  decode: DecodeImage,
  signal: AbortSignal,
): Promise<MaterializedImage> {
  const saved = checkpoint.outputs[image.index];
  if (saved) {
    if (
      imageOutputIndex(checkpoint.jobId, saved.key, saved.contentType) !== image.index ||
      saved.sizeBytes !== image.sizeBytes ||
      saved.sha256 !== image.sha256 ||
      !validObjectETag(saved.etag)
    )
      throw new Error('IMAGE_OUTPUT_MISMATCH');
    const head = await waitForObjectHead(() => objects.head(saved.key, signal), signal);
    if (!matches(head, image, saved.etag)) throw new Error('IMAGE_OUTPUT_MISMATCH');
    signal.throwIfAborted();
    if (saved.width !== undefined && saved.height !== undefined) return saved;
    // Historical receipts already validated these exact COS bytes before recording the output.
    // A surviving local original supplies dimensions, but isn't needed to adopt that receipt.
    const dimensions = await files
      .read(checkpoint.jobId, image)
      .then((bytes) => decode(bytes, image.format))
      .catch(() => undefined);
    return { ...saved, ...dimensions };
  }
  const bytes = await files.read(checkpoint.jobId, image);
  const dimensions = await decode(bytes, image.format);
  signal.throwIfAborted();
  // The plan's last key is fresh for this pass. Only older attempts need a HEAD.
  const attempted = (checkpoint.attemptedKeys[image.index] ?? []).slice(0, -1);
  const previous = await findAttempt(objects, attempted, image, signal);
  const uploaded =
    previous ?? (await putImage(objects, key!, bytes, image.format, image.sha256, signal));
  return store.prepareImageOutput(owner, objects, { ...uploaded, ...dimensions }, bytes, signal);
}

export async function materializeGeneration(
  row: GenerationExecution,
  checkpoint: ImageCheckpoint,
  store: GenerationStore,
  files: GenerationFiles,
  objects: GenerationObjects,
  decode: DecodeImage,
  signal: AbortSignal,
): Promise<'completed' | 'other'> {
  if (row.active_recovery_seq > checkpoint.lastRecoverySequence) {
    checkpoint.lastRecoverySequence = row.active_recovery_seq;
    checkpoint.attempts = Math.min(checkpoint.attempts, 2);
  }
  const permitted = checkpoint.attempts < 3;
  const plan = new Map<number, string>();
  if (permitted) {
    checkpoint.attempts++;
    // Persist the entire attempt plan before the first PUT. Each image then saves its result once.
    for (const image of checkpoint.images) {
      if (checkpoint.invalidIndices.includes(image.index) || checkpoint.outputs[image.index])
        continue;
      const key = imageOutputKey(row.id, image.index, createId(), image.format);
      (checkpoint.attemptedKeys[image.index] ??= []).push(key);
      plan.set(image.index, key);
    }
  }
  let ref = await files.save(checkpoint);
  const verifiedOutputs: [index: number, output: MaterializedImage][] = [];
  let failed = !checkpoint.receivedAll;
  for (const image of checkpoint.images) {
    if (checkpoint.invalidIndices.includes(image.index)) continue;
    if (!permitted && !checkpoint.outputs[image.index]) {
      failed = true;
      continue;
    }
    const key = plan.get(image.index);
    try {
      const output = await materializeImage(
        store,
        row.owner_id,
        objects,
        files,
        checkpoint,
        image,
        key,
        decode,
        signal,
      );
      if (key) warnAspectRatioMismatch(row, output);
      if (key && output.key !== key) checkpoint.attemptedKeys[image.index]!.pop();
      // Only the durable original receipt belongs in the recovery checkpoint.
      const { key: rawKey, sizeBytes, sha256, etag, contentType, width, height } = output;
      checkpoint.outputs[image.index] = {
        key: rawKey,
        sizeBytes,
        sha256,
        etag,
        contentType,
        ...(width === undefined || height === undefined ? {} : { width, height }),
      };
      verifiedOutputs.push([image.index, output]);
    } catch (error) {
      if (error instanceof Error && error.message === 'IMAGE_OUTPUT_INVALID') {
        if (key) checkpoint.attemptedKeys[image.index]!.pop();
        checkpoint.invalidIndices.push(image.index);
      } else failed = true;
    }
    ref = await files.save(checkpoint);
  }
  const outputs = verifiedOutputs.sort(([a], [b]) => a - b).map(([, output]) => output);
  const state = failed
    ? checkpoint.attempts >= 3
      ? 'materialization_failed'
      : 'materializing'
    : outputs.length === checkpoint.expectedCount
      ? 'completed'
      : 'partial';
  const committed = await store.acceptOutputs(row, outputs, state, ref);
  if (committed && state === 'completed') {
    await cleanConfirmedFiles(row.id, checkpoint, ref, store, files);
    return 'completed';
  }
  return 'other';
}

interface ImageBytes {
  bytes: Buffer;
  format: ImageFormat;
  sha256: string;
}

async function readDownload(
  response: Response,
  headersAt: number,
  metrics: AsyncImageMetrics,
): Promise<ImageBytes | undefined> {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    if (retryableImageHttpStatus(response.status)) throw new Error('IMAGE_DOWNLOAD_FAILED');
    return;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const hash = createHash('sha256');
  const prefix = Buffer.alloc(12);
  let prefixSize = 0;
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_IMAGE_BYTES) return;
      if (prefixSize < prefix.length) {
        const count = Math.min(prefix.length - prefixSize, part.value.byteLength);
        prefix.set(part.value.subarray(0, count), prefixSize);
        prefixSize += count;
      }
      chunks.push(part.value);
      hash.update(part.value);
    }
  } finally {
    metrics.downloadBodyMs = (metrics.downloadBodyMs ?? 0) + (monotonicMs() - headersAt);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const format = (['png', 'jpeg', 'webp'] as const).find((value) =>
    matchesImageSignature(prefix.subarray(0, prefixSize), `image/${value}`),
  );
  if (format) return { bytes: Buffer.concat(chunks, size), format, sha256: hash.digest('hex') };
}

async function readResult(
  image: ImageResult,
  defaultFormat: ImageFormat,
  metrics: AsyncImageMetrics,
): Promise<ImageBytes | undefined> {
  if ('download' in image) {
    let complete: ImageBytes | undefined;
    const downloadAt = monotonicMs();
    try {
      await image.download(async (response) => {
        const headersAt = monotonicMs();
        metrics.downloadTtfbMs = (metrics.downloadTtfbMs ?? 0) + (headersAt - downloadAt);
        complete = await readDownload(response, headersAt, metrics);
      });
    } catch (error) {
      if (!complete) throw error;
    }
    return complete;
  }
  if (image.base64.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3)) return;
  const bytes = Buffer.from(image.base64, 'base64');
  if (bytes.length > MAX_IMAGE_BYTES) return;
  return {
    bytes,
    format: image.format ?? defaultFormat,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

export interface AsyncImageMetrics {
  downloadMs: number;
  downloadTtfbMs?: number;
  downloadBodyMs?: number;
  cosPutMs: number;
  totalBytes: number;
}

export async function materializeAsyncGeneration(
  row: GenerationExecution,
  images: (ImageResult | null)[],
  store: GenerationStore,
  objects: GenerationObjects,
  decode: DecodeImage,
  signal: AbortSignal,
  metrics: AsyncImageMetrics,
): Promise<{ outputs: MaterializedImage[]; outcome: ImageQueryOutcome }> {
  const existing = await store.outputIndices(row.id);
  const pending = images.flatMap((image, index) =>
    image && !existing.has(index) ? [{ image, index }] : [],
  );
  const format =
    row.command.route.outputSpec.fixedOutputFormat ?? row.command.input.output_format ?? 'png';
  const outputs: MaterializedImage[] = [];
  let retry: Extract<ImageQueryOutcome, { state: 'retry' }>['code'] | undefined;
  for (let offset = 0; offset < pending.length; offset += 2) {
    signal.throwIfAborted();
    const readAt = monotonicMs();
    const downloaded = await Promise.all(
      pending.slice(offset, offset + 2).map(async ({ image, index }) => {
        try {
          const data = await readResult(image, format, metrics);
          if (data) {
            metrics.totalBytes += data.bytes.length;
            return { ...data, index };
          }
        } catch (error) {
          if (
            !(error instanceof Error) ||
            (error.message !== 'IMAGE_RESULT_UNSAFE' &&
              (!(error.cause instanceof Error) ||
                !['IMAGE_RESULT_UNSAFE', 'unexpected redirect'].includes(error.cause.message)))
          )
            retry = 'IMAGE_DOWNLOAD_FAILED';
        }
      }),
    );
    metrics.downloadMs += monotonicMs() - readAt;
    const ready = [];
    for (const result of downloaded) {
      if (!result) continue;
      try {
        const dimensions = await decode(result.bytes, result.format);
        ready.push({
          ...result,
          dimensions,
          key: imageOutputKey(row.id, result.index, createId(), result.format),
        });
      } catch {
        // A malformed image is ineligible for storage. Other indices retain their identity.
      }
    }
    if (!ready.length) continue;
    await store.rememberOutputKeys(
      row,
      ready.map(({ key }) => key),
      signal,
    );
    const putAt = monotonicMs();
    const uploaded = await Promise.all(
      ready.map(async (result) => {
        try {
          const output = await putImage(
            objects,
            result.key,
            result.bytes,
            result.format,
            result.sha256,
            signal,
          );
          warnAspectRatioMismatch(row, result.dimensions);
          return store.prepareImageOutput(
            row.owner_id,
            objects,
            { ...output, ...result.dimensions },
            result.bytes,
            signal,
          );
        } catch {
          retry ??= 'IMAGE_STORAGE_UNAVAILABLE';
        }
      }),
    );
    metrics.cosPutMs += monotonicMs() - putAt;
    outputs.push(...uploaded.filter((output) => output !== undefined));
  }
  return {
    outputs,
    outcome: retry ? { state: 'retry', code: retry } : { state: 'returned' },
  };
}
