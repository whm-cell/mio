import type { PoolClient } from 'pg';
import type { ExpectedReferenceMedia } from '../../../src/asset-library/references.ts';
import { compositionAssetIds } from '../../../src/drama/composition-model.ts';
import type { DramaReference } from '../../../src/drama/references.ts';
import { syncDramaReferences } from '../../../src/drama/references.ts';
import { creationAssets } from '../../../src/drama/storyboard-references.ts';
import { shotDirectorMeta } from '../../../src/drama/storyboard-contracts.ts';
import { handoffAssetBootstrap } from '../../../src/asset-library/references.ts';
import type { MigrationPlan } from './load-model.ts';

type Project = MigrationPlan['dramaProjects'][number];

async function insertShotMedia(client: PoolClient, project: Project, ownerId: string) {
  const candidates = project.shots.flatMap((shot) => shot.candidates);
  const clips = project.shots.flatMap((shot) => shot.audioClips);
  await client.query(
    `INSERT INTO mio_drama_shot_candidates
      (id,owner_id,project_id,shot_id,asset_id,media_type,source,display_prompt,task_id,output_index,created_at)
      SELECT id,$1,$2,"shotId","assetId","mediaType",source,"displayPrompt","taskId","outputIndex",
        COALESCE("createdAt",now())
      FROM jsonb_to_recordset($3::jsonb)
        AS m(id uuid,"shotId" uuid,"assetId" uuid,"mediaType" text,source text,"displayPrompt" text,
          "taskId" uuid,"outputIndex" integer,"createdAt" timestamptz)`,
    [ownerId, project.id, JSON.stringify(candidates)],
  );
  await client.query(
    `INSERT INTO mio_drama_shot_audio_clips
      (id,owner_id,project_id,shot_id,asset_id,task_id,output_index,dialogue_index,voice_ref,transcript,duration_ms)
      SELECT id,$1,$2,"shotId","assetId","taskId","outputIndex","dialogueIndex","voiceRef",transcript,"durationMs"
      FROM jsonb_to_recordset($3::jsonb) AS m(id uuid,"shotId" uuid,"assetId" uuid,"taskId" uuid,
        "outputIndex" integer,"dialogueIndex" integer,"voiceRef" uuid,transcript text,"durationMs" integer)`,
    [ownerId, project.id, JSON.stringify(clips)],
  );
}

export async function insertStoryboards(client: PoolClient, project: Project, ownerId: string) {
  await client.query(
    `INSERT INTO mio_drama_storyboard_sets
      (id,owner_id,project_id,episode_id,source_id,version,revision,is_current,created_at)
      SELECT id,$1,$2,"episodeId","scriptSourceId",version,revision,"isCurrent",COALESCE("createdAt",now())
      FROM jsonb_to_recordset($3::jsonb) AS v(id uuid,"episodeId" uuid,"scriptSourceId" uuid,version integer,
        revision integer,"isCurrent" boolean,"createdAt" timestamptz)`,
    [ownerId, project.id, JSON.stringify(project.storyboardSets)],
  );
  // Historical shot labels are stored text. New storyboard authoring uses a narrower enum.
  const shots = JSON.stringify(
    project.shots.map((shot) => ({ ...shot, directorMeta: shotDirectorMeta(shot) })),
  );
  await client
    .query(
      `INSERT INTO mio_drama_shots(id,owner_id,project_id,set_id,sort_order,shot_number,description,
      framing,camera_motion,angle,composition,lighting,ambient_sound,dialogues,duration_seconds,
      image_prompt,video_prompt,creation_form,director_meta,final_image_candidate_id,final_video_candidate_id,revision)
    SELECT s.id,$1,$2,s."setId",s."sortOrder",s."shotNumber",s.description,s.framing,s."cameraMotion",
      s.angle,s.composition,s.lighting,s."ambientSound",s.dialogues,s."durationSeconds",
      s."imagePrompt",s."videoPrompt",s."creationForm",s."directorMeta",s."finalImageCandidateId",s."finalVideoCandidateId",s.revision
    FROM jsonb_to_recordset($3::jsonb) AS s(id uuid,"setId" uuid,"episodeId" uuid,"sortOrder" integer,"shotNumber" integer,
      description text,framing text,"cameraMotion" text,angle text,composition text,lighting text,
      "ambientSound" text,dialogues jsonb,"durationSeconds" integer,"imagePrompt" text,"videoPrompt" text,
      "creationForm" jsonb,"directorMeta" jsonb,"finalImageCandidateId" uuid,"finalVideoCandidateId" uuid,revision integer)
    JOIN mio_drama_storyboard_sets v ON v.owner_id=$1 AND v.project_id=$2 AND v.id=s."setId" AND v.episode_id=s."episodeId"`,
      [ownerId, project.id, shots],
    )
    .then(({ rowCount }) => {
      if (rowCount !== project.shots.length) throw new Error('MIGRATION_SHOT_SET_MISMATCH');
    });
  await client.query(
    `INSERT INTO mio_drama_shot_subjects(owner_id,project_id,shot_id,subject_id,position)
      SELECT $1,$2,s.id,r.id,(r.position-1)::integer
      FROM jsonb_to_recordset($3::jsonb) AS s(id uuid,"subjectIds" uuid[])
      CROSS JOIN LATERAL unnest(s."subjectIds") WITH ORDINALITY AS r(id,position)`,
    [ownerId, project.id, shots],
  );
  await insertShotMedia(client, project, ownerId);
}

export async function insertCompositions(client: PoolClient, project: Project, ownerId: string) {
  await client.query(
    `INSERT INTO mio_drama_compositions
      (id,owner_id,project_id,episode_id,revision,draft,created_at,updated_at)
      SELECT id,$1,$2,"episodeId",revision,draft,COALESCE("createdAt",now()),COALESCE("updatedAt",now())
      FROM jsonb_to_recordset($3::jsonb) AS c(id uuid,"episodeId" uuid,revision integer,draft jsonb,
        "createdAt" timestamptz,"updatedAt" timestamptz)`,
    [ownerId, project.id, JSON.stringify(project.compositions)],
  );
  await client
    .query(
      `INSERT INTO mio_drama_composition_renders(id,owner_id,project_id,episode_id,composition_id,
      base_revision,version,request_id,native_request_id,snapshot,asset_id,state,error_code,created_at,completed_at)
      SELECT r.id,$1,$2,r."episodeId",r."compositionId",r."baseRevision",r.version,r."requestId",
        r."nativeRequestId",r.snapshot,r."assetId",r.state,r."errorCode",COALESCE(r."createdAt",now()),r."completedAt"
      FROM jsonb_to_recordset($3::jsonb) AS r(id uuid,"episodeId" uuid,"compositionId" uuid,"baseRevision" integer,
        version integer,"requestId" uuid,"nativeRequestId" uuid,snapshot jsonb,"assetId" uuid,state text,
        "errorCode" text,"createdAt" timestamptz,"completedAt" timestamptz)
      JOIN mio_drama_compositions c ON c.owner_id=$1 AND c.project_id=$2
        AND c.id=r."compositionId" AND c.episode_id=r."episodeId"`,
      [ownerId, project.id, JSON.stringify(project.renders)],
    )
    .then(({ rowCount }) => {
      if (rowCount !== project.renders.length)
        throw new Error('MIGRATION_RENDER_COMPOSITION_MISMATCH');
    });
}

function shotReferences(project: Project, expected: ExpectedReferenceMedia[]): DramaReference[] {
  const references: DramaReference[] = [];
  for (const shot of project.shots) {
    const id = shot.id;
    const episodeId = shot.episodeId;
    expected.push(...shot.candidates.map(({ assetId, mediaType }) => ({ assetId, mediaType })));
    const audio = shot.audioClips.map(({ assetId }) => assetId);
    expected.push(...audio.map((assetId) => ({ assetId, mediaType: 'audio' as const })));
    const input = creationAssets(shot.creationForm);
    expected.push(...input);
    references.push(
      {
        position: { kind: 'shot-candidate', id, episodeId },
        assetIds: shot.candidates.map(({ assetId }) => assetId),
      },
      { position: { kind: 'shot-audio', id, episodeId }, assetIds: audio },
      {
        position: { kind: 'creation-form', id, episodeId },
        assetIds: input.map(({ assetId }) => assetId),
      },
    );
  }
  return references;
}

export async function protectDramaMedia(client: PoolClient, project: Project, ownerId: string) {
  const cover = project.coverAssetId === null ? [] : [project.coverAssetId];
  const expected: ExpectedReferenceMedia[] = cover.map((assetId) => ({
    assetId,
    mediaType: 'image',
  }));
  const references: DramaReference[] = [
    { position: { kind: 'cover' }, assetIds: cover },
    ...project.scriptSources.map(({ id, episodeId, assetId }) => ({
      position: { kind: 'source' as const, id, ...(episodeId === null ? {} : { episodeId }) },
      assetIds: [assetId],
    })),
    ...project.subjects.map(({ id, candidates, references }) => {
      const assetIds = [...new Set([...candidates, ...references].map(({ assetId }) => assetId))];
      expected.push(...assetIds.map((assetId) => ({ assetId, mediaType: 'image' as const })));
      return { position: { kind: 'subject' as const, id }, assetIds };
    }),
    ...shotReferences(project, expected),
  ];
  for (const { id, draft, episodeId } of project.compositions) {
    for (const assetId of draft.libraryAssetIds)
      expected.push({ assetId, mediaTypes: ['image', 'video', 'audio'] });
    for (const item of draft.timeline) {
      if (item.kind === 'subtitle') continue;
      if (item.kind === 'audio')
        expected.push({ assetId: item.assetId!, mediaTypes: ['audio', 'video'] });
      else expected.push({ assetId: item.assetId!, mediaType: item.kind });
    }
    references.push({
      position: { kind: 'composition', id, episodeId },
      assetIds: compositionAssetIds(draft),
    });
  }
  for (const { id, episodeId, assetId } of project.renders) {
    if (assetId === null) continue;
    expected.push({ assetId, mediaType: 'video' });
    references.push({ position: { kind: 'render', id, episodeId }, assetIds: [assetId] });
  }
  await syncDramaReferences(client, ownerId, project.id, references, expected);
  await handoffAssetBootstrap(client, ownerId, [
    ...new Set(references.flatMap(({ assetIds }) => assetIds)),
  ]);
}
