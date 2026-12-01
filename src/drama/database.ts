import type { Pool, PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { lockAssetOwner } from '../asset-library/references.ts';
import { transaction } from '../generations/transaction.ts';
import { DramaError } from './contracts.ts';
import type { ProjectRow, EpisodeRow, WorkspaceRow, VoiceCheck } from './contracts.ts';

export const projectColumns = `id,owner_id AS "ownerId",name,description,cover_asset_id AS "coverAssetId",
  narrator_voice_ref AS "narratorVoiceRef",aspect_ratio AS "aspectRatio",creation_mode AS "creationMode",
  visual_style AS "visualStyle",language,notes,status,revision,created_at AS "createdAt",updated_at AS "updatedAt"`;
export const episodeColumns = `id,project_id AS "projectId",episode_number AS "episodeNumber",title,summary,
  text,item_id AS "itemId",status,revision`;
export const workspaceColumns = `stage,text,revision,conversation_id AS "conversationId"`;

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
    return transaction(this.pool, async (client) => {
      await lockAssetOwner(client, ownerId);
      return run(client);
    });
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
  ): Promise<T | undefined> {
    const prior = (
      await client.query<{ same: boolean; response: T }>(
        `SELECT input=$4::jsonb AS same,response FROM mio_drama_requests WHERE owner_id=$1 AND scope=$2 AND request_id=$3`,
        [ownerId, scope, requestId, JSON.stringify(input)],
      )
    ).rows[0];
    if (prior && !prior.same) throw new DramaError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
    return prior?.response;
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
    writing = false,
  ): Promise<ProjectRow> {
    const row = (
      await client.query<ProjectRow>(
        `SELECT ${projectColumns} FROM mio_drama_projects WHERE owner_id=$1 AND id=$2${writing ? ' FOR UPDATE' : ''}`,
        [ownerId, id],
      )
    ).rows[0];
    if (!row) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
    if (writing && row.status === 'archived')
      throw new DramaError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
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

  async workspace(client: Pick<PoolClient, 'query'>, projectId: string): Promise<WorkspaceRow> {
    return (
      await client.query<WorkspaceRow>(
        `SELECT ${workspaceColumns} FROM mio_drama_script_workspaces WHERE project_id=$1`,
        [projectId],
      )
    ).rows[0]!;
  }

  async style(client: PoolClient, ownerId: string, visualStyle: string): Promise<string> {
    if (!visualStyle.startsWith('custom:')) return visualStyle;
    const style = await client.query<{ profile: string }>(
      'SELECT profile FROM mio_visual_styles WHERE owner_id=$1 AND id=$2',
      [ownerId, visualStyle.slice(7)],
    );
    if (!style.rowCount) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STYLE_NOT_FOUND');
    return style.rows[0]!.profile;
  }
}

export function checkRevision(actual: number, expected: number): void {
  if (actual !== expected) throw new DramaError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
}
