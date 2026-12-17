import type { Pool, PoolClient } from 'pg';
import { HttpError } from '@mio/foundation/errors';
import { createId } from '@mio/foundation/identifiers';
import { utcISOString } from '@mio/foundation/time';
import type { MediaType, HistoryState } from '../asset-library/contracts.ts';
import {
  addAssetHolders,
  handoffAssetBootstrap,
  lockAssetOwner,
} from '../asset-library/references.ts';
import { transaction } from '../generations/transaction.ts';
import type { AdmissionTransaction } from '../generations/transaction.ts';
import type { GenerationRequest } from '../generations/image/execution.ts';
import { projectWorkbenchImageParameters } from '../generations/image/contracts.ts';
import { imageRecoverableSQL } from '../generations/image/store.ts';
import type { ImageAdmissionResult } from '../generations/image/store.ts';
import type { VideoJobCommand, VideoCheckpoint } from '../generations/video/execution.ts';
import { publicVideoParameters } from '../generations/video/business.ts';
import type { VideoJobView, VideoAssetReference } from '../generations/video/contracts.ts';
import type { sessionPage, turnPage, Submission } from './input.ts';

export type CreationPool = Pool;
type Session = { id: string; title: string; lastAcceptedAt: string; createdAt: string };
type Reference = VideoAssetReference | { materialId: string; mediaType?: MediaType };
export interface TurnRow {
  id: string;
  sessionId: string;
  sequence: number;
  requestId: string;
  mediaType: MediaType;
  taskId: string | null;
  expectedCount: number;
  input: Record<string, unknown> & { references?: Reference[] };
  createdAt: Date;
}

const sessionFields = `id,title,to_char(last_accepted_at AT TIME ZONE 'UTC',
  'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "lastAcceptedAt",
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"`;
const turnFields = `t.id,t.session_id AS "sessionId",t.sequence,t.request_id AS "requestId",
  t.media_type AS "mediaType",t.task_id AS "taskId",t.expected_count AS "expectedCount",
  t.input_snapshot AS input,t.created_at AS "createdAt"`;
const joinedTurns = `FROM mio_creation_turns t JOIN mio_creation_sessions s
  ON s.id=t.session_id AND s.owner_id=t.owner_id`;
const visibleTurns = `${joinedTurns} AND s.deleted_at IS NULL`;
const activeStates = "('accepted','submitted','processing','materializing','unknown')";
const activeTasks = `(t.task_id IS NULL OR
  (t.media_type='image' AND EXISTS (SELECT 1 FROM mio_image_jobs i
    WHERE i.owner_id=t.owner_id AND i.id=t.task_id AND i.state IN ${activeStates})) OR
  (t.media_type='video' AND EXISTS (SELECT 1 FROM mio_video_jobs v
    WHERE v.owner_id=t.owner_id AND v.id=t.task_id AND v.state IN ${activeStates})) OR
  (t.media_type='audio' AND t.task_id=ANY($3::uuid[])))`;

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
  const id = submission.sessionId;
  let sessionId: string;
  if (id === undefined) {
    const { rows } = await client.query<{ total: number }>(
      'SELECT count(*)::int AS total FROM mio_creation_sessions WHERE owner_id=$1 AND deleted_at IS NULL',
      [owner],
    );
    if (rows[0]!.total >= 100) throw new HttpError(409, 'SESSION_LIMIT_REACHED');
    sessionId = createId();
    await client.query(
      `INSERT INTO mio_creation_sessions(id,owner_id,title,last_accepted_at)
      VALUES($1,$2,$3,clock_timestamp())`,
      [sessionId, owner, defaultTitle(media, text)],
    );
  } else {
    if (!(await session(client, owner, id, true))) throw new HttpError(409, 'SESSION_DELETED');
    sessionId = id;
  }
  const { rows } = await client.query<{ sequence: number }>(
    `SELECT COALESCE(max(sequence),0)+1 AS sequence
     FROM mio_creation_turns WHERE session_id=$1`,
    [sessionId],
  );
  return { sessionId, sequence: rows[0]!.sequence, turnId: createId() } as const;
}

async function existing(db: Pool | PoolClient, owner: string, submission: Submission) {
  const { rows } = await db.query<{ task_id: string | null; input_hash: string; deleted: boolean }>(
    `SELECT t.task_id,t.input_hash,s.deleted_at IS NOT NULL AS deleted ${joinedTurns}
    WHERE t.owner_id=$1 AND t.request_id=$2`,
    [owner, submission.requestId],
  );
  const row = rows[0];
  if (row?.deleted) throw new HttpError(409, 'SESSION_DELETED');
  if (row && row.input_hash !== submission.hash) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
  return row;
}

type Position = { sessionId: string; turnId: string; sequence: number };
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
) {
  const { turnId, sessionId, sequence } = position;
  await client.query(
    `WITH added AS (
      INSERT INTO mio_creation_turns
        (id,session_id,owner_id,sequence,request_id,input_hash,media_type,task_id,expected_count,input_snapshot,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp())
      RETURNING created_at,task_id
    ) UPDATE mio_creation_sessions SET last_accepted_at=added.created_at FROM added
      WHERE id=$2 AND owner_id=$3 AND added.task_id IS NOT NULL`,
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
    ],
  );
  const assetIds = job.references.flatMap((ref) => ('assetId' in ref ? [ref.assetId] : []));
  if (assetIds.length) {
    await addAssetHolders(client, owner, [{ type: 'creation_turn_input', id: turnId, assetIds }]);
    await handoffAssetBootstrap(client, owner, assetIds, { ownerLocked: true });
  }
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

export function creationStore(pool: Pool) {
  return {
    async facts(owner: string, ids: string[]) {
      // A completion can commit between separate reads of job state and sparse history slots.
      const { rows } = await pool.query<JobFacts & { outputs: Output[] }>(
        `
        SELECT t.id AS turn_id,j.state AS image_state,v.state AS video_state,
          CASE WHEN t.media_type='video' THEN v.error_code
            WHEN j.state<>'processing' THEN j.error_code END AS error_code,
          CASE WHEN t.media_type='video' THEN v.error_message
            WHEN j.state<>'processing' THEN j.error_message END AS error_message,
          ${imageRecoverableSQL} AS image_recoverable,x.phase,x.checkpoint,
          ARRAY(SELECT output_index FROM mio_video_outputs WHERE job_id=v.id AND phase='registered') AS registered,
          (SELECT jsonb_object_agg(output_index,error_code) FROM mio_video_outputs
            WHERE job_id=v.id AND error_code IS NOT NULL) AS errors,
          COALESCE((SELECT json_agg(h) FROM (
            SELECT id,state,output_index,asset_id,width,height,duration_seconds
            FROM mio_asset_history
            WHERE owner_id=t.owner_id AND producer_kind=t.media_type
              AND business_task_id=t.task_id::text AND output_index<t.expected_count
          ) h),'[]'::json) AS outputs
        ${visibleTurns}
        LEFT JOIN mio_image_jobs j ON t.media_type='image' AND j.id=t.task_id AND j.owner_id=t.owner_id
        LEFT JOIN mio_image_executions e ON e.job_id=j.id
        LEFT JOIN mio_video_jobs v ON t.media_type='video' AND v.id=t.task_id AND v.owner_id=t.owner_id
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
        `UPDATE mio_creation_sessions SET title=$3
        WHERE owner_id=$1 AND id=$2 AND deleted_at IS NULL RETURNING ${sessionFields}`,
        [owner, id, title],
      );
      if (!rows[0]) throw new HttpError(404, 'SESSION_NOT_FOUND');
      return rows[0];
    },
    async pendingAudioRequests(owner: string, id: string) {
      const { rows } = await pool.query<{ request_id: string }>(
        `SELECT t.request_id ${visibleTurns}
         WHERE t.owner_id=$1 AND t.session_id=$2 AND t.media_type='audio' AND t.task_id IS NULL`,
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
          WHERE t.owner_id=$1 AND t.session_id=$2 AND ${activeTasks} LIMIT 1`,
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
      const { rows } = await pool.query<TurnRow & { input_hash: string; deleted: boolean }>(
        `SELECT ${turnFields},t.input_hash,s.deleted_at IS NOT NULL AS deleted ${joinedTurns}
        WHERE t.owner_id=$1 AND t.${byRequest ? 'request_id' : 'id'}=$2`,
        [owner, byRequest ? key.requestId : key.id],
      );
      const row = rows[0];
      if (!row) {
        // A direct job may have replayed before the session's persistence callback ran.
        if (submitted) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
        throw new HttpError(404, 'TURN_NOT_FOUND');
      }
      if (row.deleted) {
        if (submitted) throw new HttpError(409, 'SESSION_DELETED');
        throw new HttpError(404, 'TURN_NOT_FOUND');
      }
      if (submitted && row.input_hash !== key.hash)
        throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
      return row;
    },
    async session(owner: string, id: string) {
      const row = await session(pool, owner, id);
      if (!row) throw new HttpError(404, 'TURN_NOT_FOUND');
      return row;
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
      if (!previous && submission.sessionId && !(await session(pool, owner, submission.sessionId)))
        throw new HttpError(409, 'SESSION_DELETED');
      return previous;
    },
    image(
      owner: string,
      request: Extract<Submission, { kind: 'image.generate' }>,
    ): AdmissionTransaction<ImageAdmissionResult> {
      return (write, signal) =>
        transaction(
          pool,
          async (client) => {
            const position = await beginTurn(client, owner, request, 'image', request.input.prompt);
            if (position.replay) return { id: position.replay.task_id!, created: false };
            const job = await write(client);
            if (!job.created) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT');
            await insertTurn(
              client,
              owner,
              request,
              position,
              'image',
              await imageSnapshot(client, owner, job.id),
            );
            return job;
          },
          signal,
        );
    },
    video(
      owner: string,
      request: Extract<Submission, { kind: 'video.generate' }>,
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
              request.input.parameters.prompt,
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
              await videoSnapshot(client, owner, job.jobId),
            );
            return job;
          },
          signal,
        );
    },
    stageAudio(owner: string, request: Extract<Submission, { kind: 'audio.generate' }>) {
      return transaction(pool, async (client) => {
        const position = await beginTurn(client, owner, request, 'audio', request.input.text);
        if (position.replay) return null;
        const { modelRef, voiceRef, text, params } = request.input;
        await insertTurn(client, owner, request, position, 'audio', {
          taskId: null,
          input: { modelRef, voiceRef, text, mode: 'standard', parameters: params },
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
      await pool.query(
        `WITH linked AS (
        UPDATE mio_creation_turns t SET task_id=j."jobId",input_snapshot=j.input
          FROM jsonb_to_recordset($2::jsonb) j("requestId" uuid,"turnId" uuid,"jobId" uuid,input jsonb)
          WHERE t.owner_id=$1 AND t.request_id=j."requestId" AND t.id=j."turnId" AND t.task_id IS NULL AND t.media_type='audio'
          RETURNING t.session_id,t.created_at
        ) UPDATE mio_creation_sessions s SET last_accepted_at=greatest(s.last_accepted_at,l.accepted)
          FROM (SELECT session_id,max(created_at) AS accepted FROM linked GROUP BY session_id) l
          WHERE s.id=l.session_id AND s.owner_id=$1`,
        [owner, JSON.stringify(jobs)],
      );
    },
  };
}
