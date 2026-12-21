import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { HOME_EXAMPLE_OWNER_ID as system } from './contracts.ts';
import type { MediaPool, Slot } from './contracts.ts';
import type { ExampleRuntime } from './jobs.ts';
import { clearExample, enqueuePublish, type PublishInput } from './slots.ts';

export interface CandidateQuery {
  kind: Slot;
  q: string;
  limit: number;
  cursor?: { micros: string; id: string };
}

async function candidates(
  pool: MediaPool,
  userId: string,
  { kind, q, limit, cursor }: CandidateQuery,
) {
  const [table, active] =
    kind === 'canvas'
      ? ['mio_canvas_projects', 'p.archived_at IS NULL']
      : ['mio_drama_projects', "p.status='active'"];
  const { rows } = await pool.query<{
    projectId: string;
    name: string;
    updatedAt: Date;
    isCurrentSourceExample: boolean;
    micros: string;
  }>(
    `SELECT p.id AS "projectId",p.name,p.updated_at AS "updatedAt",
       (extract(epoch FROM p.updated_at)*1000000)::bigint AS micros,
       EXISTS (SELECT 1 FROM mio_home_examples e WHERE e.slot=$2 AND e.source_owner_id=p.owner_id
         AND e.source_project_id=p.id) AS "isCurrentSourceExample"
     FROM ${table} p WHERE p.owner_id=$1 AND ${active}
       AND strpos(lower(p.name),lower($3))>0
       AND ($4::bigint IS NULL OR ((extract(epoch FROM p.updated_at)*1000000)::bigint,p.id)<($4,$5::uuid))
     ORDER BY p.updated_at DESC,p.id DESC LIMIT $6`,
    [userId, kind, q, cursor?.micros, cursor?.id, limit + 1],
  );
  // Retain database microseconds in the seek key even when display timestamps round to milliseconds.
  const last = rows[limit - 1];
  return {
    items: rows.slice(0, limit).map(({ projectId, name, updatedAt, isCurrentSourceExample }) => ({
      projectId,
      name,
      updatedAt,
      isCurrentSourceExample,
    })),
    nextCursor: rows.length > limit && last ? last.micros + '.' + last.projectId : null,
  };
}

interface CardRow {
  slot: Slot;
  revision: number;
  title: string;
  raw_key: string | null;
  content_type: string | null;
}
const coverJoin = `LEFT JOIN mio_assets a ON a.id=e.cover_asset_id AND a.owner_id=$1
 AND a.state='ready' AND a.content_type LIKE 'image/%' AND NOT EXISTS(
 SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key AND g.state IN ('pending','deleting','deleted'))`;

function card({ objects }: ExampleRuntime, row: CardRow) {
  const { slot, revision, title, raw_key, content_type } = row;
  const coverUrl = raw_key && content_type ? objects.originalUrl!(raw_key, content_type) : null;
  return { slot, revision, title, coverUrl };
}

export async function readCards(runtime: ExampleRuntime) {
  const { rows } = await runtime.pool.query<CardRow>(
    `SELECT e.slot,e.revision,e.title,a.raw_key,a.content_type FROM mio_home_examples e ${coverJoin}`,
    [system],
  );
  function view(slot: Slot) {
    const row = rows.find((item) => item.slot === slot);
    return row ? card(runtime, row) : null;
  }
  return { canvas: view('canvas'), drama: view('drama') };
}

export interface PublishJob {
  jobId: string;
  slot: Slot;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  errorCode: string | null;
}

interface ManagedRow extends CardRow {
  sourceOwnerId: string;
  sourceProjectId: string;
  updatedBy: string;
  updatedAt: Date;
}
type ManagementResult = (ManagedRow | { slot: Slot; revision: null }) & { job: PublishJob | null };

async function readManagement(runtime: ExampleRuntime) {
  // One statement observes the slot switch and the associated job completion together.
  const { rows } = await runtime.pool.query<ManagementResult>(
    `SELECT s.slot,e.revision,e.title,a.raw_key,a.content_type,e.source_owner_id AS "sourceOwnerId",
       e.source_project_id AS "sourceProjectId", e.updated_by AS "updatedBy",e.updated_at AS "updatedAt",
       CASE WHEN j.id IS NOT NULL THEN jsonb_build_object('jobId',j.id,'slot',j.slot,
           'status',j.status,'errorCode',j.error_code) END AS job
     FROM (VALUES ('canvas'), ('drama')) s(slot)
     LEFT JOIN mio_home_examples e ON e.slot=s.slot ${coverJoin}
     LEFT JOIN mio_home_example_jobs j ON j.slot=s.slot AND j.kind='publish' AND j.status IN ('pending','running')`,
    [system],
  );
  function entry(slot: Slot) {
    const row = rows.find((item) => item.slot === slot)!;
    if (row.revision === null) return { current: null, job: row.job };
    const { sourceOwnerId, sourceProjectId, updatedBy, updatedAt, job } = row;
    return {
      current: { ...card(runtime, row), sourceOwnerId, sourceProjectId, updatedBy, updatedAt },
      job,
    };
  }
  const canvas = entry('canvas');
  const drama = entry('drama');
  return {
    slots: { canvas: canvas.current, drama: drama.current },
    activeJobs: { canvas: canvas.job, drama: drama.job },
  };
}

export function createExampleManagement(runtime: ExampleRuntime, wake: () => void) {
  const { pool } = runtime;
  return {
    candidates: (userId: string, query: CandidateQuery) => candidates(pool, userId, query),
    read: () => readManagement(runtime),
    async publish(actorId: string, slot: Slot, input: PublishInput) {
      const queued = await enqueuePublish(pool, actorId, slot, input);
      wake();
      return queued;
    },
    async clear(slot: Slot, expectedRevision: number) {
      const cleared = await clearExample(pool, slot, expectedRevision);
      wake();
      return cleared;
    },
    async job(id: string) {
      const { rows } = await pool.query<PublishJob>(
        `SELECT id AS "jobId",slot,status,error_code AS "errorCode" FROM mio_home_example_jobs
          WHERE id=$1 AND kind='publish'`,
        [id],
      );
      if (!rows[0]) throw new HttpError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
      return rows[0];
    },
  };
}

export type ExampleManagement = ReturnType<typeof createExampleManagement>;
