import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { HistoryContext } from '../asset-library/contracts.ts';
import { markHistorySourceDeleted, markHistorySourcesDeleted } from '../asset-library/history.ts';
import { DramaError } from './contracts.ts';
import { syncDramaReferences } from './references.ts';
import { shotSelect, touchStoryboardSet, writeShotFields } from './storyboard-persistence.ts';
import type { SubjectRow } from './subject-contracts.ts';
import type {
  CreationForm,
  DraftAssetReference,
  ShotFields,
  ShotRow,
} from './storyboard-contracts.ts';

export type ShotIdentity = Pick<ShotRow, 'id' | 'projectId' | 'episodeId' | 'setId' | 'revision'>;

export function shotHistoryContext(projectId: string, shotId: string): HistoryContext {
  return { projectId, contextType: 'drama_shot', contextId: shotId };
}

export async function currentMediaShot(
  client: PoolClient,
  frozen: {
    readonly ownerId: string;
    readonly projectId: string;
    readonly setId: string;
    readonly shotId: string;
    readonly expectedRevision: number | 'any';
  },
): Promise<ShotIdentity | null> {
  const shot = (
    await client.query<ShotIdentity & { readonly isCurrent: boolean; readonly active: boolean }>(
      `SELECT s.id,s.project_id AS "projectId",v.episode_id AS "episodeId",s.set_id AS "setId",
        s.revision,v.is_current AS "isCurrent",(p.status='active') AS active
       FROM mio_drama_shots s JOIN mio_drama_storyboard_sets v ON v.id=s.set_id
       JOIN mio_drama_projects p ON p.id=s.project_id
       WHERE s.owner_id=$1 AND s.project_id=$2 AND s.id=$3 FOR UPDATE OF s`,
      [frozen.ownerId, frozen.projectId, frozen.shotId],
    )
  ).rows[0];
  if (shot === undefined) {
    await markHistorySourceDeleted(
      client,
      frozen.ownerId,
      shotHistoryContext(frozen.projectId, frozen.shotId),
    );
    return null;
  }
  return shot.active &&
    shot.isCurrent &&
    shot.setId === frozen.setId &&
    (frozen.expectedRevision === 'any' || shot.revision === frozen.expectedRevision)
    ? shot
    : null;
}

export function creationAssets(form: CreationForm): readonly DraftAssetReference[] {
  const frames = [form.firstFrameAssetId, form.lastFrameAssetId].flatMap((assetId) =>
    assetId === null ? [] : [{ assetId, mediaType: 'image' as const }],
  );
  return [...frames, ...form.references];
}

export function syncCreationForm(
  client: PoolClient,
  ownerId: string,
  shot: ShotIdentity,
  form: CreationForm,
) {
  const assets = creationAssets(form);
  return syncDramaReferences(
    client,
    ownerId,
    shot.projectId,
    [
      {
        position: { kind: 'creation-form', id: shot.id, episodeId: shot.episodeId },
        assetIds: assets.map(({ assetId }) => assetId),
      },
    ],
    assets,
    { ownerLocked: true },
  );
}

export function replaceSubjectMentions(
  text: string,
  replace: (id: string, match: string) => string,
): string {
  return text.replace(/@\[([^\[\]\r\n]*)\]/gu, (match, id: string) => replace(id, match));
}

export function mapShotReferences(
  fields: ShotFields,
  map: (id: string) => string | undefined,
  unmappedText?: string,
): ShotFields {
  const text = (value: string) =>
    replaceSubjectMentions(value, (id, match) => {
      const mapped = map(id);
      if (mapped === undefined) return unmappedText === undefined ? match : unmappedText;
      return '@[' + mapped + ']';
    });
  const { videoFramePrompt, imagePromptOverride, videoPromptOverride } = fields.creationForm;
  return {
    ...fields,
    description: text(fields.description),
    lighting: text(fields.lighting),
    ambientSound: text(fields.ambientSound),
    imagePrompt: text(fields.imagePrompt),
    videoPrompt: text(fields.videoPrompt),
    shotGoal: text(fields.shotGoal),
    emotionalTone: text(fields.emotionalTone),
    soundEffects: fields.soundEffects.map(text),
    bgmMood: text(fields.bgmMood),
    creationForm: {
      ...fields.creationForm,
      videoFramePrompt: videoFramePrompt == null ? null : text(videoFramePrompt),
      ...(typeof imagePromptOverride === 'string'
        ? { imagePromptOverride: text(imagePromptOverride) }
        : {}),
      ...(typeof videoPromptOverride === 'string'
        ? { videoPromptOverride: text(videoPromptOverride) }
        : {}),
    },
    subjectIds: fields.subjectIds.flatMap((id) => {
      const mapped = map(id);
      return mapped === undefined ? [] : [mapped];
    }),
    dialogues: fields.dialogues.map(
      ({ speaker, text: spoken, subjectId, emotion, ...delivery }) => {
        const mapped = subjectId === undefined ? undefined : map(subjectId);
        return {
          ...delivery,
          speaker: text(speaker),
          text: text(spoken),
          ...(emotion === undefined ? {} : { emotion: text(emotion) }),
          ...(mapped === undefined ? {} : { subjectId: mapped }),
        };
      },
    ),
  };
}

export async function flattenSubjectReferences(client: PoolClient, subject: SubjectRow) {
  const { ownerId, projectId } = subject;
  // Lock all versions first. Dialogue and text references can exist without a join row.
  await client.query(
    'SELECT id FROM mio_drama_shots WHERE owner_id=$1 AND project_id=$2 ORDER BY id FOR UPDATE',
    [ownerId, projectId],
  );
  const { rows } = await client.query<ShotRow>(
    `${shotSelect} WHERE s.owner_id=$1 AND s.project_id=$2 ORDER BY s.set_id,s.id`,
    [ownerId, projectId],
  );
  const changed = [];
  const sets = new Set<string>();
  for (const shot of rows) {
    let matched = false;
    const fields = mapShotReferences(
      shot,
      (id) => {
        if (id.toLowerCase() !== subject.id) return id;
        matched = true;
        return undefined;
      },
      subject.name,
    );
    if (matched) {
      changed.push({ ...shot, ...fields });
      sets.add(shot.setId);
    }
  }
  if (!changed.length) return;
  await writeShotFields(client, ownerId, projectId, changed);
  for (const setId of sets) await touchStoryboardSet(client, setId);
}

export async function resolveShotSubjects(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  fields: ShotFields,
): Promise<ShotFields> {
  const subjectIds = new Set(fields.subjectIds);
  const resolved = mapShotReferences(fields, (id) => {
    if (!isUuidV4(id)) throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'SHOT_REFERENCE_INVALID');
    subjectIds.add(id);
    return id;
  });
  if (subjectIds.size === 0) return fields;
  const { rowCount } = await client.query(
    'SELECT id FROM mio_drama_subjects WHERE owner_id=$1 AND project_id=$2 AND id=ANY($3::uuid[])',
    [ownerId, projectId, [...subjectIds]],
  );
  if (rowCount !== subjectIds.size)
    throw new DramaError(HTTP_STATUS.NOT_FOUND, 'SUBJECT_NOT_FOUND');
  return { ...resolved, subjectIds: [...subjectIds] };
}

export async function releaseShotReferences(
  client: PoolClient,
  ownerId: string,
  shot: ShotIdentity,
) {
  await syncDramaReferences(
    client,
    ownerId,
    shot.projectId,
    (['shot-candidate', 'creation-form', 'shot-audio'] as const).map((kind) => ({
      position: { kind, id: shot.id, episodeId: shot.episodeId },
      assetIds: [],
    })),
  );
  await markHistorySourceDeleted(client, ownerId, shotHistoryContext(shot.projectId, shot.id));
}

export async function markEpisodeShotsDeleted(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  episodeIds: readonly string[],
) {
  const contexts = (
    await client.query<{ id: string }>(
      `SELECT s.id FROM mio_drama_shots s JOIN mio_drama_storyboard_sets v ON v.id=s.set_id
      WHERE s.owner_id=$1 AND s.project_id=$2 AND v.episode_id=ANY($3::uuid[]) ORDER BY s.id`,
      [ownerId, projectId, episodeIds],
    )
  ).rows;
  await markHistorySourcesDeleted(
    client,
    ownerId,
    { projectId, contextType: 'drama_shot' },
    contexts.map(({ id }) => id),
  );
}
