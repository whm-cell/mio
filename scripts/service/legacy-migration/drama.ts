import type { PoolClient } from 'pg';
import { lockAssetOwner } from '../../../src/asset-library/references.ts';
import { insertProject } from '../../../src/drama/projects.ts';
import { insertSubject } from '../../../src/drama/subjects.ts';
import type { MigrationPlan } from './load-model.ts';
import { digest } from './transform-core.ts';
import { insertCompositions, insertStoryboards, protectDramaMedia } from './load-drama-media.ts';
import { inMediaTransaction, MigrationError, writeDomainRow, writeMapping } from './ledger.ts';

type Project = MigrationPlan['dramaProjects'][number];
type Style = MigrationPlan['styles'][number];

export function importStyle(client: PoolClient, style: Style, ownerId: string) {
  return inMediaTransaction(client, () =>
    writeDomainRow(client, 'style', style, async () => {
      await lockAssetOwner(client, ownerId);
      await client.query(
        'INSERT INTO mio_visual_styles(id,owner_id,name,profile,revision) VALUES($1,$2,$3,$4,$5)',
        [style.id, ownerId, style.name, style.profile, style.revision],
      );
    }),
  );
}

async function insertScript(client: PoolClient, project: Project, ownerId: string) {
  const { stage, text, revision } = project.workspace;
  await client.query(
    `INSERT INTO mio_drama_script_workspaces(project_id,owner_id,stage,text,revision)
     VALUES($1,$2,$3,$4,$5)`,
    [project.id, ownerId, stage, text, revision],
  );
  const s = project.structure;
  if (s !== null) {
    await client.query(
      `INSERT INTO mio_drama_structures(project_id,owner_id,revision,data,published_revision,published_data)
       VALUES($1,$2,$3,$4::jsonb,$5,$6::jsonb)`,
      [
        project.id,
        ownerId,
        s.revision,
        s.data === null ? null : JSON.stringify(s.data),
        s.publishedRevision,
        s.publishedData === null ? null : JSON.stringify(s.publishedData),
      ],
    );
  }
  await client.query(
    `INSERT INTO mio_drama_script_revisions
      (id,project_id,owner_id,revision,source,text,stage,structure,restored_from,created_at)
      SELECT id,$2,$1,revision,source,text,stage,structure,"restoredFrom",COALESCE("createdAt",now())
      FROM jsonb_to_recordset($3::jsonb) AS r(id uuid,revision integer,source text,text text,
        stage text,structure jsonb,"restoredFrom" uuid,"createdAt" timestamptz)`,
    [ownerId, project.id, JSON.stringify(project.scriptRevisions)],
  );
}

async function insertEpisodesAndSources(client: PoolClient, project: Project, ownerId: string) {
  await client.query(
    `INSERT INTO mio_drama_episodes(id,owner_id,project_id,episode_number,title,summary,text,item_id,status,revision)
     SELECT id,$1,$2,"episodeNumber",title,summary,text,"itemId",status,revision
     FROM jsonb_to_recordset($3::jsonb) AS e(id uuid,"episodeNumber" integer,title text,summary text,
       text text,"itemId" uuid,status text,revision integer)`,
    [ownerId, project.id, JSON.stringify(project.episodes)],
  );
  for (const source of project.scriptSources) {
    await client.query(
      `INSERT INTO mio_drama_script_sources(id,owner_id,project_id,asset_id,kind,summary,episode_id,created_at)
        VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,COALESCE($8,now()))`,
      [
        source.id,
        ownerId,
        project.id,
        source.assetId,
        source.kind,
        JSON.stringify(source.summary),
        source.episodeId,
        source.createdAt,
      ],
    );
  }
}

async function checkMaterial(client: PoolClient, ownerId: string, assetId: string | null) {
  if (assetId === null) return;
  const found = await client.query(
    `SELECT 1 FROM mio_materials m JOIN mio_material_groups g ON g.id=m.group_id AND g.owner_id=m.owner_id
      WHERE m.id=$1 AND m.owner_id=$2 AND m.state='active' AND g.state='ready'`,
    [assetId, ownerId],
  );
  if (!found.rowCount) throw new MigrationError('MIGRATION_SUBJECT_MATERIAL_UNAVAILABLE');
}

async function insertSubjects(client: PoolClient, project: Project, ownerId: string) {
  const candidates = [];
  const references = [];
  for (const subject of project.subjects) {
    await checkMaterial(client, ownerId, subject.materialId);
    await insertSubject(client, ownerId, project.id, subject.id, {
      ...subject,
      constraint: subject.constraintText,
    });
    await client.query(
      `INSERT INTO mio_drama_episode_subjects(owner_id,project_id,episode_id,subject_id)
        SELECT $1,$2,id,$3 FROM unnest($4::uuid[]) AS id`,
      [ownerId, project.id, subject.id, [...subject.episodeIds]],
    );
    await client.query(
      'UPDATE mio_drama_subjects SET revision=$2,primary_candidate_id=$3 WHERE id=$1',
      [subject.id, subject.revision, subject.primaryCandidateId],
    );
    candidates.push(...subject.candidates.map((row) => ({ ...row, subjectId: subject.id })));
    references.push(...subject.references.map((row) => ({ ...row, subjectId: subject.id })));
  }
  await client.query(
    `INSERT INTO mio_drama_subject_candidates
      (id,owner_id,project_id,subject_id,asset_id,source,display_prompt,task_id,output_index,created_at)
    SELECT id,$1,$2,"subjectId","assetId",source,"displayPrompt","taskId","outputIndex",
      COALESCE("createdAt",now())
      FROM jsonb_to_recordset($3::jsonb) AS c(id uuid,"subjectId" uuid,"assetId" uuid,source text,
        "displayPrompt" text,"taskId" uuid,"outputIndex" integer,"createdAt" timestamptz)`,
    [ownerId, project.id, JSON.stringify(candidates)],
  );
  await client.query(
    `INSERT INTO mio_drama_subject_references(owner_id,project_id,subject_id,asset_id,position,is_primary)
      SELECT $1,$2,"subjectId","assetId",position,"isPrimary"
      FROM jsonb_to_recordset($3::jsonb) AS r("subjectId" uuid,"assetId" uuid,position integer,"isPrimary" boolean)`,
    [ownerId, project.id, JSON.stringify(references)],
  );
}

async function writeProjectMappings(client: PoolClient, project: Project) {
  for (const [domain, rows] of [
    ['script_revision', project.scriptRevisions],
    ['script_source', project.scriptSources],
    ['episode', project.episodes],
    ['subject', project.subjects],
    ['subject_candidate', project.subjects.flatMap((subject) => subject.candidates)],
    ['storyboard_set', project.storyboardSets],
    ['shot', project.shots],
    ['shot_candidate', project.shots.flatMap((shot) => shot.candidates)],
    ['shot_audio', project.shots.flatMap((shot) => shot.audioClips)],
    ['composition', project.compositions],
    ['render', project.renders],
  ] as const) {
    for (const row of rows) await writeMapping(client, domain, row, row.id);
  }
}

export function importDramaProject(client: PoolClient, project: Project, ownerId: string) {
  return inMediaTransaction(client, () =>
    writeDomainRow(
      client,
      'drama_project',
      { ...project, sourceDigest: digest(project) },
      async () => {
        await lockAssetOwner(client, ownerId);
        if (project.visualStyle.startsWith('custom:')) {
          const style = await client.query(
            'SELECT 1 FROM mio_visual_styles WHERE owner_id=$1 AND id=$2',
            [ownerId, project.visualStyle.slice(7)],
          );
          if (!style.rowCount) throw new MigrationError('MIGRATION_PROJECT_STYLE_UNAVAILABLE');
        }
        await insertProject(client, ownerId, { ...project, ownerId }, project.id);
        await client.query(
          `UPDATE mio_drama_projects SET status=$2,revision=$3,created_at=COALESCE($4,created_at),
         updated_at=COALESCE($5,updated_at) WHERE id=$1`,
          [project.id, project.status, project.revision, project.createdAt, project.updatedAt],
        );
        await insertScript(client, project, ownerId);
        await insertEpisodesAndSources(client, project, ownerId);
        await insertSubjects(client, project, ownerId);
        await insertStoryboards(client, project, ownerId);
        await insertCompositions(client, project, ownerId);
        await protectDramaMedia(client, project, ownerId);
        await writeProjectMappings(client, project);
      },
    ),
  );
}
