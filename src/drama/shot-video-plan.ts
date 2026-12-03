import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { VideoBusinessCreateRequest } from '../generations/video/business.ts';
import { formatDataBlock } from '../prompts/envelope.ts';
import { DramaError } from './contracts.ts';
import type { ProjectRow } from './contracts.ts';
import type { StyleSnapshot } from './database.ts';
import { projectMediaSubjects, resolveMediaSpeaker } from './shot-media-plan.ts';
import type { MediaSubject } from './shot-media-plan.ts';
import type {
  DramaVideos,
  ShotVideoGenerationInput,
  ShotVideoResult,
  ShotVideoTarget,
} from './shot-video-contracts.ts';
import type { ShotRow } from './storyboard-contracts.ts';
import { shotHistoryContext } from './storyboard-references.ts';

type Route = Awaited<ReturnType<DramaVideos['admissionForBusiness']>>;
type Parameters = VideoBusinessCreateRequest['parameters'];
type Reference = NonNullable<Parameters['references']>[number];
type SceneInputs = Pick<Parameters, 'firstFrame' | 'lastFrame' | 'references' | 'subjects'>;
type Dialogue = {
  readonly index: number;
  readonly speaker: string;
  readonly text: string;
  readonly voiceRef: string | null;
};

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
      index,
      speaker: subject?.name ?? dialogue.speaker,
      text: dialogue.text,
      voiceRef: narration ? project.narratorVoiceRef : (subject?.voiceRef ?? null),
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
      .map(({ index, text, voiceRef }) => ({ shotId, index, text, voiceRef })),
  );
  if (desired.length === 0) return new Map<string, Map<number, string>>();
  const clips = await client.query<SpeechReference>(
    `SELECT DISTINCT ON (clip.shot_id,clip.dialogue_index) clip.shot_id AS "shotId",
      clip.dialogue_index AS index,clip.asset_id AS "assetId"
     FROM jsonb_to_recordset($3::jsonb) AS d("shotId" uuid,index integer,text text,"voiceRef" uuid)
     JOIN mio_drama_shot_audio_clips clip ON clip.shot_id=d."shotId" AND clip.dialogue_index=d.index
       AND clip.transcript=d.text AND clip.voice_ref=d."voiceRef"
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
) {
  const refs: Reference[] = [];
  const sequences = { image: 0, audio: 0, video: 0 };
  const slots = new Map<string, string>();
  function add(reference: Reference): string {
    const material = 'materialId' in reference;
    const media = material ? 'image' : (reference.mediaType ?? 'image');
    const key = material ? `material/${reference.materialId}` : `asset/${reference.assetId}`;
    const existing = slots.get(key);
    if (existing !== undefined) return existing;
    const slot = `${media} ${++sequences[media]}`;
    slots.set(key, slot);
    refs.push(reference);
    return slot;
  }
  const meanings: string[] = [];
  for (const { assetId, mediaType, role } of shot.creationForm.references) {
    const slot = add({ assetId, mediaType, role: `reference_${mediaType}` });
    if (role !== undefined && role !== `reference_${mediaType}`)
      meanings.push(`${slot} is ${role}`);
  }
  for (const subject of subjects) {
    const { name, kind, assetId, materialId } = subject;
    if (route.certifiedImages && kind === 'character' && materialId !== null) {
      meanings.push(`${add({ materialId })} is ${name}`);
    } else if (assetId !== null) {
      meanings.push(`${add({ assetId, mediaType: 'image', role: 'reference_image' })} is ${name}`);
    }
  }
  const speech = dialogues.map(({ index, speaker, text }) => {
    const audio = clips?.get(index);
    const voice =
      audio === undefined
        ? ''
        : ` (use ${add({ assetId: audio, mediaType: 'audio', role: 'reference_audio' })} for the voice)`;
    return `${speaker}${voice}: ${text}`;
  });
  if (refs.length === 0) referencesRequired();
  return { inputs: { references: refs }, meanings, speech };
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
): VideoBusinessCreateRequest {
  const { mode } = input.parameters;
  const selected = shot.subjectIds.flatMap((id) => {
    const subject = subjects.get(id);
    return subject === undefined ? [] : [subject];
  });
  const full =
    mode === 'full' ? fullReferences(shot, selected, route, dialogues, clips) : undefined;
  const inputs: SceneInputs = full?.inputs ?? sceneInputs(mode, shot, selected);
  const displayPrompt =
    mode === 'first_frame' || mode === 'last_frame' || mode === 'start_end'
      ? shot.creationForm.videoFramePrompt
      : shot.videoPrompt;
  const named = new Set(inputs.subjects?.map(({ name }) => name));
  const mentions = (text: string) =>
    text.replace(/@\[([^\]]+)\]/g, (original, id: string) => {
      const subject = subjects.get(id.toLowerCase());
      if (subject === undefined) return original;
      return named.has(subject.name) ? `[@${subject.name}]` : subject.name;
    });
  const meanings = full?.meanings ?? Array.from(named, (name) => `[@${name}]`);
  const providerPrompt = [
    'Create one continuous video for the described shot. Preserve the identities, positions, lighting and composition from the supplied references and respect the first and last frame when provided.',
    'Carry each action from its initial pose through a visible progression to its specified ending state. Keep the camera on the planned trajectory at a consistent speed and keep faces, props and space continuous. Use the scene facts to show plausible environmental movement and matching sound.',
    'When dialogue is supplied, deliver every line verbatim in order. Match the character’s mouth movement to speech timing and emotion, keep the supplied voice reference aligned and preserve silence between lines. Narration is off screen and does not move the on-screen characters’ lips.',
    formatDataBlock('visual_style', style.profile),
    formatDataBlock('shot_description', mentions(shot.description)),
    formatDataBlock('video_prompt', mentions(displayPrompt)),
    formatDataBlock(
      'camera',
      [shot.framing, shot.cameraMotion, shot.angle, shot.composition, shot.lighting].join('\n'),
    ),
    formatDataBlock('sound', shot.ambientSound),
    ...(meanings.length === 0 ? [] : [formatDataBlock('references', meanings.join('\n'))]),
    ...(full === undefined || full.speech.length === 0
      ? []
      : [formatDataBlock('dialogues', mentions(full.speech.join('\n')))]),
  ].join('\n');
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
) {
  const subjects = await projectMediaSubjects(client, project);
  const byId = new Map(subjects.map((subject) => [subject.id, subject]));
  const speakerFor = resolveMediaSpeaker(subjects);
  const dialogues = new Map(
    input.parameters.mode === 'full' && route.referenceAudio
      ? shots.map((shot) => [shot.id, sceneDialogues(shot, project, speakerFor)] as const)
      : [],
  );
  const speech = await speechReferences(client, project, dialogues);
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
          dialogues.get(shot.id) ?? [],
          speech.get(shot.id),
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
