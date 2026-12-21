import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import type { SubjectRow, CandidateRow } from './subject-contracts.ts';
import { subjectColumns } from './subjects.ts';
import { candidateColumns } from './subject-media.ts';

export interface SubjectCopySnapshot {
  readonly subjects: readonly SubjectRow[];
  readonly candidates: readonly CandidateRow[];
  readonly references: readonly {
    readonly subjectId: string;
    readonly assetId: string;
    readonly position: number;
    readonly primary: boolean;
  }[];
  readonly appearances: readonly { readonly subjectId: string; readonly episodeId: string }[];
}

/** Keep all candidate images for independent copies. Never inherit producer or task identities. */
export async function snapshotSubjects(
  client: PoolClient,
  projectId: string,
  targetId: string,
  episodeIds: ReadonlyMap<string, string>,
  selection: 'adopted' | 'all',
) {
  const subjects = (
    await client.query<SubjectRow>(
      `SELECT ${subjectColumns} FROM mio_drama_subjects WHERE project_id=$1 ORDER BY id`,
      [projectId],
    )
  ).rows;
  const ids = new Map(subjects.map((subject) => [subject.id, createId()]));
  const candidates = (
    await client.query<CandidateRow>(
      `SELECT ${candidateColumns} FROM mio_drama_subject_candidates
    WHERE ${selection === 'all' ? 'project_id=$1' : 'id IN (SELECT primary_candidate_id FROM mio_drama_subjects WHERE project_id=$1)'} ORDER BY id`,
      [projectId],
    )
  ).rows;
  const candidateIds = new Map(candidates.map((candidate) => [candidate.id, createId()]));
  const references = (
    await client.query<SubjectCopySnapshot['references'][number]>(
      `SELECT subject_id AS "subjectId",asset_id AS "assetId",position,is_primary AS "primary"
    FROM mio_drama_subject_references WHERE project_id=$1 ORDER BY subject_id,position`,
      [projectId],
    )
  ).rows;
  const appearances = (
    await client.query<SubjectCopySnapshot['appearances'][number]>(
      `SELECT subject_id AS "subjectId",episode_id AS "episodeId"
    FROM mio_drama_episode_subjects WHERE project_id=$1 ORDER BY subject_id,episode_id`,
      [projectId],
    )
  ).rows;
  const snapshot: SubjectCopySnapshot = {
    subjects: subjects.map((subject) => ({
      ...subject,
      id: ids.get(subject.id)!,
      projectId: targetId,
      primaryCandidateId:
        subject.primaryCandidateId === null ? null : candidateIds.get(subject.primaryCandidateId)!,
      revision: 1,
    })),
    candidates: candidates.map((candidate) => ({
      ...candidate,
      id: candidateIds.get(candidate.id)!,
      subjectId: ids.get(candidate.subjectId)!,
      taskId: null,
      outputIndex: null,
    })),
    references: references.map((reference) => ({
      ...reference,
      subjectId: ids.get(reference.subjectId)!,
    })),
    appearances: appearances.map((appearance) => ({
      subjectId: ids.get(appearance.subjectId)!,
      episodeId: episodeIds.get(appearance.episodeId)!,
    })),
  };
  return { snapshot, ids };
}

export async function restoreSubjects(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  snapshot: SubjectCopySnapshot,
): Promise<void> {
  await client.query(
    `INSERT INTO mio_drama_subjects(id,owner_id,project_id,kind,name,description,attributes,display_prompt,art_style,constraint_text,generation_mode,voice_ref,material_id,primary_candidate_id)
    SELECT s.id,$1,$2,s.kind,s.name,s.description,s.attributes,s."displayPrompt",s."artStyle",s."constraint",s."generationMode",s."voiceRef",s."materialId",s."primaryCandidateId"
    FROM jsonb_to_recordset($3::jsonb) s(id uuid,kind text,name text,description text,attributes jsonb,"displayPrompt" text,"artStyle" text,"constraint" text,"generationMode" text,"voiceRef" uuid,"materialId" uuid,"primaryCandidateId" uuid)`,
    [ownerId, projectId, JSON.stringify(snapshot.subjects)],
  );
  await client.query(
    `INSERT INTO mio_drama_subject_candidates(id,owner_id,project_id,subject_id,asset_id,source,display_prompt,generation_snapshot)
    SELECT c.id,$1,$2,c."subjectId",c."assetId",c.source,c."displayPrompt",c.generation
    FROM jsonb_to_recordset($3::jsonb) c(id uuid,"subjectId" uuid,"assetId" uuid,source text,"displayPrompt" text,generation jsonb)`,
    [ownerId, projectId, JSON.stringify(snapshot.candidates)],
  );
  await client.query(
    `INSERT INTO mio_drama_subject_references(owner_id,project_id,subject_id,asset_id,position,is_primary)
    SELECT $1,$2,r."subjectId",r."assetId",r.position,r."primary"
    FROM jsonb_to_recordset($3::jsonb) r("subjectId" uuid,"assetId" uuid,position integer,"primary" boolean)`,
    [ownerId, projectId, JSON.stringify(snapshot.references)],
  );
  await client.query(
    `INSERT INTO mio_drama_episode_subjects(owner_id,project_id,subject_id,episode_id)
    SELECT $1,$2,e."subjectId",e."episodeId" FROM jsonb_to_recordset($3::jsonb) e("subjectId" uuid,"episodeId" uuid)`,
    [ownerId, projectId, JSON.stringify(snapshot.appearances)],
  );
}
