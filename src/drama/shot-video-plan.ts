import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { VideoBusinessCreateRequest } from '../generations/video/business.ts';
import { DramaError } from './contracts.ts';
import type { ProjectRow } from './contracts.ts';
import type { StyleSnapshot } from './database.ts';
import {
  latestShotSpeechClips,
  projectMediaSubjects,
  shotMediaDialogues,
} from './shot-media-plan.ts';
import type { MediaDialogue, MediaSubject, SpeechReference } from './shot-media-plan.ts';
import type { VoiceReferenceAssetLookup } from './shot-media-contracts.ts';
import type {
  DramaVideos,
  ShotVideoGenerationInput,
  ShotVideoReference,
  ShotVideoResult,
  ShotVideoTarget,
} from './shot-video-contracts.ts';
import type { ShotRow } from './storyboard-contracts.ts';
import { replaceSubjectMentions, shotHistoryContext } from './storyboard-references.ts';

type Route = Awaited<ReturnType<DramaVideos['admissionForBusiness']>>;
type AudioLimits = NonNullable<Route['referenceAudioLimits']>;
type Parameters = VideoBusinessCreateRequest['parameters'];
type SceneInputs = Pick<Parameters, 'firstFrame' | 'lastFrame' | 'references' | 'subjects'>;
type Media = 'image' | 'audio' | 'video';
type Slot = { readonly media: Media; readonly label: string };
const slotLabels = { image: '参考图', audio: '参考音频', video: '参考视频' } as const;

type VoiceReferences = Awaited<ReturnType<VoiceReferenceAssetLookup>>;
type SpeechAsset = { readonly assetId: string; readonly durationMs: number };
type ShotSpeechClips = ReadonlyMap<number, SpeechReference> | undefined;

function videoSpeechClip(
  clip: SpeechReference | undefined,
  limits: AudioLimits,
): SpeechAsset | undefined {
  if (
    !clip?.ready ||
    clip.contentType === null ||
    !limits.contentTypes.includes(clip.contentType) ||
    clip.durationMs === null ||
    clip.durationMs < limits.minDurationMs ||
    clip.durationMs > limits.maxDurationMs
  )
    return;
  return { assetId: clip.assetId, durationMs: clip.durationMs };
}

async function boundVoiceReferences(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  voiceRefs: ReadonlySet<string>,
  resolve: VoiceReferenceAssetLookup,
  limits: AudioLimits,
  mode?: 'plan' | 'read',
) {
  if (!voiceRefs.size) return new Map<string, never>();
  const candidates = await resolve(ownerId, [...voiceRefs], mode);
  const desired = Array.from(candidates).flatMap(([voiceRef, candidate]) =>
    candidate.state === 'ready' && !candidate.pending
      ? [{ voiceRef, assetId: candidate.assetId, durationMs: candidate.durationMs }]
      : [],
  );
  if (!desired.length) return candidates;
  const { rows } = await client.query<{ voiceRef: string }>(
    `SELECT d."voiceRef"
     FROM jsonb_to_recordset($2::jsonb) AS d("voiceRef" uuid,"assetId" uuid,"durationMs" integer)
     JOIN mio_assets a ON a.owner_id=$1 AND a.id=d."assetId"
     JOIN mio_asset_holders h ON h.owner_id=a.owner_id AND h.asset_id=a.id
       AND h.holder_type='provider_voice' AND h.holder_id=d."voiceRef"::text
     WHERE a.state='ready' AND a.raw_key IS NOT NULL AND a.content_type=ANY($3::text[])
       AND d."durationMs" BETWEEN $4 AND $5
       AND NOT EXISTS (SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
         AND g.state IN ('pending','deleting','deleted'))`,
    [
      ownerId,
      JSON.stringify(desired),
      limits.contentTypes,
      limits.minDurationMs,
      limits.maxDurationMs,
    ],
  );
  const usable = new Set(rows.map(({ voiceRef }) => voiceRef));
  for (const { voiceRef } of desired)
    if (!usable.has(voiceRef)) candidates.set(voiceRef, { state: 'missing_sample' });
  return candidates;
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
  dialogues: readonly MediaDialogue[],
  clips: ShotSpeechClips,
  voices: VoiceReferences | undefined,
  limits: AudioLimits | undefined,
  required?: Set<string>,
) {
  const refs: ShotVideoReference[] = [];
  const sequences = { image: 0, audio: 0, video: 0 };
  const slots = new Map<string, Slot>();
  function add(reference: ShotVideoReference): Slot {
    const material = 'materialId' in reference;
    const media = reference.mediaType;
    const key = material ? `material/${reference.materialId}` : `asset/${reference.assetId}`;
    const existing = slots.get(key);
    if (existing !== undefined) return existing;
    const slot = { media, label: `${slotLabels[media]}${++sequences[media]}` };
    slots.set(key, slot);
    refs.push(reference);
    return slot;
  }
  // One provider slot can represent several public uses of the same image.
  const references: ShotVideoReference[] = [];
  function addPublic(reference: ShotVideoReference) {
    references.push(reference);
    return add(reference);
  }
  const meanings: string[] = [];
  for (const { assetId, mediaType, role } of shot.creationForm.references) {
    const name = role?.trim();
    const slot = addPublic({
      assetId,
      mediaType,
      role: `reference_${mediaType}`,
      ...(name && name !== `reference_${mediaType}` ? { name } : {}),
    });
    if (role !== undefined && role !== `reference_${mediaType}`)
      meanings.push(`${slot.label}用于${role}。`);
  }
  for (const subject of subjects) {
    const { name, kind, assetId, materialId } = subject;
    if (route.certifiedImages && kind === 'character' && materialId !== null) {
      meanings.push(
        `${addPublic({ materialId, mediaType: 'image', role: kind, name }).label}对应${name}。`,
      );
    } else if (assetId !== null) {
      meanings.push(
        `${addPublic({ assetId, mediaType: 'image', role: kind, name }).label}对应${name}。`,
      );
    }
  }
  // Automatic dialogue and voice samples below go only to provider slots.
  const speech = new Map<number, string>();
  let availableDurationMs = limits?.maxTotalDurationMs ?? Infinity;
  function canAddAudio() {
    return (
      limits !== undefined &&
      sequences.audio < limits.maxAudios &&
      refs.length < limits.maxInputs &&
      (!limits.requiresVisual || sequences.image + sequences.video > 0) &&
      availableDurationMs >= limits.minDurationMs
    );
  }
  function addAudio(asset: SpeechAsset | undefined) {
    if (asset === undefined || limits === undefined) return;
    const existing = slots.get('asset/' + asset.assetId);
    if (existing !== undefined) return existing.media === 'audio' ? existing.label : undefined;
    if (!canAddAudio() || asset.durationMs > availableDurationMs) return;
    availableDurationMs -= asset.durationMs;
    return add({ assetId: asset.assetId, mediaType: 'audio', role: 'reference_audio' }).label;
  }

  const byVoice = new Map<string, string>();
  for (const { index, voiceRef } of dialogues) {
    const label = limits && addAudio(videoSpeechClip(clips?.get(index), limits));
    if (label === undefined) continue;
    speech.set(index, label);
    if (voiceRef !== null && !byVoice.has(voiceRef)) byVoice.set(voiceRef, label);
  }
  for (const { index, voiceRef } of dialogues) {
    if (voiceRef === null || speech.has(index)) continue;
    const voice = voices?.get(voiceRef);
    const label = byVoice.get(voiceRef) ?? addAudio(voice?.state === 'ready' ? voice : undefined);
    if (label !== undefined) speech.set(index, label + '音色');
    else if (required && canAddAudio()) required.add(voiceRef);
    else if (voice?.state === 'missing_sample' && canAddAudio())
      throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VIDEO_VOICE_SAMPLE_REQUIRED');
  }
  if (refs.length === 0) referencesRequired();
  const inputs: SceneInputs = {
    references: refs.map((ref) =>
      'materialId' in ref
        ? { materialId: ref.materialId }
        : { assetId: ref.assetId, mediaType: ref.mediaType, role: `reference_${ref.mediaType}` },
    ),
  };
  return { inputs, references, meanings, speech };
}

function speechPrompt(
  dialogues: readonly MediaDialogue[],
  references?: ReadonlyMap<number, string>,
) {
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

function sceneInputs(mode: Parameters['mode'], shot: ShotRow, subjects: readonly MediaSubject[]) {
  const { firstFrameAssetId, lastFrameAssetId } = shot.creationForm;
  const inputs: SceneInputs = {};
  const references: ShotVideoReference[] = [];
  if (mode === 'first_frame' || mode === 'start_end') {
    inputs.firstFrame = frame(firstFrameAssetId);
    references.push({ ...inputs.firstFrame, mediaType: 'image', role: 'first_frame' });
  }
  if (mode === 'last_frame' || mode === 'start_end') {
    inputs.lastFrame = frame(lastFrameAssetId);
    references.push({ ...inputs.lastFrame, mediaType: 'image', role: 'last_frame' });
  }
  if (mode === 'reference_subjects') {
    inputs.subjects = [];
    for (const { assetId, kind, name } of subjects) {
      if (assetId === null) continue;
      inputs.subjects.push({ name, images: [{ assetId }] });
      references.push({ assetId, mediaType: 'image', role: kind, name });
    }
    if (inputs.subjects.length === 0) referencesRequired();
  }
  return { inputs, references };
}

function requestForShot(
  shot: ShotRow,
  input: ShotVideoGenerationInput,
  subjects: ReadonlyMap<string, MediaSubject>,
  style: StyleSnapshot,
  route: Route,
  dialogues: readonly MediaDialogue[],
  clips: ShotSpeechClips,
  voices: VoiceReferences | undefined,
  limits: AudioLimits | undefined,
  required?: Set<string>,
): ShotVideoTarget {
  const { mode, ratio, resolution, durationSeconds, generateAudio } = input.parameters;
  const selected = shot.subjectIds.flatMap((id) => {
    const subject = subjects.get(id);
    return subject === undefined ? [] : [subject];
  });
  const full =
    mode === 'full'
      ? fullReferences(shot, selected, route, dialogues, clips, voices, limits, required)
      : undefined;
  const { inputs, references } = full ?? sceneInputs(mode, shot, selected);
  const frameMode = mode === 'first_frame' || mode === 'last_frame' || mode === 'start_end';
  const override =
    input.promptOverride?.trim() || (!frameMode && shot.creationForm.videoPromptOverride?.trim());
  const displayPrompt =
    override ||
    (frameMode ? (shot.creationForm.videoFramePrompt ?? shot.videoPrompt) : shot.videoPrompt);
  const named = new Set(inputs.subjects?.map(({ name }) => name));
  const mentions = (text: string) =>
    replaceSubjectMentions(text, (id, original) => {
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
  const words =
    input.parameters.generateAudio === false ? '' : speechPrompt(dialogues, full?.speech);
  const providerPrompt = [...motion, ...meanings, mentions(words)].filter(Boolean).join('\n');
  return {
    shotId: shot.id,
    revision: shot.revision,
    generation: {
      mediaType: 'video',
      modelRef: input.modelRef,
      modelName: route.modelName,
      mode,
      ratio: ratio ?? null,
      resolution: resolution ?? null,
      durationSeconds: durationSeconds ?? null,
      generateAudio: generateAudio ?? null,
      references,
    },
    request: {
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
  const dialogues = shotMediaDialogues(shots, project, subjects);
  const limits =
    input.parameters.mode === 'full' && input.parameters.generateAudio !== false
      ? route.referenceAudioLimits
      : undefined;
  const speech = limits && (await latestShotSpeechClips(client, project, dialogues));

  // A persisted form may contain the ID of a private short sample. Only automatic
  // voice binding may use internal audio, never the user-facing reference list.
  const manualAudio =
    input.parameters.mode === 'full'
      ? shots.flatMap((shot) =>
          shot.creationForm.references
            .filter((ref) => ref.mediaType === 'audio')
            .map((ref) => ref.assetId),
        )
      : [];
  const privateAudio = new Set(
    manualAudio.length
      ? (
          await client.query<{ id: string }>(
            "SELECT id FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND storage_class='internal'",
            [project.ownerId, manualAudio],
          )
        ).rows.map((row) => row.id)
      : [],
  );
  function build(voices?: VoiceReferences, required?: Set<string>) {
    const targets: ShotVideoTarget[] = [];
    const results: ShotVideoResult[] = [];
    for (const shot of shots) {
      const result = { shotId: shot.id, jobId: null, candidateIds: [] };
      try {
        if (shot.creationForm.references.some((ref) => privateAudio.has(ref.assetId)))
          throw new DramaError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
        targets.push(
          requestForShot(
            shot,
            input,
            byId,
            style,
            route,
            dialogues.get(shot.id)!,
            speech?.get(shot.id),
            voices,
            limits,
            required,
          ),
        );
        results.push({ ...result, status: 'pending', errorCode: null, errorMessage: null });
      } catch (error) {
        if (!batch || !(error instanceof DramaError)) throw error;
        targets.push({ shotId: shot.id, revision: shot.revision, request: null });
        results.push({
          ...result,
          status: 'failed',
          errorCode: error.code,
          errorMessage: error.publicMessage ?? null,
        });
      }
    }
    return {
      targets,
      results,
      verifySamples: undefined as undefined | ((client: PoolClient) => Promise<void>),
    };
  }
  // Reuse the exact slot and duration rules. Resolve only voices that cannot be
  // served by existing clips, after releasing the drama transaction's owner lock.
  const required = new Set<string>();
  const initial = build(undefined, required);
  return async (reader: Pick<PoolClient, 'query'>) => {
    if (!required.size || !limits || !resolveVoiceAssets) return initial;
    const voices = await boundVoiceReferences(
      reader,
      project.ownerId,
      required,
      resolveVoiceAssets,
      limits,
      'plan',
    );
    const plan = build(voices);
    // A metadata-only pass consumes the real slots and duration budget first.
    // Never stage samples for failed shots, surplus speakers or historical clips.
    const selected = new Set(
      plan.targets.flatMap(
        (t) =>
          t.request?.parameters.references?.flatMap((r) =>
            'assetId' in r && r.mediaType === 'audio' ? [r.assetId] : [],
          ) ?? [],
      ),
    );
    const needed = new Map<string, string>();
    const pending = new Set<string>();
    for (const [ref, voice] of voices) {
      if (voice.state !== 'ready' || !selected.has(voice.assetId)) continue;
      needed.set(ref, voice.assetId);
      if (voice.pending) pending.add(ref);
    }
    if (!needed.size) return plan;
    if (pending.size) await resolveVoiceAssets(project.ownerId, [...pending]);
    plan.verifySamples = async (transaction) => {
      const current = await boundVoiceReferences(
        transaction,
        project.ownerId,
        new Set(needed.keys()),
        resolveVoiceAssets,
        limits,
        'read',
      );
      for (const [ref, id] of needed) {
        const value = current.get(ref);
        if (value?.state !== 'ready' || value.assetId !== id)
          throw new DramaError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
      }
    };
    return plan;
  };
}
