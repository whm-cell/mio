import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { WorkspaceRow } from './contracts.ts';
import type { DramaDatabase } from './database.ts';
import { checkRevision, workspaceColumns } from './database.ts';
import { emptyEpisodeDetails } from './script-contracts.ts';
import type {
  ScriptRevision,
  ScriptStructure,
  StructureItem,
  StructureRow,
  StructureSubject,
} from './script-contracts.ts';

type LegacyStructure<Item> = {
  readonly schema: 'mio.drama.structure.v1';
  readonly scriptDesign: string;
  readonly worldbuilding: string;
  readonly subjects: readonly Omit<StructureSubject, 'displayRole'>[];
  readonly items: readonly Item[];
};
export type StoredStructure =
  ScriptStructure | LegacyStructure<Pick<StructureItem, 'itemId' | 'title' | 'summary' | 'text'>>;
export type StoredStructureRow = Omit<StructureRow, 'data' | 'publishedData'> & {
  readonly data: StoredStructure | null;
  readonly publishedData: StoredStructure | null;
};
type SummaryItem = Pick<StructureItem, 'itemId' | 'title' | 'summary'>;
type StructureSummary = Omit<ScriptStructure, 'items'> & { readonly items: readonly SummaryItem[] };
type StoredSummary = StructureSummary | LegacyStructure<SummaryItem>;

export function normalizeStoredStructure(raw: StoredStructure | null): ScriptStructure | null;
export function normalizeStoredStructure(raw: StoredSummary | null): StructureSummary | null;
export function normalizeStoredStructure(raw: StoredSummary | null): StructureSummary | null {
  if (raw === null || raw.schema === 'mio.drama.structure.v2') return raw;
  if (raw.schema !== 'mio.drama.structure.v1')
    throw new TypeError('Invalid stored script structure schema');
  return {
    schema: 'mio.drama.structure.v2',
    scriptDesign: {
      storySynopsis: raw.scriptDesign,
      storyBackground: '',
      worldSetting: raw.worldbuilding,
      coreConflict: '',
    },
    subjects: raw.subjects.map((subject) => ({ ...subject, displayRole: '' })),
    items: raw.items.map((item) => ({ ...item, ...emptyEpisodeDetails })),
  };
}

export function normalizeStructureRow(row: StoredStructureRow | null): StructureRow | null {
  return row === null
    ? null
    : {
        ...row,
        data: normalizeStoredStructure(row.data),
        publishedData: normalizeStoredStructure(row.publishedData),
      };
}

export const structureColumns = `revision,data,published_revision AS "publishedRevision",published_data AS "publishedData"`;
const revisionColumns = `id,revision,source,text,stage,structure,restored_from AS "restoredFrom",created_at AS "createdAt"`;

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
    const { rows } = await client.query<StoredStructureRow>(
      `SELECT ${structureColumns} FROM mio_drama_structures WHERE project_id=$1`,
      [projectId],
    );
    return normalizeStructureRow(rows[0] ?? null);
  }

  async taskSource(client: PoolClient, projectId: string) {
    const row = (
      await client.query<WorkspaceRow & { current: StoredStructure | null }>(
        `SELECT ${workspaceColumns},
        (SELECT data FROM mio_drama_structures s WHERE s.project_id=w.project_id) AS current
       FROM mio_drama_script_workspaces w WHERE project_id=$1`,
        [projectId],
      )
    ).rows[0]!;
    return { ...row, current: normalizeStoredStructure(row.current) };
  }

  /** Dialogue uses only outline fields and never transfers episode bodies from PostgreSQL. */
  async dialogueStructure(client: PoolClient, ownerId: string, projectId: string) {
    const { rows } = await client.query<{
      data: StoredSummary | null;
      publishedItemIds: readonly string[] | null;
    }>(
      `SELECT CASE WHEN data IS NULL OR data='null'::jsonb THEN NULL ELSE
        (data - 'items') || jsonb_build_object('items',ARRAY(
          SELECT jsonb_build_object('itemId',item->'itemId','title',item->'title','summary',item->'summary')
          FROM jsonb_array_elements(data->'items') WITH ORDINALITY i(item,position) ORDER BY position
        )) END AS data,
        CASE WHEN jsonb_typeof(published_data->'items')='array' THEN ARRAY(
          SELECT item->>'itemId' FROM jsonb_array_elements(published_data->'items')
            WITH ORDINALITY i(item,position) ORDER BY position
        ) END AS "publishedItemIds"
       FROM mio_drama_structures WHERE owner_id=$1 AND project_id=$2`,
      [ownerId, projectId],
    );
    const row = rows[0];
    return row === undefined ? null : { ...row, data: normalizeStoredStructure(row.data) };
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
  ): Promise<ScriptRevision> {
    const row = (
      await client.query<Omit<ScriptRevision, 'structure'> & { structure: StoredStructure | null }>(
        `SELECT ${revisionColumns} FROM mio_drama_script_revisions WHERE owner_id=$1 AND project_id=$2 AND id=$3`,
        [ownerId, projectId, revisionId],
      )
    ).rows[0];
    if (!row) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'SCRIPT_REVISION_NOT_FOUND');
    return { ...row, structure: normalizeStoredStructure(row.structure) };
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
      readonly restoredFrom?: string;
      readonly publish?: boolean;
    },
  ): Promise<WorkspaceRow> {
    const workspace = (
      await client.query<WorkspaceRow>(
        `UPDATE mio_drama_script_workspaces SET text=$3,stage=$4,revision=revision+1 WHERE owner_id=$1 AND project_id=$2 RETURNING ${workspaceColumns}`,
        [ownerId, projectId, change.text, change.stage],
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
      `INSERT INTO mio_drama_script_revisions(owner_id,project_id,revision,source,text,stage,structure,restored_from)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        ownerId,
        projectId,
        workspace.revision,
        change.source,
        change.text,
        change.stage,
        JSON.stringify(change.structure),
        change.restoredFrom ?? null,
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
