import { AccountResultClosed } from '../deleted-results.ts';
import { readVerifiedMediaManifest } from './manifest.ts';
import type { DeletedAttempt } from '../deleted-results.ts';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { thumbnailForReadyAsset } from '../../assets/media-ready.ts';
import { MAX_ASSET_BYTES, waitForObjectHead } from '../../assets/contracts.ts';
import type { AssetObjectStore, AssetPrincipal } from '../../assets/contracts.ts';
import {
  MEDIA_AVAILABLE_OPERATIONS,
  mediaObjectPrefix,
  parseMediaRequest,
  parseMediaResult,
} from '@mio/compute-contracts';
import type {
  MediaInputSnapshot,
  MediaManifest,
  MediaObject,
  MediaResult,
  MediaRequest,
} from '@mio/compute-contracts';
import type { ComputeConfig } from '../config.ts';
import { businessOutput, MediaError, mediaRequestHash } from './model.ts';
import type {
  MediaBusinessContext,
  MediaBusinessRequest,
  MediaJobRow,
  MediaJobViewRow,
} from './model.ts';
import type { MediaPersistence, MediaStore } from './store.ts';
import { mediaDispatch } from './dispatch.ts';
import { createHlsPlaylistCache, mediaHls } from './hls.ts';

const MANIFEST_HEAD_CONCURRENCY = 8;

export function createMediaService(
  store: MediaStore,
  objects: AssetObjectStore,
  config: ComputeConfig,
  deletedResult?: (
    attempt: DeletedAttempt,
    result: MediaResult,
    signal: AbortSignal,
  ) => Promise<void>,
) {
  if (!objects.readMedia) throw new Error('MEDIA_STORAGE_READ_REQUIRED');
  let stopping = false;
  let closing: Promise<void> | undefined;
  const stop = new AbortController();
  const active = new Set<Promise<unknown>>();
  const hlsCache = createHlsPlaylistCache(256);
  const admit = <T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (stopping)
      return Promise.reject(new MediaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_UNAVAILABLE'));
    const action = run(AbortSignal.any([stop.signal, AbortSignal.timeout(180_000)]));
    active.add(action);
    void action.then(
      () => active.delete(action),
      () => active.delete(action),
    );
    return action;
  };
  const view = ({ business_context: business, ...job }: MediaJobViewRow) => {
    // Canvas results and history use the original ordinal even when a preview precedes the output.
    const outputs: (MediaJobViewRow['outputs'][number] & { ordinal?: number })[] = business
      ? job.outputs.flatMap((file, ordinal) =>
          businessOutput(file, business)
            ? [business.context?.contextType === 'canvas' ? { ...file, ordinal } : file]
            : [],
        )
      : job.outputs;
    return {
      jobId: job.id,
      requestId: job.request_id,
      operation: job.operation,
      profile: job.profile,
      inputs: job.inputs.map((input) => ({ assetId: input.assetId })),
      parameters: job.parameters,
      status: job.state,
      attempt: job.attempt,
      stage: job.stage,
      progress: job.progress,
      errorCode: job.error_code,
      cancelRequested: job.cancel_requested,
      data: job.data,
      outputs,
      createdAt: job.created_at.toISOString(),
      updatedAt: job.updated_at.toISOString(),
    };
  };
  const owned = async (actor: Pick<AssetPrincipal, 'userId'>, id: string, business = false) => {
    if (!isUuidV4(id)) throw new MediaError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
    const job = await store.ownerView(id, actor.userId);
    if (!job || Boolean(job.business_context) !== business)
      throw new MediaError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
    return view(job);
  };
  const receive = (value: MediaResult) =>
    admit(async (signal) => {
      let result: MediaResult;
      try {
        result = parseMediaResult(value);
      } catch {
        throw Object.assign(new MediaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_RESULT_INVALID'), {
          permanent: true,
        });
      }
      const deleted = await store.deletedAttempt(result);
      if (deleted) {
        if (!deletedResult) throw new Error('ACCOUNT_DELETION_CLEANUP_UNAVAILABLE');
        await deletedResult(deleted, result, signal);
        return;
      }
      if (await store.commandClosed(result.jobId)) return;
      const job = await store.current(result);
      let manifest: MediaManifest | undefined;
      let verificationError: string | undefined;
      if (result.state === 'succeeded' && job && !job.cancel_requested) {
        try {
          manifest = await verifyMediaManifest(objects, job, result.manifest, signal);
        } catch (error) {
          signal.throwIfAborted();
          verificationError =
            error instanceof MediaError ? error.code : 'COMPUTE_STORAGE_UNAVAILABLE';
        }
      }
      signal.throwIfAborted();
      try {
        await store.accept(result, manifest, verificationError, (pool, images) => {
          if (stopping) return;
          // Do not hold the broker ACK for COS. Drain with the service and decode one frame at a time.
          void admit(async (thumbnailSignal) => {
            for (const { ownerId, assetId, file } of images) {
              if (thumbnailSignal.aborted) break;
              await thumbnailForReadyAsset(
                pool,
                objects,
                ownerId,
                assetId,
                file.contentType,
                file.key,
                { size: file.sizeBytes, etag: file.etag },
                thumbnailSignal,
              );
            }
          });
        });
      } catch (error) {
        if (error instanceof AccountResultClosed) {
          const attempt = await store.deletedAttempt(result);
          if (attempt) {
            if (!deletedResult) throw new Error('ACCOUNT_DELETION_CLEANUP_UNAVAILABLE');
            await deletedResult(attempt, result, signal);
          }
          return;
        }
        if (error instanceof MediaError) Object.assign(error, { permanent: true });
        throw error;
      }
      dispatch.wake();
    });
  const dispatch = mediaDispatch(store, config, receive);
  async function start(
    actor: Pick<AssetPrincipal, 'userId'>,
    request: MediaRequest,
    signal: AbortSignal,
    business?: MediaBusinessContext,
    persist?: MediaPersistence,
    origin?: 'canvas',
  ) {
    if (!MEDIA_AVAILABLE_OPERATIONS.includes(request.operation))
      throw new MediaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_OPERATION_UNAVAILABLE');
    const previous = await store.request(actor.userId, request.requestId);
    if (previous) {
      if (previous.request_hash !== mediaRequestHash(request, business))
        throw new MediaError(
          HTTP_STATUS.CONFLICT,
          persist ? 'IDEMPOTENCY_CONFLICT' : 'REQUEST_CONFLICT',
        );
      return {
        created: false,
        job:
          previous.state === 'succeeded'
            ? await owned(actor, previous.id, business !== undefined)
            : view({ ...previous, outputs: [] }),
      };
    }
    const ids = request.inputs.map((input) => input.assetId);
    const assets = await store.inputs(actor.userId, ids);
    if (assets.length !== ids.length)
      throw new MediaError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    const byId = new Map(assets.map((asset) => [asset.id, asset]));
    const inputs: MediaInputSnapshot[] = [];
    for (const id of ids) {
      const asset = byId.get(id)!;
      const size = Number(asset.size_bytes);
      const head = await waitForObjectHead(() => objects.head(asset.raw_key, signal), signal).catch(
        async (error: unknown) => {
          signal.throwIfAborted();
          if (
            (error as { statusCode?: number } | null)?.statusCode === HTTP_STATUS.NOT_FOUND &&
            (await store.assetKeyUnavailable(actor.userId, asset.raw_key))
          )
            throw new MediaError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
          throw new MediaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_STORAGE_UNAVAILABLE');
        },
      );
      signal.throwIfAborted();
      if (head.size !== size || size < 1 || size > MAX_ASSET_BYTES)
        throw new MediaError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
      if (
        !asset.raw_key.startsWith('mio/raw/') &&
        asset.source_etag &&
        asset.source_etag !== head.etag
      )
        throw new MediaError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
      if (!head.etag || head.etag.length > 256 || /[\x00-\x1f\x7f]/.test(head.etag))
        throw new MediaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_STORAGE_UNAVAILABLE');
      inputs.push({
        assetId: id,
        key: asset.raw_key,
        sizeBytes: size,
        etag: head.etag,
      });
    }
    signal.throwIfAborted();
    const created = await store.create(actor.userId, request, inputs, business, persist, origin);
    dispatch.wake();
    return {
      created: created.created,
      job:
        created.job.state === 'succeeded'
          ? await owned(actor, created.job.id, business !== undefined)
          : view({ ...created.job, outputs: [] }),
    };
  }
  function recover(actor: Pick<AssetPrincipal, 'userId'>, id: string, business: boolean) {
    return admit(async (signal) => {
      if (!isUuidV4(id)) throw new MediaError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
      signal.throwIfAborted();
      const job = await store.control(actor.userId, id, 'recover', business);
      dispatch.wake();
      if (job.state === 'reconciling' && !job.cancel_requested) {
        const original = await store.recoveryResult(job);
        if (original) await receive(original);
      }
      return owned(actor, id, business);
    });
  }
  return {
    create(actor: AssetPrincipal, value: unknown, origin?: 'canvas') {
      return admit(async (signal) => {
        let request: MediaRequest;
        try {
          request = parseMediaRequest(value);
          if (
            (request.operation === 'media.probe' && request.parameters.sourceRanges) ||
            (request.operation === 'frames.extract' && request.parameters.mode === 'single') ||
            request.operation === 'video.slice' ||
            request.operation === 'video.concat' ||
            request.operation === 'audio.trim' ||
            request.operation === 'audio.speed'
          )
            throw new Error('MEDIA_PRIVATE_PARAMETER');
        } catch {
          throw new MediaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_INPUT_INVALID');
        }
        return start(actor, request, signal, undefined, undefined, origin);
      });
    },
    createForBusiness(
      actor: Pick<AssetPrincipal, 'userId'>,
      request: MediaBusinessRequest,
      business: MediaBusinessContext,
      persist?: MediaPersistence,
    ) {
      return admit((signal) => start(actor, request, signal, business, persist));
    },
    findForBusiness(actor: Pick<AssetPrincipal, 'userId'>, requestId: string) {
      return admit(async () => {
        const job = await store.request(actor.userId, requestId);
        if (!job?.business_context) return null;
        return job.state === 'succeeded'
          ? owned(actor, job.id, true)
          : view({ ...job, outputs: [] });
      });
    },
    findSucceededWaveform(ownerId: string, assetId: string, key: string) {
      return admit(async () => {
        const job = await store.findSucceededWaveform(ownerId, assetId, key);
        return job ? view({ ...job, outputs: [] }) : null;
      });
    },
    sourceProbes(ownerId: string, targets: Parameters<MediaStore['sourceProbes']>[1]) {
      return admit(() => store.sourceProbes(ownerId, targets));
    },
    getForBusiness(actor: Pick<AssetPrincipal, 'userId'>, id: string) {
      return admit(() => owned(actor, id, true));
    },
    get(actor: AssetPrincipal, id: string) {
      return admit(() => owned(actor, id));
    },
    hls(actor: AssetPrincipal, id: string, assetId?: string) {
      return admit((signal) => {
        const sign = objects.hlsSegmentUrl;
        if (!sign)
          throw new MediaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_STORAGE_UNAVAILABLE');
        return mediaHls(
          store,
          objects,
          (key, expiresIn) => sign.call(objects, key, expiresIn),
          actor.userId,
          id,
          assetId,
          signal,
          hlsCache,
        );
      });
    },
    list(actor: AssetPrincipal) {
      return admit(async () => ({
        jobs: (await store.list(actor.userId)).map(view),
      }));
    },
    cancel(actor: AssetPrincipal, id: string) {
      return admit(async (signal) => {
        if (!isUuidV4(id)) throw new MediaError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
        signal.throwIfAborted();
        const job = await store.control(actor.userId, id, 'cancel');
        dispatch.wake();
        return job.state === 'succeeded' ? owned(actor, id) : view({ ...job, outputs: [] });
      });
    },
    retry(actor: AssetPrincipal, id: string, requestId: string) {
      return admit(async (signal) => {
        if (!isUuidV4(requestId))
          throw new MediaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_INPUT_INVALID');
        if (!isUuidV4(id)) throw new MediaError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
        signal.throwIfAborted();
        const job = await store.retry(actor.userId, id, requestId);
        dispatch.wake();
        return job.state === 'succeeded' ? owned(actor, id) : view({ ...job, outputs: [] });
      });
    },
    recover(actor: AssetPrincipal, id: string) {
      return recover(actor, id, false);
    },
    recoverForBusiness(actor: Pick<AssetPrincipal, 'userId'>, id: string) {
      return recover(actor, id, true);
    },
    close(): Promise<void> {
      if (closing) return closing;
      stopping = true;
      closing = (async () => {
        const deadline = setTimeout(() => stop.abort(), 5000);
        try {
          await dispatch.close();
        } finally {
          try {
            await Promise.allSettled([...active]);
            await store.close();
          } finally {
            clearTimeout(deadline);
          }
        }
      })();
      return closing;
    },
  };
}

async function verifyMediaManifest(
  objects: AssetObjectStore,
  job: MediaJobRow,
  object: MediaObject,
  signal: AbortSignal,
): Promise<MediaManifest> {
  const manifest = await readVerifiedMediaManifest(objects, job, object, signal);
  const business = job.business_context;
  if (business?.output === null && job.operation === 'scenes.detect') {
    if (manifest.files.length !== 0 || manifest.data.scenes === undefined)
      throw new MediaError(HTTP_STATUS.CONFLICT, 'MEDIA_MANIFEST_MISMATCH');
  } else if (business?.output === null) {
    if (
      manifest.files.length !== 0 ||
      (manifest.data.probe?.durationSeconds ?? 0) <= 0 ||
      (job.operation === 'media.probe'
        ? manifest.data.probe?.sourceRanges === undefined
        : job.operation !== 'audio.waveform' || manifest.data.waveform === undefined)
    )
      throw new MediaError(HTTP_STATUS.CONFLICT, 'MEDIA_MANIFEST_MISMATCH');
  } else if (
    business &&
    manifest.files.filter((file) => businessOutput(file, business)).length !== 1
  ) {
    throw new MediaError(HTTP_STATUS.CONFLICT, 'MEDIA_MANIFEST_MISMATCH');
  }
  const prefix = mediaObjectPrefix(job.id, job.attempt_id);
  for (const file of manifest.files) {
    if (file.key === object.key || !file.key.startsWith(prefix))
      throw new MediaError(HTTP_STATUS.CONFLICT, 'MEDIA_MANIFEST_MISMATCH');
  }
  if (manifest.files.length > 0) {
    // Bounded concurrency keeps sockets and shutdown work capped even at 4096 entries.
    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal]);
    let next = 0;
    let firstError: unknown;
    const worker = async () => {
      while (!combined.aborted) {
        const index = next++;
        if (index >= manifest.files.length) return;
        const file = manifest.files[index]!;
        try {
          const head = await waitForObjectHead(() => objects.head(file.key, combined), combined);
          combined.throwIfAborted();
          if (
            head.size !== file.sizeBytes ||
            head.etag !== file.etag ||
            head.sha256 !== file.sha256
          )
            throw new MediaError(HTTP_STATUS.CONFLICT, 'MEDIA_FILE_MISMATCH');
        } catch (error) {
          if (firstError === undefined) firstError = error;
          controller.abort();
          return;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(MANIFEST_HEAD_CONCURRENCY, manifest.files.length) }, worker),
    );
    signal.throwIfAborted();
    if (firstError !== undefined) throw firstError;
  }
  return manifest;
}
