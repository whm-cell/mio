import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { VideoBusinessCreateRequest } from '../generations/video/business.ts';
import { DramaError } from './contracts.ts';
import type { ProjectRow } from './contracts.ts';
import type { StyleSnapshot } from './database.ts';
import { projectMediaSubjects, resolveMediaSpeaker } from './shot-media-plan.ts';
import type { MediaSubject } from './shot-media-plan.ts';
import type { VoiceReferenceAssetLookup } from './shot-media-contracts.ts';
import type {
  DramaVideos,
  ShotVideoGenerationInput,
  ShotVideoResult,
  ShotVideoTarget,
} from './shot-video-contracts.ts';
import type { ShotDialogue, ShotRow } from './storyboard-contracts.ts';
import { shotHistoryContext } from './storyboard-references.ts';

type Route = Awaited<ReturnType<DramaVideos['admissionForBusiness']>>;
type Parameters = VideoBusinessCreateRequest['parameters'];
type Reference = NonNullable<Parameters['references']>[number];
type SceneInputs = Pick<Parameters, 'firstFrame' | 'lastFrame' | 'references' | 'subjects'>;
type Dialogue = Pick<ShotDialogue, 'speaker' | 'text' | 'emotion' | 'speed'> & {
  readonly index: number;
  readonly voiceRef: string | null;
};
type Media = 'image' | 'audio' | 'video';
type Slot = { readonly media: Media; readonly label: string };
const slotLabels = { image: '参考图', audio: '参考音频', video: '参考视频' } as const;

interface SpeechReference {
  readonly shotId: string;
  readonly index: number;
  readonly assetId: string;
}

function sceneDialogues(
  shot: ShotRow,
  project: ProjectRow,
  speakerFor: ReturnType<typeof resolveMediaSpeaker>,
): Dialogue[] {
  return shot.dialogues.map((dialogue, index) => {
    const narration = dialogue.speaker === '旁白';
    const subject = narration ? undefined : speakerFor(dialogue);
    return {
      ...dialogue,
      index,
      speaker: subject?.name ?? dialogue.speaker,
      text: dialogue.text,
      voiceRef:
        dialogue.voiceRef ?? (narration ? project.narratorVoiceRef : (subject?.voiceRef ?? null)),
    };
  });
}

/** Only the latest clip for the same line text and bound voice represents the current dialogue. */
async function speechReferences(
  client: PoolClient,
  project: ProjectRow,
  dialogueByShot: ReadonlyMap<string, readonly Dialogue[]>,
) {
  const desired = Array.from(dialogueByShot).flatMap(([shotId, dialogues]) =>
    dialogues
      .filter(({ voiceRef }) => voiceRef !== null)
      .map(({ index, text, voiceRef, speed }) => ({ shotId, index, text, voiceRef, speed })),
  );
  if (desired.length === 0) return new Map<string, Map<number, string>>();
  const clips = await client.query<SpeechReference>(
    `SELECT DISTINCT ON (clip.shot_id,clip.dialogue_index) clip.shot_id AS "shotId",
      clip.dialogue_index AS index,clip.asset_id AS "assetId"
     FROM jsonb_to_recordset($3::jsonb) AS d("shotId" uuid,index integer,text text,"voiceRef" uuid,speed double precision)
     JOIN mio_drama_shot_audio_clips clip ON clip.shot_id=d."shotId" AND clip.dialogue_index=d.index
       AND clip.transcript=d.text AND clip.voice_ref=d."voiceRef"
       AND clip.dialogue_speed IS NOT DISTINCT FROM d.speed
       AND (d.speed IS NULL OR clip.speed=d.speed)
     LEFT JOIN mio_drama_tasks t ON t.id=clip.task_id AND t.owner_id=clip.owner_id
     WHERE clip.owner_id=$1 AND clip.project_id=$2
     ORDER BY clip.shot_id,clip.dialogue_index,t.created_at DESC NULLS LAST,clip.id DESC`,
    [project.ownerId, project.id, JSON.stringify(desired)],
  );
  return new Map(
    Array.from(
      Map.groupBy(clips.rows, (clip) => clip.shotId),
      ([shotId, rows]) => [shotId, new Map(rows.map(({ index, assetId }) => [index, assetId]))],
    ),
  );
}

async function boundVoiceReferences(
  client: PoolClient,
  ownerId: string,
  dialogues: ReadonlyMap<string, readonly Dialogue[]>,
  clips: Awaited<ReturnType<typeof speechReferences>>,
  resolve: VoiceReferenceAssetLookup,
) {
  const voiceRefs = new Set<string>();
  for (const [shotId, lines] of dialogues) {
    for (const { index, voiceRef } of lines)
      if (voiceRef !== null && !clips.get(shotId)?.has(index)) voiceRefs.add(voiceRef);
  }
  if (!voiceRefs.size) return new Map<string, string>();
  const candidates = await resolve(ownerId, [...voiceRefs]);
  const desired = Array.from(candidates).flatMap(([voiceRef, assets]) =>
    assets.map((assetId, position) => ({ voiceRef, assetId, position })),
  );
  if (!desired.length) return new Map<string, string>();
  const { rows } = await client.query<{ voiceRef: string; assetId: string }>(
    `SELECT DISTINCT ON (d."voiceRef") d."voiceRef",a.id AS "assetId"
     FROM jsonb_to_recordset($2::jsonb) AS d("voiceRef" uuid,"assetId" uuid,position integer)
     JOIN mio_assets a ON a.owner_id=$1 AND a.id=d."assetId"
     JOIN mio_asset_holders h ON h.owner_id=a.owner_id AND h.asset_id=a.id
       AND h.holder_type='provider_voice' AND h.holder_id=d."voiceRef"::text
     WHERE a.state='ready' AND a.raw_key IS NOT NULL AND a.content_type ~* '^audio/'
       AND NOT EXISTS (SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
         AND g.state IN ('pending','deleting','deleted'))
     ORDER BY d."voiceRef",d.position`,
    [ownerId, JSON.stringify(desired)],
  );
  return new Map(rows.map(({ voiceRef, assetId }) => [voiceRef, assetId]));
}

function frame(assetId: string | null): { assetId: string } {
  if (assetId === null) throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VIDEO_FRAME_REQUIRED');
  return { assetId };
}

function referencesRequired(): never {
  throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VIDEO_REFERENCES_REQUIRED');
}

function fullReferences(
  shot: ShotRow,
  subjects: readonly MediaSubject[],
  route: Route,
  dialogues: readonly Dialogue[],
  clips: ReadonlyMap<number, string> | undefined,
  voices: ReadonlyMap<string, string> | undefined,
) {
  const refs: Reference[] = [];
  const sequences = { image: 0, audio: 0, video: 0 };
  const slots = new Map<string, Slot>();
  function add(reference: Reference): Slot {
    const material = 'materialId' in reference;
    const media = material ? 'image' : (reference.mediaType ?? 'image');
    const key = material ? `material/${reference.materialId}` : `asset/${reference.assetId}`;
    const existing = slots.get(key);
    if (existing !== undefined) return existing;
    const slot = { media, label: `${slotLabels[media]}${++sequences[media]}` };
    slots.set(key, slot);
    refs.push(reference);
    return slot;
  }
  const meanings: string[] = [];
  for (const { assetId, mediaType, role } of shot.creationForm.references) {
    const slot = add({ assetId, mediaType, role: `reference_${mediaType}` });
    if (role !== undefined && role !== `reference_${mediaType}`)
      meanings.push(`${slot.label}用于${role}。`);
  }
  for (const subject of subjects) {
    const { name, kind, assetId, materialId } = subject;
    if (route.certifiedImages && kind === 'character' && materialId !== null) {
      meanings.push(`${add({ materialId }).label}对应${name}。`);
    } else if (assetId !== null) {
      meanings.push(
        `${add({ assetId, mediaType: 'image', role: 'reference_image' }).label}对应${name}。`,
      );
    }
  }
  const speech = new Map<number, string>();
  const limits = route.referenceAudioLimits;
  function addAudio(assetId: string | undefined) {
    if (assetId === undefined || limits === undefined) return;
    const existing = slots.get(`asset/${assetId}`);
    if (existing !== undefined) return existing.media === 'audio' ? existing.label : undefined;
    if (
      sequences.audio >= limits.maxAudios ||
      refs.length >= limits.maxInputs ||
      (limits.requiresVisual && sequences.image + sequences.video === 0)
    )
      return;
    return add({ assetId, mediaType: 'audio', role: 'reference_audio' }).label;
  }

  for (const { index } of dialogues) {
    const label = addAudio(clips?.get(index));
    if (label !== undefined) speech.set(index, label);
  }
  for (const { index, voiceRef } of dialogues) {
    if (voiceRef === null || speech.has(index)) continue;
    const label = addAudio(voices?.get(voiceRef));
    if (label !== undefined) speech.set(index, `${label}音色`);
  }
  if (refs.length === 0) referencesRequired();
  return { inputs: { references: refs }, meanings, speech };
}

function speechPrompt(dialogues: readonly Dialogue[], references?: ReadonlyMap<number, string>) {
  if (dialogues.length === 0) return '';
  const lines = dialogues.map(({ index, speaker, text, emotion, speed }) => {
    const delivery = [
      references?.get(index),
      speed === undefined
        ? undefined
        : `语速${Number.isInteger(speed) ? speed.toFixed(1) : speed}x`,
      emotion ? `情感${emotion}` : undefined,
    ].filter((value) => value !== undefined);
    return `${speaker}${delivery.length ? `（${delivery.join('，')}）` : ''}：${text}`;
  });
  const audio = [...new Set(references?.values())];
  return [
    '【台词与旁白】',
    ...lines,
    '【配音要求】',
    ...(audio.length === 0 ? [] : [`音色贴合各句标注的${audio.join('、')}。`]),
    ...(audio.some((label) => label.endsWith('音色'))
      ? ['音色素材仅参考声音特征，以本镜指定的台词和表演为准。']
      : []),
    '按原顺序逐句完整念出，保留停顿。人物口型与语调、情感和发声时序自然同步。旁白为画外音，画内人物不随旁白动嘴。',
  ].join('\n');
}

function referenceSubjects(subjects: readonly MediaSubject[]) {
  const named = subjects.flatMap(({ name, assetId }) =>
    assetId === null ? [] : [{ name, images: [{ assetId }] }],
  );
  if (named.length === 0) referencesRequired();
  return named;
}

function sceneInputs(
  mode: Parameters['mode'],
  shot: ShotRow,
  subjects: readonly MediaSubject[],
): SceneInputs {
  const { firstFrameAssetId, lastFrameAssetId } = shot.creationForm;
  switch (mode) {
    case 'first_frame':
      return { firstFrame: frame(firstFrameAssetId) };
    case 'last_frame':
      return { lastFrame: frame(lastFrameAssetId) };
    case 'start_end':
      return { firstFrame: frame(firstFrameAssetId), lastFrame: frame(lastFrameAssetId) };
    case 'reference_subjects':
      return { subjects: referenceSubjects(subjects) };
    default:
      return {};
  }
}

function requestForShot(
  shot: ShotRow,
  input: ShotVideoGenerationInput,
  subjects: ReadonlyMap<string, MediaSubject>,
  style: StyleSnapshot,
  route: Route,
  dialogues: readonly Dialogue[],
  clips: ReadonlyMap<number, string> | undefined,
  voices: ReadonlyMap<string, string> | undefined,
): VideoBusinessCreateRequest {
  const { mode } = input.parameters;
  const selected = shot.subjectIds.flatMap((id) => {
    const subject = subjects.get(id);
    return subject === undefined ? [] : [subject];
  });
  const full =
    mode === 'full' ? fullReferences(shot, selected, route, dialogues, clips, voices) : undefined;
  const inputs: SceneInputs = full?.inputs ?? sceneInputs(mode, shot, selected);
  const frameMode = mode === 'first_frame' || mode === 'last_frame' || mode === 'start_end';
  const override =
    input.promptOverride?.trim() || (!frameMode && shot.creationForm.videoPromptOverride?.trim());
  const displayPrompt =
    override ||
    (frameMode ? (shot.creationForm.videoFramePrompt ?? shot.videoPrompt) : shot.videoPrompt);
  const named = new Set(inputs.subjects?.map(({ name }) => name));
  const mentions = (text: string) =>
    text.replace(/@\[([^\]]+)\]/g, (original, id: string) => {
      const subject = subjects.get(id.toLowerCase());
      if (subject === undefined) return original;
      return named.has(subject.name) ? `[@${subject.name}]` : subject.name;
    });
  const meanings = full?.meanings ?? Array.from(named, (name) => `[@${name}]`);
  const motion = override
    ? [mentions(override)]
    : [
        '生成一段连续的分镜视频。按给定首尾帧衔接动作，保持参考中的人物、道具、站位、光影、构图和场景空间连续。',
        '让动作从初始姿态连贯发展到结束状态。镜头沿指定轨迹行进，并呈现与环境变化相符的声音。',
        `视觉风格：${style.profile}`,
        shot.description && `分镜画面：${mentions(shot.description)}`,
        displayPrompt && `动态画面：${mentions(displayPrompt)}`,
        `用${shot.framing}，${shot.cameraMotion}，${shot.angle}，${shot.composition}。`,
        shot.lighting && `光影：${mentions(shot.lighting)}`,
        shot.shotGoal && `动作目标：${mentions(shot.shotGoal)}`,
        shot.emotionalTone && `情绪：${mentions(shot.emotionalTone)}`,
        shot.ambientSound && `环境声：${mentions(shot.ambientSound)}`,
        shot.soundEffects.length > 0 && `动作声：${shot.soundEffects.map(mentions).join('、')}`,
        shot.bgmMood && `配乐情绪：${mentions(shot.bgmMood)}`,
      ];
  const providerPrompt = [...motion, ...meanings, mentions(speechPrompt(dialogues, full?.speech))]
    .filter(Boolean)
    .join('\n');
  return {
    requestId: createId(),
    modelRef: input.modelRef,
    expectedCapabilitiesVersion: input.expectedCapabilitiesVersion,
    parameters: { ...input.parameters, ...inputs, prompt: displayPrompt },
    providerPrompt,
    history: {
      context: shotHistoryContext(shot.projectId, shot.id),
      sourceLabel: '镜头生视频',
      sourceSnapshot: { episodeId: shot.episodeId, shotNumber: shot.shotNumber },
    },
  };
}

export async function planShotVideos(
  client: PoolClient,
  project: ProjectRow,
  shots: readonly ShotRow[],
  input: ShotVideoGenerationInput,
  style: StyleSnapshot,
  route: Route,
  batch: boolean,
  resolveVoiceAssets?: VoiceReferenceAssetLookup,
) {
  const subjects = await projectMediaSubjects(client, project);
  const byId = new Map(subjects.map((subject) => [subject.id, subject]));
  const speakerFor = resolveMediaSpeaker(subjects);
  const dialogues = new Map(
    shots.map((shot) => [shot.id, sceneDialogues(shot, project, speakerFor)] as const),
  );
  const speech =
    input.parameters.mode === 'full' && route.referenceAudio
      ? await speechReferences(client, project, dialogues)
      : undefined;
  const voices =
    speech !== undefined && resolveVoiceAssets !== undefined
      ? await boundVoiceReferences(client, project.ownerId, dialogues, speech, resolveVoiceAssets)
      : undefined;
  const targets: ShotVideoTarget[] = [];
  const results: ShotVideoResult[] = [];
  for (const shot of shots) {
    const target = { shotId: shot.id, revision: shot.revision };
    const result = { shotId: shot.id, jobId: null, candidateIds: [] };
    try {
      targets.push({
        ...target,
        request: requestForShot(
          shot,
          input,
          byId,
          style,
          route,
          dialogues.get(shot.id)!,
          speech?.get(shot.id),
          voices,
        ),
      });
      results.push({ ...result, status: 'pending', errorCode: null });
    } catch (error) {
      if (!batch || !(error instanceof DramaError)) throw error;
      targets.push({ ...target, request: null });
      results.push({ ...result, status: 'failed', errorCode: error.code });
    }
  }
  return { targets, results };
}
