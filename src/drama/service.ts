import { createLogger } from '@mio/foundation/logging';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { DramaStore } from './store.ts';
import type { PromptRuntime } from '../prompts/runner.ts';
import type { ProviderPrincipal } from '../providers/contracts.ts';
import type { DramaProviders } from './tasks.ts';
import type { AdoptionInput, TaskAction, TaskInput } from './script-contracts.ts';
import type { DramaConversations } from './dialogue.ts';
import type { ConversationProjectContextResolver } from '../conversations/project-context.ts';
import { DramaTaskRunner } from './task-runner.ts';
import { SubjectImageRunner } from './subject-image-runner.ts';
import { ShotMediaRunner } from './shot-media-runner.ts';
import { ShotVideoRunner } from './shot-video-runner.ts';
import type { DramaVideos, ShotVideoGenerationInput } from './shot-video-contracts.ts';
import type { DramaMedia, ShotFrameInput, ShotTrimInput } from './shot-media-contracts.ts';
import type {
  DramaAudio,
  ShotAudioGenerationInput,
  ShotImageGenerationInput,
  ShotMediaScope,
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
  readonly providers?: DramaProviders;
  readonly conversations?: () => DramaConversations | undefined;
  readonly images?: () => DramaImages | undefined;
  readonly audio?: () => DramaAudio | undefined;
  readonly videos?: () => DramaVideos | undefined;
  readonly media?: () => DramaMedia | undefined;
  readonly objects?: () => AssetObjectStore | undefined;
  readonly library?: () =>
    Pick<AssetLibraryService, 'contextHistory' | 'readDramaImport'> | undefined;
}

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
      : new SubjectImageRunner(store.subjectImages, ports.images);
  const shotMediaRunner =
    ports.images === undefined && ports.audio === undefined
      ? undefined
      : new ShotMediaRunner(store.shotMedia, ports.images, ports.audio);
  const shotVideoRunner = ports.videos
    ? new ShotVideoRunner(store.shotVideos, ports.videos)
    : undefined;
  const active = new Set<Promise<unknown>>();
  const log = createLogger('app', 'drama');
  let closing: Promise<void> | undefined;
  let retired = false;
  let polling: Promise<void> | undefined;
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
  function wake(): void {
    if (retired || polling !== undefined) return;
    polling = run(async (current) => {
      await current.copies.round();
      await runner?.round();
      await imageRunner?.round();
      await shotMediaRunner?.round();
      await shotVideoRunner?.round();
      const media = ports.media?.();
      if (media) {
        await current.shotMediaEdits.round(media);
        await current.compositionMedia.round(media);
      }
      const objects = ports.objects?.();
      if (objects?.putArchive) await current.jianyingExports.round(objects, media);
    })
      .catch(() => {
        log.error('DRAMA_COPY_ROUND_FAILED');
      })
      .finally(() => {
        polling = undefined;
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
      );
      if (!('mode' in input) || input.mode !== 'execute') return admitted;
      const lookup = () => current.tasks.get(actor.userId, admitted.projectId, admitted.id);
      const observed = await lookup();
      if (observed.state !== 'pending' && observed.state !== 'running') return observed;
      wake();
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          polling,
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
  const timer = setInterval(wake, 250);
  timer.unref();
  wake();
  return {
    run,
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
      return run((current) =>
        current.tasks.create(actor, projectId, action, itemId, input, providers),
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
      return run((current) => current.subjectTasks.create(actor, id, action, input, providers));
    },
    generateSubjects(
      actor: ProviderPrincipal,
      id: string,
      input: SubjectGenerationInput | SubjectBatchGenerationInput,
    ) {
      if (ports.images?.() === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
      return run((current) => current.subjectImages.create(actor.userId, id, input));
    },
    editCandidate(actor: ProviderPrincipal, id: string, input: CandidateEditInput) {
      if (input.mode === 'uploaded')
        return run((current) => current.subjectMedia.uploadedEdit(actor.userId, id, input));
      if (ports.images?.() === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
      return run((current) => current.subjectImages.edit(actor.userId, id, input));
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
      return run((current) => current.shotMedia.createImages(ownerId, scope, input));
    },
    createShotAudios(ownerId: string, scope: ShotMediaScope, input: ShotAudioGenerationInput) {
      if (ports.audio?.() === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'AUDIO_UNAVAILABLE');
      return run((current) => current.shotMedia.createAudios(ownerId, scope, input));
    },
    createShotVideos(ownerId: string, scope: ShotMediaScope, input: ShotVideoGenerationInput) {
      const videos = ports.videos?.();
      if (!videos) throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'VIDEO_UNAVAILABLE');
      return run((current) => current.shotVideos.create(ownerId, scope, input, videos));
    },
    extractShotFrame(ownerId: string, shotId: string, input: ShotFrameInput) {
      if (!ports.media?.())
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_UNAVAILABLE');
      return run((current) => current.shotMediaEdits.createFrame(ownerId, shotId, input));
    },
    trimShotVideo(ownerId: string, shotId: string, input: ShotTrimInput) {
      if (!ports.media?.())
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_UNAVAILABLE');
      return run((current) => current.shotMediaEdits.trim(ownerId, shotId, input));
    },
    createCompositionRender(ownerId: string, compositionId: string, input: CompositionRenderInput) {
      if (!ports.media?.())
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_UNAVAILABLE');
      return run((current) => current.compositionMedia.createRender(ownerId, compositionId, input));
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
      return run((current) => current.jianyingExports.create(ownerId, episodeId, input));
    },
    async getJianyingExport(ownerId: string, episodeId: string, exportId: string) {
      const result = await run((current) =>
        current.jianyingExports.get(ownerId, episodeId, exportId),
      );
      if (result.state === 'unknown') wake();
      return result;
    },
    editShotImage(ownerId: string, shotId: string, input: CandidateEditInput) {
      if (input.mode === 'model' && ports.images?.() === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
      return run((current) => current.shotMedia.editImage(ownerId, shotId, input));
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
