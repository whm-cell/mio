import type { AdmissionTransaction } from '../transaction.ts';
import { createOwnerWork } from '../../account-deletion/owner-work.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import { epochMs } from '@mio/foundation/time';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { ImageAssetRef, ImageRequestParameters } from './contracts.ts';
import type { ProviderService, SceneRouteProvider } from '../../providers/service.ts';
import { waitForObjectHead } from '../../assets/contracts.ts';
import type { AssetPrincipal } from '../../assets/contracts.ts';
import type { GenerationObjects, ImageBusinessHistory, ImageRouteTarget } from './execution.ts';
import type { GenerationConfig } from '../config.ts';
import type { GenerationStore, ImageAdmissionResult } from './store.ts';
import { GenerationFiles } from './files.ts';
import { createImageDecoder } from './decode.ts';
import { createPublicHttpsDownloader } from '../../integrations/outbound/http.ts';
import { GenerationError } from '../errors.ts';
import { createGenerationAdmission } from './admission.ts';
import { createGenerationRunner } from './runner.ts';
import { cleanCompletedGeneration } from './materialize.ts';
import type { GenerationTransports, ImageExecutionProvider } from './runner.ts';

const log = createLogger('app', 'generations');
const NETWORK_CONCURRENCY = 12;

/** The service owns its pool and drains admissions/executions before releasing it. */
export async function createGenerationService(
  store: GenerationStore,
  objects: GenerationObjects,
  config: GenerationConfig,
  provider: () =>
    | (Pick<ProviderService, 'snapshotImage' | 'snapshotSceneImage'> &
        SceneRouteProvider &
        ImageExecutionProvider)
    | undefined,
  transports: GenerationTransports = {},
) {
  if (!objects.putImage) throw new Error('GENERATION_CONFIG: image object writes required');
  const files = new GenerationFiles(config.dataDirectory);
  await files.initialize();
  const decode = createImageDecoder();
  const downloader = transports.download ? undefined : createPublicHttpsDownloader();
  const scopedTransports = downloader
    ? { ...transports, download: downloader.download }
    : transports;
  let stopping = false;
  let closing: Promise<void> | undefined;
  let pumping: Promise<void> | undefined;
  let retryAt = 0;
  const stop = new AbortController();
  const active = new Set<Promise<void>>();
  const admissions = new Set<Promise<unknown>>();
  const ownerWork = createOwnerWork((owner) => store.accountClosed(owner));
  const run = (row: Parameters<ReturnType<typeof createGenerationRunner>>[0]) =>
    ownerWork.run(row.owner_id, (signal) =>
      createGenerationRunner(
        store,
        files,
        objects,
        provider,
        AbortSignal.any([stop.signal, signal]),
        decode,
        scopedTransports,
      )(row),
    );
  const head: GenerationObjects['head'] = (key, signal) => {
    const bounded = AbortSignal.any([
      stop.signal,
      AbortSignal.timeout(180_000),
      ...(signal ? [signal] : []),
    ]);
    return waitForObjectHead(() => objects.head(key, bounded), bounded);
  };
  const create = createGenerationAdmission(
    store,
    head,
    provider,
    transports.asyncTransport !== undefined,
  );
  async function readEditImage(ref: ImageAssetRef) {
    if (!objects.readImage)
      throw new GenerationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_STORAGE_UNAVAILABLE');
    const bounded = AbortSignal.any([stop.signal, AbortSignal.timeout(180_000)]);
    return objects.readImage(ref.key, ref.etag, ref.sizeBytes, bounded).catch((error: unknown) => {
      if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 412)
        throw new GenerationError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
      throw error;
    });
  }
  let cleanup: Promise<void> | undefined;
  let cleanupCursor: string | undefined;
  const clean = () => {
    if (stopping || cleanup) return;
    cleanup = (async () => {
      const rows = await store.completedCleanup(cleanupCursor);
      if (!rows.length) cleanupCursor = undefined;
      for (const row of rows) {
        if (stopping) break;
        cleanupCursor = row.id;
        try {
          await ownerWork.run(row.owner_id, (signal) =>
            cleanCompletedGeneration(
              row,
              store,
              files,
              head,
              AbortSignal.any([stop.signal, signal]),
            ),
          );
        } catch {
          log.error('GENERATION_FILE_CLEANUP_PENDING');
        }
      }
    })()
      .catch(() => log.error('GENERATION_FILE_CLEANUP_PENDING'))
      .finally(() => {
        cleanup = undefined;
      });
  };
  const admit = <T>(action: () => Promise<T>): Promise<T> => {
    if (stopping) throw new GenerationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_UNAVAILABLE');
    const pending = action();
    admissions.add(pending);
    void pending.then(
      () => admissions.delete(pending),
      () => admissions.delete(pending),
    );
    return pending;
  };
  const pump = () => {
    if (stopping || pumping || epochMs() < retryAt) return;
    pumping = (async () => {
      while (!stopping && active.size < NETWORK_CONCURRENCY) {
        const row = await store.claim();
        if (!row) break;
        if (stopping) {
          await store.release(row);
          break;
        }
        const pending = run(row).catch(async () => {
          retryAt = epochMs() + 1000;
          log.error('GENERATION_EXECUTION_PENDING');
          await store.release(row).catch(() => {});
        });
        active.add(pending);
        void pending.finally(() => {
          active.delete(pending);
          pump();
        });
      }
    })()
      .catch(() => {
        retryAt = epochMs() + 1000;
        log.error('GENERATION_DATABASE_UNAVAILABLE');
      })
      .finally(() => {
        pumping = undefined;
      });
  };
  try {
    await store.startExecutor(() => {
      stopping = true;
      stop.abort();
      log.error('GENERATION_EXECUTOR_LEASE_LOST');
    });
  } catch (error) {
    await downloader?.close();
    throw error;
  }
  const timer = setInterval(() => {
    pump();
    clean();
  }, 1000);
  timer.unref();
  pump();
  clean();
  return {
    drainAccount: (owner: string) => ownerWork.drain(owner),
    createImage(
      actor: { readonly userId: string; readonly sessionId?: string },
      requestId: string,
      target: string | ImageRouteTarget,
      parameters: ImageRequestParameters,
      invocation?: { signal: AbortSignal } | 'workbench' | { editPrompt: string },
      persist?: AdmissionTransaction<ImageAdmissionResult>,
    ) {
      return admit(async () => {
        const source =
          typeof invocation === 'object' && 'editPrompt' in invocation
            ? { ...invocation, readEditImage }
            : invocation;
        const tool = typeof source === 'object' && 'signal' in source;
        const job = await create(
          actor,
          requestId,
          target,
          parameters,
          tool ? source : undefined,
          tool ? undefined : source,
          persist,
        );
        setImmediate(pump);
        return job;
      });
    },
    /** Application-only metadata keeps compiled prompts out of public history. */
    createBusinessImage(
      actor: { readonly userId: string; readonly sessionId?: string },
      requestId: string,
      target: string | ImageRouteTarget,
      parameters: ImageRequestParameters,
      history: ImageBusinessHistory,
      execution?: { signal: AbortSignal },
    ) {
      return admit(async () => {
        const job = await create(actor, requestId, target, parameters, execution, history);
        setImmediate(pump);
        return job;
      });
    },
    /** Domain recovery may inspect an admitted request, but must never submit an unknown dispatch again. */
    findImage(actor: { readonly userId: string }, requestId: string) {
      return admit(async () => {
        const previous = await store.imageRequest(actor.userId, requestId);
        return previous === undefined ? null : store.imageGet(actor.userId, previous.id);
      });
    },
    getBusinessImage(actor: { readonly userId: string }, id: string) {
      return admit(() => store.getBusinessImage(actor.userId, id));
    },
    getImage(actor: { readonly userId: string; readonly sessionId?: string }, id: string) {
      return admit(() => store.imageGet(actor.userId, id));
    },
    recoverImage(actor: AssetPrincipal, id: string) {
      return admit(async () => {
        if (!isUuidV4(id)) throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
        await store.imageRecover(actor.userId, id);
        setImmediate(pump);
        return store.imageGet(actor.userId, id);
      });
    },
    close() {
      if (!closing) {
        stopping = true;
        clearInterval(timer);
        stop.abort();
        closing = (async () => {
          await pumping;
          await cleanup;
          await Promise.allSettled([...admissions, ...active]);
          try {
            await downloader?.close();
          } finally {
            await store.close();
          }
        })();
      }
      return closing;
    },
  };
}
export type GenerationService = Awaited<ReturnType<typeof createGenerationService>>;
