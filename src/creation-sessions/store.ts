import type { Pool, PoolClient } from 'pg';
import { HttpError } from '@mio/foundation/errors';
import { inspectBrowserPng } from '../assets/browser-image.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { createId } from '@mio/foundation/identifiers';
import { utcISOString } from '@mio/foundation/time';
import { registerAssetHistory, turnHistorySQL } from '../asset-library/history.ts';
import type { MediaJobRow } from '../compute/media/model.ts';
import type { MediaType, HistoryState } from '../asset-library/contracts.ts';
import {
  addAssetHolders,
  ordinaryUploadSQL,
  handoffAssetBootstrap,
  lockAssetOwner,
} from '../asset-library/references.ts';
import { transaction } from '../generations/transaction.ts';
import type { AdmissionTransaction } from '../generations/transaction.ts';
import type { GenerationRequest } from '../generations/image/execution.ts';
import { projectWorkbenchImageParameters } from '../generations/image/contracts.ts';
import { imageRecoverableSQL } from '../generations/image/recovery.ts';
import type { ImageAdmissionResult } from '../generations/image/store.ts';
import type { VideoJobCommand, VideoCheckpoint } from '../generations/video/execution.ts';
import { publicVideoParameters } from '../generations/video/business.ts';
import type { VideoJobView, VideoAssetReference } from '../generations/video/contracts.ts';
import type { sessionPage, turnPage, Submission, EditRequest } from './input.ts';

export type CreationPool = Pool;
type Session = {
  sessionType: 'normal' | 'daily_edit';
  businessDate: string | null;
  id: string;
  title: string;
  titleCustomized: boolean;
  lastAcceptedAt: string;
  createdAt: string;
};
type Reference = VideoAssetReference | { materialId: string; mediaType?: MediaType };
export interface TurnRow {
  id: string;
  sessionId: string;
  sequence: number;
  requestId: string;
  mediaType: MediaType;
  taskKind: MediaType | 'local' | 'compute.media';
  taskId: string | null;
  expectedCount: number;
  input: Record<string, unknown> & { references?: Reference[] };
  createdAt: Date;
}

const sessionFields = `id,title,title_customized AS "titleCustomized",session_type AS "sessionType",
  to_char(business_date,'YYYY-MM-DD') AS "businessDate",to_char(last_accepted_at AT TIME ZONE 'UTC',
  'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "lastAcceptedAt",
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"`;
const turnFields = `t.id,t.session_id AS "sessionId",t.sequence,t.request_id AS "requestId",
  t.media_type AS "mediaType",t.task_kind AS "taskKind",t.task_id AS "taskId",t.expected_count AS "expectedCount",
  t.input_snapshot AS input,t.created_at AS "createdAt"`;
const joinedTurns = `FROM mio_creation_turns t JOIN mio_creation_sessions s
  ON s.id=t.session_id AND s.owner_id=t.owner_id`;
const visibleTurns = `${joinedTurns} AND s.deleted_at IS NULL AND t.deleted_at IS NULL`;
const deletionFields =
  's.deleted_at IS NOT NULL AS session_deleted,t.deleted_at IS NOT NULL AS turn_deleted';
type DeletionFlags = { session_deleted: boolean; turn_deleted: boolean };
const activeStates = "('accepted','submitted','processing','materializing','unknown')";
function encodeCursor(data: object) {
  return Buffer.from(JSON.stringify(data)).toString('base64url');
}

async function session(db: Pool | PoolClient, owner: string, id: string, lock = false) {
  const { rows } = await db.query<Session>(
    `SELECT ${sessionFields} FROM mio_creation_sessions
      WHERE owner_id=$1 AND id=$2 AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`,
    [owner, id],
  );
  return rows[0];
}

function defaultTitle(media: MediaType, text: string) {
  const prompt = text.trim().replace(/\s+/gu, ' ');
  if (prompt) return Array.from(prompt).slice(0, 30).join('');
  const labels = { image: '图片', video: '视频', audio: '配音' };
  return labels[media] + ' ' + utcISOString().slice(0, 16).replace('T', ' ');
}

async function beginTurn(
  client: PoolClient,
  owner: string,
  submission: Submission,
  media: MediaType,
  text: string,
) {
  // The same owner lock covers concurrent first turns and request collisions across media.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mio:creation:'||$1,0))", [
    owner,
  ]);
  const prior = await existing(client, owner, submission);
  if (prior) return { replay: prior } as const;
  let sessionId = submission.sessionId;
  let day: { date: string; title: string } | undefined;
  if (sessionId !== undefined) {
    if (!(await session(client, owner, sessionId, true)))
      throw new HttpError(409, 'SESSION_DELETED');
    if (submission.kind === 'media.edit' && submission.input.source.type === 'creation_turn') {
      // Source authorization precedes admission. A deletion may have won the session lock.
      const { rowCount } = await client.query(
        `SELECT 1 FROM mio_creation_turns t
         WHERE t.owner_id=$1 AND t.id=$2 AND t.session_id=$3 AND t.deleted_at IS NULL`,
        [owner, submission.input.source.turnId, sessionId],
      );
      if (!rowCount) throw new HttpError(404, 'ASSET_NOT_FOUND');
    }
  } else if (submission.kind === 'media.edit') {
    // Freeze a single database instant under the account lock, even across midnight.
    const { rows } = await client.query<{ date: string; title: string; id: string | null }>(
      `
      WITH business AS (SELECT (clock_timestamp() AT TIME ZONE 'Asia/Shanghai')::date AS d)
      SELECT to_char(d,'YYYY-MM-DD') AS date,to_char(d,'二次编辑 · FMMM月FMDD日') AS title,
        (SELECT id FROM mio_creation_sessions
          WHERE owner_id=$1 AND session_type='daily_edit' AND business_date=d AND deleted_at IS NULL FOR UPDATE) AS id
      FROM business`,
      [owner],
    );
    day = rows[0]!;
    if (rows[0]!.id) sessionId = rows[0]!.id;
  }
  const title = text.trim() ? defaultTitle(media, text) : null;
  if (sessionId === undefined) {
    const { rows } = await client.query<{ total: number }>(
      'SELECT count(*)::int AS total FROM mio_creation_sessions WHERE owner_id=$1 AND deleted_at IS NULL',
      [owner],
    );
    if (rows[0]!.total >= 100) throw new HttpError(409, 'SESSION_LIMIT_REACHED');
    sessionId = createId();
    await client.query(
      `INSERT INTO mio_creation_sessions(id,owner_id,title,last_accepted_at,session_type,business_date)
      VALUES($1,$2,$3,clock_timestamp(),$4,$5)`,
      [
        sessionId,
        owner,
        day?.title ?? title ?? defaultTitle(media, text),
        day ? 'daily_edit' : 'normal',
        day ? day.date : null,
      ],
    );
  }
  const { rows } = await client.query<{ sequence: number }>(
    `SELECT COALESCE(max(sequence),0)+1 AS sequence
     FROM mio_creation_turns WHERE session_id=$1`,
    [sessionId],
  );
  return { sessionId, sequence: rows[0]!.sequence, turnId: createId(), title } as const;
}

async function existing(db: Pool | PoolClient, owner: string, submission: Submission) {
  const { rows } = await db.query<DeletionFlags & { task_id: string | null; input_hash: string }>(
    `SELECT t.task_id,t.input_hash,${deletionFields} ${joinedTurns}
    WHERE t.owner_id=$1 AND t.request_id=$2`,
    [owner, submission.requestId],
  );
  const row = rows[0];
  if (row?.session_deleted) throw new HttpError(409, 'SESSION_DELETED');
  if (row && (row.turn_deleted || row.input_hash !== submission.hash))
    throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
  return row;
}

type Position = { sessionId: string; turnId: string; sequence: number; title: string | null };
type Admission = {
  taskId: string | null;
  expectedCount: number;
  input: object;
  references: Reference[];
};
async function insertTurn(
  client: PoolClient,
  owner: string,
  request: Submission,
  position: Position,
  media: MediaType,
  job: Admission,
  taskKind: TurnRow['taskKind'] = media,
) {
  const { turnId, sessionId, sequence } = position;
  await client.query(
    `WITH added AS (
      INSERT INTO mio_creation_turns
        (id,session_id,owner_id,sequence,request_id,input_hash,media_type,task_id,expected_count,input_snapshot,task_kind,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,clock_timestamp())
      RETURNING created_at,task_id
    ) UPDATE mio_creation_sessions SET last_accepted_at=added.created_at,
        title=CASE WHEN session_type='normal' AND NOT title_customized AND $12::text IS NOT NULL
          THEN $12 ELSE title END
      FROM added
      WHERE id=$2 AND owner_id=$3 AND ($11='local' OR added.task_id IS NOT NULL)`,
    [
      turnId,
      sessionId,
      owner,
      sequence,
      request.requestId,
      request.hash,
      media,
      job.taskId,
      job.expectedCount,
      job.references.length ? { ...job.input, references: job.references } : job.input,
      taskKind,
      position.title,
    ],
  );
  const assetIds = job.references.flatMap((ref) => ('assetId' in ref ? [ref.assetId] : []));
  if (assetIds.length) {
    await addAssetHolders(client, owner, [{ type: 'creation_turn_input', id: turnId, assetIds }]);
    await handoffAssetBootstrap(client, owner, assetIds, { ownerLocked: true });
  }
}

function sourceMedia(operation: EditRequest['input']['operation']): MediaType {
  if (operation.startsWith('video.')) return 'video';
  if (operation.startsWith('audio.')) return 'audio';
  return 'image';
}

async function authorizeSource(pool: Pool, owner: string, request: EditRequest) {
  const { source, operation } = request.input;
  const keys = [owner, source.assetId, sourceMedia(operation)];
  const result =
    source.type === 'creation_turn'
      ? await pool.query(
          `SELECT ${deletionFields},h.duration_seconds ${joinedTurns} JOIN mio_asset_history h ON ${turnHistorySQL}
        WHERE t.owner_id=$1 AND h.asset_id=$2 AND h.media_type=$3 AND h.state='active'
          AND t.session_id=$4 AND t.id=$5 AND h.output_index=$6`,
          [...keys, request.sessionId, source.turnId, source.cardIndex],
        )
      : await pool.query(
          `SELECT duration_seconds FROM ${source.type === 'library_item' ? 'mio_personal_items' : 'mio_asset_history'}
        WHERE owner_id=$1 AND asset_id=$2 AND media_type=$3 AND id=$4 AND state='active'`,
          [...keys, source.type === 'library_item' ? source.itemId : source.historyId],
        );
  if (!result.rowCount) throw new HttpError(404, 'ASSET_NOT_FOUND');
  if (source.type === 'creation_turn') {
    if (result.rows[0].session_deleted) throw new HttpError(409, 'SESSION_DELETED');
    if (result.rows[0].turn_deleted) throw new HttpError(404, 'ASSET_NOT_FOUND');
  }
  const duration: number | null = result.rows[0].duration_seconds;
  if (duration !== null) {
    const { operation, parameters } = request.input;
    if (
      (operation === 'video.frame_extract' && parameters.timestamp >= duration) ||
      ((operation === 'audio.trim' || operation === 'audio.speed') && duration > 600) ||
      ((operation === 'video.trim' || operation === 'audio.trim') &&
        parameters.endSeconds > duration)
    )
      throw new HttpError(400, 'MEDIA_INPUT_INVALID', undefined, {
        publicMessage: '编辑范围或素材时长超出限制',
      });
  }
}

function editSnapshot(request: EditRequest, taskId: string | null): Admission {
  const { source, operation, parameters } = request.input;
  const references: Reference[] = [{ assetId: source.assetId, mediaType: sourceMedia(operation) }];
  if ('maskAssetId' in parameters)
    references.push({ assetId: parameters.maskAssetId, mediaType: 'image', role: 'mask' });
  return { taskId, expectedCount: 1, input: request.input, references };
}

async function imageSnapshot(
  client: PoolClient,
  owner: string,
  taskId: string,
): Promise<Admission> {
  const { rows } = await client.query<{ command: GenerationRequest; model_ref: string }>(
    `
    SELECT command,admitted->>'modelRef' AS model_ref FROM mio_image_jobs
    WHERE owner_id=$1 AND id=$2 AND command->>'source'='workbench'`,
    [owner, taskId],
  );
  const row = rows[0];
  if (!row) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
  const { input, sceneRouting } = row.command;
  const assetIds = (input.images ?? (input.image ? [input.image] : [])).map(
    (image) => image.assetId,
  );
  const { aspect_ratio, n, ...params } = projectWorkbenchImageParameters(input, assetIds);
  const ratio = sceneRouting ? sceneRouting.requestedAspectRatio : aspect_ratio;
  const parameters = {
    ...params,
    ...(sceneRouting ? {} : { n }),
    ...(ratio === undefined ? {} : { aspectRatio: ratio }),
    ...(input.geometry ? { geometry: input.geometry } : {}),
  };
  const target = sceneRouting ? { sceneKey: sceneRouting.sceneKey } : { modelRef: row.model_ref };
  return {
    taskId,
    expectedCount: n!,
    references: assetIds.map((assetId) => ({ assetId, mediaType: 'image' })),
    input: { ...target, parameters },
  };
}

async function videoSnapshot(
  client: PoolClient,
  owner: string,
  taskId: string,
): Promise<Admission> {
  const { rows } = await client.query<{ command: VideoJobCommand }>(
    `
    SELECT command FROM mio_video_jobs WHERE owner_id=$1 AND id=$2 AND command->>'source'='workbench'`,
    [owner, taskId],
  );
  const row = rows[0];
  if (!row) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
  const { request, inputSnapshot, certifiedImages } = row.command;
  const { modelRef, expectedCapabilitiesVersion } = request;
  const parameters = publicVideoParameters(request.parameters, certifiedImages);
  // Certified slots appear only in full reference mode. Never copy upstream asset identifiers.
  const references: Reference[] = certifiedImages?.length
    ? parameters.references!.map((ref, index) => {
        if ('assetId' in ref) return ref;
        const slot = certifiedImages.find((item) => item.index === index)!;
        return { materialId: ref.materialId, mediaType: slot.mediaType ?? 'image' };
      })
    : inputSnapshot.map((ref) =>
        parameters.subjects && ref.role?.startsWith('subject:')
          ? { ...ref, name: ref.role.slice('subject:'.length) }
          : ref,
      );
  for (const segment of parameters.multiframeSegments ?? [])
    references.push({ assetId: segment.keyImage.assetId, mediaType: 'image', role: 'key_image' });
  return {
    taskId,
    expectedCount: 1,
    references,
    input: { modelRef, expectedCapabilitiesVersion, parameters },
  };
}

export type JobFacts = {
  turn_id: string;
  media_state: MediaJobRow['state'] | null;
  image_state: string | null;
  video_state: VideoJobView['state'] | null;
  error_code: string | null;
  error_message: string | null;
  image_recoverable: boolean;
  phase: VideoJobView['stage'];
  checkpoint: VideoCheckpoint | null;
  registered: number[];
  errors: Record<number, string> | null;
};
type Output = {
  id: string;
  state: HistoryState;
  output_index: number;
  asset_id: string | null;
  width: number | null;
  height: number | null;
  duration_seconds: number | null;
};

export function creationStore(pool: Pool, hasMedia: boolean) {
  // Compute has an independent migration. Generation-only profiles have no media table.
  const activeTasks = `((t.task_kind='audio' AND t.task_id IS NULL) OR
  ${
    hasMedia
      ? `(t.task_kind='compute.media' AND EXISTS (SELECT 1 FROM mio_media_jobs m
    WHERE m.owner_id=t.owner_id AND m.id=t.task_id AND m.state IN ('accepted','queued','running','reconciling','cancel_requested'))) OR`
      : ''
  }
  (t.task_kind='image' AND EXISTS (SELECT 1 FROM mio_image_jobs i
    WHERE i.owner_id=t.owner_id AND i.id=t.task_id AND i.state IN ${activeStates})) OR
  (t.task_kind='video' AND EXISTS (SELECT 1 FROM mio_video_jobs v
    WHERE v.owner_id=t.owner_id AND v.id=t.task_id AND v.state IN ${activeStates})) OR
  (t.task_kind='audio' AND t.task_id=ANY($3::uuid[])))`;

  return {
    async facts(owner: string, ids: string[]) {
      // A completion can commit between separate reads of job state and sparse history slots.
      const { rows } = await pool.query<JobFacts & { outputs: Output[] }>(
        `
        SELECT t.id AS turn_id,j.state AS image_state,v.state AS video_state,
          ${hasMedia ? 'm.state' : 'NULL'} AS media_state,
          CASE ${hasMedia ? "WHEN t.task_kind='compute.media' THEN m.error_code" : ''} WHEN t.task_kind='video' THEN v.error_code
            WHEN j.state<>'processing' THEN j.error_code END AS error_code,
          CASE WHEN t.task_kind='video' THEN v.error_message
            WHEN j.state<>'processing' THEN j.error_message END AS error_message,
          ${imageRecoverableSQL} AS image_recoverable,x.phase,x.checkpoint,
          ARRAY(SELECT output_index FROM mio_video_outputs WHERE job_id=v.id AND phase='registered') AS registered,
          (SELECT jsonb_object_agg(output_index,error_code) FROM mio_video_outputs
            WHERE job_id=v.id AND error_code IS NOT NULL) AS errors,
          COALESCE((SELECT json_agg(h) FROM (
            SELECT id,state,output_index,asset_id,width,height,duration_seconds
            FROM mio_asset_history h
            WHERE ${turnHistorySQL}
          ) h),'[]'::json) AS outputs
        ${visibleTurns}
        ${hasMedia ? "LEFT JOIN mio_media_jobs m ON t.task_kind='compute.media' AND m.id=t.task_id AND m.owner_id=t.owner_id" : ''}
        LEFT JOIN mio_image_jobs j ON t.task_kind='image' AND j.id=t.task_id AND j.owner_id=t.owner_id
        LEFT JOIN mio_image_executions e ON e.job_id=j.id
        LEFT JOIN mio_video_jobs v ON t.task_kind='video' AND v.id=t.task_id AND v.owner_id=t.owner_id
        LEFT JOIN mio_video_executions x ON x.job_id=v.id
        WHERE t.owner_id=$1 AND t.id=ANY($2::uuid[])`,
        [owner, ids],
      );
      const facts = new Map<string, JobFacts>();
      const outputs = new Map<string, Output>();
      for (const row of rows) {
        facts.set(row.turn_id, row);
        for (const output of row.outputs)
          outputs.set(row.turn_id + ':' + output.output_index, output);
      }
      return { facts, outputs };
    },
    async visibleTurnIds(owner: string, ids: string[]) {
      const { rows } = await pool.query<{ id: string }>(
        `SELECT t.id ${visibleTurns} WHERE t.owner_id=$1 AND t.id=ANY($2::uuid[])`,
        [owner, ids],
      );
      return new Set(rows.map((row) => row.id));
    },
    async sessions(owner: string, { limit, after }: ReturnType<typeof sessionPage>) {
      const { rows } = await pool.query<{ total: number; items: Session[] }>(
        `
        WITH page AS (
          SELECT ${sessionFields} FROM mio_creation_sessions
          WHERE owner_id=$1 AND deleted_at IS NULL
            AND ($2::timestamptz IS NULL OR (last_accepted_at,id)<($2,$3::uuid))
          ORDER BY last_accepted_at DESC,id DESC LIMIT $4
        )
        SELECT count(*)::int AS total,(SELECT COALESCE(json_agg(page ORDER BY page."lastAcceptedAt" DESC,page.id DESC),'[]') FROM page) AS items
        FROM mio_creation_sessions WHERE owner_id=$1 AND deleted_at IS NULL`,
        [owner, after?.lastAcceptedAt, after?.id, limit + 1],
      );
      const { items, total } = rows[0]!;
      const more = items.length > limit;
      if (more) items.pop();
      const last = items.at(-1);
      return {
        items,
        total,
        nextCursor:
          more && last
            ? encodeCursor({ ownerId: owner, lastAcceptedAt: last.lastAcceptedAt, id: last.id })
            : null,
      };
    },
    async rename(owner: string, id: string, title: string) {
      const { rows } = await pool.query<Session>(
        `UPDATE mio_creation_sessions SET title=$3,title_customized=true
        WHERE owner_id=$1 AND id=$2 AND deleted_at IS NULL RETURNING ${sessionFields}`,
        [owner, id, title],
      );
      if (!rows[0]) throw new HttpError(404, 'SESSION_NOT_FOUND');
      return rows[0];
    },
    async pendingAudioRequests(owner: string, id: string, target: 'session' | 'turn') {
      const { rows } = await pool.query<{ request_id: string }>(
        `SELECT t.request_id ${visibleTurns}
         WHERE t.owner_id=$1 AND t.${target === 'turn' ? 'id' : 'session_id'}=$2
           AND t.task_kind='audio' AND t.task_id IS NULL`,
        [owner, id],
      );
      return rows.map((row) => row.request_id);
    },
    remove(owner: string, id: string, activeAudio: () => Promise<string[]>) {
      return transaction(pool, async (client) => {
        if (!(await session(client, owner, id, true)))
          throw new HttpError(404, 'SESSION_NOT_FOUND');
        const { rowCount } = await client.query(
          `SELECT 1 FROM mio_creation_turns t
          WHERE t.owner_id=$1 AND t.session_id=$2 AND t.deleted_at IS NULL AND ${activeTasks} LIMIT 1`,
          [owner, id, await activeAudio()],
        );
        if (rowCount) throw new HttpError(409, 'SESSION_HAS_ACTIVE_TASKS');
        await lockAssetOwner(client, owner);
        await client.query(
          'UPDATE mio_creation_sessions SET deleted_at=clock_timestamp() WHERE id=$1 AND owner_id=$2',
          [id, owner],
        );
        await client.query(
          `DELETE FROM mio_asset_holders h USING mio_creation_turns t
          WHERE h.owner_id=$1 AND t.owner_id=$1 AND t.session_id=$2
          AND h.holder_type='creation_turn_input' AND h.holder_id=t.id::text`,
          [owner, id],
        );
        return { id };
      });
    },
    removeTurn(owner: string, id: string, activeAudio: () => Promise<string[]>) {
      return transaction(pool, async (client) => {
        // Locate the parent without locking the turn. Appends and whole-session deletes lock it first.
        const {
          rows: [parent],
        } = await client.query<Session & { deleted_at: Date | null }>(
          `SELECT ${sessionFields},deleted_at FROM mio_creation_sessions s
           WHERE s.owner_id=$1 AND s.id=(
             SELECT session_id FROM mio_creation_turns WHERE owner_id=$1 AND id=$2
           ) FOR UPDATE OF s`,
          [owner, id],
        );
        if (!parent) throw new HttpError(404, 'TURN_NOT_FOUND');
        const { deleted_at, ...summary } = parent;
        if (deleted_at !== null) throw new HttpError(409, 'SESSION_DELETED');
        const {
          rows: [turn],
        } = await client.query<{
          task_kind: TurnRow['taskKind'];
          task_id: string | null;
          deleted_at: Date | null;
        }>(
          `SELECT task_kind,task_id,deleted_at FROM mio_creation_turns
           WHERE owner_id=$1 AND id=$2 AND session_id=$3 FOR UPDATE`,
          [owner, id, summary.id],
        );
        if (!turn) throw new HttpError(404, 'TURN_NOT_FOUND');
        const result = { deleted: true, turnId: id, session: summary };
        if (turn.deleted_at !== null) return result;

        const audioIds =
          turn.task_kind === 'audio' && turn.task_id !== null ? await activeAudio() : [];
        const { rowCount } = await client.query(
          `SELECT 1 FROM mio_creation_turns t WHERE t.owner_id=$1 AND t.id=$2 AND ${activeTasks}`,
          [owner, id, audioIds],
        );
        if (rowCount) throw new HttpError(409, 'TURN_ACTIVE');
        await lockAssetOwner(client, owner);
        await client.query(
          'UPDATE mio_creation_turns SET deleted_at=clock_timestamp() WHERE owner_id=$1 AND id=$2',
          [owner, id],
        );
        await client.query(
          `DELETE FROM mio_asset_holders
           WHERE owner_id=$1 AND holder_type='creation_turn_input' AND holder_id=$2`,
          [owner, id],
        );
        return result;
      });
    },
    async list(owner: string, sessionId: string, { limit, before }: ReturnType<typeof turnPage>) {
      if (!(await session(pool, owner, sessionId))) throw new HttpError(404, 'SESSION_NOT_FOUND');
      const { rows } = await pool.query<TurnRow>(
        `SELECT ${turnFields} ${visibleTurns}
        WHERE t.owner_id=$1 AND t.session_id=$2 AND ($3::int IS NULL OR t.sequence<$3)
        ORDER BY t.sequence DESC LIMIT $4`,
        [owner, sessionId, before, limit + 1],
      );
      const more = rows.length > limit;
      if (more) rows.pop();
      const last = rows.at(-1);
      return {
        rows,
        nextCursor:
          more && last
            ? encodeCursor({ ownerId: owner, sessionId, sequence: last.sequence })
            : null,
      };
    },
    async lookup(owner: string, key: { id: string } | { requestId: string; hash?: string }) {
      const byRequest = 'requestId' in key;
      const submitted = byRequest && key.hash !== undefined;
      const { rows } = await pool.query<TurnRow & DeletionFlags & { input_hash: string }>(
        `SELECT ${turnFields},t.input_hash,${deletionFields} ${joinedTurns}
        WHERE t.owner_id=$1 AND t.${byRequest ? 'request_id' : 'id'}=$2`,
        [owner, byRequest ? key.requestId : key.id],
      );
      const row = rows[0];
      if (!row) {
        // A direct job may have replayed before the session's persistence callback ran.
        if (submitted) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
        throw new HttpError(404, 'TURN_NOT_FOUND');
      }
      if (row.session_deleted && byRequest) throw new HttpError(409, 'SESSION_DELETED');
      if (submitted && (row.turn_deleted || row.input_hash !== key.hash))
        throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
      if (row.session_deleted || row.turn_deleted) throw new HttpError(404, 'TURN_NOT_FOUND');
      return row;
    },
    async sessionForTurn(owner: string, turnId: string) {
      // A delete can commit during media signing. Read the summary only for a still-visible turn.
      const { rows } = await pool.query<Session>(
        `SELECT ${sessionFields} FROM (
           SELECT s.* ${visibleTurns} WHERE t.owner_id=$1 AND t.id=$2
         ) AS parent`,
        [owner, turnId],
      );
      if (!rows[0]) throw new HttpError(404, 'TURN_NOT_FOUND');
      return rows[0];
    },
    async active(owner: string, watch: string[], audioIds: string[]) {
      const { rows } = await pool.query<TurnRow>(
        `SELECT ${turnFields} ${visibleTurns}
        WHERE t.owner_id=$1 AND (t.id=ANY($2::uuid[]) OR ${activeTasks})
        ORDER BY t.created_at DESC,t.id DESC`,
        [owner, watch, audioIds],
      );
      return rows;
    },
    async existing(owner: string, submission: Submission) {
      const previous = await existing(pool, owner, submission);
      if (previous) return previous;
      if (submission.kind === 'media.edit') {
        await authorizeSource(pool, owner, submission);
      } else if (submission.sessionId && !(await session(pool, owner, submission.sessionId)))
        throw new HttpError(409, 'SESSION_DELETED');
      return undefined;
    },
    image(
      owner: string,
      request: Extract<Submission, { kind: 'image.generate' }> | EditRequest,
    ): AdmissionTransaction<ImageAdmissionResult> {
      return (write, signal) =>
        transaction(
          pool,
          async (client) => {
            const parameters =
              request.kind === 'media.edit' ? request.input.parameters : request.input;
            const position = await beginTurn(
              client,
              owner,
              request,
              'image',
              'prompt' in parameters ? parameters.prompt : '',
            );
            if (position.replay) return { id: position.replay.task_id!, created: false };
            const job = await write(client);
            if (!job.created) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
            await insertTurn(
              client,
              owner,
              request,
              position,
              'image',
              request.kind === 'media.edit'
                ? editSnapshot(request, job.id)
                : await imageSnapshot(client, owner, job.id),
            );
            return job;
          },
          signal,
        );
    },
    video(
      owner: string,
      request: Extract<Submission, { kind: 'video.generate' }> | EditRequest,
    ): AdmissionTransaction<{ jobId: string; created: boolean }> {
      return (write, signal) =>
        transaction(
          pool,
          async (client) => {
            const position = await beginTurn(
              client,
              owner,
              request,
              'video',
              request.kind === 'media.edit' ? '' : request.input.parameters.prompt,
            );
            if (position.replay) return { jobId: position.replay.task_id!, created: false };
            const job = await write(client);
            if (!job.created) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
            await insertTurn(
              client,
              owner,
              request,
              position,
              'video',
              request.kind === 'media.edit'
                ? editSnapshot(request, job.jobId)
                : await videoSnapshot(client, owner, job.jobId),
            );
            return job;
          },
          signal,
        );
    },
    media(owner: string, request: EditRequest) {
      return async (client: PoolClient, jobId: string) => {
        const media =
          request.input.operation === 'video.frame_extract'
            ? 'image'
            : sourceMedia(request.input.operation);
        const position = await beginTurn(client, owner, request, media, '');
        if (position.replay) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
        await insertTurn(
          client,
          owner,
          request,
          position,
          media,
          editSnapshot(request, jobId),
          'compute.media',
        );
      };
    },
    async local(owner: string, request: EditRequest, assetId: string, objects: AssetObjectStore) {
      const {
        rows: [upload],
      } = await pool.query<{ rawKey: string; size: number; content_type: string }>(
        `
        SELECT raw_key AS "rawKey",size_bytes::int AS size,content_type FROM mio_assets
        WHERE owner_id=$1 AND id=$2 AND state='ready' AND raw_key IS NOT NULL`,
        [owner, assetId],
      );
      if (!upload) throw new HttpError(404, 'ASSET_NOT_FOUND');
      if (upload.content_type !== 'image/png') throw new HttpError(409, 'ASSET_SOURCE_CHANGED');
      const proof = upload.size < 46 ? null : await inspectBrowserPng(objects, upload);
      if (!proof)
        throw new HttpError(400, 'IMAGE_INPUT_INVALID', undefined, {
          publicMessage: '请上传有效的 PNG 编辑结果',
        });

      return transaction(pool, async (client) => {
        const position = await beginTurn(client, owner, request, 'image', '');
        if (position.replay) return;
        await insertTurn(
          client,
          owner,
          request,
          position,
          'image',
          editSnapshot(request, null),
          'local',
        );
        // insertTurn holds the owner's asset lock until commit. A second claim cannot race the handoff.
        const { rows } = await client.query<{ direct: boolean }>(
          `
          SELECT (
            (a.staging_key='mio/staging/'||a.id OR (a.staging_key=a.raw_key AND a.expires_at>a.created_at))
            AND a.raw_key LIKE 'mio/raw/'||a.id||'/%'
            AND NOT EXISTS(SELECT 1 FROM mio_personal_uploads u WHERE u.owner_id=a.owner_id AND u.asset_id=a.id)
            AND EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id
              AND h.asset_id=a.id AND ${ordinaryUploadSQL})
          ) AS direct FROM mio_assets a
          WHERE a.owner_id=$1 AND a.id=$2 AND a.state='ready' AND a.raw_key=$3
            AND a.size_bytes=$4 AND a.content_type='image/png' FOR UPDATE`,
          [owner, assetId, proof.rawKey, proof.size],
        );
        if (!rows[0]) throw new HttpError(409, 'ASSET_SOURCE_CHANGED');
        if (!rows[0].direct) throw new HttpError(409, 'UPLOAD_ORIGIN_REQUIRED');
        await registerAssetHistory(
          client,
          {
            ownerId: owner,
            producerKind: 'creation.local_edit',
            businessTaskId: position.turnId,
            outputIndex: 0,
            assetId,
            mediaType: 'image',
            completedAt: utcISOString(),
            outputKind: 'edit',
            displayPrompt: null,
            transcript: null,
            sourceLabel: request.input.operation === 'image.crop' ? '图片裁剪' : '图片翻转',
            sourceSnapshot: request.input,
            context: { contextType: 'workbench' },
            width: proof.width,
            height: proof.height,
            durationSeconds: null,
          },
          { ownerLocked: true },
        );
        await handoffAssetBootstrap(client, owner, [assetId], { ownerLocked: true });
      });
    },
    stageAudio(owner: string, request: Extract<Submission, { kind: 'audio.generate' }>) {
      return transaction(pool, async (client) => {
        const position = await beginTurn(client, owner, request, 'audio', request.input.text);
        if (position.replay) return null;
        const { modelRef, voiceRef, text, segments, params } = request.input;
        await insertTurn(client, owner, request, position, 'audio', {
          taskId: null,
          input: {
            modelRef,
            voiceRef,
            text,
            ...(segments && { segments }),
            mode: 'standard',
            parameters: params,
          },
          expectedCount: 1,
          references: [],
        });
        return position;
      });
    },
    rejectAudio(owner: string, { turnId, sessionId }: Position) {
      return transaction(pool, async (client) => {
        await session(client, owner, sessionId, true);
        await client.query(
          'DELETE FROM mio_creation_turns WHERE owner_id=$1 AND id=$2 AND task_id IS NULL',
          [owner, turnId],
        );
        await client.query(
          `DELETE FROM mio_creation_sessions WHERE owner_id=$1 AND id=$2
          AND NOT EXISTS(SELECT 1 FROM mio_creation_turns WHERE session_id=$2)`,
          [owner, sessionId],
        );
      });
    },
    async attachAudio(
      owner: string,
      jobs: readonly { requestId: string; turnId: string; jobId: string; input: object }[],
    ) {
      await transaction(pool, async (client) => {
        // Lock sessions in a stable order before linking. The following statement then sees
        // any newer admissions committed while this batch waited for those locks.
        const { rows } = await client.query<{
          session_id: string;
          sequence: number;
          text: string | null;
          accepted: string;
        }>(
          `WITH pending AS (
            SELECT t.id,j."jobId",j.input ${visibleTurns}
            JOIN jsonb_to_recordset($2::jsonb) j("requestId" uuid,"turnId" uuid,"jobId" uuid,input jsonb)
              ON t.request_id=j."requestId" AND t.id=j."turnId"
            WHERE t.owner_id=$1 AND t.task_id IS NULL AND t.task_kind='audio'
            ORDER BY s.id FOR UPDATE OF s
          ), linked AS (
            UPDATE mio_creation_turns t SET task_id=p."jobId",input_snapshot=p.input
            FROM pending p WHERE t.id=p.id AND t.task_id IS NULL
            RETURNING t.session_id,t.sequence,t.created_at,t.input_snapshot->>'text' AS text
          )
          SELECT DISTINCT ON (session_id) session_id,sequence,text,
            (max(created_at) OVER (PARTITION BY session_id))::text AS accepted
          FROM linked ORDER BY session_id,sequence DESC`,
          [owner, JSON.stringify(jobs)],
        );
        if (!rows.length) return;
        const updates = rows.map(({ text, ...row }) => ({
          ...row,
          title: text?.trim() ? defaultTitle('audio', text) : null,
        }));
        await client.query(
          `UPDATE mio_creation_sessions s SET last_accepted_at=greatest(s.last_accepted_at,l.accepted),
            title=CASE WHEN s.session_type='normal' AND NOT s.title_customized AND l.title IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM mio_creation_turns newer WHERE newer.session_id=s.id AND newer.sequence>l.sequence
                  AND (newer.task_id IS NOT NULL OR newer.task_kind='local')
              ) THEN l.title ELSE s.title END
          FROM jsonb_to_recordset($2::jsonb) l(session_id uuid,sequence integer,accepted timestamptz,title text)
          WHERE s.id=l.session_id AND s.owner_id=$1`,
          [owner, JSON.stringify(updates)],
        );
      });
    },
  };
}
