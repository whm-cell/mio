import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { VideoCapabilitiesView } from '../../src/generations/video/contracts.ts';
import {
  downloadAsset,
  probeCode,
  runDramaTask,
  uploadVideo,
  waitForState,
} from './drama-live-http.ts';
import type { Evidence, ProbeHttp, SupplierExpectation } from './drama-live-http.ts';

const CHAT_WAIT = 120_000;
const IMAGE_WAIT = 300_000;
const AUDIO_WAIT = 260_000;
const MEDIA_WAIT = 180_000;
const VIDEO_WAIT = 600_000;
const STORY =
  '雨停后，阿青在石桥上发现写有“渡口”二字的纸条。第二天，她带纸条到渡口，发现失踪的铜铃。晚间，阿青将铜铃交还祖母，得知这是祖父留下的信物。';

type Revision = { id: string; revision: number };
type Episode = Revision & { status: string; episodeNumber: number; text: string };
type ShotRow = Revision & { episodeId: string; subjectIds: string[] };
type Board = { set: Revision | null; shots: ShotRow[] };
type Listed<T> = { items: T[] };
type Subject = Revision & {
  name: string;
  displayPrompt: string;
  primaryCandidateId?: string | null;
};
type Candidate = { id: string; assetId: string; mediaType: 'image' | 'video'; source: string };
type ShotImageResult = { jobId: string | null; candidateIds: string[] };
type ShotAudioResult = {
  lines: { jobId: string | null; assetId: string | null; durationMs: number | null }[];
};
type ImageParameters = {
  allowGenerateReferences: boolean;
  allowExplicitN: boolean;
  allowedQualities?: string[];
  supportedOperations: string[];
  requiresAsync: boolean;
};
type Model = {
  modelRef: string;
  modelId: string;
  category?: string;
  runnable?: boolean;
  adaptation?: { metadata?: { contextWindow?: number } } | null;
  image?: { runnable: boolean; parameters: ImageParameters | null };
};
type Voice = {
  voiceRef: string;
  generationAvailable: boolean;
  registrationModelRef: string | null;
};

export interface WorkflowContext {
  api: ProbeHttp;
  ownerId: string;
  pool: Pool;
  providers: Pool;
  directory: string;
  record: Evidence;
}
export interface WorkflowOutput {
  projectId: string;
  episodeId: string;
  sourceAssetId: string;
  source: 'onelink-generated' | 'ffmpeg-testsrc2-sine';
  fixtureAssetId?: string;
  alternateAssetId?: string;
  audioAssetId?: string;
}

type ProjectContext = WorkflowContext & { projectId: string };
type ShotMarkers = { image: string; speech?: string };

const marker = () => `MioD6-${randomUUID()}`;

function supplier(
  model: Model,
  operation: SupplierExpectation['operation'],
  identityMarker: string,
): SupplierExpectation {
  return { operation, modelId: model.modelId, marker: identityMarker };
}

export async function optionalStep<T>(record: Evidence, name: string, action: () => Promise<T>) {
  try {
    return await action();
  } catch (error) {
    record('step-failed', { step: name, code: probeCode(error) });
    return undefined;
  }
}

async function catalog({ api, record }: WorkflowContext) {
  const modelList = await optionalStep(record, 'model-catalog', () =>
    api<Listed<Model>>('model-catalog', '/providers/onelink/models'),
  );
  const items = modelList?.items ?? [];
  const chatModels = items.filter(
    (item) => item.runnable && (item.adaptation?.metadata?.contextWindow ?? 0) >= 8_000,
  );
  const chat = chatModels.find(({ modelId }) => /deepseek-v3/.test(modelId)) ?? chatModels[0];
  const images = items.filter(
    ({ image }) => image?.runnable && image.parameters?.supportedOperations.includes('generate'),
  );
  const refs = images.filter(({ image }) => image?.parameters?.allowGenerateReferences);
  const shot = refs.find(({ image }) => !image?.parameters?.requiresAsync) ?? refs[0];
  const portrait = shot ?? images[0];
  const speech = await optionalStep(record, 'voice-model-catalog', async () => {
    const [models, voices] = await Promise.all([
      api<Listed<Model>>('tts-models', '/audio/models?operation=tts'),
      api<Listed<Voice>>('voice-list', '/audio/voices?limit=100'),
    ]);
    for (const model of models.items) {
      const voice = voices.items.find(
        (item) =>
          item.generationAvailable &&
          (item.registrationModelRef === null || item.registrationModelRef === model.modelRef),
      );
      if (voice) return { model, voice };
    }
    throw new Error('DRAMA_PROBE_TTS_MODEL_OR_VOICE_UNAVAILABLE');
  });
  record('supplier-models', {
    chatModel: chat?.modelId,
    portraitModel: portrait?.modelId,
    shotImageModel: shot?.modelId,
    ttsModel: speech?.model.modelId,
    videoMemberships: items.filter(({ category }) => category === 'video').length,
  });
  return {
    chat,
    portrait,
    shot,
    speech,
    videos: items.filter(({ category }) => category === 'video'),
  };
}

async function writeAndPublish(
  context: ProjectContext,
  chat: Model | undefined,
): Promise<{ episode: Episode; sourceRevision: number }> {
  const { api, projectId, record } = context;
  const project = `/drama-projects/${projectId}`;
  const script = `${project}/script`;
  const written = await api<{ revision: number }>(
    'write-script',
    `${script}/text`,
    { requestId: randomUUID(), baseRevision: 1, text: STORY },
    'PUT',
  );
  const published = await optionalStep(record, 'publish-three-episodes', async () => {
    assert(chat, 'DRAMA_PROBE_CHAT_MODEL_UNAVAILABLE');
    const identityMarker = marker();
    const confirmed = await runDramaTask(
      context,
      'confirm-script',
      `${script}/confirm`,
      {
        baseRevision: written.revision,
        episodeCount: 3,
        modelRef: chat.modelRef,
        instruction: `根据三个连续事件拆成三集，保留唯一角色阿青的姓名。每集正文只写一两句。忽略备注 ${identityMarker}，不要写入结果。`,
      },
      CHAT_WAIT,
      supplier(chat, 'chat', identityMarker),
    );
    const result = await api<{ revision: number; stage: string }>(
      'publish-script',
      `${script}/structure/publish`,
      {
        requestId: randomUUID(),
        baseRevision: confirmed.settledRevision,
        impactPolicy: 'preserve_downstream',
      },
      'POST',
      201,
    );
    const { items } = await api<Listed<Episode>>('published-episodes', `${project}/episodes`);
    assert(result.stage === 'published' && items.length === 3, 'DRAMA_PROBE_PUBLISH_MISMATCH');
    record('published-episodes', {
      episodes: items.map(({ id, status, episodeNumber }) => ({ id, status, episodeNumber })),
    });
    return { episode: items[0]!, sourceRevision: result.revision };
  });
  if (published) return published;

  const episode = await api<Episode>(
    'create-fallback-episode',
    `${project}/episodes`,
    { requestId: randomUUID(), episodeNumber: 99, title: '独立剪辑验证' },
    'POST',
    201,
  );
  const scripted = await api<Episode>(
    'write-fallback-episode',
    `/drama-episodes/${episode.id}/script`,
    { requestId: randomUUID(), baseRevision: episode.revision, text: '阿青在桥头捡到一封信。' },
    'PUT',
  );
  record('input-source', { target: 'episode', id: scripted.id, source: 'manual-api' });
  return { episode: scripted, sourceRevision: written.revision };
}

function smallImageParameters(model: Model) {
  const parameters = model.image?.parameters;
  return {
    ...(parameters?.allowExplicitN ? { n: 1 } : {}),
    ...(parameters?.allowedQualities?.includes('low') ? { quality: 'low' } : {}),
  };
}

async function character(
  context: ProjectContext,
  episode: Episode,
  sourceRevision: number,
  chat: Model | undefined,
  image: Model | undefined,
) {
  const { api, projectId, record } = context;
  const project = `/drama-projects/${projectId}`;
  const extracted = await optionalStep(record, 'extract-subject', async () => {
    assert(chat, 'DRAMA_PROBE_CHAT_MODEL_UNAVAILABLE');
    const identityMarker = marker();
    await api(
      'prepare-extraction-input',
      `/drama-episodes/${episode.id}/script`,
      {
        requestId: randomUUID(),
        baseRevision: episode.revision,
        text: `${episode.text}\n本段的探针标记为 ${identityMarker}，它不是主体或道具。`,
      },
      'PUT',
    );
    await runDramaTask(
      context,
      'extract-subject',
      `${project}/script/extract-subjects`,
      { sourceRevision, episodeIds: [episode.id], modelRef: chat.modelRef },
      CHAT_WAIT,
      supplier(chat, 'chat', identityMarker),
    );
    const { items } = await api<Listed<Subject>>(
      'extracted-character',
      `${project}/subjects?kind=character&episodeId=${episode.id}`,
    );
    assert(items.length, 'DRAMA_PROBE_NO_EXTRACTED_CHARACTER');
    return items.find(({ name }) => name === '阿青') ?? items[0]!;
  });
  const subject =
    extracted ??
    (await api<Subject>(
      'create-fallback-character',
      `${project}/subjects`,
      {
        requestId: randomUUID(),
        kind: 'character',
        name: '阿青',
        description: '手拿折伞的纸偶',
        displayPrompt: '水墨插图，手拿白色折伞的纸偶，单色背景，光线柔和',
      },
      'POST',
      201,
    ));
  const path = `/drama-subjects/${subject.id}`;
  const portrait = await optionalStep(record, 'character-portrait', async () => {
    assert(image, 'DRAMA_PROBE_IMAGE_MODEL_UNAVAILABLE');
    const identityMarker = marker();
    const addressed = await api<Subject>(
      'prepare-portrait-input',
      path,
      {
        baseRevision: subject.revision,
        displayPrompt: `${subject.displayPrompt}。浅色背景。探针标记 ${identityMarker} 不属于画面，不渲染文字。`,
      },
      'PATCH',
    );
    await runDramaTask(
      context,
      'character-portrait',
      `${path}/generations`,
      {
        modelRef: image.modelRef,
        baseRevision: addressed.revision,
        parameters: smallImageParameters(image),
      },
      IMAGE_WAIT,
      supplier(image, 'image.generate', identityMarker),
    );
    const { items } = await api<Listed<Candidate>>('character-candidates', `${path}/candidates`);
    assert(
      items.length === 1 && items[0]!.source === 'generated',
      'DRAMA_PROBE_PORTRAIT_CARDINALITY',
    );
    const current = await api<Subject>('character-revision', path);
    await api(
      'character-primary',
      `${path}/primary`,
      { baseRevision: current.revision, candidateId: items[0]!.id },
      'PUT',
    );
    const primary = await api<Subject>('read-character-primary', path);
    assert(primary.primaryCandidateId === items[0]!.id, 'DRAMA_PROBE_PORTRAIT_PRIMARY');
    await downloadAsset(api, projectId, items[0]!.assetId, record, 'character-portrait');
    return items[0]!;
  });
  record('input-source', {
    target: 'character',
    id: subject.id,
    source: extracted ? 'llm-extraction' : 'manual-api',
  });
  return { subject, portrait };
}

async function storyboard(
  context: ProjectContext,
  episode: Episode,
  chat: Model | undefined,
  subject: Subject,
  markers: ShotMarkers,
) {
  const { api, record } = context;
  const episodePath = `/drama-episodes/${episode.id}`;
  const path = `${episodePath}/storyboard`;
  const { items: episodes } = await api<Listed<Episode>>(
    'storyboard-episode-revision',
    `/drama-projects/${context.projectId}/episodes`,
  );
  const currentEpisode = episodes.find(({ id }) => id === episode.id);
  assert(currentEpisode, 'DRAMA_PROBE_EPISODE_MISSING');
  const blocked = await api<{ error: { code: string } }>(
    'start-edit-without-storyboard',
    `${episodePath}/start-edit`,
    { requestId: randomUUID(), baseRevision: currentEpisode.revision },
    'POST',
    409,
  );
  assert(blocked.error.code === 'STORYBOARD_REQUIRED', 'DRAMA_PROBE_START_EDIT_GUARD');
  const generated = await optionalStep(record, 'smart-storyboard', async () => {
    assert(chat, 'DRAMA_PROBE_CHAT_MODEL_UNAVAILABLE');
    const identityMarker = marker();
    return runDramaTask(
      context,
      'smart-storyboard',
      `${path}/generations`,
      {
        modelRef: chat.modelRef,
        instruction: `只拆一个四秒镜头，明确用允许的代号提及主角。处理时忽略注记 ${identityMarker}。`,
      },
      CHAT_WAIT,
      supplier(chat, 'chat', identityMarker),
    );
  });
  const read = () => api<Board>('read-storyboard', path);
  let board = await read();
  if (!board.shots.length) {
    await api(
      'create-fallback-shot',
      `${episodePath}/shots`,
      {
        requestId: randomUUID(),
        shotNumber: 1,
        framing: '中景',
        cameraMotion: '固定机位',
        angle: '平视拍摄',
        composition: '中心构图',
        durationSeconds: 4,
        description: '雨过后的石桥。',
      },
      'POST',
      201,
    );
    board = await read();
  }
  const current = board.shots[0]!;
  const shot = await api<ShotRow>(
    'prepare-shot-inputs',
    `/drama-shots/${current.id}`,
    {
      requestId: randomUUID(),
      baseRevision: current.revision,
      subjectIds: [subject.id],
      imagePrompt: `@[${subject.id}] 拿着折伞在石桥旁捡起纸条，水墨画。忽略探针标记 ${markers.image}，不要生成文字。`,
      videoPrompt: '镜头固定，人物弯腰拾起纸条。',
      dialogues: markers.speech
        ? [{ speaker: '旁白', text: `桥上有封信，试声 ${markers.speech}。` }]
        : [],
    },
    'PATCH',
  );
  record('input-source', {
    target: 'shot',
    id: shot.id,
    source: generated ? 'llm-storyboard' : 'manual-api',
    designedSubjectIds: current.subjectIds,
    attachedSubjectId: subject.id,
  });
  return shot;
}

const candidates = (api: ProbeHttp, shotId: string) =>
  api<Listed<Candidate>>('read-shot-candidates', `/drama-shots/${shotId}/candidates`);

async function currentShot(api: ProbeHttp, episodeId: string, shotId: string) {
  const board = await api<Board>('refresh-shot', `/drama-episodes/${episodeId}/storyboard`);
  const shot = board.shots.find(({ id }) => id === shotId);
  assert(shot, 'DRAMA_PROBE_SHOT_MISSING');
  return shot;
}

async function shotImage(
  context: ProjectContext,
  shot: ShotRow,
  model: Model | undefined,
  portrait: Candidate | undefined,
  identityMarker: string,
) {
  const { api, projectId, ownerId, pool, record } = context;
  assert(model && portrait, 'DRAMA_PROBE_SHOT_REFERENCE_UNAVAILABLE');
  const path = `/drama-shots/${shot.id}`;
  const result = await runDramaTask(
    context,
    'shot-image',
    `${path}/image-generations`,
    {
      baseRevision: shot.revision,
      modelRef: model.modelRef,
      parameters: smallImageParameters(model),
    },
    IMAGE_WAIT,
    supplier(model, 'image.generate', identityMarker),
  );
  const [target] = result.output as ShotImageResult[];
  assert(target?.jobId && target.candidateIds.length === 1, 'DRAMA_PROBE_SHOT_IMAGE_CARDINALITY');
  const { rows } = await pool.query<{ refs: Array<{ assetId: string }> }>(
    "SELECT command #> '{input,images}' AS refs FROM mio_image_jobs WHERE owner_id=$1 AND id=$2",
    [ownerId, target.jobId],
  );
  const references = rows[0]?.refs?.map(({ assetId }) => assetId);
  assert.deepEqual(references, [portrait.assetId], 'DRAMA_PROBE_SHOT_REFERENCE_MISMATCH');
  const image = (await candidates(api, shot.id)).items.find(
    ({ id }) => id === target.candidateIds[0],
  );
  assert(image, 'DRAMA_PROBE_SHOT_IMAGE_MISSING');
  await selectFinal(context, shot, image);
  await downloadAsset(api, projectId, image.assetId, record, 'shot-image');
  record('shot-image-input', {
    taskId: result.id,
    jobId: target.jobId,
    sourceAssetIds: references,
  });
  return image;
}

async function selectFinal({ api }: ProjectContext, shot: ShotRow, candidate: Candidate) {
  const revision = (await currentShot(api, shot.episodeId, shot.id)).revision;
  await api(
    'set-shot-final',
    `/drama-shots/${shot.id}/final`,
    {
      requestId: randomUUID(),
      baseRevision: revision,
      candidateId: candidate.id,
      mediaType: candidate.mediaType,
    },
    'PUT',
  );
}

async function shotAudio(
  context: ProjectContext,
  shot: ShotRow,
  model: Model | undefined,
  identityMarker: string | undefined,
) {
  assert(model && identityMarker, 'DRAMA_PROBE_TTS_MODEL_OR_VOICE_UNAVAILABLE');
  const { api, projectId, record } = context;
  const latest = await currentShot(api, shot.episodeId, shot.id);
  const result = await runDramaTask(
    context,
    'shot-tts',
    `/drama-shots/${shot.id}/audio-generations`,
    { baseRevision: latest.revision, modelRef: model.modelRef },
    AUDIO_WAIT,
    supplier(model, 'audio.tts', identityMarker),
  );
  const targets = result.output as ShotAudioResult[];
  const [line] = targets[0]?.lines ?? [];
  assert(line?.assetId && line.durationMs, 'DRAMA_PROBE_SHOT_TTS_MISSING');
  await downloadAsset(api, projectId, line.assetId, record, 'shot-tts');
  record('tts-output', { assetId: line.assetId, jobId: line.jobId, durationMs: line.durationMs });
  return line.assetId;
}

async function generateVideo(
  context: ProjectContext,
  shot: ShotRow,
  items: Model[],
  image: Candidate | undefined,
) {
  const { api, record } = context;
  const seedance = items.find(({ modelId }) => modelId === 'doubao-seedance-2-0-fast');
  const capability =
    seedance &&
    (await api<VideoCapabilitiesView>(
      'seedance-capabilities',
      `/compute/video-capabilities/${encodeURIComponent(seedance.modelRef)}`,
    ));
  const mode = capability?.modes.find((item) => item.mode === 'first_frame' && item.supported);
  if (!seedance || !capability?.available || !mode || !image) {
    record('supplier-video-skipped', {
      dispatchCount: 0,
      reason:
        capability?.unavailableReason ??
        (image ? 'NO_APPROVED_TEST_ROUTE' : 'FIRST_FRAME_UNAVAILABLE'),
    });
    return undefined;
  }
  const path = `/drama-shots/${shot.id}`;
  const identityMarker = marker();
  const creationForm = {
    videoFramePrompt: `镜头固定，纸偶轻轻拾起一张纸。忽略探针标记 ${identityMarker}，不要生成文字。`,
    firstFrameAssetId: image.assetId,
    lastFrameAssetId: null,
    references: [],
  };
  const latest = await currentShot(api, shot.episodeId, shot.id);
  const updated = await api<ShotRow>(
    'attach-video-first-frame',
    path,
    { requestId: randomUUID(), baseRevision: latest.revision, creationForm },
    'PATCH',
  );
  const result = await runDramaTask(
    context,
    'shot-video',
    `${path}/video-generations`,
    {
      baseRevision: updated.revision,
      modelRef: seedance.modelRef,
      expectedCapabilitiesVersion: capability.capabilitiesVersion,
      parameters: { mode: 'first_frame', resolution: '480p', durationSeconds: 4 },
    },
    VIDEO_WAIT,
    supplier(seedance, 'video.generate', identityMarker),
  );
  const [target] = result.output as { candidateIds: string[] }[];
  const generated = (await candidates(api, shot.id)).items.find(
    ({ id }) => id === target?.candidateIds[0],
  );
  assert(generated, 'DRAMA_PROBE_VIDEO_CANDIDATE_MISSING');
  return generated;
}

async function deriveMedia(context: ProjectContext, shot: ShotRow, video: Candidate) {
  const { api, projectId, record } = context;
  const path = `/drama-shots/${shot.id}`;
  for (const target of [{ timestampSeconds: 1 }, { position: 'last' }]) {
    await optionalStep(record, 'extract-frame', async () => {
      const current = await currentShot(api, shot.episodeId, shot.id);
      const requestId = randomUUID();
      const admitted = await api<{ jobId: string }>(
        'extract-frame',
        `${path}/frames`,
        { requestId, baseRevision: current.revision, candidateId: video.id, target },
        'POST',
        202,
      );
      const result = await waitForState(
        () =>
          api<{ state: string; assetId: string; errorCode: string }>(
            'read-extracted-frame',
            `${path}/frames/${admitted.jobId}`,
          ),
        MEDIA_WAIT,
      );
      assert(
        result.state === 'succeeded' && result.assetId,
        result.errorCode ?? 'DRAMA_PROBE_FRAME_FAILED',
      );
      await downloadAsset(api, projectId, result.assetId, record, 'extract-frame');
      record('frame-output', { target, requestId, jobId: admitted.jobId, assetId: result.assetId });
    });
  }
  return optionalStep(record, 'trim-video', async () => {
    const current = await currentShot(api, shot.episodeId, shot.id);
    const task = await runDramaTask(
      context,
      'trim-video',
      `${path}/candidate-edits`,
      {
        baseRevision: current.revision,
        candidateId: video.id,
        mode: 'trim',
        startSeconds: 0.5,
        endSeconds: 2.5,
      },
      MEDIA_WAIT,
      false,
    );
    const { assetId, candidateId } = task.output as { assetId: string; candidateId: string };
    const currentCandidates = (await candidates(api, shot.id)).items;
    assert(
      currentCandidates.some(({ id }) => id === video.id) &&
        currentCandidates.some(({ id }) => id === candidateId),
      'DRAMA_PROBE_TRIM_CANDIDATES_MISMATCH',
    );
    await downloadAsset(api, projectId, assetId, record, 'trim-video');
    record('trim-output', { taskId: task.id, assetId, candidateId, sourceAssetId: video.assetId });
    return assetId;
  });
}

export async function runWorkflow(
  context: WorkflowContext,
  videoBytes: Buffer,
): Promise<WorkflowOutput> {
  const { api, record } = context;
  const models = await catalog(context);
  const { id: projectId } = await api<Revision>(
    'create-drama-project',
    '/drama-projects',
    {
      requestId: randomUUID(),
      name: `D6 live ${randomUUID().slice(0, 8)}`,
      visualStyle: '水墨',
      aspectRatio: '16:9',
      creationMode: 'dialogue',
      ...(models.speech ? { narratorVoiceRef: models.speech.voice.voiceRef } : {}),
    },
    'POST',
    201,
  );
  record('drama-project-created', { projectId });
  const scoped = { ...context, projectId };
  const { episode, sourceRevision } = await writeAndPublish(scoped, models.chat);
  const { subject, portrait } = await character(
    scoped,
    episode,
    sourceRevision,
    models.chat,
    models.portrait,
  );
  const markers: ShotMarkers = {
    image: marker(),
    ...(models.speech ? { speech: String(randomInt(100_000_000, 1_000_000_000)) } : {}),
  };
  const shot = await storyboard(scoped, episode, models.chat, subject, markers);
  const image = await optionalStep(record, 'shot-image', () =>
    shotImage(scoped, shot, models.shot, portrait, markers.image),
  );
  const audioAssetId = await optionalStep(record, 'shot-tts', () =>
    shotAudio(scoped, shot, models.speech?.model, markers.speech),
  );
  const generated = await optionalStep(record, 'shot-video', () =>
    generateVideo(scoped, shot, models.videos, image ?? portrait),
  );
  const current = await currentShot(api, episode.id, shot.id);
  const fixtureAssetId = generated ? undefined : await uploadVideo(api, videoBytes, record);
  const video =
    generated ??
    (await api<Candidate>(
      'attach-fallback-video',
      `/drama-shots/${shot.id}/candidates`,
      {
        requestId: randomUUID(),
        baseRevision: current.revision,
        assetId: fixtureAssetId,
        mediaType: 'video',
        source: 'project_upload',
      },
      'POST',
      201,
    ));
  await selectFinal(scoped, shot, video);
  const source = generated ? 'onelink-generated' : 'ffmpeg-testsrc2-sine';
  record('shot-final-video', {
    shotId: shot.id,
    assetId: video.assetId,
    candidateId: video.id,
    source,
  });
  const alternateAssetId = await deriveMedia(scoped, shot, video);
  return {
    projectId,
    episodeId: episode.id,
    sourceAssetId: video.assetId,
    source,
    ...(fixtureAssetId ? { fixtureAssetId } : {}),
    ...(alternateAssetId ? { alternateAssetId } : {}),
    ...(audioAssetId ? { audioAssetId } : {}),
  };
}
