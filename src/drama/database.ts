import type { Pool, PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { lockAssetOwner } from '../asset-library/references.ts';
import { transaction } from '../generations/transaction.ts';
import { DramaError } from './contracts.ts';
import { unusableDramaTaskClients } from './media-task-lock.ts';
import type { ProjectRow, EpisodeRow, WorkspaceRow, VoiceCheck } from './contracts.ts';
import type { ScriptWorkspaceRow } from './script-contracts.ts';
import { resolveVisualStyleSpec } from './visual-style-catalog.ts';
import type { VisualStyleSpec } from './visual-style-catalog.ts';

export type { PoolClient } from 'pg';

export interface StyleSnapshot {
  readonly profile: string;
  readonly revision: number | null;
  readonly name: string;
  readonly spec?: VisualStyleSpec;
}

export const projectColumns = `id,owner_id AS "ownerId",name,description,cover_asset_id AS "coverAssetId",
  narrator_voice_ref AS "narratorVoiceRef",aspect_ratio AS "aspectRatio",creation_mode AS "creationMode",
  visual_style AS "visualStyle",language,notes,status,revision,created_at AS "createdAt",updated_at AS "updatedAt"`;
export const episodeColumns = `id,project_id AS "projectId",episode_number AS "episodeNumber",title,summary,
  text,item_id AS "itemId",status,revision`;
export const workspaceColumns = `stage,text,revision,conversation_id AS "conversationId",dialogue_settings AS "dialogueSettings"`;

/** Shared transaction boundary, not another input parser. Owner lock precedes project/asset locks. */
export class DramaDatabase {
  readonly pool: Pool;
  readonly checkVoice: VoiceCheck;
  constructor(pool: Pool, checkVoice: VoiceCheck) {
    this.pool = pool;
    this.checkVoice = checkVoice;
  }

  read<T>(run: (client: PoolClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return transaction(
      this.pool,
      async (client) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        return run(client);
      },
      signal,
    );
  }

  write<T>(ownerId: string, run: (client: PoolClient) => Promise<T>): Promise<T> {
    return transaction(this.pool, (client) => this.writeLocked(client, ownerId, run));
  }

  /** A child edit must not invalidate project revisions held by other editors or running tasks. */
  async recordContentEdit(client: PoolClient, ownerId: string, projectId: string) {
    await client.query(
      'UPDATE mio_drama_projects SET content_edited_at=clock_timestamp() WHERE owner_id=$1 AND id=$2',
      [ownerId, projectId],
    );
  }

  /** The task lock owns this session's error listener and release. */
  async writeOnSession<T>(
    client: PoolClient,
    ownerId: string,
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    if (unusableDramaTaskClients.has(client)) throw new Error('DRAMA_TASK_SESSION_UNUSABLE');
    try {
      await client.query('BEGIN');
      const result = await this.writeLocked(client, ownerId, run);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (!unusableDramaTaskClients.has(client)) {
        try {
          await client.query('ROLLBACK');
        } catch {
          unusableDramaTaskClients.add(client);
        }
      }
      throw error;
    }
  }

  private async writeLocked<T>(
    client: PoolClient,
    ownerId: string,
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    await lockAssetOwner(client, ownerId);
    return run(client);
  }

  /** Called under the owner lock so sync cannot change the copied bindings before commit. */
  async portraitBindingsCurrent(
    client: Pick<PoolClient, 'query'>,
    ownerId: string,
    subjects: readonly { materialId: string | null }[],
  ): Promise<boolean> {
    const ids = [
      ...new Set(subjects.flatMap(({ materialId }) => (materialId === null ? [] : [materialId]))),
    ];
    if (ids.length === 0) return true;
    const { rows } = await client.query<{ installed: boolean }>(
      "SELECT to_regclass('mio_materials') IS NOT NULL AS installed",
    );
    if (!rows[0]!.installed) return false;
    const checked = await client.query(
      "SELECT id FROM mio_materials WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND state='active' AND asset_type='image'",
      [ownerId, ids],
    );
    return checked.rowCount === ids.length;
  }

  async replayed<T>(
    client: Pick<PoolClient, 'query'>,
    ownerId: string,
    scope: string,
    requestId: string,
    input: unknown,
    checkOwnerOpen = false,
  ): Promise<T | undefined> {
    const request = `SELECT input=$4::jsonb AS same,response FROM mio_drama_requests
      WHERE owner_id=$1 AND scope=$2 AND request_id=$3`;
    const lookup = checkOwnerOpen
      ? `SELECT EXISTS(SELECT 1 FROM mio_closed_accounts WHERE user_id=$1) AS closed,r.same,r.response
          FROM (SELECT 1) owner LEFT JOIN LATERAL (${request}) r ON true`
      : request;
    const prior = (
      await client.query<{ closed?: boolean; same: boolean | null; response: T }>(lookup, [
        ownerId,
        scope,
        requestId,
        JSON.stringify(input),
      ])
    ).rows[0];
    if (prior?.closed) throw new DramaError(HTTP_STATUS.FORBIDDEN, 'ACCOUNT_DELETED');
    if (prior?.same === false) throw new DramaError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
    return prior?.same ? prior.response : undefined;
  }

  async replay<T>(
    client: PoolClient,
    ownerId: string,
    scope: string,
    requestId: string,
    input: unknown,
    run: () => Promise<T>,
  ): Promise<T> {
    const prior = await this.replayed<T>(client, ownerId, scope, requestId, input);
    if (prior !== undefined) return prior;
    const response = await run();
    await client.query(
      'INSERT INTO mio_drama_requests(owner_id,scope,request_id,input,response) VALUES($1,$2,$3,$4,$5)',
      [ownerId, scope, requestId, JSON.stringify(input), JSON.stringify(response)],
    );
    return response;
  }

  async project(
    client: Pick<PoolClient, 'query'>,
    ownerId: string,
    id: string,
    access: boolean | 'active' = false,
  ): Promise<ProjectRow> {
    const row = (
      await client.query<ProjectRow>(
        `SELECT ${projectColumns} FROM mio_drama_projects WHERE owner_id=$1 AND id=$2${access === true ? ' FOR UPDATE' : ''}`,
        [ownerId, id],
      )
    ).rows[0];
    if (!row) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
    if (access !== false) assertProjectActive(row.status);
    return row;
  }

  async findEpisode(
    client: Pick<PoolClient, 'query'>,
    ownerId: string,
    id: string,
    writing = false,
  ): Promise<EpisodeRow | undefined> {
    return (
      await client.query<EpisodeRow>(
        `SELECT ${episodeColumns} FROM mio_drama_episodes WHERE owner_id=$1 AND id=$2${writing ? ' FOR UPDATE' : ''}`,
        [ownerId, id],
      )
    ).rows[0];
  }

  async episode(client: PoolClient, ownerId: string, id: string): Promise<EpisodeRow> {
    const row = await this.findEpisode(client, ownerId, id, true);
    if (!row) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
    await this.project(client, ownerId, row.projectId, true);
    return row;
  }

  async workspace(
    client: Pick<PoolClient, 'query'>,
    projectId: string,
  ): Promise<ScriptWorkspaceRow> {
    return (
      await client.query<ScriptWorkspaceRow>(
        `SELECT ${workspaceColumns} FROM mio_drama_script_workspaces WHERE project_id=$1`,
        [projectId],
      )
    ).rows[0]!;
  }

  async workspaceState(client: PoolClient, projectId: string): Promise<Omit<WorkspaceRow, 'text'>> {
    return (
      await client.query<Omit<WorkspaceRow, 'text'>>(
        `SELECT stage,revision,conversation_id AS "conversationId"
          FROM mio_drama_script_workspaces WHERE project_id=$1`,
        [projectId],
      )
    ).rows[0]!;
  }

  async styleSnapshot(
    client: PoolClient,
    ownerId: string,
    visualStyle: string,
  ): Promise<StyleSnapshot | undefined> {
    if (!visualStyle.startsWith('custom:')) {
      const spec = resolveVisualStyleSpec(visualStyle);
      return spec === undefined
        ? { profile: visualStyle, revision: null, name: visualStyle }
        : { profile: spec.coreDna, revision: null, name: spec.name, spec };
    }
    const style = await client.query<{ profile: string; revision: number; name: string }>(
      'SELECT profile,revision,name FROM mio_visual_styles WHERE owner_id=$1 AND id=$2',
      [ownerId, visualStyle.slice(7)],
    );
    return style.rows[0];
  }

  async style(client: PoolClient, ownerId: string, visualStyle: string): Promise<StyleSnapshot> {
    const style = await this.styleSnapshot(client, ownerId, visualStyle);
    if (style === undefined) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STYLE_NOT_FOUND');
    return style;
  }

  async checkStyleRevision(
    client: PoolClient,
    ownerId: string,
    visualStyle: string,
    expected: number | null,
  ) {
    if (expected === null) return;
    const { rows } = await client.query<{ revision: number }>(
      'SELECT revision FROM mio_visual_styles WHERE owner_id=$1 AND id=$2',
      [ownerId, visualStyle.slice(7)],
    );
    if (!rows.length) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STYLE_NOT_FOUND');
    checkRevision(rows[0]!.revision, expected);
  }
}

export function assertProjectActive(status: ProjectRow['status']): void {
  if (status === 'archived') throw new DramaError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
}

export function checkRevision(actual: number, expected: number): void {
  if (actual !== expected) throw new DramaError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
}
