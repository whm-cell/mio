import { sha256Bytes, sha256Utf8 } from '@mio/foundation/hash';
import { isDeepStrictEqual } from 'node:util';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AUDIO_INSPECTION_LIMITS } from '@mio/compute-contracts';
import { AssetError, mediaExtension } from '../../assets/contracts.ts';
import { canonicalStoredMime } from '../../assets/media-formats.ts';
import type { AssetObjectStore } from '../../assets/contracts.ts';
import type { AssetStore } from '../../assets/store.ts';
import { AudioError } from '../contracts.ts';
import type { AudioCapabilities } from '../contracts.ts';
import type { createAudioMediaClient } from '../media.ts';
import type { AudioJobRow, AudioSample } from './store.ts';

export function sampleChanged(): AudioError {
  return new AudioError(HTTP_STATUS.CONFLICT, 'AUDIO_SAMPLE_CHANGED', undefined, {
    publicMessage: '录音样本已变更，请重新上传并确认样本',
  });
}

export function sampleAuthorizationRequired(authorization: unknown): AudioError {
  if (authorization !== false && authorization !== undefined)
    return new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_SAMPLE_AUTHORIZATION_REQUIRED');
  return new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_SAMPLE_AUTHORIZATION_REQUIRED', undefined, {
    publicMessage: '请确认已获得录音样本的使用授权',
  });
}

function invalidSampleFormat(): AudioError {
  return new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_SAMPLE_FORMAT_INVALID', undefined, {
    publicMessage: '参考音频格式不受当前模型支持，请更换合规音频文件',
  });
}

async function sampleMetadata(
  assets: Pick<AssetStore, 'owned'>,
  owner: string,
  id: string,
  maxBytes: number,
): Promise<Omit<AudioSample, 'etag'>> {
  const asset = await assets.owned(id, owner).catch((error: unknown) => {
    throw error instanceof AssetError
      ? new AudioError(error.status, error.code)
      : new AudioError(503, 'AUDIO_STORAGE_UNAVAILABLE');
  });
  const sizeBytes = Number(asset.size_bytes);
  const prefix = `mio/raw/${id}/`;
  const contentType = canonicalStoredMime(asset.content_type);
  if (
    asset.state !== 'ready' ||
    !asset.raw_key?.startsWith(prefix) ||
    !isUuidV4(asset.raw_key.slice(prefix.length)) ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 1
  )
    throw new AudioError(400, 'AUDIO_SAMPLE_INVALID');
  const limitBytes = Math.min(maxBytes, AUDIO_INSPECTION_LIMITS.sample.maxBytes);
  if (sizeBytes > limitBytes)
    throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_SAMPLE_INVALID', undefined, {
      publicMessage: `参考音频文件过大，请控制在 ${Math.floor(limitBytes / 1024 / 1024)}MB 以内`,
    });
  const extension = mediaExtension(contentType);
  if (!extension || !asset.filename.toLowerCase().endsWith('.' + extension))
    throw invalidSampleFormat();
  return { key: asset.raw_key, sizeBytes, filename: asset.filename, contentType };
}

export async function freezeAudioSample(
  assets: Pick<AssetStore, 'owned'>,
  objects: AssetObjectStore,
  owner: string,
  id: string,
  capabilities: AudioCapabilities,
): Promise<AudioSample> {
  const sample = await sampleMetadata(assets, owner, id, capabilities.sampleMaxBytes);
  if (!capabilities.allowedSampleTypes!.includes(sample.contentType)) throw invalidSampleFormat();
  const head = await objects.head(sample.key).catch((error: unknown) => {
    const status = (error as { statusCode?: number } | null)?.statusCode;
    throw status === 404 || status === 412
      ? sampleChanged()
      : new AudioError(503, 'AUDIO_STORAGE_UNAVAILABLE');
  });
  if (
    head.size !== sample.sizeBytes ||
    !head.etag ||
    head.etag.length > 256 ||
    /[\x00-\x1f\x7f]/.test(head.etag)
  )
    throw sampleChanged();
  return { ...sample, etag: head.etag };
}

/** A conversation can freeze the sample identity without exposing COS metadata. */
export function audioSampleFingerprint(sample: AudioSample): string {
  return sha256Utf8(
    JSON.stringify([
      sample.key,
      sample.sizeBytes,
      sample.etag,
      sample.filename,
      sample.contentType,
    ]),
  );
}

export async function inspectCloneSample(
  jobId: string,
  assetId: string,
  sample: AudioSample,
  caps: AudioCapabilities,
  media: Pick<ReturnType<typeof createAudioMediaClient>, 'inspect'>,
  signal: AbortSignal,
): Promise<string> {
  const minSec = Math.max(10, caps.sampleMinSeconds);
  const maxSec = Math.min(300, caps.sampleMaxSeconds);
  const invalidDuration = () =>
    new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_SAMPLE_DURATION_INVALID', undefined, {
      publicMessage: `参考音频时长需在 ${minSec} 至 ${maxSec} 秒之间`,
    });
  const info = await media
    .inspect(
      {
        jobId,
        assetId,
        key: sample.key,
        sizeBytes: sample.sizeBytes,
        etag: sample.etag,
        purpose: 'sample',
      },
      signal,
    )
    .catch((error: unknown) => {
      if (error instanceof AudioError && error.code === 'AUDIO_INPUT_CHANGED')
        throw sampleChanged();
      if (error instanceof AudioError && error.code === 'AUDIO_DURATION_INVALID')
        throw invalidDuration();
      if (error instanceof AudioError && error.code === 'AUDIO_INPUT_INVALID')
        throw invalidSampleFormat();
      throw error;
    });
  if (info.format !== mediaExtension(sample.contentType)) throw invalidSampleFormat();
  if (info.durationMs < minSec * 1000 || info.durationMs > maxSec * 1000) throw invalidDuration();
  return info.sha256;
}

export async function readCloneSample(
  job: AudioJobRow,
  assets: Pick<AssetStore, 'owned'>,
  objects: AssetObjectStore,
  media: Pick<ReturnType<typeof createAudioMediaClient>, 'inspect'>,
  signal: AbortSignal,
) {
  const sample = job.input.sample;
  const id = job.input.sampleAssetId;
  if (!sample || !id || job.input.sampleAuthorization !== true)
    throw sampleAuthorizationRequired(job.input.sampleAuthorization);
  if (!objects.readAudio || !objects.ensureAudioPrivate)
    throw new AudioError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'AUDIO_STORAGE_UNAVAILABLE');
  const caps = job.admission.capabilities;
  const { sha256: confirmed, ...identity } = sample;
  // Previously accepted samples may preserve a historical MIME spelling.
  identity.contentType = canonicalStoredMime(identity.contentType);
  const sha256 = confirmed ?? (await inspectCloneSample(job.id, id, sample, caps, media, signal));

  // Ownership can change while a slow inspection is in progress. Recheck the
  // same asset before accessing its bytes and require its frozen object identity.
  const current = await sampleMetadata(assets, job.owner_id, id, caps.sampleMaxBytes);
  if (!isDeepStrictEqual({ ...current, etag: sample.etag }, identity)) throw sampleChanged();
  const bytes = await objects
    .readAudio(sample.key, sample.etag, sample.sizeBytes, signal)
    .catch((error: unknown) => {
      const status = (error as { statusCode?: number } | null)?.statusCode;
      if (status === 404 || status === 412 || (error instanceof AssetError && error.status === 409))
        throw sampleChanged();
      throw error;
    });
  if (bytes.byteLength !== sample.sizeBytes || sha256Bytes(bytes) !== sha256) throw sampleChanged();
  // Legacy copies can lack SHA-256 metadata. Full inspection and the
  // conditional byte read above prove their contents before narrowing the ACL.
  await objects
    .ensureAudioPrivate(sample.key, { sizeBytes: sample.sizeBytes, etag: sample.etag }, signal)
    .catch((error: unknown) => {
      if ((error as { statusCode?: number } | null)?.statusCode === 412) throw sampleChanged();
      throw new AudioError(503, 'AUDIO_STORAGE_UNAVAILABLE');
    });
  return { bytes, filename: sample.filename, contentType: current.contentType };
}
