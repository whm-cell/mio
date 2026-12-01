import { createHmac, timingSafeEqual } from 'node:crypto';
import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { bindLibraryReference, releaseLibraryReference } from '../asset-library/store.ts';
import { dramaPositionsSQL } from '../asset-library/drama-positions.ts';
import { personalAncestrySQL } from '../asset-library/personal-ancestry.ts';
import { DramaError, DramaNotFound, dramaId, type MediaSource } from './contracts.ts';

export type DramaDatabase = Pool;

export function createDramaPool(databaseURL: string): Pool {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 8000,
    query_timeout: 10000,
    lock_timeout: 3000,
    idle_in_transaction_session_timeout: 10000,
  });
  pool.on('error', () => {});
  return pool;
}

export async function transaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  let connectionError: Error | undefined;
  const failed = (error: Error) => {
    connectionError = error;
  };
  client.on('error', failed);
  try {
    await client.query('BEGIN');
    const result = await action(client);
    if (connectionError) throw connectionError;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release(connectionError);
    client.off('error', failed);
  }
}

/** Stable per-owner/per-operation request receipt; a same-key retry returns the committed body. */
export async function writeOnce<T>(
  pool: Pool,
  owner: string,
  operation: string,
  input: { requestId: string; [key: string]: unknown },
  action: (client: PoolClient) => Promise<T>,
  legacy?: { input: { requestId: string; [key: string]: unknown }; matches: (body: T) => boolean },
): Promise<T> {
  const client = await pool.connect();
  let connectionError: Error | undefined;
  const failed = (error: Error) => {
    connectionError = error;
  };
  client.on('error', failed);
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      JSON.stringify(['drama-request', owner, operation, input.requestId]),
    ]);
    const hash = sha256Utf8(JSON.stringify(input));
    const old = (
      await client.query<{ input_hash: string; response_body: string }>(
        'SELECT input_hash,response_body FROM mio_drama_requests WHERE owner_id=$1 AND operation=$2 AND request_id=$3',
        [owner, operation, input.requestId],
      )
    ).rows[0];
    let response: T;
    if (old) {
      response = JSON.parse(old.response_body) as T;
      if (
        old.input_hash !== hash &&
        !(
          legacy &&
          old.input_hash === sha256Utf8(JSON.stringify(legacy.input)) &&
          legacy.matches(response)
        )
      )
        throw new DramaError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
    } else {
      response = await action(client);
      await client.query(
        'INSERT INTO mio_drama_requests(owner_id,operation,request_id,input_hash,response_body) VALUES($1,$2,$3,$4,$5)',
        [owner, operation, input.requestId, hash, JSON.stringify(response)],
      );
    }
    if (connectionError) throw connectionError;
    await client.query('COMMIT');
    return response;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release(connectionError);
    client.off('error', failed);
  }
}

function cursorMAC(secret: string, owner: string, scope: string, body: string) {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['drama-page-v1', owner, scope, body]))
    .digest();
}

export function cursorPage(secret: string, owner: string, scope: string) {
  return {
    encode(sequence: string): string {
      const body = Buffer.from(sequence).toString('base64url');
      return `${body}.${cursorMAC(secret, owner, scope, body).toString('base64url')}`;
    },
    decode(cursor: string | null): string | null {
      if (cursor === null) return null;
      try {
        const parts = cursor.split('.');
        if (parts.length !== 2 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part)))
          throw new Error();
        const [body, mac] = parts as [string, string];
        const actual = Buffer.from(mac, 'base64url');
        const expected = cursorMAC(secret, owner, scope, body);
        if (
          Buffer.from(body, 'base64url').toString('base64url') !== body ||
          actual.toString('base64url') !== mac ||
          actual.length !== expected.length ||
          !timingSafeEqual(actual, expected)
        )
          throw new Error();
        const value = Buffer.from(body, 'base64url').toString('utf8');
        if (!/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value) > 9223372036854775807n)
          throw new Error();
        return value;
      } catch {
        throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'CURSOR_INVALID');
      }
    },
  };
}

export type ProjectRow = {
  id: string;
  owner_id: string;
  name: string;
  description: string;
  cover_asset_id: string | null;
  aspect_ratio: string;
  visual_style: Record<string, unknown>;
  creation_mode: 'dialogue' | 'narration';
  language: string;
  notes: string;
  revision: string;
  sequence: string;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

export const projectColumns =
  'id,owner_id,name,description,cover_asset_id,aspect_ratio,visual_style,creation_mode,language,notes,revision,sequence,archived_at,created_at,updated_at';

export function projectView(row: ProjectRow) {
  return {
    projectId: row.id,
    name: row.name,
    description: row.description,
    coverAssetId: row.cover_asset_id,
    aspectRatio: row.aspect_ratio,
    visualStyle: row.visual_style,
    creationMode: row.creation_mode,
    language: row.language,
    notes: row.notes,
    revision: row.revision,
    archivedAt: row.archived_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function requireProject(
  client: PoolClient | Pick<Pool, 'query'>,
  owner: string,
  id: string,
  lock = false,
) {
  const row = (
    await client.query<ProjectRow>(
      `SELECT ${projectColumns} FROM mio_drama_projects WHERE id=$1 AND owner_id=$2${lock ? ' FOR UPDATE' : ''}`,
      [id, owner],
    )
  ).rows[0];
  if (!row) throw new DramaNotFound('PROJECT_NOT_FOUND');
  return row;
}

/** Serialize project mutations with archival before locking assets or child rows. */
export async function requireWritableProject(client: PoolClient, owner: string, id: string) {
  const project = await requireProject(client, owner, id, true);
  if (project.archived_at) throw new DramaError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
  return project;
}

export type EpisodeRow = {
  id: string;
  project_id: string;
  owner_id: string;
  number: number;
  title: string;
  summary: string;
  body: string;
  status: string;
  revision: string;
  sequence: string;
  created_at: Date;
  updated_at: Date;
};

export const episodeColumns =
  'id,project_id,owner_id,number,title,summary,body,status,revision,sequence,created_at,updated_at';

export function episodeView(row: EpisodeRow) {
  return {
    episodeId: row.id,
    projectId: row.project_id,
    number: row.number,
    title: row.title,
    summary: row.summary,
    body: row.body,
    status: row.status,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function requireEpisode(
  client: PoolClient | Pick<Pool, 'query'>,
  owner: string,
  id: string,
  lock = false,
) {
  const row = (
    await client.query<EpisodeRow>(
      `SELECT ${episodeColumns} FROM mio_drama_episodes WHERE id=$1 AND owner_id=$2${lock ? ' FOR UPDATE' : ''}`,
      [id, owner],
    )
  ).rows[0];
  if (!row) throw new DramaNotFound('EPISODE_NOT_FOUND');
  return row;
}

export type SubjectRow = {
  id: string;
  project_id: string;
  owner_id: string;
  type: 'character' | 'scene' | 'prop';
  name: string;
  description: string;
  fields: Record<string, unknown>;
  primary_candidate_id: string | null;
  revision: string;
  sequence: string;
  created_at: Date;
  updated_at: Date;
};

export const subjectColumns =
  'id,project_id,owner_id,type,name,description,fields,primary_candidate_id,revision,sequence,created_at,updated_at';

export function subjectView(row: SubjectRow, extra: Record<string, unknown> = {}) {
  return {
    subjectId: row.id,
    projectId: row.project_id,
    type: row.type,
    name: row.name,
    description: row.description,
    fields: row.fields,
    primaryCandidateId: row.primary_candidate_id,
    revision: row.revision,
    ...extra,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function requireSubject(
  client: PoolClient | Pick<Pool, 'query'>,
  owner: string,
  id: string,
  lock = false,
) {
  const row = (
    await client.query<SubjectRow>(
      `SELECT ${subjectColumns} FROM mio_drama_subjects WHERE id=$1 AND owner_id=$2${lock ? ' FOR UPDATE' : ''}`,
      [id, owner],
    )
  ).rows[0];
  if (!row) throw new DramaNotFound('SUBJECT_NOT_FOUND');
  return row;
}

export type ShotRow = {
  id: string;
  set_id: string;
  owner_id: string;
  ordinal: number;
  content: Record<string, unknown>;
  primary_image_candidate_id: string | null;
  primary_video_candidate_id: string | null;
  revision: string;
  sequence: string;
  created_at: Date;
  updated_at: Date;
};

export type SetRow = {
  id: string;
  episode_id: string;
  project_id: string;
  owner_id: string;
  version: number;
  source: string;
  is_current: boolean;
  revision: string;
  sequence: string;
  created_at: Date;
  updated_at: Date;
};

export const shotColumns =
  'id,set_id,owner_id,ordinal,content,primary_image_candidate_id,primary_video_candidate_id,revision,sequence,created_at,updated_at';
export const setColumns =
  'id,episode_id,project_id,owner_id,version,source,is_current,revision,sequence,created_at,updated_at';

export function shotView(row: ShotRow, candidates: unknown[] = [], subjects: unknown[] = []) {
  return {
    shotId: row.id,
    storyboardSetId: row.set_id,
    ordinal: row.ordinal,
    content: row.content,
    primaryImageCandidateId: row.primary_image_candidate_id,
    primaryVideoCandidateId: row.primary_video_candidate_id,
    revision: row.revision,
    candidates,
    subjects,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function setView(row: SetRow, episodeId: string) {
  return {
    storyboardSetId: row.id,
    episodeId,
    version: row.version,
    source: row.source,
    isCurrent: row.is_current,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function requireSet(
  client: PoolClient | Pick<Pool, 'query'>,
  owner: string,
  id: string,
  lock = false,
) {
  const row = (
    await client.query<SetRow>(
      `SELECT ${setColumns} FROM mio_drama_storyboard_sets WHERE id=$1 AND owner_id=$2${lock ? ' FOR UPDATE' : ''}`,
      [id, owner],
    )
  ).rows[0];
  if (!row) throw new DramaNotFound('STORYBOARD_SET_NOT_FOUND');
  return row;
}

export async function requireShot(
  client: PoolClient | Pick<Pool, 'query'>,
  owner: string,
  id: string,
  lock = false,
) {
  const row = (
    await client.query<ShotRow>(
      `SELECT ${shotColumns} FROM mio_drama_shots WHERE id=$1 AND owner_id=$2${lock ? ' FOR UPDATE' : ''}`,
      [id, owner],
    )
  ).rows[0];
  if (!row) throw new DramaNotFound('SHOT_NOT_FOUND');
  return row;
}

export async function requireReadyAsset(
  client: PoolClient | Pick<Pool, 'query'>,
  owner: string,
  assetId: string,
) {
  const row = (
    await client.query<{ id: string }>(
      "SELECT id FROM mio_assets WHERE id=$1 AND owner_id=$2 AND state='ready' AND raw_key IS NOT NULL AND raw_key<>'' FOR SHARE",
      [assetId, owner],
    )
  ).rows[0];
  if (!row) throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'ASSET_NOT_READY');
  return row.id;
}

type Selection = { assetId: string; contentType: string };

function selectionSql(source: MediaSource) {
  if (source.kind === 'generation_history')
    return [
      `SELECT h.asset_id,a.content_type
       FROM mio_library_history h
       JOIN mio_library_outputs o ON o.id=h.output_id AND o.owner_id=h.owner_id AND o.asset_id=h.asset_id
       JOIN mio_assets a ON a.id=h.asset_id AND a.owner_id=h.owner_id
         AND a.state='ready' AND a.raw_key IS NOT NULL AND a.raw_key<>''
       WHERE h.id=$1 AND h.owner_id=$2 AND h.deleted_at IS NULL
         AND h.media_type=split_part(a.content_type,'/',1)`,
      [source.historyId],
      'h,o',
    ] as const;
  if (source.kind === 'personal_library')
    return [
      `SELECT i.asset_id,a.content_type
       FROM mio_personal_items i
       JOIN mio_assets a ON a.id=i.asset_id AND a.owner_id=i.owner_id
         AND a.state='ready' AND a.raw_key IS NOT NULL AND a.raw_key<>''
       CROSS JOIN LATERAL (${personalAncestrySQL}) p
       WHERE i.id=$1 AND i.owner_id=$2 AND i.deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM mio_library_references r
           WHERE r.owner_id=i.owner_id AND r.asset_id=i.asset_id
             AND r.consumer_kind='personal-library-item'
             AND r.resource_id=i.id::text AND r.position_key='source')`,
      [source.libraryItemId],
      'i',
    ] as const;
  return [
    `SELECT d.asset_id,a.content_type
     FROM mio_asset_direct_uploads d
     JOIN mio_assets a ON a.id=d.asset_id AND a.owner_id=d.owner_id
       AND a.state='ready' AND a.raw_key IS NOT NULL AND a.raw_key<>''
     WHERE d.asset_id=$1 AND d.owner_id=$2
       AND NOT EXISTS (SELECT 1 FROM mio_asset_upload_policies u WHERE u.asset_id=a.id)`,
    [source.assetId],
    'd',
  ] as const;
}

function sourceError(source: MediaSource) {
  return new DramaError(
    HTTP_STATUS.CONFLICT,
    source.kind === 'generation_history'
      ? 'HISTORY_NOT_ACTIVE'
      : source.kind === 'personal_library'
        ? 'LIBRARY_ITEM_NOT_ACTIVE'
        : 'DIRECT_UPLOAD_NOT_ACTIVE',
  );
}

/** First pass: locate the exact asset without taking source locks. */
export async function locateSelectionSource(
  client: PoolClient | Pick<Pool, 'query'>,
  owner: string,
  source: MediaSource,
): Promise<Selection> {
  const [sql, parameters] = selectionSql(source);
  const row = (
    await client.query<{ asset_id: string; content_type: string }>(sql, [...parameters, owner])
  ).rows[0];
  if (!row) throw sourceError(source);
  return { assetId: row.asset_id, contentType: row.content_type };
}

/** Asset lock precedes source lock; both passes must resolve the same asset. */
export async function resolveLockedSelection(
  client: PoolClient,
  owner: string,
  source: MediaSource,
): Promise<Selection> {
  const located = await locateSelectionSource(client, owner, source);
  await lockAsset(client, owner, located.assetId);
  const locked = await lockSelectionSource(client, owner, source);
  if (locked.assetId !== located.assetId)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'SOURCE_CHANGED');
  return locked;
}

/** Second pass after the caller locks the asset: lock the source and revalidate the exact row. */
export async function lockSelectionSource(
  client: PoolClient,
  owner: string,
  source: MediaSource,
): Promise<Selection> {
  const [sql, parameters, locks] = selectionSql(source);
  const row = (
    await client.query<{ asset_id: string; content_type: string }>(`${sql} FOR SHARE OF ${locks}`, [
      ...parameters,
      owner,
    ])
  ).rows[0];
  if (!row) throw sourceError(source);
  return { assetId: row.asset_id, contentType: row.content_type };
}

/** Asset lock precedes business-row lock; project lock is taken by the caller first. */
export async function lockAsset(client: PoolClient, owner: string, assetId: string) {
  const row = await client.query(
    "SELECT id FROM mio_assets WHERE id=$1 AND owner_id=$2 AND state='ready' AND raw_key IS NOT NULL AND raw_key<>'' FOR UPDATE",
    [assetId, owner],
  );
  if (!row.rowCount) throw new DramaError(HTTP_STATUS.CONFLICT, 'ASSET_NOT_READY');
}

export async function lockAssets(client: PoolClient, owner: string, assetIds: string[]) {
  for (const assetId of [...new Set(assetIds)].sort()) await lockAsset(client, owner, assetId);
}

export async function requireProjectHeldAsset(
  client: PoolClient | Pick<Pool, 'query'>,
  owner: string,
  projectId: string,
  assetId: string,
) {
  const row = (
    await client.query(
      `WITH positions AS (${dramaPositionsSQL})
       SELECT 1 FROM positions pos
       JOIN mio_library_references r ON r.owner_id=pos.owner_id AND r.asset_id=pos.asset_id
         AND r.consumer_kind=pos.kind AND r.resource_id=pos.resource_id AND r.position_key=pos.position_key
       WHERE pos.project_id=$1 AND pos.owner_id=$2 AND pos.asset_id=$3 LIMIT 1`,
      [projectId, owner, assetId],
    )
  ).rows[0];
  if (!row) throw new DramaError(HTTP_STATUS.CONFLICT, 'ASSET_NOT_HELD_BY_PROJECT');
}

export async function bindReference(
  client: PoolClient,
  owner: string,
  assetId: string,
  consumerKind: string,
  resourceId: string,
  positionKey: string,
) {
  await bindLibraryReference(client, {
    ownerId: owner,
    assetId,
    consumerKind,
    resourceId,
    positionKey,
  });
}

export async function releaseReference(
  client: PoolClient,
  owner: string,
  assetId: string,
  consumerKind: string,
  resourceId: string,
  positionKey: string,
) {
  await releaseLibraryReference(client, {
    ownerId: owner,
    assetId,
    consumerKind,
    resourceId,
    positionKey,
  });
}

export function optionalUuid(value: unknown, code = 'ID_INVALID'): string | null {
  return value === null || value === undefined ? null : dramaId(value, code);
}

export function iso(date: Date | null): string | null {
  return date?.toISOString() ?? null;
}
