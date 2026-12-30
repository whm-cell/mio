import { createLogger } from '@mio/foundation/logging';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { CopyInput } from './contracts.ts';
import type { DramaStore } from './store.ts';
import type { PromptRuntime } from '../prompts/runner.ts';
import type { ProviderPrincipal } from '../providers/contracts.ts';
import type { ProviderService, SceneRouteProvider } from '../providers/service.ts';
import type { DramaProviders } from './tasks.ts';
import type {
  AdoptionInput,
  EpisodeScriptGenerationInput,
  RevisionInput,
  TaskAction,
  TaskInput,
} from './script-contracts.ts';
import type { DramaConversations } from './dialogue.ts';
import type { ConversationProjectContextResolver } from '../conversations/project-context.ts';
import { DramaTaskRunner } from './task-runner.ts';
import { SubjectImageRunner } from './subject-image-runner.ts';
import { ShotMediaRunner } from './shot-media-runner.ts';
import { ShotVideoRunner } from './shot-video-runner.ts';
import type {
  DramaVideos,
  ShotVideoEditInput,
  ShotVideoGenerationInput,
} from './shot-video-contracts.ts';
import type { DramaMedia, ShotFrameInput, ShotTrimInput } from './shot-media-contracts.ts';
import type {
  DramaAudio,
  ShotAudioGenerationInput,
  ShotImageEditInput,
  ShotImageGenerationInput,
  ShotMediaScope,
  VoiceReferenceAssetLookup,
} from './shot-media-contracts.ts';
import type {
  GenerateStoryboardInput,
  ReworkStoryboardInput,
} from './storyboard-task-contracts.ts';
import type { StoryboardImportInput } from './storyboard-contracts.ts';
import type { DramaImages } from './subject-images.ts';
import type {
  SubjectExtractionInput,
  SubjectFieldsInput,
  SubjectGenerationInput,
  SubjectBatchGenerationInput,
  CandidateEditInput,
} from './subject-contracts.ts';
import type { AssetLibraryService } from '../asset-library/service.ts';
import type { OverviewMediaQuery } from './contracts.ts';
import type { createAudioStore } from '../audio/jobs/store.ts';
import type { DramaImportKind } from '../asset-library/project-files.ts';
import type { ScriptImportInput } from './script-imports.ts';
import type { HistoryQuery } from '../asset-library/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import type {
  CompositionRenderInput,
  JianyingExportInput,
  MediaWaveformInput,
} from './composition-contracts.ts';

/** Tracks admitted local work so plugin retirement never closes its pool under a request. */
export interface DramaPorts {
  readonly runtime?: PromptRuntime;
  readonly providers?: DramaProviders &
    Partial<SceneRouteProvider & Pick<ProviderService, 'snapshotImage'>>;
  readonly conversations?: () => DramaConversations | undefined;
  readonly images?: () => DramaImages | undefined;
  readonly subjectImageConcurrency?: () => number;
  readonly audio?: () => DramaAudio | undefined;
  readonly speechRecords?: () => ReturnType<typeof createAudioStore>['speechRecords'] | undefined;
  readonly voiceReferenceAssets?: () => VoiceReferenceAssetLookup | undefined;
  readonly videos?: () => DramaVideos | undefined;
  readonly media?: () => DramaMedia | undefined;
  readonly objects?: () => AssetObjectStore | undefined;
  readonly library?: () =>
    Pick<AssetLibraryService, 'contextHistory' | 'readDramaImport'> | undefined;
}

type DramaLane = 'dispatch' | 'llm' | 'export';

export function createDramaService(store: DramaStore, ports: DramaPorts = {}) {
  const runner =
    ports.runtime && ports.providers
      ? new DramaTaskRunner(
          store.tasks,
          ports.runtime,
          ports.providers,
          store.subjectTasks,
          store.storyboardTasks,
        )
      : undefined;
  const imageRunner =
    ports.images === undefined
      ? undefined
      : new SubjectImageRunner(store.subjectImages, ports.images, ports.subjectImageConcurrency);
  const shotMediaRunner =
    ports.images === undefined && ports.audio === undefined
      ? undefined
      : new ShotMediaRunner(store.shotMedia, ports.images, ports.audio);
  const shotVideoRunner = ports.videos
    ? new ShotVideoRunner(store.shotVideos, ports.videos, ports.media)
    : undefined;
  const active = new Set<Promise<unknown>>();
  const log = createLogger('app', 'drama');
  let closing: Promise<void> | undefined;
  let retired = false;
  const rounds: Partial<Record<DramaLane, Promise<void>>> = {};
  const requested = new Set<DramaLane>();
  function run<T>(action: (store: DramaStore) => Promise<T>): Promise<T> {
    if (retired)
      return Promise.reject(new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'DRAMA_UNAVAILABLE'));
    const pending = action(store);
    active.add(pending);
    void pending.then(
      () => active.delete(pending),
      () => active.delete(pending),
    );
    return pending;
  }
  async function round(event: string, action: () => Promise<void> | undefined): Promise<void> {
    try {
      await action();
    } catch {
      log.error(event);
    }
  }

  async function dispatchRound(current: DramaStore): Promise<void> {
    await round('DRAMA_COPY_ROUND_FAILED', () => current.copies.round());
    await round('DRAMA_IMAGE_ROUND_FAILED', () => imageRunner?.round());
    await round('DRAMA_SHOT_MEDIA_ROUND_FAILED', () => shotMediaRunner?.round());
    await round('DRAMA_SHOT_VIDEO_ROUND_FAILED', () => shotVideoRunner?.round());
    const media = ports.media?.();
    if (media) {
      await round('DRAMA_SHOT_MEDIA_EDIT_ROUND_FAILED', () => current.shotMediaEdits.round(media));
      await round('DRAMA_COMPOSITION_RENDER_ROUND_FAILED', () =>
        current.compositionMedia.round(media),
      );
    }
  }

  function roundLane(current: DramaStore, lane: DramaLane): Promise<void> {
    switch (lane) {
      case 'dispatch':
        return round('DRAMA_DISPATCH_ROUND_FAILED', () => dispatchRound(current));
      case 'llm':
        return round('DRAMA_TASK_ROUND_FAILED', () => runner?.round());
      case 'export':
        return round('DRAMA_JIANYING_EXPORT_ROUND_FAILED', () => {
          const objects = ports.objects?.();
          if (objects?.putArchive) return current.jianyingExports.round(objects, ports.media?.());
        });
    }
  }

  function startLane(lane: DramaLane): void {
    if (rounds[lane]) return;
    rounds[lane] = run((current) =>
      Promise.resolve().then(async () => {
        try {
          while (!retired) {
            requested.delete(lane);
            await roundLane(current, lane);
            if (!requested.has(lane)) break;
          }
        } finally {
          delete rounds[lane];
        }
      }),
    );
  }

  function wake(lane?: DramaLane): void {
    if (retired) return;
    if (lane) {
      // A write can commit after this lane has already scanned its queue.
      requested.add(lane);
      startLane(lane);
      return;
    }
    startLane('dispatch');
    startLane('llm');
    startLane('export');
  }

  function runAndWake<T>(lane: DramaLane, action: (current: DramaStore) => Promise<T>): Promise<T> {
    return run(async (current) => {
      const result = await action(current);
      wake(lane);
      return result;
    });
  }
  async function submitStoryboard(
    actor: ProviderPrincipal,
    episodeId: string,
    input: GenerateStoryboardInput | ReworkStoryboardInput,
  ) {
    const providers = ports.providers;
    if (providers === undefined || runner === undefined)
      throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'DRAMA_TASK_UNAVAILABLE');
    const action = 'mode' in input ? 'storyboard_rework' : 'storyboard_generate';
    return run(async (current) => {
      const admitted = await current.storyboardTasks.create(
        actor,
        episodeId,
        action,
        input,
        providers,
        !('mode' in input) && input.source === 'workbook'
          ? ports.library?.()?.readDramaImport
          : undefined,
      );
      wake('llm');
      if (!('mode' in input) || input.mode !== 'execute') return admitted;
      const lookup = () => current.tasks.get(actor.userId, admitted.projectId, admitted.id);
      const observed = await lookup();
      if (observed.state !== 'pending' && observed.state !== 'running') return observed;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          rounds.llm,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 750);
            timer.unref();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      return lookup();
    });
  }
  const resolveContext: ConversationProjectContextResolver = (lookup) =>
    run((current) => current.dialogue.resolveContext(lookup));
  const timer = setInterval(() => wake(), 2000);
  timer.unref();
  wake();
  return {
    run,
    overviewMedia(ownerId: string, id: string, input: OverviewMediaQuery) {
      return run(async (current) => {
        const page = await current.projects.overviewMedia(ownerId, id, input);
        const recordIds = page.items.flatMap((item) =>
          'recordId' in item && item.recordId ? [item.recordId] : [],
        );
        const records = recordIds.length
          ? await ports.speechRecords?.()?.(ownerId, recordIds)
          : undefined;
        const items = page.items.map((item) => {
          if (!('recordId' in item)) return item;
          const { recordId, ...clip } = item;
          const record = recordId && records?.get(recordId);
          if (!record || record.assetId !== clip.assetId || record.voiceRef !== clip.voiceRef)
            return clip;
          const { voiceSnapshot, modelRef, parameters, completedAt } = record;
          return { ...clip, voiceSnapshot, modelRef, parameters, completedAt };
        });
        return { items, nextCursor: page.nextCursor };
      });
    },
    scriptWorkspace(actor: ProviderPrincipal, projectId: string) {
      return run(async (current) => {
        const workspace = await current.scripts.get(actor.userId, projectId);
        const conversations =
          workspace.conversationId === null ? undefined : ports.conversations?.();
        const latestCompletedTurnRequestId =
          workspace.conversationId === null || conversations === undefined
            ? null
            : await conversations.latestCompletedRequestId(actor, workspace.conversationId);
        return { ...workspace, latestCompletedTurnRequestId };
      });
    },
    wake,
    resolveContext,
    dialogue(actor: ProviderPrincipal, projectId: string, modelRef?: string) {
      const conversations = ports.conversations?.();
      if (conversations === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CONVERSATION_UNAVAILABLE');
      return run((current) => current.dialogue.bind(actor, projectId, conversations, modelRef));
    },
    adopt(actor: ProviderPrincipal, projectId: string, input: AdoptionInput) {
      const conversations = ports.conversations?.();
      if (conversations === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CONVERSATION_UNAVAILABLE');
      return run((current) => current.dialogue.adopt(actor, projectId, input, conversations));
    },
    createTask(
      actor: ProviderPrincipal,
      projectId: string,
      action: TaskAction,
      itemId: string | null,
      input: TaskInput,
    ) {
      const providers = ports.providers;
      if (providers === undefined || runner === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'DRAMA_TASK_UNAVAILABLE');
      return runAndWake('llm', (current) =>
        current.tasks.create(actor, projectId, action, itemId, input, providers),
      );
    },
    generateEpisodeScript(
      actor: ProviderPrincipal,
      episodeId: string,
      input: EpisodeScriptGenerationInput,
    ) {
      const providers = ports.providers;
      if (providers === undefined || runner === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'DRAMA_TASK_UNAVAILABLE');
      return runAndWake('llm', (current) =>
        current.tasks.createEpisodeScript(actor, episodeId, input, providers),
      );
    },
    recoverScriptEpisodes(
      ownerId: string,
      projectId: string,
      taskId: string,
      input: RevisionInput,
    ) {
      if (runner === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'DRAMA_TASK_UNAVAILABLE');
      return runAndWake('llm', (current) =>
        current.tasks.recoverEpisodes(ownerId, projectId, taskId, input),
      );
    },
    createSubjectTask(
      actor: ProviderPrincipal,
      id: string,
      action: 'subject_extract' | 'subject_fields',
      input: SubjectExtractionInput | SubjectFieldsInput,
    ) {
      const providers = ports.providers;
      if (providers === undefined || runner === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'DRAMA_TASK_UNAVAILABLE');
      return runAndWake('llm', (current) =>
        current.subjectTasks.create(actor, id, action, input, providers),
      );
    },
    generateSubjects(
      actor: ProviderPrincipal,
      id: string,
      input: SubjectGenerationInput | SubjectBatchGenerationInput,
    ) {
      if (ports.images?.() === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
      const snapshotImage = ports.providers?.snapshotImage;
      return runAndWake('dispatch', (current) =>
        current.subjectImages.create(actor.userId, id, input, snapshotImage && { snapshotImage }),
      );
    },
    editCandidate(actor: ProviderPrincipal, id: string, input: CandidateEditInput) {
      if (input.mode === 'uploaded')
        return run((current) => current.subjectMedia.uploadedEdit(actor.userId, id, input));
      if (ports.images?.() === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
      return runAndWake('dispatch', (current) =>
        current.subjectImages.edit(actor.userId, id, input, ports.providers),
      );
    },
    importScript(
      ownerId: string,
      projectId: string,
      kind: DramaImportKind,
      input: ScriptImportInput,
    ) {
      const library = ports.library?.();
      if (library === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_LIBRARY_UNAVAILABLE');
      return run((current) =>
        current.scriptImports.run(ownerId, projectId, input, kind, library.readDramaImport),
      );
    },
    submitStoryboard,
    importStoryboard(ownerId: string, episodeId: string, input: StoryboardImportInput) {
      const library = ports.library?.();
      if (library === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_LIBRARY_UNAVAILABLE');
      return run((current) =>
        current.storyboardEditor.import(ownerId, episodeId, input, library.readDramaImport),
      );
    },
    createShotImages(ownerId: string, scope: ShotMediaScope, input: ShotImageGenerationInput) {
      if (ports.images?.() === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
      const snapshotImage = ports.providers?.snapshotImage;
      return runAndWake('dispatch', (current) =>
        current.shotMedia.createImages(ownerId, scope, input, snapshotImage && { snapshotImage }),
      );
    },
    createShotAudios(ownerId: string, scope: ShotMediaScope, input: ShotAudioGenerationInput) {
      return runAndWake('dispatch', (current) =>
        current.shotMedia.createAudios(ownerId, scope, input, ports.audio?.()),
      );
    },
    createShotVideos(ownerId: string, scope: ShotMediaScope, input: ShotVideoGenerationInput) {
      const videos = ports.videos?.();
      if (!videos) throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'VIDEO_UNAVAILABLE');
      return runAndWake('dispatch', (current) =>
        current.shotVideos.create(ownerId, scope, input, videos, ports.voiceReferenceAssets?.()),
      );
    },
    createShotVideoEdit(ownerId: string, shotId: string, input: ShotVideoEditInput) {
      const videos = ports.videos?.();
      if (!videos) throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'VIDEO_UNAVAILABLE');
      if (!ports.media?.())
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_UNAVAILABLE');
      return runAndWake('dispatch', (current) =>
        current.shotVideos.create(ownerId, { shotId }, input, videos),
      );
    },
    extractShotFrame(ownerId: string, shotId: string, input: ShotFrameInput) {
      if (!ports.media?.())
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_UNAVAILABLE');
      return runAndWake('dispatch', (current) =>
        current.shotMediaEdits.createFrame(ownerId, shotId, input),
      );
    },
    trimShotVideo(ownerId: string, shotId: string, input: ShotTrimInput) {
      if (!ports.media?.())
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_UNAVAILABLE');
      return runAndWake('dispatch', (current) =>
        current.shotMediaEdits.trim(ownerId, shotId, input),
      );
    },
    createCompositionRender(ownerId: string, compositionId: string, input: CompositionRenderInput) {
      if (!ports.media?.())
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_UNAVAILABLE');
      return runAndWake('dispatch', (current) =>
        current.compositionMedia.createRender(ownerId, compositionId, input),
      );
    },
    mediaWaveform(ownerId: string, projectId: string, input: MediaWaveformInput) {
      const media = ports.media?.();
      if (!media) throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_UNAVAILABLE');
      return run((current) => current.compositionMedia.waveform(ownerId, projectId, input, media));
    },
    createJianyingExport(ownerId: string, episodeId: string, input: JianyingExportInput) {
      const objects = ports.objects?.();
      if (!objects?.readMedia || !objects.putArchive)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
      return runAndWake('export', (current) =>
        current.jianyingExports.create(ownerId, episodeId, input),
      );
    },
    async getJianyingExport(ownerId: string, episodeId: string, exportId: string) {
      const result = await run((current) =>
        current.jianyingExports.get(ownerId, episodeId, exportId),
      );
      if (result.state === 'unknown') wake('export');
      return result;
    },
    editShotImage(ownerId: string, shotId: string, input: ShotImageEditInput) {
      if (input.mode === 'model' && ports.images?.() === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
      const edit = (current: DramaStore) =>
        current.shotMedia.editImage(ownerId, shotId, input, ports.providers);
      return input.mode === 'model' ? runAndWake('dispatch', edit) : run(edit);
    },
    createCopy(ownerId: string, projectId: string, input: CopyInput) {
      return runAndWake('dispatch', (current) => current.copies.create(ownerId, projectId, input));
    },
    shotHistory(actor: ProviderPrincipal, shotId: string, query: HistoryQuery) {
      const library = ports.library?.();
      if (library === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_LIBRARY_UNAVAILABLE');
      return run(async (current) => {
        const shot = await current.storyboards.findShot(
          current.storyboards.db.pool,
          actor.userId,
          shotId,
        );
        return library.contextHistory(actor, query, {
          projectId: shot.projectId,
          contextType: 'drama_shot',
          contextId: shotId,
        });
      });
    },
    subjectHistory(actor: ProviderPrincipal, id: string, query: HistoryQuery) {
      const library = ports.library?.();
      if (library === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_LIBRARY_UNAVAILABLE');
      return run(async (current) => {
        const subject = await current.subjects.load(current.subjects.db.pool, actor.userId, id);
        return library.contextHistory(actor, query, {
          projectId: subject.projectId,
          contextType: 'drama_subject',
          contextId: id,
        });
      });
    },
    close(): Promise<void> {
      return (closing ??= (async () => {
        retired = true;
        clearInterval(timer);
        await Promise.allSettled([...active]);
        await store.close();
      })());
    },
  };
}
export type DramaService = ReturnType<typeof createDramaService>;
