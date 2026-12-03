import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { formatDataBlock } from '../prompts/envelope.ts';
import { DramaError } from './contracts.ts';
import type { ProjectRow } from './contracts.ts';
import { checkRevision } from './database.ts';
import type { StyleSnapshot } from './database.ts';
import { shotHistoryContext } from './storyboard-references.ts';
import { syncDramaReferences } from './references.ts';
import type { DramaReference } from './references.ts';
import type {
  ShotAudioGenerationInput,
  ShotAudioTarget,
  ShotImageGenerationInput,
  ShotImageTarget,
  ShotMediaScope,
  ShotMediaTaskRow,
} from './shot-media-contracts.ts';
import type { ShotDialogue, ShotRow } from './storyboard-contracts.ts';
import type { StoryboardStore } from './storyboard-store.ts';
import type { SubjectKind } from './subject-contracts.ts';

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

export function resolveMediaSpeaker(subjects: readonly MediaSubject[]) {
  const spokenBy = new Map<string, MediaSubject>();
  const characters = new Map<string, MediaSubject>();
  for (const subject of subjects) {
    if (subject.kind !== 'character') continue;
    characters.set(subject.id, subject);
    spokenBy.set(subject.name.toLowerCase(), subject);
    spokenBy.set(`@[${subject.id}]`, subject);
  }
  return ({ speaker, subjectId }: Pick<ShotDialogue, 'speaker' | 'subjectId'>) =>
    subjectId === undefined ? spokenBy.get(speaker.toLowerCase()) : characters.get(subjectId);
}

function imageTarget(
  shot: ShotRow,
  previousTail: string | null,
  subjects: ReadonlyMap<string, MediaSubject>,
  style: StyleSnapshot,
  parameters: ShotImageGenerationInput['parameters'],
): ShotImageTarget {
  const { creationForm } = shot;
  const references = new Map<string, string>();
  const names = new Map<string, string>();
  function add(assetId: string | null, label: string) {
    if (assetId !== null && !references.has(assetId)) references.set(assetId, label);
  }
  for (const id of shot.subjectIds) {
    const subject = subjects.get(id);
    if (subject === undefined) continue;
    names.set(id, subject.name);
    add(subject.assetId, `final ${subject.kind} ${subject.name}`);
  }
  add(previousTail, 'previous shot last frame');
  add(creationForm.firstFrameAssetId, 'draft first frame');
  add(creationForm.lastFrameAssetId, 'draft last frame');
  for (const reference of creationForm.references) {
    if (reference.mediaType === 'image')
      add(reference.assetId, reference.role ?? 'draft reference');
  }
  const expand = (text: string) =>
    text.replace(/@\[([^\]]+)\]/g, (mention, id: string) => names.get(id.toLowerCase()) ?? mention);
  const prompt = [
    'Create one storyboard image. Follow the shot framing and preserve the identities in the supplied reference images.',
    formatDataBlock('visual_style', style.profile),
    ...(style.spec === undefined
      ? []
      : [
          'Apply the general visual exclusions to populated shots. Only use the empty-scene exclusions when the requested view is an empty establishing shot with no people.',
          formatDataBlock('negative_prompt', style.spec.negativePrompt),
          formatDataBlock('scene_negative_prompt', style.spec.sceneNegativePrompt),
        ]),
    formatDataBlock('shot_description', expand(shot.description)),
    formatDataBlock('image_prompt', expand(shot.imagePrompt)),
    formatDataBlock(
      'camera',
      [shot.framing, shot.cameraMotion, shot.angle, shot.composition, shot.lighting].join('\n'),
    ),
    ...(references.size === 0
      ? []
      : [
          formatDataBlock(
            'reference_images',
            [...references.values()].map((label, index) => `${index + 1}. ${label}`).join('\n'),
          ),
        ]),
  ].join('\n');
  return {
    kind: 'image',
    shotId: shot.id,
    revision: shot.revision,
    requestId: createId(),
    parameters: {
      ...parameters,
      prompt,
      operation: 'generate',
      ...(references.size === 0 ? {} : { imageAssetIds: [...references.keys()] }),
    },
    history: {
      displayPrompt: shot.imagePrompt,
      context: shotHistoryContext(shot.projectId, shot.id),
      sourceLabel: '镜头生图',
      sourceSnapshot: { episodeId: shot.episodeId, shotNumber: shot.shotNumber },
    },
  };
}

/** Shot order is frozen before filtering so a skipped shot can still provide continuity. */
export async function planShotImages(
  client: PoolClient,
  project: ProjectRow,
  shots: readonly ShotRow[],
  precedingTail: string | null,
  input: ShotImageGenerationInput,
  style: StyleSnapshot,
): Promise<ShotImageTarget[]> {
  const subjects = new Map(
    (await projectMediaSubjects(client, project)).map((subject) => [subject.id, subject]),
  );
  const targets: ShotImageTarget[] = [];
  let previousTail = precedingTail;
  for (const shot of shots) {
    if (!input.onlyWithoutFinalImage || shot.finalImageCandidateId === null)
      targets.push(imageTarget(shot, previousTail, subjects, style, input.parameters));
    previousTail = shot.creationForm.lastFrameAssetId;
  }
  return targets;
}

export async function planShotAudio(
  client: PoolClient,
  project: ProjectRow,
  shots: readonly ShotRow[],
  input: ShotAudioGenerationInput,
): Promise<ShotAudioTarget[]> {
  const speakerFor = resolveMediaSpeaker(await projectMediaSubjects(client, project));
  return shots
    .filter((shot) => shot.dialogues.length !== 0)
    .map((shot) => ({
      kind: 'audio',
      shotId: shot.id,
      revision: shot.revision,
      ...(input.parameters === undefined ? {} : { parameters: input.parameters }),
      lines: shot.dialogues.map((dialogue, dialogueIndex) => {
        const { speaker, text } = dialogue;
        const narration = speaker === '旁白';
        const role = speakerFor(dialogue);
        const voiceRef = narration ? project.narratorVoiceRef : role?.voiceRef;
        if (voiceRef === null || voiceRef === undefined)
          throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VOICE_REQUIRED');
        return {
          requestId: createId(),
          dialogueIndex,
          voiceRef,
          text,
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
}
