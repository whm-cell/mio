import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type {
  ShotDirectorMeta,
  ShotFields,
  ShotRow,
  StoryboardSetRow,
} from './storyboard-contracts.ts';
import { emptyCreationForm, shotDirectorMeta } from './storyboard-contracts.ts';

export const storyboardSetColumns = `id,project_id AS "projectId",episode_id AS "episodeId",
  source_id AS "sourceId",version,revision,is_current AS "isCurrent",created_at AS "createdAt"`;
export const shotSelect = `SELECT s.id,s.project_id AS "projectId",v.episode_id AS "episodeId",
  s.set_id AS "setId",s.sort_order AS "sortOrder",s.shot_number AS "shotNumber",
  s.source_row AS "sourceRow",
  s.description,s.framing,s.camera_motion AS "cameraMotion",s.angle,s.composition,s.lighting,
  s.ambient_sound AS "ambientSound",s.dialogues,s.duration_seconds AS "durationSeconds",
  s.image_prompt AS "imagePrompt",s.video_prompt AS "videoPrompt",s.creation_form AS "creationForm",
  COALESCE(s.director_meta->>'shotGoal','') AS "shotGoal",
  COALESCE(s.director_meta->>'emotionalTone','') AS "emotionalTone",
  COALESCE(s.director_meta->'soundEffects','[]'::jsonb) AS "soundEffects",
  COALESCE(s.director_meta->>'bgmMood','') AS "bgmMood",
  s.final_image_candidate_id AS "finalImageCandidateId",s.final_video_candidate_id AS "finalVideoCandidateId",
  s.revision,ARRAY(SELECT subject_id FROM mio_drama_shot_subjects r
    WHERE r.shot_id=s.id ORDER BY r.position) AS "subjectIds"
FROM mio_drama_shots s JOIN mio_drama_storyboard_sets v ON v.id=s.set_id`;

export interface StoryboardSetSeed {
  readonly id: string;
  readonly episodeId: string;
  readonly sourceId: string | null;
  readonly version: number;
  readonly revision?: number;
}

type OptionalShotSeedField =
  'imagePrompt' | 'videoPrompt' | 'creationForm' | 'subjectIds' | keyof ShotDirectorMeta;
export type ShotSeed = Omit<ShotFields, OptionalShotSeedField> &
  Partial<Pick<ShotFields, OptionalShotSeedField>> & {
    readonly id: string;
    readonly setId: string;
    readonly sortOrder: number;
    readonly sourceRow?: ShotRow['sourceRow'];
    readonly finalImageCandidateId?: string | null;
    readonly finalVideoCandidateId?: string | null;
  };

const rowFields = `"shotNumber" integer,description text,framing text,"cameraMotion" text,angle text,
  composition text,lighting text,"ambientSound" text,dialogues jsonb,"durationSeconds" integer,
  "imagePrompt" text,"videoPrompt" text,"creationForm" jsonb,"directorMeta" jsonb`;

function encodeShotRows<T extends Partial<ShotDirectorMeta>>(shots: readonly T[]) {
  return JSON.stringify(shots.map((shot) => ({ ...shot, directorMeta: shotDirectorMeta(shot) })));
}

export function checkSetRevision(
  current: Pick<StoryboardSetRow, 'revision'> | null,
  expected?: number,
) {
  if (current?.revision !== expected)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
}

export async function insertStoryboardSets(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  sets: readonly StoryboardSetSeed[],
): Promise<StoryboardSetRow[]> {
  return (
    await client.query<StoryboardSetRow>(
      `INSERT INTO mio_drama_storyboard_sets(id,owner_id,project_id,episode_id,source_id,version,revision)
      SELECT id,$1,$2,"episodeId","sourceId",version,COALESCE(revision,1)
      FROM jsonb_to_recordset($3::jsonb) AS v(id uuid,"episodeId" uuid,"sourceId" uuid,version integer,revision integer)
      RETURNING ${storyboardSetColumns}`,
      [ownerId, projectId, JSON.stringify(sets)],
    )
  ).rows;
}

export async function insertShotRows(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  shots: readonly ShotSeed[],
): Promise<void> {
  if (shots.length === 0) return;
  const input = encodeShotRows(shots);
  await client.query(
    `INSERT INTO mio_drama_shots(id,owner_id,project_id,set_id,sort_order,shot_number,description,
      framing,camera_motion,angle,composition,lighting,ambient_sound,dialogues,duration_seconds,
      image_prompt,video_prompt,creation_form,director_meta,source_row,final_image_candidate_id,final_video_candidate_id)
    SELECT id,$1,$2,"setId","sortOrder","shotNumber",description,framing,"cameraMotion",angle,
      composition,lighting,"ambientSound",dialogues,"durationSeconds",COALESCE("imagePrompt",''),
      COALESCE("videoPrompt",''),COALESCE("creationForm",$4::jsonb),"directorMeta","sourceRow","finalImageCandidateId","finalVideoCandidateId"
    FROM jsonb_to_recordset($3::jsonb) AS s(id uuid,"setId" uuid,"sortOrder" integer,${rowFields},
      "sourceRow" jsonb,"finalImageCandidateId" uuid,"finalVideoCandidateId" uuid)`,
    [ownerId, projectId, input, JSON.stringify(emptyCreationForm)],
  );
  await insertShotSubjects(client, ownerId, projectId, input);
}

function insertShotSubjects(client: PoolClient, ownerId: string, projectId: string, input: string) {
  return client.query(
    `INSERT INTO mio_drama_shot_subjects(owner_id,project_id,shot_id,subject_id,position)
    SELECT $1,$2,s.id,r.id,(r.position-1)::integer
    FROM jsonb_to_recordset($3::jsonb) AS s(id uuid,"subjectIds" uuid[])
    CROSS JOIN LATERAL unnest(s."subjectIds") WITH ORDINALITY AS r(id,position)`,
    [ownerId, projectId, input],
  );
}

export async function writeShotFields(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  shots: readonly (ShotFields & Pick<ShotRow, 'id' | 'sourceRow'>)[],
): Promise<readonly { id: string; revision: number }[]> {
  const input = encodeShotRows(shots);
  const { rows } = await client.query<{ id: string; revision: number }>(
    `UPDATE mio_drama_shots s SET shot_number=f."shotNumber",description=f.description,
      framing=f.framing,camera_motion=f."cameraMotion",angle=f.angle,composition=f.composition,
      lighting=f.lighting,ambient_sound=f."ambientSound",dialogues=f.dialogues,
      duration_seconds=f."durationSeconds",image_prompt=f."imagePrompt",video_prompt=f."videoPrompt",
      creation_form=f."creationForm",director_meta=f."directorMeta",
      source_row=COALESCE(s.source_row,f."sourceRow"),revision=s.revision+1
    FROM jsonb_to_recordset($3::jsonb) AS f(id uuid,${rowFields},"sourceRow" jsonb)
    WHERE s.owner_id=$1 AND s.project_id=$2 AND s.id=f.id RETURNING s.id,s.revision`,
    [ownerId, projectId, input],
  );
  await client.query(
    'DELETE FROM mio_drama_shot_subjects WHERE owner_id=$1 AND shot_id=ANY($2::uuid[])',
    [ownerId, shots.map(({ id }) => id)],
  );
  await insertShotSubjects(client, ownerId, projectId, input);
  return rows;
}

export async function touchStoryboardSet(
  client: PoolClient,
  setId: string,
): Promise<StoryboardSetRow> {
  return (
    await client.query<StoryboardSetRow>(
      `UPDATE mio_drama_storyboard_sets SET revision=revision+1 WHERE id=$1
      RETURNING ${storyboardSetColumns}`,
      [setId],
    )
  ).rows[0]!;
}

export async function rewriteShotOrder(
  client: PoolClient,
  setId: string,
  shotIds: readonly string[],
): Promise<void> {
  // Destinations are [0,n); temporarily move all rows above that range to avoid unique collisions.
  await client.query(
    `UPDATE mio_drama_shots SET sort_order=sort_order+(
      SELECT COALESCE(max(sort_order),0)+1 FROM mio_drama_shots WHERE set_id=$1
    ) WHERE set_id=$1`,
    [setId],
  );
  await client.query(
    `UPDATE mio_drama_shots s SET sort_order=(r.position-1)::integer
    FROM unnest($2::uuid[]) WITH ORDINALITY AS r(id,position) WHERE s.set_id=$1 AND s.id=r.id`,
    [setId, shotIds],
  );
}
