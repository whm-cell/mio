import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type {
  CopyInput,
  CopySnapshot,
  EpisodeRow,
  OperationRow,
  ProjectRow,
  WorkspaceRow,
} from './contracts.ts';
import type { DramaDatabase } from './database.ts';
import { checkRevision, episodeColumns, workspaceColumns } from './database.ts';
import { insertProject } from './projects.ts';
import { structureColumns } from './script-workspace.ts';
import type { StructureRow } from './script-contracts.ts';
import { snapshotSubjects, restoreSubjects } from './subject-copy.ts';
import type { SubjectCopySnapshot } from './subject-copy.ts';
import { copiedScriptSourcesQuery, copyScriptSources } from './script-sources.ts';
import type { CopiedScriptSource } from './script-sources.ts';
import { copyStoryboards, snapshotStoryboards } from './storyboard-copy.ts';
import type { StoryboardCopySnapshot } from './storyboard-copy.ts';
import { insertCompositions } from './composition-store.ts';
import { compositionAssetIds } from './composition-model.ts';
import type { CompositionRow } from './composition-contracts.ts';
import {
  businessAssetReferences,
  businessHolderType,
  addAssetHolders,
  savedPositionSQL,
} from '../asset-library/references.ts';

interface ImportCopySnapshot {
  readonly sources: readonly CopiedScriptSource[];
  readonly storyboard: StoryboardCopySnapshot;
}

async function importCopy(
  client: PoolClient,
  project: ProjectRow,
  episodeIds: ReadonlyMap<string, string>,
  references: CopySnapshot['references'],
  subjectIds: ReadonlyMap<string, string>,
  selection: 'adopted' | 'all',
) {
  const projectId = project.id;
  const originalSources = (
    await client.query<CopiedScriptSource>(
      `${copiedScriptSourcesQuery} WHERE s.project_id=$1 ORDER BY s.import_order`,
      [projectId],
    )
  ).rows;
  const sourceIds = new Map(originalSources.map(({ id }) => [id, createId()]));
  const sources = originalSources.map((source) => ({
    ...source,
    id: sourceIds.get(source.id)!,
    episodeId: source.episodeId == null ? null : episodeIds.get(source.episodeId)!,
  }));
  const {
    storyboard,
    episodesWithStoryboards,
    references: adopted,
  } = await snapshotStoryboards(client, project, episodeIds, sourceIds, subjectIds, selection);
  const copiedReferences = references.flatMap((reference) => {
    const parts = reference.positionId.split('/');
    const [scope, id, kind, position] = parts;
    if (scope === 'subject' || (scope === 'source' && id && sourceIds.has(id))) return [];
    if (scope !== 'episode' || !id) return [reference];
    if (kind === 'source' && position !== undefined && sourceIds.has(position)) return [];
    if (kind === 'composition' || kind === 'render' || kind === 'export') return [];
    if (
      episodesWithStoryboards.has(id) &&
      ['shot-candidate', 'creation-form', 'shot-audio'].includes(kind ?? '')
    )
      return [];
    parts[1] = episodeIds.get(id)!;
    return [{ ...reference, positionId: parts.join('/') }];
  });
  copiedReferences.push(...adopted);
  for (const source of sources)
    copiedReferences.push({
      positionId:
        (source.episodeId === null ? '' : 'episode/' + source.episodeId + '/') +
        'source/' +
        source.id,
      assetId: source.assetId,
    });
  return { imports: { sources, storyboard } satisfies ImportCopySnapshot, copiedReferences };
}

type CopiedComposition = Pick<CompositionRow, 'id' | 'episodeId' | 'draft'>;

async function snapshotCompositions(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  episodeIds: ReadonlyMap<string, string>,
): Promise<CopiedComposition[]> {
  const { rows } = await client.query<Pick<CompositionRow, 'episodeId' | 'draft'>>(
    `SELECT episode_id AS "episodeId",draft FROM mio_drama_compositions
     WHERE owner_id=$1 AND project_id=$2 ORDER BY created_at,id`,
    [ownerId, projectId],
  );
  return rows.map(({ episodeId, draft }) => ({
    id: createId(),
    episodeId: episodeIds.get(episodeId)!,
    draft,
  }));
}

export type DramaCopySnapshot = CopySnapshot & {
  readonly compositions: readonly CopiedComposition[];
  readonly structure: StructureRow | null;
  readonly subjects: SubjectCopySnapshot;
  readonly imports: ImportCopySnapshot;
};
type StoredDramaCopy = CopySnapshot & Partial<DramaCopySnapshot>;

/** A caller holds the source owner/project lock. No operations or media are written here. */
export async function snapshotDramaCopy(
  client: PoolClient,
  project: ProjectRow,
  selection: 'adopted' | 'all',
) {
  const { id: projectId, ownerId } = project;
  const { workspace, structure } = (
    await client.query<{ workspace: WorkspaceRow; structure: StructureRow | null }>(
      `SELECT row_to_json(w) AS workspace,row_to_json(s) AS structure
FROM (SELECT ${workspaceColumns} FROM mio_drama_script_workspaces WHERE project_id=$1) w
LEFT JOIN (SELECT ${structureColumns} FROM mio_drama_structures WHERE project_id=$1) s ON true`,
      [projectId],
    )
  ).rows[0]!;
  const episodes = (
    await client.query<EpisodeRow>(
      `SELECT ${episodeColumns} FROM mio_drama_episodes WHERE project_id=$1 ORDER BY episode_number,id`,
      [projectId],
    )
  ).rows;
  const targetId = createId();
  const episodeIds = new Map(episodes.map((episode) => [episode.id, createId()]));
  // An independent copy takes its positions exclusively from the saved records below.
  const references =
    selection === 'adopted'
      ? await businessAssetReferences(client, ownerId, { type: 'drama_project', id: projectId })
      : project.coverAssetId === null
        ? []
        : [{ positionId: 'cover', assetId: project.coverAssetId }];
  const { snapshot: subjects, ids: subjectIds } = await snapshotSubjects(
    client,
    projectId,
    targetId,
    episodeIds,
    selection,
  );
  const { imports, copiedReferences } = await importCopy(
    client,
    project,
    episodeIds,
    references,
    subjectIds,
    selection,
  );
  for (const candidate of subjects.candidates) {
    const positionId = `subject/${candidate.subjectId}`;
    copiedReferences.push({ positionId, assetId: candidate.assetId });
    for (const { assetId } of candidate.generation?.references ?? [])
      copiedReferences.push({ positionId, assetId });
  }
  for (const reference of subjects.references)
    copiedReferences.push({
      positionId: `subject/${reference.subjectId}`,
      assetId: reference.assetId,
    });
  const compositions = await snapshotCompositions(client, ownerId, projectId, episodeIds);
  for (const draft of compositions)
    for (const assetId of compositionAssetIds(draft.draft))
      copiedReferences.push({
        positionId: `episode/${draft.episodeId}/composition/${draft.id}`,
        assetId,
      });
  const holds = new Map<string, Set<string>>();
  for (const { positionId, assetId } of copiedReferences) {
    const assetIds = holds.get(positionId) ?? new Set<string>();
    assetIds.add(assetId);
    holds.set(positionId, assetIds);
  }
  const snapshot: DramaCopySnapshot = {
    structure,
    subjects,
    imports,
    compositions,
    project: { ...project, id: targetId },
    workspace,
    episodes: episodes.map((episode) => ({
      ...episode,
      id: episodeIds.get(episode.id)!,
      projectId: targetId,
    })),
    references: [...holds].flatMap(([positionId, ids]) =>
      Array.from(ids, (assetId) => ({ positionId, assetId })),
    ),
  };

  const type = businessHolderType({ type: 'drama_project', id: targetId });
  return {
    snapshot,
    episodeIds,
    holders: Array.from(holds, ([id, assets]) => ({ type, id, assetIds: [...assets] })),
  };
}

export function dramaVoiceRefs({ project, subjects, imports }: DramaCopySnapshot) {
  const voices = new Set<string>();
  if (project.narratorVoiceRef) voices.add(project.narratorVoiceRef);
  for (const subject of subjects.subjects) if (subject.voiceRef) voices.add(subject.voiceRef);
  for (const shot of imports.storyboard.shots)
    for (const line of shot.dialogues) if (line.voiceRef) voices.add(line.voiceRef);
  return voices;
}

/** Older local operations omit later workspaces and media. New snapshots always carry them. */
export async function restoreDramaCopy(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  snapshot: StoredDramaCopy,
) {
  await insertProject(client, ownerId, snapshot.project, projectId);
  await client.query(
    `INSERT INTO mio_drama_script_workspaces(project_id,owner_id,stage,text)
  VALUES($1,$2,$3,$4)`,
    [
      projectId,
      ownerId,
      snapshot.workspace.stage === 'dialogue' ? 'draft' : snapshot.workspace.stage,
      snapshot.workspace.text,
    ],
  );
  // Already-admitted B1 copies have no structure snapshot. New copies retain both versions,
  // never the source conversation, task queue or revision history.
  if (snapshot.structure !== undefined && snapshot.structure !== null)
    await client.query(
      `INSERT INTO mio_drama_structures(project_id,owner_id,revision,data,published_revision,published_data)
    VALUES($1,$2,1,$3,CASE WHEN $4::jsonb IS NULL THEN NULL ELSE 1 END,$4::jsonb)`,
      [
        projectId,
        ownerId,
        snapshot.structure.data === null ? null : JSON.stringify(snapshot.structure.data),
        snapshot.structure.publishedData === null
          ? null
          : JSON.stringify(snapshot.structure.publishedData),
      ],
    );
  if (snapshot.episodes.length > 0)
    await client.query(
      `INSERT INTO mio_drama_episodes(id,owner_id,project_id,episode_number,title,summary,text,item_id,status)
  SELECT e.id,$1,$2,e."episodeNumber",e.title,e.summary,e.text,e."itemId",
    CASE WHEN e.status='editing' AND NOT(e.id=ANY($4::uuid[])) THEN 'storyboarded' ELSE e.status END
  FROM jsonb_to_recordset($3::jsonb) AS e(id uuid,"episodeNumber" integer,title text,summary text,text text,"itemId" uuid,status text)`,
      [
        ownerId,
        projectId,
        JSON.stringify(snapshot.episodes),
        snapshot.compositions?.map(({ episodeId }) => episodeId) ?? [],
      ],
    );
  if (snapshot.subjects !== undefined)
    await restoreSubjects(client, ownerId, projectId, snapshot.subjects);
  if (snapshot.imports !== undefined) {
    await copyScriptSources(client, ownerId, projectId, snapshot.imports.sources);
    await copyStoryboards(client, ownerId, projectId, snapshot.imports.storyboard);
  }
  if (snapshot.compositions !== undefined)
    await insertCompositions(client, ownerId, projectId, snapshot.compositions);
}

const operationColumns = `id,project_id AS "projectId",state,error_code AS "errorCode"`;

/** Durable, local-only copy. No generation job, physical object copy or history registration. */
export class CopyStore {
  private readonly db: DramaDatabase;
  constructor(db: DramaDatabase) {
    this.db = db;
  }

  create(ownerId: string, projectId: string, input: CopyInput) {
    return this.db.write(ownerId, (client) =>
      this.db.replay(client, ownerId, `copy:${projectId}`, input.requestId, input, async () => {
        const project = await this.db.project(client, ownerId, projectId, true);
        checkRevision(project.revision, input.baseRevision);
        const { snapshot, holders } = await snapshotDramaCopy(
          client,
          { ...project, name: input.name ?? project.name },
          'adopted',
        );
        const targetId = snapshot.project.id;
        if (!(await this.db.portraitBindingsCurrent(client, ownerId, snapshot.subjects.subjects)))
          throw new DramaError(HTTP_STATUS.CONFLICT, 'MATERIAL_NOT_ACTIVE');
        for (const id of dramaVoiceRefs(snapshot)) await this.db.checkVoice(ownerId, id);
        // Reserve the frozen media now: editing the source before the worker runs cannot orphan it.
        await addAssetHolders(client, ownerId, holders, undefined, { ownerLocked: true });
        return (
          await client.query<OperationRow>(
            `INSERT INTO mio_drama_operations(owner_id,source_project_id,project_id,snapshot)
        VALUES($1,$2,$3,$4) RETURNING ${operationColumns}`,
            [ownerId, projectId, targetId, JSON.stringify(snapshot)],
          )
        ).rows[0]!;
      }),
    );
  }

  async get(ownerId: string, id: string): Promise<OperationRow> {
    const row = (
      await this.db.pool.query<OperationRow>(
        `SELECT ${operationColumns} FROM mio_drama_operations WHERE owner_id=$1 AND id=$2`,
        [ownerId, id],
      )
    ).rows[0];
    if (!row) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'OPERATION_NOT_FOUND');
    return row;
  }

  async round(): Promise<void> {
    const pending = await this.db.pool.query<{ id: string; ownerId: string }>(
      `SELECT o.id,o.owner_id AS "ownerId" FROM mio_drama_operations o
       WHERE o.state='pending' AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=o.owner_id)
       ORDER BY o.created_at,o.id LIMIT 20`,
    );
    for (const item of pending.rows) await this.finish(item.ownerId, item.id);
  }

  private finish(ownerId: string, id: string) {
    return this.db.write(ownerId, async (client) => {
      const row = (
        await client.query<
          OperationRow & {
            snapshot: StoredDramaCopy;
            sourceId: string;
          }
        >(
          `SELECT ${operationColumns},snapshot,source_project_id AS "sourceId"
        FROM mio_drama_operations WHERE owner_id=$1 AND id=$2 AND state='pending' FOR UPDATE`,
          [ownerId, id],
        )
      ).rows[0];
      if (!row) return;
      const source = await this.db.project(client, ownerId, row.sourceId);
      const snapshot = row.snapshot;
      let failure: string | undefined;
      if (source.status === 'archived') failure = 'PROJECT_ARCHIVED';
      else if (
        snapshot.subjects &&
        !(await this.db.portraitBindingsCurrent(client, ownerId, snapshot.subjects.subjects))
      )
        failure = 'MATERIAL_NOT_ACTIVE';
      const target = businessHolderType({ type: 'drama_project', id: row.projectId });
      const reserved = `jsonb_to_recordset($3::jsonb) r("positionId" text,"assetId" uuid)`;
      const match = `h.owner_id=$1 AND h.holder_type=$2 AND h.holder_id=r."positionId" AND h.asset_id=r."assetId"`;
      const values = [ownerId, target, JSON.stringify(snapshot.references)];
      if (failure) {
        await client.query(
          `DELETE FROM mio_asset_holders h USING ${reserved} WHERE ${match}`,
          values,
        );
        await client.query(
          "UPDATE mio_drama_operations SET state='failed',error_code=$2,snapshot='{}' WHERE id=$1",
          [id, failure],
        );
        return;
      }
      await restoreDramaCopy(client, ownerId, row.projectId, snapshot);
      // The target reuses its reservations. Adopt only the exact frozen positions still held.
      if (snapshot.references.length)
        await client.query(
          `DELETE FROM mio_asset_holders l USING mio_asset_holders h, ${reserved}
          WHERE ${match} AND ${savedPositionSQL}
            AND l.owner_id=$1 AND l.asset_id=h.asset_id AND l.holder_type='upload_lease' AND l.holder_id='upload'`,
          values,
        );
      await client.query(
        "UPDATE mio_drama_operations SET state='succeeded',snapshot='{}' WHERE id=$1",
        [id],
      );
    });
  }
}
