import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { HistoryContext, ResolveContext } from '../../asset-library/contracts.ts';
import { loadProjectMedia, type ReadyProjectMedia } from '../../asset-library/project-files.ts';
import { MediaError } from './model.ts';
import type { createMediaService } from './service.ts';

type WaveformMedia = Pick<
  ReturnType<typeof createMediaService>,
  'findForBusiness' | 'findSucceededWaveform' | 'createForBusiness'
>;
type MediaJob = NonNullable<Awaited<ReturnType<WaveformMedia['findForBusiness']>>>;

export async function loadWaveformSource(
  db: Parameters<typeof loadProjectMedia>[0],
  ownerId: string,
  context: ResolveContext,
  assetId: string,
) {
  const [source] = await loadProjectMedia(db, ownerId, context, [assetId]);
  if (!/^(audio|video)\//i.test(source!.contentType))
    throw new MediaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_INPUT_INVALID');
  return source!;
}

function waveformView(assetId: string, job: MediaJob) {
  const succeeded = job.status === 'succeeded';
  return {
    jobId: job.jobId,
    assetId,
    state: job.status,
    errorCode: job.errorCode,
    peaks: succeeded ? job.data.waveform! : null,
    durationSeconds: succeeded ? job.data.probe!.durationSeconds : null,
  };
}

/** Replay the exact request, including failure, before consulting successful jobs for this source. */
export async function requestWaveform(
  media: WaveformMedia,
  ownerId: string,
  nativeRequestId: string,
  { assetId, key }: ReadyProjectMedia,
  contextForCreation: () => HistoryContext,
) {
  const actor = { userId: ownerId };
  const previous = await media.findForBusiness(actor, nativeRequestId);
  if (previous !== null) return waveformView(assetId, previous);
  const reused = await media.findSucceededWaveform(ownerId, assetId, key);
  if (reused !== null) return waveformView(assetId, reused);
  const { job } = await media.createForBusiness(
    actor,
    {
      requestId: nativeRequestId,
      operation: 'audio.waveform',
      inputs: [{ assetId }],
      parameters: {},
    },
    { context: contextForCreation(), output: null },
  );
  return waveformView(assetId, job);
}
