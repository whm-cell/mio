import { HttpError } from '@mio/foundation/errors';
import type { AssetPrincipal, AssetObjectStore } from '../assets/contracts.ts';
import type { AssetLibraryService } from '../asset-library/service.ts';
import type { AudioJobService } from '../audio/jobs/service.ts';
import type { createMediaService } from '../compute/media/service.ts';
import type { MediaBusinessRequest } from '../compute/media/model.ts';
import {
  ERASE_EDIT_INSTRUCTION,
  OUTPAINT_DEFAULT_INSTRUCTION,
} from '../generations/image/contracts.ts';
import type { GenerationService } from '../generations/image/service.ts';
import type { createVideoGenerationService } from '../generations/video/service.ts';
import { canRecoverResult } from '../generations/video/store.ts';
import { creationStore } from './store.ts';
import type { CreationPool, TurnRow, JobFacts } from './store.ts';
import type { EditRequest, Submission, turnPage } from './input.ts';

type Audio = Pick<AudioJobService, 'workbenchJobs'> & Partial<Pick<AudioJobService, 'createJob'>>;
type AudioJob = Awaited<ReturnType<Audio['workbenchJobs']>>[number];
type Preview = Awaited<ReturnType<AssetLibraryService['resolve']>>['assets'][number];

const computeStates = {
  accepted: 'accepted',
  queued: 'queued',
  running: 'processing',
  cancel_requested: 'processing',
  reconciling: 'unknown',
  succeeded: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
} as const;

function task(row: TurnRow, fact: JobFacts, audio: AudioJob | undefined) {
  if (row.taskKind === 'local')
    return { state: 'completed', errorCode: null, errorMessage: null, recoverable: false };
  if (fact.media_state)
    return {
      state: computeStates[fact.media_state],
      errorCode: fact.error_code,
      errorMessage: null,
      recoverable: false,
    };
  if (row.taskKind === 'audio') {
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

export async function createCreationService(
  pool: CreationPool,
  images: Pick<GenerationService, 'createImage'>,
  videos: Pick<ReturnType<typeof createVideoGenerationService>, 'create'>,
  audio: Audio,
  library: Pick<AssetLibraryService, 'resolve'>,
  objects: AssetObjectStore,
  media?: Pick<ReturnType<typeof createMediaService>, 'createForBusiness'>,
) {
  const hasMedia =
    media !== undefined ||
    (
      await pool.query<{ installed: boolean }>(
        "SELECT to_regclass('mio_media_jobs') IS NOT NULL AS installed",
      )
    ).rows[0]!.installed;
  const store = creationStore(pool, hasMedia);
  const activeAudio = async (owner: string) => {
    return (await audio.workbenchJobs(owner, 'active')).map((job) => job.jobId);
  };
  async function reconcileBeforeDelete(owner: string, id: string, target: 'session' | 'turn') {
    // Reconcile before taking the session lock. The locked check still blocks any new placeholder.
    const pending = await store.pendingAudioRequests(owner, id, target);
    if (pending.length) await store.attachAudio(owner, await audio.workbenchJobs(owner, pending));
  }
  async function audioFacts(owner: string, rows: TurnRow[]) {
    const turns = rows.filter((row) => row.taskKind === 'audio');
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
    const audioByTurn = await audioFacts(owner, rows);
    const { facts, outputs } = await store.facts(
      owner,
      rows.map((row) => row.id),
    );
    // A delete between page selection and the facts query only removes that turn.
    let visible = rows.filter((row) => facts.has(row.id));
    const ids = new Set<string>();
    const materialIds = new Set<string>();
    for (const row of visible) {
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
      const turnIds = [...facts.keys()];
      const { assets, materials } = await library.resolve(actor, {
        assetIds: [...ids],
        materialIds: [...materialIds],
        context: null,
        turnIds,
      });
      // Deletion can also revoke access during signing. Keep errors for still-visible outputs.
      if (assets.some((asset) => !asset.available)) {
        const current = await store.visibleTurnIds(owner, turnIds);
        visible = visible.filter((row) => current.has(row.id));
      }
      for (const asset of assets) previews.set(asset.assetId, asset);
      for (const item of materials) if ('assetId' in item) materialsById.set(item.materialId, item);
    }
    return visible.map((row) => {
      const fact = facts.get(row.id)!;
      const job = task(row, fact, audioByTurn.get(row.id));
      const { id, sessionId, sequence, requestId, mediaType, taskId, expectedCount, createdAt } =
        row;
      const state =
        row.taskKind === 'audio' && job.state === 'ready' && !outputs.has(id + ':0')
          ? 'materializing'
          : job.state;
      const cards = Array.from({ length: expectedCount }, (_, index) => {
        const slot = {
          ...(row.taskKind === 'local' || row.taskKind === 'compute.media'
            ? { recoverable: false }
            : {}),
          id: id + ':' + index,
          index,
          type: mediaType,
        };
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
        taskKind: row.taskKind,
        state,
        expectedCount,
        input: references ? { ...row.input, references } : row.input,
        cards,
        createdAt,
      };
    });
  }

  async function projectOne(actor: AssetPrincipal, row: TurnRow) {
    const [turn] = await project(actor, [row]);
    if (!turn) throw new HttpError(404, 'TURN_NOT_FOUND');
    return turn;
  }

  async function byRequest(actor: AssetPrincipal, requestId: string, hash?: string) {
    const key = hash === undefined ? { requestId } : { requestId, hash };
    const row = await store.lookup(actor.userId, key);
    try {
      const turn = await projectOne(actor, row);
      const session = await store.sessionForTurn(actor.userId, row.id);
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

  async function edit(actor: AssetPrincipal, request: EditRequest) {
    const owner = actor.userId;
    const { requestId, input } = request;
    const { source, operation, parameters } = input;
    const sourceAssetId = source.assetId;
    switch (operation) {
      case 'image.crop':
      case 'image.flip':
        return store.local(owner, request, parameters.resultAssetId, objects);
      case 'image.upscale':
      case 'image.outpaint':
      case 'image.inpaint':
      case 'image.erase': {
        const editPrompt = 'prompt' in parameters ? parameters.prompt : '';
        const prompt =
          operation === 'image.erase'
            ? ERASE_EDIT_INSTRUCTION
            : operation === 'image.upscale'
              ? '放大原图并增强清晰度，保留原始内容。'
              : editPrompt === ''
                ? OUTPAINT_DEFAULT_INSTRUCTION
                : editPrompt;
        const sceneKey =
          operation === 'image.upscale'
            ? 'image.smart_upscale'
            : operation === 'image.erase'
              ? 'image.inpaint'
              : operation;
        return images.createImage(
          actor,
          requestId,
          { kind: 'scene', sceneKey },
          {
            ...parameters,
            imageAssetId: sourceAssetId,
            prompt,
            ...(operation === 'image.erase' ? { maskMode: 'erase' } : {}),
          },
          { editPrompt },
          store.image(owner, request),
        );
      }
      case 'video.upscale':
      case 'video.subtitle_remove':
        return videos.create(
          actor,
          operation === 'video.upscale'
            ? {
                requestId,
                sceneKey:
                  parameters.resolution === '4k'
                    ? 'video.smart_upscale_4k'
                    : 'video.smart_upscale_1080p',
                parameters: { sourceAssetId },
              }
            : { requestId, sceneKey: operation, parameters: { sourceAssetId, ...parameters } },
          undefined,
          { source: 'workbench', certifiedSlots: [], persist: store.video(owner, request) },
        );
      case 'video.frame_extract':
      case 'video.trim':
      case 'audio.trim':
      case 'audio.speed': {
        if (!media) throw new HttpError(400, 'MEDIA_OPERATION_UNAVAILABLE');
        const { source: origin, ...command } = input;
        const inputs = [{ assetId: origin.assetId }];
        const job: MediaBusinessRequest =
          command.operation === 'video.frame_extract'
            ? {
                requestId,
                inputs,
                operation: 'frames.extract',
                parameters: { mode: 'single', timestamp: command.parameters.timestamp },
              }
            : { requestId, inputs, ...command };
        const sourceLabel = {
          'video.frame_extract': '视频选帧',
          'video.trim': '视频裁剪',
          'audio.trim': '音频截取',
          'audio.speed': '音频变速',
        }[operation];
        return media.createForBusiness(
          actor,
          job,
          {
            context: { contextType: 'workbench' },
            sourceLabel,
            sourceSnapshot: input,
            output:
              operation === 'video.frame_extract'
                ? { role: 'frame', name: 'frame-0.jpg' }
                : operation === 'video.trim'
                  ? { role: 'primary' }
                  : { role: 'audio' },
          },
          store.media(owner, request),
        );
      }
    }
  }

  async function submit(actor: AssetPrincipal, request: Submission) {
    const owner = actor.userId;
    if (await store.existing(owner, request))
      return byRequest(actor, request.requestId, request.hash);
    if (request.kind === 'media.edit') {
      await edit(actor, request);
    } else if (request.kind === 'audio.generate') {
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
      await reconcileBeforeDelete(owner, id, 'session');
      return store.remove(owner, id, () => activeAudio(owner));
    },
    async removeTurn(owner: string, id: string) {
      await reconcileBeforeDelete(owner, id, 'turn');
      return store.removeTurn(owner, id, () => activeAudio(owner));
    },
    async list(actor: AssetPrincipal, id: string, page: ReturnType<typeof turnPage>) {
      const { rows, nextCursor } = await store.list(actor.userId, id, page);
      return { items: await project(actor, rows), nextCursor };
    },
    async get(actor: AssetPrincipal, id: string) {
      const row = await store.lookup(actor.userId, { id });
      return projectOne(actor, row);
    },
    async active(actor: AssetPrincipal, watch: string[]) {
      const rows = await store.active(actor.userId, watch, await activeAudio(actor.userId));
      return { items: await project(actor, rows), nextCursor: null };
    },
    byRequest,
    submit,
  };
}
