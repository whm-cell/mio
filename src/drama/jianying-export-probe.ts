import { HttpError } from '@mio/foundation/errors';
import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { MediaProbe } from '@mio/compute-contracts';
import { DramaError } from './contracts.ts';
import { retryableAdmission } from './media-dispatch.ts';
import type { JianyingAsset } from './jianying-export.ts';
import type { DramaMedia } from './shot-media-contracts.ts';

function probeRequestId(exportId: string, assetId: string) {
  const hash = sha256Utf8(`mio:drama:export-probe-ranges-v1:${exportId}:${assetId}`);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function assetMetadata(asset: JianyingAsset, probe: MediaProbe, etag: string): JianyingAsset {
  const mime = asset.contentType.toLowerCase();
  const ranges = probe.sourceRanges;
  if (
    !ranges ||
    probe.durationSeconds <= 0 ||
    (mime.startsWith('audio/') && (!probe.hasAudio || !ranges.audio)) ||
    (mime.startsWith('video/') &&
      (!probe.hasVideo || !probe.width || !probe.height || !ranges.video))
  )
    throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');
  return {
    ...asset,
    width: probe.width,
    height: probe.height,
    durationSeconds: probe.durationSeconds,
    hasAudio: probe.hasAudio,
    rotation: probe.rotation,
    sampleAspectRatio: probe.sampleAspectRatio,
    etag,
    sourceRanges: ranges,
  };
}

/** Shared immutable source key and native result permit reuse across render/export requests. */
export async function prepareExportMedia(
  media: Pick<DramaMedia, 'sourceProbes' | 'createForBusiness' | 'findForBusiness'> | undefined,
  ownerId: string,
  exportId: string,
  assets: readonly JianyingAsset[],
  signal: AbortSignal,
  source: 'canvas' | 'drama' = 'drama',
): Promise<JianyingAsset[] | null> {
  signal.throwIfAborted();
  const timed = assets.filter((asset) => !asset.contentType.toLowerCase().startsWith('image/'));
  if (timed.length === 0) return [...assets];
  if (!media) throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_UNAVAILABLE');
  const targets = timed.map(({ assetId, key }) => ({
    assetId,
    key,
    requestId: probeRequestId(exportId, assetId),
  }));
  const results = new Map(
    (await media.sourceProbes(ownerId, targets)).map((row) => [row.assetId, row]),
  );
  // Observe all existing probes before admitting more when any receipt is unresolved.
  if (
    [...results.values()].some(
      (result) => result.state === 'reconciling' && !(result.probe && result.etag),
    )
  )
    throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_PROBE_UNKNOWN');
  let submitted = 0;
  const verified = new Map<string, JianyingAsset>();
  for (const asset of timed) {
    signal.throwIfAborted();
    const result = results.get(asset.assetId)!;
    if (result.probe && result.etag) {
      verified.set(asset.assetId, assetMetadata(asset, result.probe, result.etag));
    } else if (result.state === null) {
      if (submitted >= 4) continue;
      const actor = { userId: ownerId };
      const requestId = probeRequestId(exportId, asset.assetId);
      try {
        await media.createForBusiness(
          actor,
          {
            operation: 'media.probe',
            requestId,
            inputs: [{ assetId: asset.assetId }],
            parameters: { sourceRanges: true },
          },
          { output: null, ...(source === 'canvas' ? { clipExportId: exportId } : {}) },
        );
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof HttpError) || !retryableAdmission(error)) throw error;
        // An unavailable lookup leaves the export observing its original probe IDs.
        const job = await media.findForBusiness(actor, requestId).catch((failure: unknown) => {
          if (!(failure instanceof HttpError) || !retryableAdmission(failure)) throw failure;
          return undefined;
        });
        if (job === undefined) return null;
        if (job === null) throw error;
        if (job.status === 'reconciling')
          throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_PROBE_UNKNOWN');
      }
      submitted++;
    } else if (['succeeded', 'failed', 'cancelled'].includes(result.state)) {
      throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');
    }
  }
  return verified.size === timed.length
    ? assets.map((asset) => verified.get(asset.assetId) ?? asset)
    : null;
}
