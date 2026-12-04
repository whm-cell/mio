import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { WorkspaceRow } from './contracts.ts';
import type { DramaDatabase } from './database.ts';
import { checkRevision, workspaceColumns } from './database.ts';
import type {
  ScriptDialogueSettings,
  ScriptRevision,
  ScriptWorkspaceRow,
  ScriptStructure,
  StructureItem,
  StructureRow,
} from './script-contracts.ts';

type SummaryItem = Pick<StructureItem, 'itemId' | 'title' | 'summary'> & {
  readonly text: string | null;
};
type StructureSummary = Omit<ScriptStructure, 'items'> & { readonly items: readonly SummaryItem[] };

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
  ) {
    const project = await this.db.project(client, ownerId, projectId, writing ? true : 'active');
    const workspace = await this.db.workspaceState(client, projectId);
    checkRevision(workspace.revision, baseRevision);
    editable(workspace);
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

  /** Use the formal edit where the working item still carries its last published body. */
  async dialogueStructure(
    client: PoolClient,
    ownerId: string,
    projectId: string,
    bodyBudget: number | null,
    targetItemId?: string,
  ) {
    const { rows } = await client.query<{
      readonly data: StructureSummary | null;
      readonly publishedItemIds: readonly string[] | null;
    }>(
      `SELECT CASE WHEN data IS NULL OR data='null'::jsonb THEN NULL ELSE
        (data - 'items') || jsonb_build_object('items',ARRAY(
          SELECT jsonb_build_object('itemId',item->'itemId','title',item->'title','summary',item->'summary',
            'text', CASE WHEN $3::integer IS NULL OR sum(octet_length(body)) OVER ()<=$3
              OR item->>'itemId'=$4 THEN body END)
          FROM (
            SELECT draft.item,draft.position,
              CASE WHEN formal.id IS NOT NULL AND prior.item->>'text'=draft.item->>'text'
                THEN formal.text ELSE draft.item->>'text' END AS body
            FROM jsonb_array_elements(data->'items') WITH ORDINALITY draft(item,position)
            LEFT JOIN jsonb_array_elements(published_data->'items') prior(item)
              ON prior.item->>'itemId'=draft.item->>'itemId'
            LEFT JOIN mio_drama_episodes formal ON formal.owner_id=s.owner_id
              AND formal.project_id=s.project_id AND formal.item_id::text=draft.item->>'itemId'
          ) resolved ORDER BY position
        )) END AS data,
        CASE WHEN jsonb_typeof(published_data->'items')='array' THEN ARRAY(
          SELECT item->>'itemId' FROM jsonb_array_elements(published_data->'items')
            WITH ORDINALITY i(item,position) ORDER BY position
        ) END AS "publishedItemIds"
       FROM mio_drama_structures s WHERE owner_id=$1 AND project_id=$2`,
      [ownerId, projectId, bodyBudget, targetItemId ?? null],
    );
    return rows[0] ?? null;
  }

  async effectiveStructure(
    client: PoolClient,
    ownerId: string,
    projectId: string,
    current: ScriptStructure,
  ) {
    const source = (await this.dialogueStructure(client, ownerId, projectId, null))?.data;
    return source
      ? {
          ...current,
          items: current.items.map((item, index) => {
            const text = source.items[index]?.text;
            return text == null || text === item.text ? item : { ...item, text };
          }),
        }
      : current;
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

export function editable(workspace: Pick<WorkspaceRow, 'stage'>): void {
  if (workspace.stage === 'published')
    throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_PUBLISHED');
}
