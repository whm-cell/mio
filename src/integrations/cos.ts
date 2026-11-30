import { createHash } from 'node:crypto';
import COS from 'cos-nodejs-sdk-v5';
import { PassThrough, Readable } from 'node:stream';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetError } from '../assets/contracts.ts';
import type { AssetConfig } from '../assets/config.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import type { VersionedGcStorage } from '../asset-library/gc-executor.ts';

/** Server-side credentials are scoped to this private bucket and are never returned to clients. */
export function createCosStorage(config: AssetConfig): AssetObjectStore {
  const { bucket: Bucket, region: Region } = config;
  const cos = new COS({
    SecretId: config.secretId,
    SecretKey: config.secretKey,
    ...(config.sessionToken ? { SecurityToken: config.sessionToken } : {}),
    Protocol: 'https:',
    Timeout: 60_000,
    FollowRedirect: false,
  });
  // This SDK appends the session token after signing without URL-encoding it.
  // Encode only that parameter; the signed query and the token used by SDK requests stay intact.
  const encodeUrlToken = (url: string) => {
    const token = config.sessionToken;
    if (!token) return url;
    const rawToken = `&x-cos-security-token=${token}`;
    if (!url.includes(rawToken)) throw new Error('COS_SIGNED_URL_TOKEN_MISSING');
    return url.replace(rawToken, () => `&x-cos-security-token=${encodeURIComponent(token)}`);
  };
  const consumeObject = async (
    Key: string,
    etag: string,
    size: number,
    signal: AbortSignal,
    consume: (part: Buffer) => void,
  ) => {
    signal.throwIfAborted();
    const stream = new PassThrough();
    // The SDK can report a late sender error after cancellation. Keep an error listener
    // on this one-shot stream until it is collected, including after our iterator exits.
    stream.on('error', () => {});
    // getObjectStream exposes the response body but not its status, and the SDK pipes
    // 412 bodies before reporting an error. Install the listener before the SDK pipes.
    stream.once('pipe', (sender: NodeJS.ReadableStream) => {
      sender.once('response', (response: { statusCode?: number }) => {
        if (response.statusCode !== 200)
          stream.destroy(
            Object.assign(new Error('ASSET_OBJECT_RESPONSE'), {
              statusCode: response.statusCode,
            }),
          );
      });
    });
    const completed = new Promise<void>((resolve, reject) => {
      cos.getObject({ Bucket, Region, Key, IfMatch: etag, Output: stream }, (error, result) => {
        if (error) {
          const failure = Object.assign(new Error('ASSET_OBJECT_RESPONSE'), {
            statusCode: error.statusCode,
          });
          if (!stream.destroyed) stream.destroy(failure);
          reject(failure);
        } else if (result.statusCode !== 200) {
          reject(
            Object.assign(new Error('ASSET_OBJECT_RESPONSE'), { statusCode: result.statusCode }),
          );
        } else resolve();
      });
    });
    // A stream failure can precede the SDK's completion callback.
    void completed.catch(() => {});
    let rejectAbort: ((error: Error) => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    void aborted.catch(() => {});
    const abort = () => {
      stream.destroy(new Error('ASSET_READ_ABORTED'));
      rejectAbort?.(new Error('ASSET_READ_ABORTED'));
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    try {
      let length = 0;
      for await (const chunk of stream) {
        signal.throwIfAborted();
        const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += part.length;
        if (length > size) {
          const error = new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
          stream.destroy(error);
          throw error;
        }
        consume(part);
      }
      await Promise.race([completed, aborted]);
      signal.throwIfAborted();
      if (length !== size) throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
      return length;
    } catch (error) {
      if (!stream.destroyed)
        stream.destroy(error instanceof Error ? error : new Error('ASSET_OBJECT_RESPONSE'));
      void completed.catch(() => {});
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      stream.destroy();
    }
  };
  const readObject = async (Key: string, etag: string, size: number, signal: AbortSignal) => {
    const chunks: Buffer[] = [];
    const length = await consumeObject(Key, etag, size, signal, (part) => chunks.push(part));
    return Buffer.concat(chunks, length);
  };
  const putObject = async (
    Key: string,
    bytes: Uint8Array,
    contentType: string,
    sha256: string,
    signal: AbortSignal,
    label: 'AUDIO' | 'IMAGE',
  ) => {
    signal.throwIfAborted();
    const body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (createHash('sha256').update(body).digest('hex') !== sha256)
      throw new Error(label + '_OUTPUT_INVALID');
    const uploaded = await cos.putObject({
      Bucket,
      Region,
      Key,
      // The SDK cannot retry a consumed stream; reconcile this key before any new PUT.
      Body: Readable.from(body),
      ContentLength: body.length,
      ContentType: contentType,
      'x-cos-meta-sha256': sha256,
      ACL: 'private',
      Headers: {
        'x-cos-forbid-overwrite': 'true',
        'Content-MD5': createHash('md5').update(body).digest('base64'),
      },
    });
    signal.throwIfAborted();
    if (!uploaded.ETag) throw new Error(label + '_OUTPUT_MISMATCH');
    return {
      key: Key,
      sizeBytes: body.length,
      sha256,
      etag: uploaded.ETag,
      contentType,
    };
  };
  const head: AssetObjectStore['head'] = async (Key) => {
    const object = await cos.headObject({ Bucket, Region, Key });
    const size = Number(object.headers?.['content-length']);
    if (!Number.isSafeInteger(size) || size < 0 || !object.ETag)
      throw new Error('COS_INVALID_HEAD');
    const sha256 = object.headers?.['x-cos-meta-sha256'];
    return { size, etag: object.ETag, ...(typeof sha256 === 'string' ? { sha256 } : {}) };
  };
  const inlinePlaybackUrl = (Key: string, contentType: string, expiresIn = 300) =>
    encodeUrlToken(
      cos.getObjectUrl({
        Bucket,
        Region,
        Key,
        Method: 'GET',
        Expires: expiresIn,
        Query: {
          'response-content-disposition': 'inline',
          'response-content-type': contentType,
        },
      }),
    );
  return {
    uploadUrl(Key, size, acl) {
      return encodeUrlToken(
        cos.getObjectUrl({
          Bucket,
          Region,
          Key,
          Method: 'PUT',
          Expires: 300,
          Headers: {
            'content-length': String(size),
            ...(acl ? { 'x-cos-acl': acl } : {}),
          },
        }),
      );
    },
    downloadUrl(Key) {
      return encodeUrlToken(
        cos.getObjectUrl({
          Bucket,
          Region,
          Key,
          Method: 'GET',
          Expires: 300,
          Query: { 'response-content-disposition': 'attachment' },
        }),
      );
    },
    downloadTicket(Key, filename, contentType) {
      if (
        !filename.isWellFormed() ||
        /[\r\n]/.test(filename + contentType) ||
        contentType.length > 127 ||
        !/^[\w.+-]+\/[\w.+-]+$/.test(contentType)
      )
        throw new Error('COS_DOWNLOAD_TICKET_INPUT_INVALID');
      const suffix = /\.([a-z0-9]{1,16})$/i.exec(filename)?.[1]?.toLowerCase() ?? 'bin';
      // RFC 5987 also escapes the five characters encodeURIComponent leaves literal.
      const encodedFilename = encodeURIComponent(filename).replace(
        /[!'()*]/g,
        (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase(),
      );
      const downloadUrl = encodeUrlToken(
        cos.getObjectUrl({
          Bucket,
          Region,
          Key,
          Method: 'GET',
          Expires: 300,
          Query: {
            'response-content-disposition': `attachment; filename="download.${suffix}"; filename*=UTF-8''${encodedFilename}`,
            'response-content-type': contentType,
          },
        }),
      );
      const signTime = new URL(downloadUrl).searchParams.get('q-sign-time') ?? '';
      const expiresAt = new Date(Number(signTime.split(';')[1]) * 1000);
      if (!/^\d+;\d+$/.test(signTime) || !Number.isFinite(expiresAt.getTime()))
        throw new Error('COS_DOWNLOAD_TICKET_EXPIRY_INVALID');
      return { downloadUrl, expiresAt: expiresAt.toISOString() };
    },
    audioPlaybackUrl: inlinePlaybackUrl,
    hlsSegmentUrl(Key, expiresIn) {
      return inlinePlaybackUrl(Key, 'video/mp2t', expiresIn);
    },
    materialUrl(Key) {
      return encodeUrlToken(cos.getObjectUrl({ Bucket, Region, Key, Method: 'GET', Expires: 600 }));
    },
    head,
    readImage: readObject,
    readMedia: readObject,
    readAudio: readObject,
    async readSha256(Key, etag, size, signal) {
      signal.throwIfAborted();
      if (!Number.isSafeInteger(size) || size < 1 || size > 1024 * 1024 * 1024)
        throw new Error('ASSET_READ_SIZE_INVALID');
      const hash = createHash('sha256');
      await consumeObject(Key, etag, size, signal, (part) => {
        hash.update(part);
      });
      return hash.digest('hex');
    },
    putImage(Key, bytes, format, sha256, signal) {
      if (!['png', 'jpeg', 'webp'].includes(format)) throw new Error('IMAGE_OUTPUT_INVALID');
      return putObject(Key, bytes, 'image/' + format, sha256, signal, 'IMAGE');
    },
    putAudio(Key, bytes, format, sha256, signal) {
      if (!['mp3', 'wav', 'flac'].includes(format)) throw new Error('AUDIO_OUTPUT_INVALID');
      const contentType = format === 'mp3' ? 'audio/mpeg' : 'audio/' + format;
      return putObject(Key, bytes, contentType, sha256, signal, 'AUDIO');
    },
    async ensureAudioPrivate(Key, expected, signal) {
      signal.throwIfAborted();
      const current = await head(Key);
      if (
        current.size !== expected.sizeBytes ||
        current.etag !== expected.etag ||
        (expected.sha256 !== undefined && current.sha256 !== expected.sha256)
      )
        throw Object.assign(new Error('COS_AUDIO_OBJECT_CHANGED'), { statusCode: 412 });
      const scope = { Bucket, Region, Key };
      const permissions = await cos.getObjectAcl(scope);
      signal.throwIfAborted();
      if (permissions.ACL === 'private') return;
      await cos.putObjectAcl({ ...scope, ACL: 'private' });
      signal.throwIfAborted();
      if ((await cos.getObjectAcl(scope)).ACL !== 'private')
        throw new Error('COS_AUDIO_ACL_NOT_PRIVATE');
    },
    async putVideo(Key, stream, sizeBytes, sha256, signal) {
      signal.throwIfAborted();
      if (
        !Number.isSafeInteger(sizeBytes) ||
        sizeBytes < 1 ||
        sizeBytes > 1024 * 1024 * 1024 ||
        !/^[a-f0-9]{64}$/.test(sha256)
      )
        throw new Error('VIDEO_OUTPUT_INVALID');
      const abort = () => stream.destroy(new Error('VIDEO_UPLOAD_ABORTED'));
      signal.addEventListener('abort', abort, { once: true });
      try {
        const uploaded = await cos.putObject({
          Bucket,
          Region,
          Key,
          Body: stream,
          ContentLength: sizeBytes,
          ContentType: 'video/mp4',
          ACL: 'private',
          'x-cos-meta-sha256': sha256,
          Headers: { 'x-cos-forbid-overwrite': 'true' },
        });
        signal.throwIfAborted();
        if (!uploaded.ETag) throw new Error('VIDEO_OUTPUT_MISMATCH');
        return { key: Key, sizeBytes, sha256, etag: uploaded.ETag, contentType: 'video/mp4' };
      } finally {
        signal.removeEventListener('abort', abort);
        stream.destroy();
      }
    },
    async copy(source, target, etag, acl) {
      await cos.putObjectCopy({
        Bucket,
        Region,
        Key: target,
        CopySource: `${Bucket}.cos.${Region}.myqcloud.com/${encodeURIComponent(source)}`,
        CopySourceIfMatch: etag,
        MetadataDirective: 'Replaced',
        ContentType: 'application/octet-stream',
        ...(acl ? { ACL: acl } : {}),
        Headers: { 'x-cos-forbid-overwrite': 'true' },
      });
    },
    async delete(Key) {
      await cos.deleteObject({ Bucket, Region, Key });
    },
  };
}

export interface CosCorsTransport {
  getBucketCors(
    params: { Bucket: string; Region: string },
    callback: (error: unknown, data?: { CORSRules?: unknown; ResponseVary?: unknown }) => void,
  ): void;
  putBucketCors(
    params: { Bucket: string; Region: string; CORSRules: unknown[] },
    callback: (error: unknown, data?: { statusCode?: number }) => void,
  ): void;
  getObjectUrl(params: {
    Bucket: string;
    Region: string;
    Key: string;
    Sign: boolean;
    Expires: number;
    Method?: string;
  }): string;
}

/** Narrow operator transport for bucket CORS; object storage behavior remains in createCosStorage. */
export function createCosCorsTransport(
  config: Pick<AssetConfig, 'bucket' | 'region' | 'secretId' | 'secretKey' | 'sessionToken'>,
): CosCorsTransport {
  const cos = new COS({
    SecretId: config.secretId,
    SecretKey: config.secretKey,
    ...(config.sessionToken ? { SecurityToken: config.sessionToken } : {}),
    Protocol: 'https:',
    Timeout: 5000,
    FollowRedirect: false,
  });
  return {
    getBucketCors({ Bucket, Region }, callback) {
      cos.getBucketCors({ Bucket, Region }, (error, data) => {
        if (error) {
          callback(error);
          return;
        }
        callback(null, {
          ...(data.CORSRules === undefined ? {} : { CORSRules: data.CORSRules }),
          ...(data.ResponseVary === undefined ? {} : { ResponseVary: data.ResponseVary }),
        });
      });
    },
    putBucketCors({ Bucket, Region, CORSRules }, callback) {
      cos.putBucketCors(
        { Bucket, Region, CORSRules: CORSRules as COS.CORSRule[] },
        (error, data) => {
          if (error) {
            callback(error);
            return;
          }
          callback(null, {
            ...(data.statusCode === undefined ? {} : { statusCode: data.statusCode }),
          });
        },
      );
    },
    getObjectUrl(params) {
      return cos.getObjectUrl(params as COS.GetObjectUrlParams) as unknown as string;
    },
  };
}

/** Operator-only collection adapter. A concrete immutable version is mandatory for DELETE. */
export function createVersionedCosGcStorage(
  config: Pick<AssetConfig, 'bucket' | 'region' | 'secretId' | 'secretKey' | 'sessionToken'>,
): VersionedGcStorage {
  const cos = new COS({
    SecretId: config.secretId,
    SecretKey: config.secretKey,
    ...(config.sessionToken ? { SecurityToken: config.sessionToken } : {}),
    Protocol: 'https:',
    Timeout: 10_000,
    FollowRedirect: false,
  });
  const target = (Key: string, VersionId?: string) => ({
    Bucket: config.bucket,
    Region: config.region,
    Key,
    ...(VersionId ? { VersionId } : {}),
  });
  return {
    async head(key, versionId) {
      try {
        // SDK supports VersionId at runtime although ObjectParams omits it from its type.
        const result = await cos.headObject(target(key, versionId));
        const version = result.VersionId ?? result.headers?.['x-cos-version-id'];
        const size = Number(result.headers?.['content-length']);
        if (
          result.statusCode !== 200 ||
          !result.ETag ||
          typeof version !== 'string' ||
          !version ||
          version === 'null' ||
          !Number.isSafeInteger(size) ||
          size < 1
        )
          throw new Error('GC_VERSIONED_OBJECT_REQUIRED');
        return { versionId: version, etag: result.ETag, size };
      } catch (error) {
        const failure = error as { statusCode?: number; code?: string };
        if (
          failure.statusCode === 404 &&
          ['NoSuchKey', 'NoSuchVersion', 'NotFound'].includes(failure.code ?? '')
        )
          return null;
        throw new Error('GC_OBJECT_HEAD_UNCONFIRMED');
      }
    },
    async deleteVersion(key, versionId) {
      if (!versionId || versionId === 'null') throw new Error('GC_VERSIONED_OBJECT_REQUIRED');
      const result = await cos.deleteObject(target(key, versionId));
      if (result.statusCode !== 204) throw new Error('GC_OBJECT_DELETE_UNCONFIRMED');
    },
  };
}
