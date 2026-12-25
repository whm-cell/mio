import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AudioJobView } from '../audio/contracts.ts';
import type { AudioJobService } from '../audio/jobs/service.ts';
import type { createMediaService } from '../compute/media/service.ts';
import type { VideoBusinessPreflight } from '../generations/video/business.ts';
import type { VideoCreateRequest, VideoJobView } from '../generations/video/contracts.ts';
import type { createVideoGenerationService } from '../generations/video/service.ts';
import { readReservedVideoMaterials } from '../materials/video-references.ts';
import { isVideoJobOperation, mediaOperations } from './execution-contracts.ts';
import type {
  ExecutionRow,
  MediaEditOperation,
  MediaOperation,
  PreparedMediaExecution,
  VideoSceneEditOperation,
} from './execution-contracts.ts';
import type { ExecutionOutcome } from './execution-store.ts';
import { startExecutionReconciler } from './execution-worker.ts';
import { consumeAudioRecovery, nativeMediaCheckpoint } from './media-recovery.ts';
import type { CanvasStore } from './store.ts';

type VideoService = ReturnType<typeof createVideoGenerationService>;

export interface CanvasMediaPorts {
  readonly video?:
    | (Pick<
        VideoService,
        | 'create'
        | 'createForBusiness'
        | 'get'
        | 'preflightForBusiness'
        | 'recover'
        | 'reserveForBusiness'
      > &
        Partial<Pick<VideoService, 'createSceneForBusiness'>>)
    | undefined;
  readonly audio?:
    Pick<AudioJobService, 'create' | 'get' | 'recover' | 'getBusinessAudio'> | undefined;
  readonly media?:
    | Pick<
        ReturnType<typeof createMediaService>,
        | 'create'
        | 'get'
        | 'recover'
        | 'createForBusiness'
        | 'getForBusiness'
        | 'recoverForBusiness'
        | 'findForBusiness'
        | 'findSucceededWaveform'
      >
    | undefined;
}

export function mediaAvailable(ports: CanvasMediaPorts, operation: MediaOperation): boolean {
  if (isVideoJobOperation(operation))
    return Boolean(
      ports.video && (operation === 'video.generate' || ports.video.createSceneForBusiness),
    );
  return Boolean(operation === 'audio.generate' ? ports.audio : ports.media);
}

type MediaJob = Awaited<ReturnType<NonNullable<CanvasMediaPorts['media']>['get']>>;

const noDeadline = { recoveryUntil: null };

function videoOutcome(job: VideoJobView): ExecutionOutcome {
  const outputs = job.outputs.flatMap(({ index, assetId, status }) =>
    status === 'registered' && assetId !== null ? [{ index, assetId }] : [],
  );
  const status =
    job.state === 'completed' || job.state === 'partial' || job.state === 'materialization_failed'
      ? outputs.length === 0
        ? 'failed'
        : job.state === 'completed'
          ? 'succeeded'
          : 'partial'
      : job.state === 'unknown' || job.state === 'cancelled'
        ? job.state
        : job.state === 'failed' || job.state === 'rejected'
          ? 'failed'
          : 'running';
  return {
    status,
    downstreamId: job.id,
    outputs: status === 'succeeded' || status === 'partial' ? outputs : [],
    errorCode: job.error?.code ?? (status === 'failed' ? 'VIDEO_NO_OUTPUTS' : null),
    errorMessage: job.error?.message ?? null,
    canRecover: job.recovery.available,
    ...noDeadline,
  };
}

function audioOutcome(job: AudioJobView): ExecutionOutcome {
  const status =
    job.status === 'ready'
      ? job.outputs.length > 0
        ? 'succeeded'
        : 'failed'
      : job.status === 'failed' || job.status === 'unknown' || job.status === 'cancelled'
        ? job.status
        : job.recoverable
          ? 'failed'
          : 'running';
  return {
    status,
    downstreamId: job.jobId,
    outputs:
      status === 'succeeded'
        ? job.outputs.map(({ index, assetId }) => ({
            index,
            assetId,
            transcript: job.text,
          }))
        : [],
    errorCode: job.errorCode ?? (status === 'failed' ? 'AUDIO_NO_OUTPUTS' : null),
    errorMessage: job.errorMessage,
    canRecover: job.recoverable,
    ...noDeadline,
  };
}

function mediaOutcome(
  job: MediaJob,
  operation: MediaEditOperation | 'clip.render',
): ExecutionOutcome {
  const frame = operation === 'video.extract_frame';
  const outputs =
    job.status === 'succeeded'
      ? job.outputs.flatMap(({ assetId, role, contentType, ordinal }, index) =>
          role === (frame ? 'frame' : 'primary') &&
          contentType.startsWith(frame ? 'image/' : 'video/')
            ? [{ assetId, index: ordinal ?? index }]
            : [],
        )
      : [];
  const status =
    job.status === 'succeeded'
      ? outputs.length > 0
        ? 'succeeded'
        : 'failed'
      : job.status === 'failed' || job.status === 'cancelled'
        ? job.status
        : 'running';
  return {
    status,
    downstreamId: job.jobId,
    outputs,
    errorCode: job.errorCode ?? (status === 'failed' ? 'MEDIA_NO_OUTPUTS' : null),
    errorMessage: null,
    canRecover: job.status === 'reconciling' && job.errorCode !== null && !job.cancelRequested,
    ...noDeadline,
  };
}

async function reconcile<Job>(
  store: CanvasStore,
  row: ExecutionRow,
  job: Job,
  outcomeOf: (job: Job) => ExecutionOutcome,
  recover: (id: string) => Promise<Job>,
  get: (id: string) => Promise<Job>,
): Promise<ExecutionOutcome> {
  const outcome = outcomeOf(job);
  const checkpoint = row.recovery_checkpoint;
  if (
    !checkpoint ||
    !('nativeRevision' in checkpoint) ||
    !outcome.canRecover ||
    !outcome.downstreamId
  )
    return outcome;
  const id = outcome.downstreamId;
  if (checkpoint.nativeRevision !== (await nativeMediaCheckpoint(store.pool, row, id)))
    return outcome;
  if (row.operation === 'audio.generate' && !(await consumeAudioRecovery(store.pool, row)))
    return outcome;
  try {
    return outcomeOf(await recover(id));
  } catch (error) {
    if (error instanceof HttpError && error.status === HTTP_STATUS.CONFLICT)
      return outcomeOf(await get(id));
    throw error;
  }
}

async function admitVideo(
  store: CanvasStore,
  video: NonNullable<CanvasMediaPorts['video']>,
  actor: { userId: string },
  prepared: Extract<
    PreparedMediaExecution,
    { operation: 'video.generate' | VideoSceneEditOperation }
  >,
  signal: AbortSignal,
): Promise<VideoJobView> {
  if (prepared.operation !== 'video.generate')
    return (await video.createSceneForBusiness!(actor, prepared.request, prepared.history, signal))
      .job;
  if ('requestJson' in prepared)
    return (
      await video.create(actor, JSON.parse(prepared.requestJson) as VideoCreateRequest, signal)
    ).job;
  const { request } = prepared;
  const hasMaterials = request.parameters.references?.some(
    (reference) => 'materialId' in reference,
  );
  const preflight: VideoBusinessPreflight = {
    modelRef: request.modelRef,
    expectedCapabilitiesVersion: request.expectedCapabilitiesVersion,
    materials: hasMaterials
      ? await readReservedVideoMaterials(store.pool, actor.userId, request.requestId)
      : [],
  };
  // Native hash replay runs before use of the reservation, including after it is attached.
  return (await video.createForBusiness(actor, request, preflight, signal)).job;
}

async function runMedia(
  store: CanvasStore,
  ports: CanvasMediaPorts,
  row: ExecutionRow,
  signal: AbortSignal,
) {
  const prepared = row.prepared;
  const actor = { userId: row.owner_id, sessionId: 'canvas-execution' };
  const id = row.downstream_id;
  switch (prepared.operation) {
    case 'video.generate':
    case 'video.upscale':
    case 'video.subtitle_remove': {
      const video = ports.video!;
      const get = (jobId: string) => video.get(actor, jobId);
      const job =
        id === null ? await admitVideo(store, video, actor, prepared, signal) : await get(id);
      return reconcile(store, row, job, videoOutcome, (jobId) => video.recover(actor, jobId), get);
    }
  }
  if (prepared.operation === 'audio.generate') {
    const audio = ports.audio!;
    const get = (jobId: string) => audio.get(actor, jobId);
    const job =
      id === null
        ? (
            await audio.create(
              actor,
              prepared.request,
              prepared.history === undefined
                ? prepared.origin
                : { source: 'canvas', history: prepared.history },
            )
          ).job
        : await get(id);
    const outcome = await reconcile(
      store,
      row,
      job,
      audioOutcome,
      (jobId) => audio.recover(actor, jobId),
      get,
    );
    // Native readiness precedes the history outbox receipt. Purge must still see a busy canvas.
    if (
      prepared.history !== undefined &&
      outcome.status === 'succeeded' &&
      !(await audio.getBusinessAudio(actor, job.jobId)).historyPublished
    )
      return { ...outcome, status: 'running' as const, outputs: [] };
    return outcome;
  }
  if ('destination' in prepared) {
    const media = ports.media!;
    const { request, business } = prepared;
    const get = (jobId: string) =>
      business === undefined ? media.get(actor, jobId) : media.getForBusiness(actor, jobId);
    const job =
      id !== null
        ? await get(id)
        : business === undefined
          ? (await media.create(actor, request)).job
          : (await media.createForBusiness(actor, request, business)).job;
    return reconcile(
      store,
      row,
      job,
      (current) => mediaOutcome(current, prepared.operation),
      (jobId) =>
        business === undefined
          ? media.recover(actor, jobId)
          : media.recoverForBusiness(actor, jobId),
      get,
    );
  }
  throw new Error('CANVAS_MEDIA_OPERATION_INVALID');
}

export function startCanvasMediaExecutions(store: CanvasStore, ports: CanvasMediaPorts) {
  const operations = mediaOperations.filter((operation) => mediaAvailable(ports, operation));
  return startExecutionReconciler(store, operations, (row, signal) =>
    runMedia(store, ports, row, signal),
  );
}
