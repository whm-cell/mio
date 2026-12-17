import { HttpError } from '@mio/foundation/errors';
import type { AssetPrincipal } from '../assets/contracts.ts';
import type { AssetLibraryService } from '../asset-library/service.ts';
import type { AudioJobService } from '../audio/jobs/service.ts';
import type { GenerationService } from '../generations/image/service.ts';
import type { createVideoGenerationService } from '../generations/video/service.ts';
import { canRecoverResult } from '../generations/video/store.ts';
import { creationStore } from './store.ts';
import type { CreationPool, TurnRow, JobFacts } from './store.ts';
import type { Submission, turnPage } from './input.ts';

type Audio = Pick<AudioJobService, 'workbenchJobs'> & Partial<Pick<AudioJobService, 'createJob'>>;
type AudioJob = Awaited<ReturnType<Audio['workbenchJobs']>>[number];
type Preview = Awaited<ReturnType<AssetLibraryService['resolve']>>['assets'][number];

function task(row: TurnRow, fact: JobFacts, audio: AudioJob | undefined) {
  if (row.mediaType === 'audio') {
    if (audio)
      return {
        state: audio.status,
        errorCode: audio.errorCode,
        errorMessage: audio.errorMessage,
        recoverable: audio.recoverable,
      };
    // There is no provider admission on record yet. Never infer that dispatch is safe.
    if (row.taskId === null)
      return { state: 'unknown', errorCode: null, errorMessage: null, recoverable: false };
  }
  if (fact.image_state)
    return {
      state: fact.image_state === 'rejected' ? 'failed' : fact.image_state,
      errorCode: fact.error_code,
      errorMessage: fact.error_message,
      recoverable: fact.image_recoverable,
    };
  if (fact.video_state) {
    const { phase, checkpoint, registered } = fact;
    return {
      state: fact.video_state === 'rejected' ? 'failed' : fact.video_state,
      errorCode: fact.error_code,
      errorMessage: fact.error_message,
      recoverable: canRecoverResult({ state: fact.video_state, phase, checkpoint }, registered),
    };
  }
  throw new HttpError(503, 'CREATION_TASK_UNAVAILABLE');
}

function mediaLinks(type: TurnRow['mediaType'], asset: Preview) {
  if (!asset.available) throw new HttpError(503, 'ASSET_UNAVAILABLE');
  const { originalUrl, thumbnailUrl, posterUrl, previewVideoUrl } = asset;
  return {
    originalUrl,
    previewUrl: type === 'video' ? (previewVideoUrl ?? originalUrl) : originalUrl,
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(posterUrl ? { posterUrl } : {}),
    ...(type === 'video' ? { videoUrl: originalUrl } : {}),
    ...(type === 'audio' ? { audioUrl: originalUrl } : {}),
  };
}

export function createCreationService(
  pool: CreationPool,
  images: Pick<GenerationService, 'createImage'>,
  videos: Pick<ReturnType<typeof createVideoGenerationService>, 'create'>,
  audio: Audio,
  library: Pick<AssetLibraryService, 'resolve'>,
) {
  const store = creationStore(pool);
  const activeAudio = async (owner: string) => {
    return (await audio.workbenchJobs(owner, 'active')).map((job) => job.jobId);
  };
  async function audioFacts(owner: string, rows: TurnRow[]) {
    const turns = rows.filter((row) => row.mediaType === 'audio');
    if (!turns.length) return new Map<string, AudioJob>();
    const jobs = await audio.workbenchJobs(
      owner,
      turns.map((row) => row.requestId),
    );
    const byTurn = new Map(jobs.map((job) => [job.turnId, job]));
    const pending: AudioJob[] = [];
    for (const row of turns) {
      const found = byTurn.get(row.id);
      if (row.taskId === null && found) {
        pending.push(found);
        row.taskId = found.jobId;
        row.input = found.input;
      }
    }
    if (pending.length) await store.attachAudio(owner, pending);
    return byTurn;
  }

  async function project(actor: AssetPrincipal, rows: TurnRow[]) {
    if (!rows.length) return [];
    const owner = actor.userId;
    const turnIds = rows.map((row) => row.id);
    const audioByTurn = await audioFacts(owner, rows);
    const { facts, outputs } = await store.facts(owner, turnIds);
    const ids = new Set<string>();
    const materialIds = new Set<string>();
    for (const row of rows) {
      for (const ref of row.input.references ?? []) {
        if ('assetId' in ref) ids.add(ref.assetId);
        else materialIds.add(ref.materialId);
      }
    }
    for (const output of outputs.values()) {
      if (output.state === 'active') ids.add(output.asset_id!);
    }
    const previews = new Map<string, Preview>();
    const materialsById = new Map<string, Preview>();
    if (ids.size || materialIds.size) {
      const { assets, materials } = await library.resolve(actor, {
        assetIds: [...ids],
        materialIds: [...materialIds],
        context: null,
        turnIds,
      });
      for (const asset of assets) previews.set(asset.assetId, asset);
      for (const item of materials) if ('assetId' in item) materialsById.set(item.materialId, item);
    }
    return rows.map((row) => {
      const fact = facts.get(row.id);
      if (!fact) throw new HttpError(404, 'TURN_NOT_FOUND');
      const job = task(row, fact, audioByTurn.get(row.id));
      const { id, sessionId, sequence, requestId, mediaType, taskId, expectedCount, createdAt } =
        row;
      const state =
        mediaType === 'audio' && job.state === 'ready' && !outputs.has(id + ':0')
          ? 'materializing'
          : job.state;
      const cards = Array.from({ length: expectedCount }, (_, index) => {
        const slot = { id: id + ':' + index, index, type: mediaType };
        const history = outputs.get(slot.id);
        if (!history) {
          const errorCode = fact.errors?.[index] ?? job.errorCode;
          const errorMessage = state === 'failed' ? job.errorMessage : null;
          return {
            ...slot,
            status: state === 'partial' ? 'failed' : state,
            ...(errorCode ? { errorCode } : {}),
            ...(errorMessage ? { errorMessage } : {}),
            recoverable: job.recoverable,
          };
        }
        if (history.state !== 'active') return { ...slot, status: 'deleted' };
        const { asset_id: assetId, width, height, duration_seconds: durationSeconds } = history;
        return {
          ...slot,
          status: 'ready',
          historyId: history.id,
          assetId,
          ...mediaLinks(mediaType, previews.get(assetId!)!),
          ...(width === null ? {} : { width }),
          ...(height === null ? {} : { height }),
          ...(durationSeconds === null ? {} : { durationSeconds }),
        };
      });
      const references = row.input.references?.map((ref) => {
        const asset =
          'assetId' in ref ? previews.get(ref.assetId) : materialsById.get(ref.materialId);
        if (!asset?.available) return ref;
        const thumbnailUrl =
          asset.thumbnailUrl ??
          asset.posterUrl ??
          (asset.contentType.startsWith('image/') ? asset.originalUrl : undefined);
        return {
          ...ref,
          mediaType: ref.mediaType ?? asset.contentType.split('/')[0],
          thumbnailUrl,
        };
      });
      return {
        id,
        sessionId,
        sequence,
        requestId,
        mediaType,
        taskId,
        state,
        expectedCount,
        input: references ? { ...row.input, references } : row.input,
        cards,
        createdAt,
      };
    });
  }

  async function byRequest(actor: AssetPrincipal, requestId: string, hash?: string) {
    const key = hash === undefined ? { requestId } : { requestId, hash };
    const row = await store.lookup(actor.userId, key);
    try {
      const [turn] = await project(actor, [row]);
      const session = await store.session(actor.userId, row.sessionId);
      return { requestId, session, turn };
    } catch (error) {
      // Deletion can revoke media access or hide the turn after lookup. Recheck visibility only.
      if (
        error instanceof HttpError &&
        (error.code === 'TURN_NOT_FOUND' || error.code === 'ASSET_UNAVAILABLE')
      )
        await store.lookup(actor.userId, key);
      throw error;
    }
  }

  async function submit(actor: AssetPrincipal, request: Submission) {
    const owner = actor.userId;
    if (await store.existing(owner, request))
      return byRequest(actor, request.requestId, request.hash);
    if (request.kind === 'audio.generate') {
      if (!audio.createJob) throw new HttpError(503, 'AUDIO_UNAVAILABLE');
      const pending = await store.stageAudio(owner, request);
      if (pending) {
        try {
          await audio.createJob(
            actor,
            { ...request.input, creationTurnId: pending.turnId },
            'workbench',
          );
        } catch (error) {
          if (error instanceof HttpError && error.status >= 400 && error.status < 500)
            await store.rejectAudio(owner, pending);
          throw error;
        }
      }
    } else if (request.kind === 'image.generate') {
      await images.createImage(
        actor,
        request.requestId,
        request.target,
        request.input,
        'workbench',
        store.image(owner, request),
      );
    } else {
      await videos.create(actor, request.input, undefined, {
        source: 'workbench',
        certifiedSlots: request.certifiedSlots,
        persist: store.video(owner, request),
      });
    }
    return byRequest(actor, request.requestId, request.hash);
  }
  return {
    sessions: store.sessions,
    rename: store.rename,
    async remove(owner: string, id: string) {
      // Reconcile before taking the session lock. The locked check still blocks any new placeholder.
      const pending = await store.pendingAudioRequests(owner, id);
      if (pending.length) await store.attachAudio(owner, await audio.workbenchJobs(owner, pending));
      return store.remove(owner, id, () => activeAudio(owner));
    },
    async list(actor: AssetPrincipal, id: string, page: ReturnType<typeof turnPage>) {
      const { rows, nextCursor } = await store.list(actor.userId, id, page);
      return { items: await project(actor, rows), nextCursor };
    },
    async get(actor: AssetPrincipal, id: string) {
      const row = await store.lookup(actor.userId, { id });
      const [turn] = await project(actor, [row]);
      return turn;
    },
    async active(actor: AssetPrincipal, watch: string[]) {
      const rows = await store.active(actor.userId, watch, await activeAudio(actor.userId));
      return { items: await project(actor, rows), nextCursor: null };
    },
    byRequest,
    submit,
  };
}
