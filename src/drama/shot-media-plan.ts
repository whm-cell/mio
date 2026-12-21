import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import { DramaError } from './contracts.ts';
import type { ProjectRow } from './contracts.ts';
import { checkRevision } from './database.ts';
import type { StyleSnapshot } from './database.ts';
import { replaceSubjectMentions, shotHistoryContext } from './storyboard-references.ts';
import { syncDramaReferences } from './references.ts';
import type { DramaReference } from './references.ts';
import type {
  DramaAudio,
  ShotAudioGenerationInput,
  ShotAudioTarget,
  ShotImageGenerationInput,
  ShotImageTarget,
  ShotMediaScope,
  ShotMediaTaskRow,
} from './shot-media-contracts.ts';
import type { ShotAudioClipRow, ShotDialogue, ShotRow } from './storyboard-contracts.ts';
import type { StoryboardStore } from './storyboard-store.ts';
import { styleSections } from './subject-compiler.ts';
import type { CandidateGenerationSnapshot, SubjectKind } from './subject-contracts.ts';

export interface MediaSubject {
  readonly id: string;
  readonly name: string;
  readonly kind: SubjectKind;
  readonly voiceRef: string | null;
  readonly materialId: string | null;
  readonly assetId: string | null;
}

export async function loadShotGenerationScope(
  storyboards: StoryboardStore,
  client: PoolClient,
  ownerId: string,
  scope: ShotMediaScope,
  baseRevision: number,
) {
  if ('shotId' in scope) {
    const { project, episode, set, shot } = await storyboards.loadShot(
      client,
      ownerId,
      scope.shotId,
    );
    checkRevision(shot.revision, baseRevision);
    return { project, episodeId: episode.id, setId: set.id, shots: [shot] };
  }
  const scene = await storyboards.taskSnapshot(client, ownerId, scope.episodeId);
  if (scene === null) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
  if (scene.project.status === 'archived')
    throw new DramaError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
  if (scene.current === null) throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_REQUIRED');
  checkRevision(scene.current.revision, baseRevision);
  return {
    project: scene.project,
    episodeId: scene.episode.id,
    setId: scene.current.id,
    shots: scene.current.shots,
  };
}

/** Domain holds bridge acceptance to the producer's own reference transaction. */
export async function syncShotImageInputs(
  client: PoolClient,
  task: Pick<ShotMediaTaskRow, 'id' | 'ownerId' | 'projectId' | 'input'>,
  release = false,
): Promise<void> {
  const holds: DramaReference[] = [];
  for (const target of task.input.targets) {
    if (target.kind !== 'image') continue;
    const { imageAssetIds, imageAssetId, maskAssetId } = target.parameters;
    const assetIds = [
      ...(imageAssetIds ?? (imageAssetId === undefined ? [] : [imageAssetId])),
      ...(maskAssetId === undefined ? [] : [maskAssetId]),
    ];
    if (assetIds.length === 0) continue;
    holds.push({
      position: {
        kind: 'shot-candidate',
        episodeId: task.input.episodeId,
        id: `${target.shotId}/task/${task.id}`,
      },
      assetIds: release ? [] : assetIds,
    });
  }
  if (holds.length > 0)
    await syncDramaReferences(client, task.ownerId, task.projectId, holds, 'image', {
      ownerLocked: true,
    });
}

export async function projectMediaSubjects(client: PoolClient, project: ProjectRow) {
  return (
    await client.query<MediaSubject>(
      `SELECT s.id,s.name,s.kind,s.voice_ref AS "voiceRef",s.material_id AS "materialId",c.asset_id AS "assetId"
      FROM mio_drama_subjects s LEFT JOIN mio_drama_subject_candidates c ON c.id=s.primary_candidate_id
      WHERE s.owner_id=$1 AND s.project_id=$2`,
      [project.ownerId, project.id],
    )
  ).rows;
}

type Speaker = Pick<MediaSubject, 'id' | 'kind' | 'name' | 'voiceRef'>;
export function resolveMediaSpeaker(subjects: readonly Speaker[]) {
  const spokenBy = new Map<string, Speaker>();
  const characters = new Map<string, Speaker>();
  for (const subject of subjects) {
    if (subject.kind !== 'character') continue;
    characters.set(subject.id, subject);
    spokenBy.set(subject.name.toLowerCase(), subject);
    spokenBy.set(`@[${subject.id}]`, subject);
  }
  return ({ speaker, subjectId }: Pick<ShotDialogue, 'speaker' | 'subjectId'>) =>
    subjectId === undefined ? spokenBy.get(speaker.toLowerCase()) : characters.get(subjectId);
}

export type MediaDialogue = Pick<ShotDialogue, 'speaker' | 'text' | 'emotion' | 'speed'> & {
  readonly index: number;
  readonly voiceRef: string | null;
  readonly frozenAudioAssetId?: string;
};

export interface SpeechReference extends Pick<ShotAudioClipRow, 'assetId' | 'durationMs'> {
  readonly contentType: string | null;
  readonly ready: boolean;
  readonly shotId: string;
  readonly index: number;
}

export function shotMediaDialogues(
  shots: readonly ShotRow[],
  project: ProjectRow,
  subjects: readonly MediaSubject[],
): ReadonlyMap<string, readonly MediaDialogue[]> {
  const speakerFor = resolveMediaSpeaker(subjects);
  return new Map(
    shots.map((shot) => [
      shot.id,
      shot.dialogues.map((dialogue, index) => {
        const narration = dialogue.speaker === '旁白';
        const subject = narration ? undefined : speakerFor(dialogue);
        const voiceRef =
          dialogue.voiceRef !== undefined
            ? dialogue.voiceRef
            : narration
              ? project.narratorVoiceRef
              : (subject?.voiceRef ?? null);
        const { frozenAudioAssetId, ...fields } = dialogue;
        return {
          ...fields,
          index,
          speaker: subject?.name ?? dialogue.speaker,
          voiceRef,
          ...(frozenAudioAssetId !== undefined && (voiceRef !== null || dialogue.voiceRef === null)
            ? { frozenAudioAssetId }
            : {}),
        };
      }),
    ]),
  );
}

/** Export can keep a detached copy's existing audio, never feed it into new generation.
 * Ordinary voice clearing omits the override. Only a copied, explicitly detached line has null. */
export async function latestShotSpeechClips(
  client: PoolClient,
  project: ProjectRow,
  dialogueByShot: ReadonlyMap<string, readonly MediaDialogue[]>,
  use: 'video' | 'export' = 'video',
) {
  const desired = Array.from(dialogueByShot).flatMap(([shotId, dialogues]) =>
    dialogues
      .filter(
        ({ voiceRef, frozenAudioAssetId }) =>
          voiceRef !== null || (use === 'export' && frozenAudioAssetId !== undefined),
      )
      .map(({ index, text, voiceRef, speed, frozenAudioAssetId }) => ({
        shotId,
        index,
        text,
        voiceRef,
        speed,
        frozenAudioAssetId,
      })),
  );
  if (desired.length === 0) return new Map<string, Map<number, SpeechReference>>();
  const clips = await client.query<SpeechReference>(
    `SELECT DISTINCT ON (clip.shot_id,clip.dialogue_index) clip.shot_id AS "shotId",
      clip.dialogue_index AS index,clip.asset_id AS "assetId",clip.duration_ms AS "durationMs",
      a.content_type AS "contentType",COALESCE(a.state='ready' AND a.raw_key IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
          AND g.state IN ('pending','deleting','deleted')),false) AS ready
     FROM jsonb_to_recordset($3::jsonb) AS d("shotId" uuid,index integer,text text,"voiceRef" uuid,speed double precision,"frozenAudioAssetId" uuid)
     JOIN mio_drama_shot_audio_clips clip ON clip.shot_id=d."shotId" AND clip.dialogue_index=d.index
       AND clip.transcript=d.text
       AND (clip.voice_ref=d."voiceRef" OR (d."voiceRef" IS NULL AND clip.asset_id=d."frozenAudioAssetId"))
       AND (d."frozenAudioAssetId" IS NULL OR clip.task_id IS NOT NULL OR clip.asset_id=d."frozenAudioAssetId")
       AND clip.dialogue_speed IS NOT DISTINCT FROM d.speed
       AND (d.speed IS NULL OR clip.speed=d.speed)
     LEFT JOIN mio_assets a ON a.id=clip.asset_id AND a.owner_id=clip.owner_id
     LEFT JOIN mio_drama_tasks t ON t.id=clip.task_id AND t.owner_id=clip.owner_id
     WHERE clip.owner_id=$1 AND clip.project_id=$2
     ORDER BY clip.shot_id,clip.dialogue_index,t.created_at DESC NULLS LAST,clip.id DESC`,
    [project.ownerId, project.id, JSON.stringify(desired)],
  );
  return new Map(
    Array.from(
      Map.groupBy(clips.rows, (clip) => clip.shotId),
      ([shotId, rows]) => [shotId, new Map(rows.map((row) => [row.index, row]))],
    ),
  );
}

const subjectLabels = { character: '角色', scene: '场景', prop: '道具' } as const;

function imageTarget(
  shot: ShotRow,
  subjects: ReadonlyMap<string, MediaSubject>,
  style: StyleSnapshot,
  input: ShotImageGenerationInput,
): ShotImageTarget {
  const { creationForm } = shot;
  const override = input.promptOverride?.trim() || creationForm.imagePromptOverride?.trim();
  const indexes = new Map<string, number>();
  const references: CandidateGenerationSnapshot['references'][number][] = [];
  const captions: string[] = [];
  function add(reference: CandidateGenerationSnapshot['references'][number], label?: string) {
    const existing = indexes.get(reference.assetId);
    if (existing !== undefined) return existing;
    const index = references.push(reference);
    indexes.set(reference.assetId, index);
    if (label !== undefined) captions.push(`参考图${index}用于${label}。`);
    return index;
  }
  const expand = (text: string) =>
    replaceSubjectMentions(text, (id) => {
      if (!isUuidV4(id)) throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'SHOT_REFERENCE_INVALID');
      const subject = subjects.get(id);
      if (!subject) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'SUBJECT_NOT_FOUND');
      return subject.assetId === null
        ? subject.name
        : `${subject.name}（参考图${add({ assetId: subject.assetId, role: subject.kind, name: subject.name })}）`;
    });

  let body: string;
  if (override) {
    body = expand(override);
  } else {
    const main = shot.imagePrompt.trim()
      ? expand(shot.imagePrompt)
      : shot.description.trim()
        ? `分镜画面：${expand(shot.description)}`
        : '';
    body = [
      main,
      `用${shot.framing}，${shot.cameraMotion}，${shot.angle}，${shot.composition}。`,
      shot.lighting && `光影：${expand(shot.lighting)}`,
      shot.emotionalTone && `情绪：${expand(shot.emotionalTone)}`,
    ]
      .filter(Boolean)
      .join('\n');
    for (const id of shot.subjectIds) {
      const subject = subjects.get(id);
      if (subject && subject.assetId !== null)
        add(
          { assetId: subject.assetId, role: subject.kind, name: subject.name },
          `已定稿${subjectLabels[subject.kind]}${subject.name}`,
        );
    }
  }
  for (const reference of creationForm.references) {
    if (reference.mediaType !== 'image') continue;
    const name = reference.role?.trim();
    add(
      { assetId: reference.assetId, role: 'reference_image', ...(name ? { name } : {}) },
      reference.role ?? '草稿参考图',
    );
  }
  const [stylePrompt] = styleSections([style.spec?.coreDna ?? style.profile], body);
  const prompt = [
    body,
    stylePrompt && `画面风格：${stylePrompt}`,
    ...captions,
    style.spec?.negativePrompt && `负向规避：${style.spec.negativePrompt}`,
  ]
    .filter(Boolean)
    .join('\n');
  return {
    kind: 'image',
    shotId: shot.id,
    revision: shot.revision,
    requestId: createId(),
    references,
    parameters: {
      ...input.parameters,
      prompt,
      operation: 'generate',
      ...(indexes.size === 0 ? {} : { imageAssetIds: [...indexes.keys()] }),
    },
    history: {
      displayPrompt: replaceSubjectMentions(
        override || shot.imagePrompt,
        (id) => '@' + subjects.get(id)!.name,
      ),
      context: shotHistoryContext(shot.projectId, shot.id),
      sourceLabel: '镜头生图',
      sourceSnapshot: { episodeId: shot.episodeId, shotNumber: shot.shotNumber },
    },
  };
}

export async function planShotImages(
  client: PoolClient,
  project: ProjectRow,
  shots: readonly ShotRow[],
  input: ShotImageGenerationInput,
  style: StyleSnapshot,
): Promise<ShotImageTarget[]> {
  const subjects = new Map(
    (await projectMediaSubjects(client, project)).map((subject) => [subject.id, subject]),
  );
  const targets: ShotImageTarget[] = [];
  for (const shot of shots) {
    if (
      !input.onlyWithoutFinalImage ||
      (shot.finalImageCandidateId === null && shot.finalVideoCandidateId === null)
    )
      targets.push(imageTarget(shot, subjects, style, input));
  }
  return targets;
}

export async function planShotAudio(
  client: PoolClient,
  project: ProjectRow,
  shots: readonly ShotRow[],
  input: ShotAudioGenerationInput,
  audio: Pick<DramaAudio, 'findIncompatibleVoice'>,
): Promise<ShotAudioTarget[]> {
  const speakerFor = resolveMediaSpeaker(await projectMediaSubjects(client, project));
  const firstUse = new Map<string, { shotNumber: number; speaker: string }>();
  const targets = shots
    .filter((shot) => shot.dialogues.length !== 0)
    .map<ShotAudioTarget>((shot) => ({
      kind: 'audio',
      shotId: shot.id,
      revision: shot.revision,
      ...(input.parameters === undefined ? {} : { parameters: input.parameters }),
      lines: shot.dialogues.map((dialogue, dialogueIndex) => {
        const { speaker, text } = dialogue;
        const narration = speaker === '旁白';
        const role = narration ? undefined : speakerFor(dialogue);
        const voiceRef =
          dialogue.voiceRef !== undefined
            ? dialogue.voiceRef
            : narration
              ? project.narratorVoiceRef
              : role?.voiceRef;
        if (voiceRef === null || voiceRef === undefined)
          throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VOICE_REQUIRED');
        if (!firstUse.has(voiceRef))
          firstUse.set(voiceRef, { shotNumber: shot.shotNumber, speaker: role?.name ?? speaker });
        return {
          requestId: createId(),
          dialogueIndex,
          voiceRef,
          text,
          ...(dialogue.speed === undefined ? {} : { speed: dialogue.speed }),
          history: {
            context: shotHistoryContext(project.id, shot.id),
            sourceLabel: narration ? '镜头旁白配音' : '镜头对白配音',
            sourceSnapshot: {
              episodeId: shot.episodeId,
              shotNumber: shot.shotNumber,
              dialogueIndex,
              speaker,
              narration,
            },
          },
        };
      }),
    }));
  if (!firstUse.size) return targets;
  const mismatch = await audio.findIncompatibleVoice(
    { userId: project.ownerId },
    input.modelRef,
    firstUse.keys(),
  );
  if (mismatch !== null) {
    const { shotNumber, speaker } = firstUse.get(mismatch)!;
    const publicMessage = `镜头 ${shotNumber} 中「${speaker}」的音色无法用于所选配音模型，请更换音色或模型。`;
    throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VOICE_MODEL_MISMATCH', publicMessage, {
      publicMessage,
    });
  }
  return targets;
}
