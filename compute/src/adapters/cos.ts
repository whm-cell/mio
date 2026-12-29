import { AUDIO_MAX_MANIFEST_BYTES } from '@mio/compute-contracts';
import { sha256Bytes } from '@mio/foundation/hash';
import { epochMs } from '@mio/foundation/time';
import COS from 'cos-nodejs-sdk-v5';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type {
  AudioInspectCommandV1,
  AudioPrivateObject,
  ComputeCommandV1,
  MediaInputSnapshot,
  VideoProbeCommandV1,
} from '@mio/compute-contracts';
import { PassThrough } from 'node:stream';
import type { Readable } from 'node:stream';
import type { ObjectInfo } from '../types.ts';
import {
  digestStream,
  drainInput,
  drainProbeInput,
  fileDigest,
  paths,
  readOutput,
  readPrivateAudio,
} from './media.ts';
import type { MediaFiles } from './media-files.ts';
import type { MediaDigest, MediaOutputDigest } from './media-journal.ts';

export interface CosConfig {
  bucket: string;
  region: string;
  secretId: string;
  secretKey: string;
  sessionToken?: string;
}

async function within<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new Error('EXECUTION_TIMEOUT');
  let abort: () => void = () => {};
  const expired = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error('EXECUTION_TIMEOUT'));
  });
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) throw new Error('EXECUTION_TIMEOUT');
    return await Promise.race([operation(), expired]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

const temporaryReadErrors = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

function storageReadError(error: unknown): unknown {
  const { code, statusCode } = (error ?? {}) as { code?: string; statusCode?: number };
  if (statusCode === 412) return new Error('INPUT_CHANGED', { cause: error });
  if (
    statusCode === 408 ||
    statusCode === 429 ||
    (statusCode !== undefined && statusCode >= 500 && statusCode < 600) ||
    (statusCode === undefined && temporaryReadErrors.has(code ?? ''))
  )
    return new Error('STORAGE_FAILURE', { cause: error });
  return error;
}

function matchesObjectHeaders(
  headers: IncomingHttpHeaders,
  input: { sizeBytes: number; etag: string; sha256?: string },
): boolean {
  const sha256 = headers['x-cos-meta-sha256'];
  return (
    Number(headers['content-length']) === input.sizeBytes &&
    headers.etag === input.etag &&
    (typeof sha256 !== 'string' || input.sha256 === undefined || sha256 === input.sha256)
  );
}

export class ObjectStore {
  readonly #client: COS;
  readonly #bucket: string;
  readonly #region: string;
  readonly #pendingUploads = new Map<string, Promise<void>>();

  constructor(config: CosConfig) {
    this.#bucket = config.bucket;
    this.#region = config.region;
    this.#client = new COS({
      SecretId: config.secretId,
      SecretKey: config.secretKey,
      ...(config.sessionToken ? { SecurityToken: config.sessionToken } : {}),
      Protocol: 'https:',
      FollowRedirect: false,
      Timeout: 60_000,
    });
  }

  async #waitForUpload(key: string, signal: AbortSignal): Promise<void> {
    const pending = this.#pendingUploads.get(key);
    if (pending) await within(() => pending, signal);
  }

  async download(
    command: Pick<ComputeCommandV1, 'input' | 'attemptId'>,
    directory: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) throw new Error('EXECUTION_TIMEOUT');
    const stream = this.#client.getObjectStream({
      Bucket: this.#bucket,
      Region: this.#region,
      Key: command.input.key,
      IfMatch: command.input.etag,
    }) as Readable;
    await drainInput(stream, directory, command.attemptId, command.input.sizeBytes, signal);
  }

  async downloadVideoProbe(
    command: VideoProbeCommandV1,
    directory: string,
    signal: AbortSignal,
  ): Promise<string> {
    const source = command.source;
    return this.#readMedia(
      source.stagingKey,
      source.etag,
      signal,
      (stream) =>
        drainProbeInput(
          stream,
          directory,
          command.messageId,
          source.sizeBytes,
          source.sha256,
          signal,
        ),
      (headers) =>
        matchesObjectHeaders(headers, source) ? undefined : new Error('SOURCE_CHANGED'),
    ).catch((error: unknown) => {
      if (
        (error as { statusCode?: number } | null)?.statusCode === HTTP_STATUS.NOT_FOUND ||
        (error instanceof Error && error.message === 'INPUT_CHANGED')
      )
        throw new Error('SOURCE_CHANGED', { cause: error });
      throw error;
    });
  }

  async downloadAudio(
    input: AudioInspectCommandV1['input'] | AudioPrivateObject,
    directory: string,
    inspectionId: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    let sha256: string | null = null;
    await this.#readMedia(
      input.key,
      input.etag,
      signal,
      (stream) => drainInput(stream, directory, inspectionId, input.sizeBytes, signal),
      (headers) => {
        if (!matchesObjectHeaders(headers, input)) return new Error('INPUT_CHANGED');
        const digest = headers['x-cos-meta-sha256'];
        if (typeof digest === 'string') sha256 = digest;
      },
    );
    return sha256;
  }

  async readAudioManifest(input: AudioPrivateObject, signal: AbortSignal): Promise<Uint8Array> {
    return this.#readMedia(
      input.key,
      input.etag,
      signal,
      async (stream) => {
        const bytes = Buffer.alloc(Math.min(input.sizeBytes, AUDIO_MAX_MANIFEST_BYTES));
        let offset = 0;
        const abort = () => stream.destroy(new Error('EXECUTION_TIMEOUT'));
        signal.addEventListener('abort', abort, { once: true });
        try {
          for await (const chunk of stream) {
            if (offset + chunk.length > bytes.length) throw new Error('INPUT_TOO_LARGE');
            bytes.set(chunk, offset);
            offset += chunk.length;
          }
        } finally {
          signal.removeEventListener('abort', abort);
        }
        if (offset !== input.sizeBytes || sha256Bytes(bytes) !== input.sha256)
          throw new Error('INPUT_CHANGED');
        return bytes;
      },
      (headers) => (matchesObjectHeaders(headers, input) ? undefined : new Error('INPUT_CHANGED')),
    );
  }

  async #readMedia<T>(
    key: string,
    etag: string,
    signal: AbortSignal,
    consume: (stream: Readable) => Promise<T>,
    checkHeaders?: (headers: IncomingHttpHeaders) => Error | undefined,
  ): Promise<T> {
    signal.throwIfAborted();
    const stream = new PassThrough();
    // Keep late SDK errors contained even when local admission or the caller has stopped.
    stream.on('error', () => {});
    stream.once('pipe', (sender: NodeJS.ReadableStream) => {
      sender.once(
        'response',
        ({ statusCode, headers }: Pick<IncomingMessage, 'statusCode' | 'headers'>) => {
          const failure =
            statusCode === HTTP_STATUS.OK
              ? checkHeaders?.(headers)
              : Object.assign(new Error('MEDIA_OBJECT_RESPONSE'), { statusCode, headers });
          if (failure) stream.destroy(failure);
        },
      );
    });
    const completed = new Promise<void>((resolve, reject) => {
      this.#client.getObject(
        { Bucket: this.#bucket, Region: this.#region, Key: key, IfMatch: etag, Output: stream },
        (error, result) => {
          if (error || result.statusCode !== HTTP_STATUS.OK) {
            const failure = Object.assign(new Error('MEDIA_OBJECT_RESPONSE', { cause: error }), {
              statusCode: error?.statusCode ?? result?.statusCode,
              code: error?.code,
              headers: error?.headers ?? result?.headers,
              RequestId: error?.RequestId ?? result?.RequestId,
            });
            stream.destroy(failure);
            reject(failure);
          } else resolve();
        },
      );
    });
    void completed.catch(() => {});
    try {
      const value = await consume(stream);
      await within(() => completed, signal);
      return value;
    } catch (error) {
      throw storageReadError(error);
    } finally {
      stream.destroy();
    }
  }

  downloadMedia(
    input: MediaInputSnapshot,
    files: MediaFiles,
    name: string,
    signal: AbortSignal,
  ): Promise<MediaDigest> {
    return this.#readMedia(input.key, input.etag, signal, (stream) =>
      files.receive(name, stream, input.sizeBytes, signal),
    );
  }

  async headMedia(key: string, signal: AbortSignal): Promise<ObjectInfo | null> {
    try {
      return await this.head(key, signal);
    } catch (error) {
      throw storageReadError(error);
    }
  }

  async verifyMedia(
    key: string,
    etag: string,
    expectedSize: number,
    expectedSha256: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    try {
      const actual = await this.#readMedia(key, etag, signal, (stream) =>
        digestStream(stream, expectedSize, signal),
      );
      return actual.size === expectedSize && actual.sha256 === expectedSha256;
    } catch (error) {
      if (error instanceof Error && error.message === 'INPUT_CHANGED')
        throw new Error('OUTPUT_MISMATCH', { cause: error.cause });
      if (error instanceof Error && error.message === 'OBJECT_TOO_LARGE') return false;
      throw error;
    }
  }

  async head(key: string, signal: AbortSignal): Promise<ObjectInfo | null> {
    try {
      await this.#waitForUpload(key, signal);
      const result = await within(
        () => this.#client.headObject({ Bucket: this.#bucket, Region: this.#region, Key: key }),
        signal,
      );
      const size = Number(result.headers?.['content-length']);
      const sha256 = result.headers?.['x-cos-meta-sha256'];
      if (!Number.isSafeInteger(size) || size <= 0 || !result.ETag)
        throw new Error('OBJECT_HEAD_INVALID', { cause: result });
      return {
        sizeBytes: size,
        etag: result.ETag,
        sha256: typeof sha256 === 'string' ? sha256 : null,
      };
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return null;
      throw error;
    }
  }

  async verify(
    key: string,
    expectedSize: number,
    expectedSha256: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted) throw new Error('EXECUTION_TIMEOUT');
    const stream = this.#client.getObjectStream({
      Bucket: this.#bucket,
      Region: this.#region,
      Key: key,
    }) as Readable;
    const actual = await digestStream(stream, expectedSize, signal);
    return actual.size === expectedSize && actual.sha256 === expectedSha256;
  }

  async upload(
    key: string,
    directory: string,
    attemptId: string,
    size: number,
    sha256: string,
    signal: AbortSignal,
  ): Promise<void> {
    await this.#waitForUpload(key, signal);
    const actual = await fileDigest(paths(directory, attemptId).output, signal);
    if (actual.size !== size || actual.sha256 !== sha256) throw new Error('OUTPUT_MISMATCH');
    if (signal.aborted) throw new Error('UPLOAD_UNKNOWN');
    await this.#put(key, readOutput(directory, attemptId), actual, 'video/mp4', signal);
  }

  async publishPrivateAudio(
    key: string,
    directory: string,
    executionId: string,
    digest: MediaOutputDigest,
    expiresAt: number,
    signal: AbortSignal,
  ): Promise<string> {
    let object = await this.head(key, signal);
    if (!object) {
      if (epochMs() >= expiresAt) throw new Error('EXECUTION_TIMEOUT');
      try {
        await this.#put(
          key,
          readPrivateAudio(directory, executionId),
          digest,
          'audio/mpeg',
          signal,
          'private',
        );
      } catch (error) {
        if ((error as { statusCode?: number })?.statusCode !== HTTP_STATUS.CONFLICT) throw error;
      }
      object = await this.head(key, signal);
    }
    if (object?.sizeBytes !== digest.size || object.sha256 !== digest.sha256)
      throw new Error('OUTPUT_MISMATCH');
    return object.etag;
  }

  async uploadMedia(
    key: string,
    files: MediaFiles,
    name: string,
    digest: MediaOutputDigest,
    contentType: string,
    signal: AbortSignal,
  ): Promise<{ etag: string }> {
    await this.#waitForUpload(key, signal);
    signal.throwIfAborted();
    try {
      return await this.#put(key, files.stream(name), digest, contentType, signal, 'private');
    } catch (error) {
      const status = (error as { statusCode?: number } | undefined)?.statusCode;
      if (status === HTTP_STATUS.CONFLICT)
        throw new Error('STORAGE_OBJECT_EXISTS', { cause: error });
      if ([400, 401, 403, 404].includes(status ?? 0))
        throw new Error('STORAGE_WRITE_REJECTED', { cause: error });
      throw error;
    }
  }

  async #put(
    key: string,
    body: Readable,
    digest: MediaOutputDigest,
    contentType: string,
    signal: AbortSignal,
    acl?: 'private',
  ): Promise<{ etag: string }> {
    // The SDK aborts its sender on a body error. Its listener may not yet be attached.
    const abort = () => {
      body.once('error', () => {});
      body.destroy(new Error('UPLOAD_UNKNOWN'));
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (signal.aborted) throw new Error('UPLOAD_UNKNOWN');
      const request = this.#client.putObject({
        Bucket: this.#bucket,
        Region: this.#region,
        Key: key,
        Body: body,
        ContentLength: digest.size,
        ContentType: contentType,
        'x-cos-meta-sha256': digest.sha256,
        ...(acl ? { ACL: acl } : {}),
        Headers: { 'x-cos-forbid-overwrite': 'true', 'Content-MD5': digest.md5 },
      });
      const settled = request.then(
        () => {},
        () => {},
      );
      this.#pendingUploads.set(key, settled);
      void settled.then(() => {
        if (this.#pendingUploads.get(key) === settled) this.#pendingUploads.delete(key);
      });
      const receipt = await within(() => request, signal);
      const { statusCode, ETag } = receipt;
      if (
        statusCode !== HTTP_STATUS.OK ||
        typeof ETag !== 'string' ||
        !ETag ||
        ETag.length > 256 ||
        /[\x00-\x20\x7f]/.test(ETag)
      )
        throw new Error('UPLOAD_UNKNOWN', { cause: receipt });
      return { etag: ETag };
    } finally {
      signal.removeEventListener('abort', abort);
      body.destroy();
    }
  }
}
