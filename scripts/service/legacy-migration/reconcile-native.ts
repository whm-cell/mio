import type { PoolClient } from 'pg';
import { legacyUuid } from './input-primitives.ts';
import type { MigrationCanvas, MigrationDrama, MigrationPlan } from './load-model.ts';
import { digest } from './transform-core.ts';

export interface ReconciliationDifference {
  readonly code: string;
  readonly kind: string;
  readonly sourceId?: string;
}

export interface TargetReaders {
  readonly media: PoolClient;
  readonly auth: PoolClient;
  readonly providers: PoolClient;
}

type Values = Readonly<Record<string, unknown>>;
type Identified = { id: string; sourceId: string };
type NativeRow = Identified & { values: Values };

const expected = (row: Identified, values: Values): NativeRow => ({
  id: row.id,
  sourceId: row.sourceId,
  values,
});
const position = (id: string, part: string, sourceId = id) => ({ id: id + '/' + part, sourceId });

async function auditHistoryInputs(
  db: PoolClient,
  history: MigrationPlan['history'],
  owners: ReadonlyMap<string, string>,
  nativeAssets: ReadonlySet<string>,
  differences: ReconciliationDifference[],
) {
  const { rows } = await db.query<{ owner_id: string; asset_id: string; holder_id: string }>(
    `SELECT h.owner_id,h.asset_id,h.holder_id FROM mio_asset_holders h
      WHERE h.holder_type='history_input' AND (
        h.holder_id=ANY($1::text[]) OR (
          h.owner_id=ANY($2::text[]) AND h.asset_id=ANY($3::uuid[])
          AND NOT EXISTS(SELECT 1 FROM mio_asset_history n
            WHERE n.owner_id=h.owner_id AND n.id::text=h.holder_id)
        )
      )`,
    [history.map(({ id }) => id), [...owners.values()], [...nativeAssets]],
  );
  const remaining = new Map(
    rows.map((row) => [JSON.stringify([row.owner_id, row.asset_id, row.holder_id]), row]),
  );
  let found = 0;
  for (const row of history) {
    if (row.state !== 'active') continue;
    for (const assetId of row.inputAssetIds ?? []) {
      if (remaining.delete(JSON.stringify([owners.get(row.ownerId), assetId, row.id]))) found++;
      else
        differences.push({
          code: 'HISTORY_INPUT_HOLDER_MISSING',
          kind: 'history_input',
          sourceId: row.sourceId,
        });
    }
  }
  for (const row of remaining.values())
    differences.push({
      code: 'UNEXPECTED_HISTORY_INPUT_HOLDER',
      kind: 'history_input',
      ...(legacyUuid.test(row.holder_id) ? { sourceId: row.holder_id } : {}),
    });
  return found;
}

export async function auditNativeDomains(
  target: TargetReaders,
  plan: MigrationPlan,
  owners: ReadonlyMap<string, string>,
  nativeAssets: ReadonlySet<string>,
  differences: ReconciliationDifference[],
) {
  const counts: Record<string, number> & { historyInput: number } = {
    historyInput: await auditHistoryInputs(
      target.media,
      plan.history,
      owners,
      nativeAssets,
      differences,
    ),
  };
  const targetOwners = [...owners.values()];
  async function check(
    db: PoolClient,
    kind: string,
    table: string,
    columns: string,
    rows: readonly NativeRow[],
    key = 'id',
    scope = 'owner_id=ANY($1::text[])',
  ) {
    counts[kind] = 0;
    const { rows: actual } = await db.query<{ identity: string } & Values>(
      `SELECT (${key})::text AS identity,${columns} FROM ${table} WHERE ${scope}`,
      [targetOwners],
    );
    const remaining = new Map(actual.map((row) => [row.identity, row]));
    for (const row of rows) {
      const found = remaining.get(row.id);
      if (
        found &&
        Object.entries(row.values).every(([key, value]) => digest([found[key]]) === digest([value]))
      ) {
        counts[kind]!++;
      } else {
        differences.push({ code: 'NATIVE_ROW_MISSING_OR_CHANGED', kind, sourceId: row.sourceId });
      }
      remaining.delete(row.id);
    }
    for (const id of remaining.keys())
      differences.push({
        code: 'UNEXPECTED_NATIVE_ROW',
        kind,
        ...(legacyUuid.test(id) ? { sourceId: id } : {}),
      });
  }

  const owner = (id: string) => owners.get(id) ?? null;
  const own = <T extends Identified & { ownerId: string }>(
    rows: readonly T[],
    values: (row: T) => Values,
  ) => rows.map((row) => expected(row, { owner_id: owner(row.ownerId), ...values(row) }));

  // The migrated account IDs define the auth cohort. Only its migrated WeChat
  // bindings are in scope in the shared login account table.
  await check(
    target.auth,
    'user',
    '"user"',
    'name,disabled,"displayId","avatarAssetId","phoneNumber","phoneNumberVerified"',
    plan.users.map((row) => ({
      id: owner(row.sourceId) ?? '',
      sourceId: row.sourceId,
      values: {
        name: row.name,
        disabled: row.disabled,
        displayId: row.displayId,
        avatarAssetId: row.avatarAssetId,
        phoneNumber: row.phoneNumber,
        phoneNumberVerified: row.phoneNumberVerified,
      },
    })),
    'id',
    'id=ANY($1::text[])',
  );
  await check(
    target.auth,
    'wechat',
    '"account"',
    '"userId","providerId","accountId"',
    plan.users.flatMap((row) =>
      row.wechat
        ? [
            {
              id: row.wechat.id,
              sourceId: row.sourceId,
              values: {
                userId: owner(row.sourceId),
                providerId: 'wechat',
                accountId: row.wechat.accountId,
              },
            },
          ]
        : [],
    ),
    'id',
    `"userId"=ANY($1::text[]) AND "providerId"='wechat'`,
  );
  await check(
    target.providers,
    'provider',
    'mio_provider_configs',
    'owner_id,enabled,default_image_watermark,default_video_watermark',
    own(plan.providers, (row) => ({
      enabled: row.enabled,
      default_image_watermark: row.defaultImageWatermark,
      default_video_watermark: row.defaultVideoWatermark,
    })),
  );
  await check(
    target.media,
    'style',
    'mio_visual_styles',
    'owner_id,name,revision',
    own(plan.styles, (row) => ({ name: row.name, revision: row.revision })),
  );
  await check(
    target.media,
    'dramaProject',
    'mio_drama_projects',
    'owner_id,cover_asset_id,status,revision',
    own(plan.dramaProjects, (row) => ({
      cover_asset_id: row.coverAssetId,
      status: row.status,
      revision: row.revision,
    })),
  );

  const dramaRows = <T extends Identified>(
    children: (project: MigrationDrama) => readonly T[],
    values: (row: T) => Values,
  ) =>
    plan.dramaProjects.flatMap((project) =>
      children(project).map((row) =>
        expected(row, {
          owner_id: owner(project.ownerId),
          project_id: project.id,
          ...values(row),
        }),
      ),
    );
  const checkDrama = (
    kind: string,
    table: string,
    columns: string,
    rows: readonly NativeRow[],
    key?: string,
  ) => check(target.media, kind, 'mio_drama_' + table, 'owner_id,project_id,' + columns, rows, key);
  await checkDrama(
    'scriptWorkspace',
    'script_workspaces',
    'stage,text,revision',
    dramaRows(
      (row) => [row],
      (row) => ({
        stage: row.workspace.stage,
        text: row.workspace.text,
        revision: row.workspace.revision,
      }),
    ),
    'project_id',
  );
  await checkDrama(
    'structure',
    'structures',
    'revision,data,published_revision,published_data',
    dramaRows(
      (row) => (row.structure === null ? [] : [{ ...row, structure: row.structure }]),
      ({ structure }) => ({
        revision: structure.revision,
        data: structure.data,
        published_revision: structure.publishedRevision,
        published_data: structure.publishedData,
      }),
    ),
    'project_id',
  );
  await checkDrama(
    'scriptRevision',
    'script_revisions',
    'revision,text',
    dramaRows(
      ({ scriptRevisions }) => scriptRevisions,
      (row) => ({
        revision: row.revision,
        text: row.text,
      }),
    ),
  );
  await checkDrama(
    'scriptSource',
    'script_sources',
    'asset_id,episode_id,kind',
    dramaRows(
      ({ scriptSources }) => scriptSources,
      (row) => ({
        asset_id: row.assetId,
        episode_id: row.episodeId,
        kind: row.kind,
      }),
    ),
  );
  await checkDrama(
    'episode',
    'episodes',
    'episode_number,status,revision',
    dramaRows(
      ({ episodes }) => episodes,
      (row) => ({
        episode_number: row.episodeNumber,
        status: row.status,
        revision: row.revision,
      }),
    ),
  );
  await checkDrama(
    'subject',
    'subjects',
    'primary_candidate_id,material_id',
    dramaRows(
      ({ subjects }) => subjects,
      (row) => ({
        primary_candidate_id: row.primaryCandidateId,
        material_id: row.materialId,
      }),
    ),
  );
  await checkDrama(
    'subjectCandidate',
    'subject_candidates',
    'asset_id,subject_id',
    dramaRows(
      ({ subjects }) =>
        subjects.flatMap((subject) =>
          subject.candidates.map((row) => ({ ...row, subjectId: subject.id })),
        ),
      (row) => ({ asset_id: row.assetId, subject_id: row.subjectId }),
    ),
  );
  await checkDrama(
    'subjectReference',
    'subject_references',
    'asset_id,subject_id,position,is_primary',
    dramaRows(
      ({ subjects }) =>
        subjects.flatMap((subject) =>
          subject.references.map((row) => ({
            ...row,
            ...position(subject.id, row.assetId, subject.sourceId),
            subjectId: subject.id,
          })),
        ),
      (row) => ({
        asset_id: row.assetId,
        subject_id: row.subjectId,
        position: row.position,
        is_primary: row.isPrimary,
      }),
    ),
    "subject_id::text||'/'||asset_id::text",
  );
  await checkDrama(
    'episodeSubject',
    'episode_subjects',
    'episode_id,subject_id',
    dramaRows(
      ({ subjects }) =>
        subjects.flatMap((subject) =>
          subject.episodeIds.map((episodeId) => ({
            ...position(episodeId, subject.id, subject.sourceId),
            episodeId,
            subjectId: subject.id,
          })),
        ),
      (row) => ({ episode_id: row.episodeId, subject_id: row.subjectId }),
    ),
    "episode_id::text||'/'||subject_id::text",
  );
  await checkDrama(
    'storyboardVersion',
    'storyboard_sets',
    'episode_id,version,is_current',
    dramaRows(
      ({ storyboardSets }) => storyboardSets,
      (row) => ({
        episode_id: row.episodeId,
        version: row.version,
        is_current: row.isCurrent,
      }),
    ),
  );
  await checkDrama(
    'shot',
    'shots',
    'set_id,final_image_candidate_id,final_video_candidate_id,creation_form',
    dramaRows(
      ({ shots }) => shots,
      (row) => ({
        set_id: row.setId,
        final_image_candidate_id: row.finalImageCandidateId,
        final_video_candidate_id: row.finalVideoCandidateId,
        creation_form: row.creationForm,
      }),
    ),
  );
  await checkDrama(
    'shotSubject',
    'shot_subjects',
    'shot_id,subject_id,position',
    dramaRows(
      ({ shots }) =>
        shots.flatMap((shot) =>
          shot.subjectIds.map((subjectId, index) => ({
            ...position(shot.id, subjectId, shot.sourceId),
            subjectId,
            shotId: shot.id,
            index,
          })),
        ),
      (row) => ({ shot_id: row.shotId, subject_id: row.subjectId, position: row.index }),
    ),
    "shot_id::text||'/'||subject_id::text",
  );
  await checkDrama(
    'shotCandidate',
    'shot_candidates',
    'shot_id,asset_id',
    dramaRows(
      ({ shots }) => shots.flatMap(({ candidates }) => candidates),
      (row) => ({ shot_id: row.shotId, asset_id: row.assetId }),
    ),
  );
  await checkDrama(
    'audioClip',
    'shot_audio_clips',
    'shot_id,asset_id',
    dramaRows(
      ({ shots }) => shots.flatMap(({ audioClips }) => audioClips),
      (row) => ({ shot_id: row.shotId, asset_id: row.assetId }),
    ),
  );
  await checkDrama(
    'composition',
    'compositions',
    'episode_id,draft',
    dramaRows(
      ({ compositions }) => compositions,
      (row) => ({
        episode_id: row.episodeId,
        draft: row.draft,
      }),
    ),
  );
  await checkDrama(
    'render',
    'composition_renders',
    `composition_id,episode_id,version,asset_id,state,error_code,base_revision,snapshot,
     to_char(completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS completed_at`,
    dramaRows(
      ({ renders }) => renders,
      (row) => ({
        composition_id: row.compositionId,
        episode_id: row.episodeId,
        version: row.version,
        completed_at: row.completedAt,
        asset_id: row.assetId,
        state: row.state,
        error_code: row.errorCode,
        base_revision: row.baseRevision,
        snapshot: row.snapshot,
      }),
    ),
  );

  await check(
    target.media,
    'materialGroup',
    'mio_material_groups',
    'owner_id,provider_config_id,group_type,auth_status,state',
    own(plan.materialGroups, (row) => ({
      provider_config_id: row.providerConfigId,
      group_type: row.groupType,
      auth_status: row.authStatus,
      state: 'ready',
    })),
  );
  await check(
    target.media,
    'materialGroupBinding',
    'mio_material_group_bindings',
    'owner_id,supplier_id,upstream_group_id,state',
    plan.materialGroups.map((row) =>
      expected(row, {
        owner_id: owner(row.ownerId),
        supplier_id: 'onelink-volc-ark',
        upstream_group_id: row.upstreamGroupId,
        state: 'ready',
      }),
    ),
    'group_id',
  );
  await check(
    target.media,
    'material',
    'mio_materials',
    'owner_id,source_asset_id,group_id,asset_type,state',
    own(plan.materials, (row) => ({
      source_asset_id: row.sourceAssetId,
      group_id: row.groupId,
      asset_type: 'image',
      state: row.state,
    })),
  );
  await check(
    target.media,
    'materialAssetBinding',
    'mio_material_asset_bindings',
    'owner_id,supplier_id,upstream_asset_id,upstream_status,state',
    plan.materials.map((row) =>
      expected(row, {
        owner_id: owner(row.ownerId),
        supplier_id: 'onelink-volc-ark',
        upstream_asset_id: row.upstreamAssetId,
        upstream_status: row.upstreamStatus,
        state: row.state,
      }),
    ),
    'material_id',
  );
  await check(
    target.media,
    'canvasProject',
    'mio_canvas_projects',
    'owner_id,name',
    own(plan.canvasProjects, (row) => ({ name: row.name })),
  );
  await check(
    target.media,
    'canvas',
    'mio_canvases',
    'owner_id,project_id,revision,document',
    own(plan.canvases, (row) => ({
      project_id: row.projectId,
      revision: row.revision,
      document: row.document,
    })),
  );

  const canvasRows = <T extends Identified>(
    children: (canvas: MigrationCanvas) => readonly T[],
    values: (row: T) => Values,
  ) =>
    plan.canvases.flatMap((canvas) =>
      children(canvas).map((row) =>
        expected(row, {
          owner_id: owner(canvas.ownerId),
          canvas_id: canvas.id,
          ...values(row),
        }),
      ),
    );
  const checkCanvas = (
    kind: string,
    table: string,
    columns: string,
    rows: readonly NativeRow[],
    key?: string,
  ) => check(target.media, kind, 'mio_canvas_' + table, 'owner_id,canvas_id,' + columns, rows, key);
  await checkCanvas(
    'canvasNode',
    'nodes',
    'node_type,current_result_id,output_version,removed',
    canvasRows(
      (canvas) =>
        canvas.nodes.map((row) => ({
          ...row,
          ...position(canvas.id, row.nodeId, canvas.sourceId),
        })),
      (row) => ({
        node_type: row.nodeType,
        current_result_id: row.currentResultId,
        output_version: row.outputVersion,
        removed: false,
      }),
    ),
    "canvas_id::text||'/'||node_id",
  );
  await checkCanvas(
    'canvasInput',
    'inputs',
    'node_id,position_order,asset_id,material_id,granted_asset_id',
    canvasRows(
      (canvas) =>
        canvas.inputs.map((row) => ({
          ...row,
          ...position(canvas.id, row.positionId, canvas.sourceId),
        })),
      (row) => ({
        node_id: row.nodeId,
        position_order: row.positionOrder,
        asset_id: row.assetId,
        material_id: row.materialId,
        granted_asset_id: null,
      }),
    ),
    "canvas_id::text||'/'||position_id",
  );
  await checkCanvas(
    'canvasBatch',
    'result_batches',
    'node_id,used_inputs',
    canvasRows(
      ({ batches }) => batches,
      (row) => ({ node_id: row.nodeId, used_inputs: row.usedInputs }),
    ),
  );
  await checkCanvas(
    'canvasResult',
    'results',
    'node_id,batch_id,output_index,asset_id,material_id,text_body,transcript,granted_asset_id',
    canvasRows(
      ({ batches }) =>
        batches.flatMap((batch) =>
          batch.outputs.map((row) => ({
            ...row,
            nodeId: batch.nodeId,
            batchId: batch.id,
          })),
        ),
      (row) => ({
        node_id: row.nodeId,
        batch_id: row.batchId,
        output_index: row.outputIndex,
        asset_id: row.assetId,
        material_id: row.materialId,
        text_body: row.text,
        transcript: row.transcript,
        granted_asset_id: null,
      }),
    ),
  );
  return { counts };
}
