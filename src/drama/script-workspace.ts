import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { EpisodeRow, WorkspaceRow } from './contracts.ts';
import type { DramaDatabase } from './database.ts';
import { checkRevision, workspaceColumns } from './database.ts';
import type {
  ScriptDialogueSettings,
  ScriptRevision,
  ScriptWorkspaceRow,
  ScriptStructure,
  ScriptBlueprint,
  StructureRow,
  TaskAction,
} from './script-contracts.ts';

export type DialogueEpisode = Pick<EpisodeRow, 'itemId' | 'episodeNumber' | 'title' | 'summary'> & {
  readonly text: string | null;
};

export const structureColumns = `revision,data,published_revision AS "publishedRevision",published_data AS "publishedData"`;
const revisionColumns = `id,revision,source,text,stage,structure,dialogue_settings AS "dialogueSettings",restored_from AS "restoredFrom",created_at AS "createdAt"`;

/** One project lock serializes all workspace transitions, not additional input validation. */
export class ScriptWorkspace {
  readonly db: DramaDatabase;
  constructor(db: DramaDatabase) {
    this.db = db;
  }

  async lock(client: PoolClient, ownerId: string, projectId: string, baseRevision: number) {
    const project = await this.db.project(client, ownerId, projectId, true);
    const workspace = await this.db.workspace(client, projectId);
    checkRevision(workspace.revision, baseRevision);
    return { ...workspace, project };
  }

  async admission(
    client: PoolClient,
    ownerId: string,
    projectId: string,
    baseRevision: number,
    writing = false,
    action?: TaskAction,
  ) {
    const project = await this.db.project(client, ownerId, projectId, writing ? true : 'active');
    const workspace = await this.db.workspaceState(client, projectId);
    checkRevision(workspace.revision, baseRevision);
    editable(workspace, action);
    return { ...workspace, projectRevision: project.revision };
  }

  async structure(
    client: Pick<PoolClient, 'query'>,
    projectId: string,
  ): Promise<StructureRow | null> {
    const { rows } = await client.query<StructureRow>(
      `SELECT ${structureColumns} FROM mio_drama_structures WHERE project_id=$1`,
      [projectId],
    );
    return rows[0] ?? null;
  }

  async taskSource(client: PoolClient, projectId: string) {
    return (
      await client.query<ScriptWorkspaceRow & { current: ScriptStructure | null }>(
        `SELECT ${workspaceColumns},
        (SELECT data FROM mio_drama_structures s WHERE s.project_id=w.project_id) AS current
       FROM mio_drama_script_workspaces w WHERE project_id=$1`,
        [projectId],
      )
    ).rows[0]!;
  }

  /** Project the effective bodies once. An over-budget snapshot transfers only its requested episode. */
  async dialogueSource(
    client: PoolClient,
    ownerId: string,
    projectId: string,
    bodyBudget: number | null,
    target: number | 'last' | undefined,
    includeStructure = false,
  ) {
    const { rows } = await client.query<{
      readonly blueprint: ScriptBlueprint | null;
      readonly current: ScriptStructure | null;
      readonly episodes: DialogueEpisode[];
    }>(
      `WITH story AS (
         SELECT data, published_data->'items' AS published FROM mio_drama_structures
         WHERE owner_id=$1 AND project_id=$2 AND data IS NOT NULL AND data<>'null'::jsonb
       ), formal AS (
         SELECT item_id,episode_number,title,summary,text FROM mio_drama_episodes
         WHERE owner_id=$1 AND project_id=$2
       ), working AS (
         SELECT d.* FROM story s, jsonb_array_elements(s.data->'items') WITH ORDINALITY d(item,position)
       ), published AS (
         SELECT p.* FROM story s, jsonb_array_elements(s.published) WITH ORDINALITY p(item,position)
       ), numbering AS (
         SELECT count(*) AS count, bool_and(p.item->'itemId' IS NOT DISTINCT FROM d.item->'itemId') AS retained
         FROM published p LEFT JOIN working d USING (position)
       ), episodes AS (
         SELECT d.position, d.item->>'itemId' AS id, d.item->>'title' AS title, d.item->>'summary' AS summary,
           CASE WHEN n.retained THEN COALESCE(f.episode_number,
             (SELECT COALESCE(max(episode_number),0) FROM formal)+d.position-n.count)
             ELSE d.position END AS number,
           CASE WHEN f.item_id IS NOT NULL AND p.item->>'text'=d.item->>'text'
             THEN f.text ELSE d.item->>'text' END AS body
         FROM numbering n, working d
         LEFT JOIN published p ON p.item->>'itemId'=d.item->>'itemId'
         LEFT JOIN formal f ON f.item_id::text=d.item->>'itemId'
         UNION ALL
         SELECT episode_number,item_id::text,title,summary,episode_number,text FROM formal
         WHERE NOT EXISTS (SELECT 1 FROM story)
       )
       SELECT (SELECT data-'items' FROM story) AS blueprint,
         CASE WHEN $6 THEN (SELECT data FROM story) END AS current,
         ARRAY(SELECT jsonb_build_object('itemId',id,'episodeNumber',number,'title',title,'summary',summary,
           'text',CASE WHEN $3::integer IS NULL OR sum(octet_length(body)) OVER ()<=$3
             OR number=$4 OR ($5 AND number=max(number) OVER ())
             OR ($6 AND EXISTS (SELECT 1 FROM story)) THEN body END)
           FROM episodes ORDER BY position) AS episodes`,
      [
        ownerId,
        projectId,
        bodyBudget,
        typeof target === 'number' ? target : null,
        target === 'last',
        includeStructure,
      ],
    );
    return rows[0]!;
  }

  async effectiveStructure(
    client: PoolClient,
    ownerId: string,
    projectId: string,
    current: ScriptStructure,
  ) {
    const { episodes } = await this.dialogueSource(client, ownerId, projectId, null, undefined);
    return {
      ...current,
      items: current.items.map((item, index) => {
        const text = episodes[index]!.text!;
        return text === item.text ? item : { ...item, text };
      }),
    };
  }

  async requireStructure(
    client: Pick<PoolClient, 'query'>,
    projectId: string,
  ): Promise<StructureRow & { readonly data: ScriptStructure }> {
    const structure = await this.structure(client, projectId);
    if (structure === null || structure.data === null)
      throw new DramaError(HTTP_STATUS.CONFLICT, 'STRUCTURE_REQUIRED');
    return { ...structure, data: structure.data };
  }

  async revision(
    client: Pick<PoolClient, 'query'>,
    ownerId: string,
    projectId: string,
    revisionId: string,
  ): Promise<ScriptRevision & Pick<ScriptWorkspaceRow, 'dialogueSettings'>> {
    const row = (
      await client.query<ScriptRevision & Pick<ScriptWorkspaceRow, 'dialogueSettings'>>(
        `SELECT ${revisionColumns} FROM mio_drama_script_revisions WHERE owner_id=$1 AND project_id=$2 AND id=$3`,
        [ownerId, projectId, revisionId],
      )
    ).rows[0];
    if (!row) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'SCRIPT_REVISION_NOT_FOUND');
    return row;
  }

  /** Always appends, including restore. Published episodes are changed only by publish. */
  async save(
    client: PoolClient,
    ownerId: string,
    projectId: string,
    change: {
      readonly text: string;
      readonly stage: WorkspaceRow['stage'];
      readonly source: ScriptRevision['source'];
      readonly structure: ScriptStructure | null;
      readonly dialogueSettings?: ScriptDialogueSettings;
      readonly restoredFrom?: string;
      readonly publish?: boolean;
    },
  ): Promise<ScriptWorkspaceRow> {
    const workspace = (
      await client.query<ScriptWorkspaceRow>(
        `UPDATE mio_drama_script_workspaces SET text=$3,stage=$4,revision=revision+1,
          dialogue_settings=COALESCE($5,dialogue_settings)
          WHERE owner_id=$1 AND project_id=$2 RETURNING ${workspaceColumns}`,
        [ownerId, projectId, change.text, change.stage, change.dialogueSettings ?? null],
      )
    ).rows[0]!;
    if (change.structure !== null) {
      await client.query(
        `INSERT INTO mio_drama_structures(project_id,owner_id,revision,data,published_revision,published_data)
        VALUES($1,$2,$3::integer,$4::jsonb,CASE WHEN $5::boolean THEN $3::integer END,CASE WHEN $5::boolean THEN $4::jsonb END)
        ON CONFLICT(project_id) DO UPDATE SET revision=$3,data=$4,
          published_revision=CASE WHEN $5 THEN $3 ELSE mio_drama_structures.published_revision END,
          published_data=CASE WHEN $5 THEN $4::jsonb ELSE mio_drama_structures.published_data END`,
        [
          projectId,
          ownerId,
          workspace.revision,
          JSON.stringify(change.structure),
          change.publish === true,
        ],
      );
    } else {
      await client.query(
        'UPDATE mio_drama_structures SET revision=$2,data=NULL WHERE project_id=$1',
        [projectId, workspace.revision],
      );
    }
    await client.query(
      `INSERT INTO mio_drama_script_revisions(owner_id,project_id,revision,source,text,stage,structure,restored_from,dialogue_settings)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        ownerId,
        projectId,
        workspace.revision,
        change.source,
        change.text,
        change.stage,
        JSON.stringify(change.structure),
        change.restoredFrom ?? null,
        workspace.dialogueSettings,
      ],
    );
    return workspace;
  }

  async revisions(ownerId: string, projectId: string) {
    await this.db.project(this.db.pool, ownerId, projectId);
    return {
      items: (
        await this.db.pool.query<Omit<ScriptRevision, 'text' | 'structure'>>(
          `SELECT id,revision,source,stage,restored_from AS "restoredFrom",created_at AS "createdAt" FROM mio_drama_script_revisions WHERE project_id=$1 ORDER BY revision DESC`,
          [projectId],
        )
      ).rows,
    };
  }
}

export function editable(workspace: Pick<WorkspaceRow, 'stage'>, action?: TaskAction): void {
  if (workspace.stage === 'published' && action !== 'script_blueprint_refresh')
    throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_PUBLISHED');
}
