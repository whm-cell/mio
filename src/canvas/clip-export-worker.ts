import { HttpError } from '@mio/foundation/errors';
import { createId } from '@mio/foundation/identifiers';
import { epochMs } from '@mio/foundation/time';
import { createLogger } from '@mio/foundation/logging';
import { waitForObjectHead, type AssetObjectStore } from '../assets/contracts.ts';
import type { createMediaService } from '../compute/media/service.ts';
import {
  archiveEtag,
  buildJianyingExport,
  jianyingExportKey,
  putJianyingExport,
} from '../drama/jianying-export.ts';
import { prepareExportMedia } from '../drama/jianying-export-probe.ts';
import { retryableAdmission } from '../drama/media-dispatch.ts';
import {
  postponeExport,
  recoveryRequested,
  reserveArchive,
  runDueClipExports,
  type Job,
  type Outcome,
  type ClipSnapshot,
} from './clip-export-store.ts';
import type { CanvasStore } from './store.ts';

const log = createLogger('app', 'canvas-clip-export');

export type ClipMedia = Pick<
  ReturnType<typeof createMediaService>,
  'createForBusiness' | 'findForBusiness' | 'sourceProbes' | 'recoverForBusiness'
>;

async function render(
  store: CanvasStore,
  media: ClipMedia,
  job: Job,
  snapshot: Extract<ClipSnapshot, { kind: 'mp4' }>,
): Promise<Outcome | null> {
  const actor = { userId: job.owner_id };
  // The immutable server request ID also covers a restart after admission but before its reply.
  let current = await media.findForBusiness(actor, job.id);
  if (!current) {
    current = (
      await media.createForBusiness(actor, snapshot.request, {
        publish: false,
        output: { role: 'primary' },
        clipExportId: job.id,
        settleInvalidManifest: true,
      })
    ).job;
  }
  if (current.status === 'reconciling') {
    // Re-verify the same attempt once. Do not generate a replacement for an uncertain receipt.
    if (!(await recoveryRequested(store, current.jobId)))
      current = await media.recoverForBusiness(actor, current.jobId);
  }
  if (current.status === 'failed' || current.status === 'cancelled')
    return { error: 'CLIP_RENDER_FAILED' };
  if (current.status !== 'succeeded') return null;
  const file = current.outputs.find(
    (item) => item.role === 'primary' && item.contentType === 'video/mp4',
  );
  return file
    ? { assetId: file.assetId, filename: snapshot.name + '.mp4' }
    : { error: 'CLIP_RENDER_FAILED' };
}

async function pack(
  store: CanvasStore,
  objects: AssetObjectStore,
  media: ClipMedia,
  job: Job,
  snapshot: Extract<ClipSnapshot, { kind: 'jypack' }>,
  stop: AbortSignal,
): Promise<Outcome | null> {
  const { id, owner_id: owner, prepared } = job;
  if (prepared) {
    // A lost PUT acknowledgement is resolved by HEAD, never a second ZIP or PUT.
    const etag = await archiveEtag(objects, jianyingExportKey(prepared.assetId), prepared);
    if (etag) return { assetId: prepared.assetId, filename: prepared.filename, etag };
    return objects.hasPendingWrites?.(jianyingExportKey(prepared.assetId))
      ? null
      : { error: 'CLIP_EXPORT_STORAGE_UNAVAILABLE' };
  }
  const signal = AbortSignal.any([stop, AbortSignal.timeout(90000)]);
  const assets = await prepareExportMedia(media, owner, id, snapshot.assets, signal, 'canvas');
  if (!assets) return null;
  const file = await buildJianyingExport(
    snapshot.draft,
    assets,
    objects,
    signal,
    { id, createdAt: job.created_at },
    'jypack',
  );
  const assetId = createId();
  const archive = {
    assetId,
    filename: file.filename,
    sizeBytes: file.bytes.length,
    sha256: file.sha256,
  };
  if (!(await reserveArchive(store, job, archive, signal))) return null;
  const upload = AbortSignal.any([stop, AbortSignal.timeout(60000)]);
  const result = await waitForObjectHead(
    () => putJianyingExport(objects, assetId, file, upload),
    upload,
  ).catch(() => null);
  // Even a timeout may have committed the object. Observe the reservation on the next pass.
  return result ? { assetId, filename: file.filename, etag: result.etag } : null;
}

export function startClipExportWorker(
  store: CanvasStore,
  objects: AssetObjectStore,
  media: () => ClipMedia | undefined,
  retention: number,
) {
  const stop = new AbortController();
  let active: Promise<void> | undefined;
  async function poll() {
    await runDueClipExports(store, retention, stop.signal, async (job) => {
      const port = media();
      if (!port) return null;
      const { snapshot } = job;
      try {
        return snapshot.kind === 'mp4'
          ? await render(store, port, job, snapshot)
          : await pack(store, objects, port, job, snapshot, stop.signal);
      } catch (error) {
        if (stop.signal.aborted) return null;
        const timeout = error instanceof Error && error.name === 'TimeoutError';
        if (!(error instanceof HttpError) && !timeout) throw error;
        const retryable = timeout || (error instanceof HttpError && retryableAdmission(error));
        if (retryable && epochMs() - job.created_at.getTime() < 600000) {
          await postponeExport(store, job.id);
          return null;
        }
        if (retryable) return { error: 'CLIP_EXPORT_STORAGE_UNAVAILABLE' };
        if (error instanceof HttpError) {
          if (
            ['ASSET_NOT_FOUND', 'ASSET_SOURCE_CHANGED', 'ASSET_SIZE_MISMATCH'].includes(error.code)
          )
            return { error: 'CLIP_SOURCE_UNAVAILABLE' };
          if (error.code.startsWith('JIANYING_')) return { error: error.code };
        }
        return { error: snapshot.kind === 'mp4' ? 'CLIP_RENDER_FAILED' : 'CLIP_PACKAGE_FAILED' };
      }
    });
  }
  function wake() {
    if (active || stop.signal.aborted) return;
    active = poll()
      .catch(() => log.warn('CLIP_EXPORT_POLL_FAILED'))
      .finally(() => {
        active = undefined;
      });
  }
  const timer = setInterval(wake, 1000);
  timer.unref();
  wake();
  return {
    wake,
    async close() {
      clearInterval(timer);
      stop.abort();
      await active;
    },
  };
}
