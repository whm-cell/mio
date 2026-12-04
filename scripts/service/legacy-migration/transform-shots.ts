import type { LegacyDrama, LegacyShot } from './extract-drama.ts';
import type { LegacyMediaLink } from './extract-media.ts';
import { invalid } from './input-primitives.ts';
import type { MigrationShot } from './load-model.ts';
import { requiredTime } from './time.ts';
import { candidate, candidateSource, holdDrama, validMedia } from './drama-media.ts';
import type { DramaScope } from './drama-media.ts';
import type { PlacedShot } from './transform-boards.ts';
import { archive, identity, issue, nativeId, stableId, unique } from './transform-core.ts';
import { voiceRef } from './transform-subjects.ts';
import { shotDirectorMeta } from '../../../src/drama/storyboard-contracts.ts';

type Subject = LegacyDrama['subjects'][number];
type Candidate = MigrationShot['candidates'][number];
type Kind = Candidate['mediaType'];

function shotSubjects(row: LegacyShot, available: ReadonlyMap<string, Subject>) {
  const sources = new Set<string>();
  const assertSubject = (subjectId: string, kind: Subject['kind'] | null) => {
    const match = available.get(subjectId);
    if (!match || (kind !== null && kind !== match.kind))
      return invalid(row.id, 'SHOT_SUBJECT_BINDING');
    sources.add(subjectId);
    return nativeId('drama_subject', subjectId);
  };
  for (const entry of row.subjectRefs) assertSubject(entry.subjectId, entry.kind);
  for (const id of row.characterIds) assertSubject(id, 'character');
  if (row.sceneId !== null) assertSubject(row.sceneId, 'scene');
  for (const id of row.propIds) assertSubject(id, 'prop');
  const dialogues = row.dialogues.map(({ speaker, text, subjectId }) => ({
    speaker,
    text,
    ...(subjectId === null ? {} : { subjectId: assertSubject(subjectId, 'character') }),
  }));
  return {
    sourceSubjectIds: [...sources],
    subjectIds: [...sources].map((id) => nativeId('drama_subject', id)),
    dialogues,
  };
}

function finalCandidate(
  scope: DramaScope,
  row: LegacyShot,
  candidates: Candidate[],
  selected: LegacyMediaLink | null,
  flagged: Candidate | undefined,
  kind: Kind,
) {
  if (selected === null) return flagged?.id ?? null;
  const asset = validMedia(scope, selected, kind);
  if (asset === null) return null;
  const prior =
    flagged?.assetId === asset.id
      ? flagged
      : candidates.find((item) => item.mediaType === kind && item.assetId === asset.id);
  if (prior) return prior.id;
  const added = {
    ...candidate(
      scope,
      'shot-candidate',
      {
        id: stableId('supplement-shot-candidate', row.id, selected.id, kind),
        asset: selected,
        displayPrompt: (kind === 'image' ? row.imagePrompt : row.videoPrompt) || null,
      },
      asset,
      requiredTime(row.createdAt, row.id),
    ),
    shotId: nativeId('drama_shot', row.id),
    mediaType: kind,
  };
  candidates.push(added);
  issue(scope.evidence.adjustments, 'SHOT_FINAL_CANDIDATE_ADDED', row.id, kind);
  return added.id;
}

function shotCandidates(scope: DramaScope, row: LegacyShot, shotId: string) {
  unique(row.candidates, (entry) => entry.id, row.id);
  const flagged = new Map<Kind, Candidate>();
  const candidates = row.candidates.flatMap((entry): Candidate[] => {
    const asset = validMedia(scope, entry.asset, entry.mediaType);
    if (asset === null) {
      archive(
        scope.evidence,
        scope.ownerId,
        scope.projectId,
        entry.id,
        'shot-candidate-unavailable',
        entry,
      );
      return [];
    }
    const result = {
      ...candidate(scope, 'shot-candidate', entry, asset, requiredTime(entry.createdAt, entry.id)),
      shotId,
      mediaType: entry.mediaType,
    };
    if (entry.isFinal) {
      if (flagged.has(entry.mediaType)) return invalid(row.id, 'SHOT_FINAL_CANDIDATE_CONFLICT');
      flagged.set(entry.mediaType, result);
    }
    return [result];
  });
  const finalImageCandidateId = finalCandidate(
    scope,
    row,
    candidates,
    row.finalImage,
    flagged.get('image'),
    'image',
  );
  const finalVideoCandidateId = finalCandidate(
    scope,
    row,
    candidates,
    row.finalVideo,
    flagged.get('video'),
    'video',
  );
  unique(
    candidates.filter((item) => item.taskId !== null),
    (item) => JSON.stringify([item.taskId, item.outputIndex]),
    row.id,
  );
  return { candidates, finalImageCandidateId, finalVideoCandidateId };
}

function shotAudio(
  scope: DramaScope,
  row: LegacyShot,
  shotId: string,
): MigrationShot['audioClips'] {
  unique(row.audioClips, (entry) => entry.id, row.id);
  const result = row.audioClips.flatMap((clip): MigrationShot['audioClips'][number][] => {
    const voice = voiceRef(clip.voiceRef);
    const file = scope.media.resolve(scope.ownerId, clip.asset, 'audio', voice !== null);
    if (!file || voice === null) {
      archive(
        scope.evidence,
        scope.ownerId,
        scope.projectId,
        clip.id,
        'shot-audio',
        {
          ...clip,
          shotId,
        },
        file === null ? [] : [file.id],
      );
      if (voice === null) issue(scope.evidence.residuals, 'SHOT_AUDIO_VOICE_UNAVAILABLE', clip.id);
      return [];
    }
    const { taskId, outputIndex } = candidateSource(scope, clip.asset);
    return [
      {
        ...identity('shot-audio', clip),
        shotId,
        assetId: file.id,
        taskId,
        outputIndex,
        dialogueIndex: clip.dialogueIndex,
        voiceRef: voice,
        transcript: clip.transcript,
        durationMs: clip.durationMs,
      },
    ];
  });
  unique(
    result.filter((item) => item.taskId !== null),
    (item) => JSON.stringify([item.taskId, item.outputIndex]),
    row.id,
  );
  return result;
}

function creationForm(row: LegacyShot, scope: DramaScope): MigrationShot['creationForm'] {
  const form = row.creationForm;
  return {
    videoFramePrompt: form?.videoFramePrompt ?? '',
    firstFrameAssetId: validMedia(scope, form?.firstFrame ?? null, 'image')?.id ?? null,
    lastFrameAssetId: validMedia(scope, form?.lastFrame ?? null, 'image')?.id ?? null,
    references:
      form?.references.flatMap((reference) => {
        const file = validMedia(scope, reference.asset, reference.mediaType);
        return file === null
          ? []
          : [
              {
                assetId: file.id,
                mediaType: reference.mediaType,
                ...(reference.role === null ? {} : { role: reference.role }),
              },
            ];
      }) ?? [],
  };
}

function projectShot(
  scope: DramaScope,
  placed: PlacedShot,
  subjects: ReadonlyMap<string, Subject>,
) {
  const { shot: row, set, sortOrder, shotNumber } = placed;
  const id = identity('drama_shot', row);
  const { sourceSubjectIds, subjectIds, dialogues } = shotSubjects(row, subjects);
  const visuals = shotCandidates(scope, row, id.id);
  const audioClips = shotAudio(scope, row, id.id);
  const form = creationForm(row, scope);
  const prefix = `episode/${set.episodeId}/`;
  holdDrama(
    scope,
    prefix + 'shot-candidate/' + id.id,
    visuals.candidates.map((item) => item.assetId),
  );
  holdDrama(
    scope,
    prefix + 'shot-audio/' + id.id,
    audioClips.map((item) => item.assetId),
  );
  holdDrama(scope, prefix + 'creation-form/' + id.id, [
    ...form.references.map((item) => item.assetId),
    ...[form.firstFrameAssetId, form.lastFrameAssetId].filter((value) => value !== null),
  ]);
  const durationSeconds = Math.max(4, Math.min(15, Math.round(row.durationSeconds)));
  if (Object.keys(row.generationParameters).length > 0 || durationSeconds !== row.durationSeconds)
    archive(scope.evidence, scope.ownerId, scope.projectId, row.id, 'shot-generation-parameters', {
      ...row.generationParameters,
      durationSeconds: row.durationSeconds,
    });
  if (durationSeconds !== row.durationSeconds)
    issue(scope.evidence.adjustments, 'SHOT_DURATION_MAPPED', row.id);
  return {
    shot: {
      ...id,
      episodeId: set.episodeId,
      setId: set.id,
      sortOrder,
      shotNumber,
      description: row.description,
      framing: row.framing,
      cameraMotion: row.cameraMotion,
      angle: row.angle,
      composition: row.composition,
      lighting: row.lighting,
      ambientSound: row.ambientSound,
      dialogues,
      durationSeconds,
      imagePrompt: row.imagePrompt,
      videoPrompt: row.videoPrompt,
      ...shotDirectorMeta({}),
      subjectIds,
      creationForm: form,
      revision: row.revision,
      ...visuals,
      audioClips,
    } satisfies MigrationShot,
    sourceSubjectIds,
  };
}

export function transformShots(
  project: LegacyDrama,
  placed: readonly PlacedShot[],
  scope: DramaScope,
) {
  const subjects = unique(project.subjects, (row) => row.id, project.id);
  return placed.map((shot) => projectShot(scope, shot, subjects));
}
