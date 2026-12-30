import { isDeepStrictEqual } from 'node:util';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { linkOfficialVoices } from '../audio/voices/official.ts';
import type { OfficialPreview, Recording } from '../audio/voices/contracts.ts';
import { AdminError } from './contracts.ts';
import type { AdminAccountView, AdminSettingsQuery } from './contracts.ts';
import type { VoiceInput, VoicePatch } from './voice-library.ts';

type VoiceState = VoiceInput & { published: boolean; hasPreview: boolean; hasSample: boolean };

export type VoiceSyncScope = 'catalog' | 'previews' | 'all';
export type VoiceSyncStatus = 'running' | 'succeeded' | 'partial' | 'failed';
export type VoiceSyncProgress = {
  phase: 'catalog' | 'previews' | 'done';
  processed: number;
  total: number | null;
};
export type VoiceSyncError = {
  upstreamId: string;
  stage: 'catalog' | 'preview';
  code: string;
  message: string;
};
export type VoiceSyncSummary = {
  catalogFetched: number;
  created: number;
  enriched: number;
  previewsBackfilled: number;
  samplesBackfilled: number;
  skipped: number;
  failed: number;
  errors: VoiceSyncError[];
};
export type VoiceSyncJob = {
  id: string;
  scope: VoiceSyncScope;
  status: VoiceSyncStatus;
  actorName: string;
  progress: VoiceSyncProgress;
  summary: VoiceSyncSummary | null;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
};
export type VoiceSyncJobOptions = Record<string, unknown>;
export type VoiceSyncJobUpdate = {
  status?: VoiceSyncStatus;
  progress?: VoiceSyncProgress;
  summary?: VoiceSyncSummary | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  leaseUntil?: Date;
  finishedAt?: Date | null;
};
export type VoiceCatalogItem = {
  upstreamId: string;
  name: string | null;
  description?: string | readonly string[] | null;
  descriptions?: readonly string[];
};
export type VoicePreviewTarget = {
  id: string;
  upstreamId: string;
  hasPreview: boolean;
};

type VoiceSyncJobRow = {
  id: string;
  scope: VoiceSyncScope;
  status: VoiceSyncStatus;
  actor_name: string;
  progress: VoiceSyncProgress;
  summary: VoiceSyncSummary | null;
  error_code: string | null;
  error_message: string | null;
  started_at: Date;
  finished_at: Date | null;
};

function voiceSyncJobView(row: VoiceSyncJobRow): VoiceSyncJob {
  return {
    id: row.id,
    scope: row.scope,
    status: row.status,
    actorName: row.actor_name,
    progress: row.progress,
    summary: row.summary,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    startedAt: row.started_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
  };
}

function normalizeDescription(
  value: VoiceCatalogItem['description'],
  descriptions?: readonly string[],
): string | null {
  const source = value === undefined ? descriptions : value;
  const parts = (Array.isArray(source) ? source : [source])
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
  const unique = [...new Set(parts)];
  if (!unique.length) return null;
  return Array.from(unique.join('\n')).slice(0, 2000).join('');
}

// Audit snapshots never include storage keys or account data.
const voiceStateColumns = `
  upstream_id AS "upstreamId",name,language,accent,gender,age,style,description,
  tags,published,preview_key IS NOT NULL AS "hasPreview",sample_key IS NOT NULL AS "hasSample"`;

async function readVoices(db: AdminSettingsQuery, id?: string) {
  const { rows } = await db.query<VoiceState & { id: string; updatedAt: Date }>(
    `SELECT id, ${voiceStateColumns}, updated_at AS "updatedAt" FROM mio_official_voices
     WHERE ($1::uuid IS NULL OR id=$1) ORDER BY updated_at DESC,id DESC`,
    [id ?? null],
  );
  return rows.map((row) => ({ ...row, updatedAt: row.updatedAt.toISOString() }));
}

async function readVoice(db: AdminSettingsQuery, id: string) {
  const voice = (await readVoices(db, id))[0];
  if (!voice) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
  return voice;
}

export async function readVoiceLibrary(db: AdminSettingsQuery) {
  return { items: await readVoices(db) };
}

const voiceSyncJobColumns = `
  id,scope,status,actor_name,progress,summary,error_code,error_message,started_at,finished_at`;

export async function readVoiceSyncJob(db: AdminSettingsQuery, id: string): Promise<VoiceSyncJob> {
  const result = await db.query<VoiceSyncJobRow>(
    `SELECT ${voiceSyncJobColumns} FROM mio_admin_voice_sync_jobs WHERE id=$1`,
    [id],
  );
  const row = result.rows[0];
  if (!row) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'VOICE_SYNC_NOT_FOUND');
  return voiceSyncJobView(row);
}

export async function readLatestVoiceSyncJob(db: AdminSettingsQuery): Promise<VoiceSyncJob | null> {
  const result = await db.query<VoiceSyncJobRow>(
    `SELECT ${voiceSyncJobColumns} FROM mio_admin_voice_sync_jobs
     ORDER BY created_at DESC,id DESC LIMIT 1`,
  );
  return result.rows[0] ? voiceSyncJobView(result.rows[0]) : null;
}

export async function createVoiceSyncJob(
  client: AdminSettingsQuery,
  actor: AdminAccountView,
  scope: VoiceSyncScope,
  options: VoiceSyncJobOptions,
): Promise<VoiceSyncJob> {
  await client.query(
    `UPDATE mio_admin_voice_sync_jobs
     SET status='failed',error_code='VOICE_SYNC_LEASE_EXPIRED',
       finished_at=now(),updated_at=now()
     WHERE status='running' AND lease_until < now()`,
  );
  let result;
  try {
    result = await client.query<VoiceSyncJobRow>(
      `INSERT INTO mio_admin_voice_sync_jobs
         (scope,status,actor_id,actor_name,lease_until,options,progress)
       VALUES($1,'running',$2,$3,now()+interval '60 seconds',$4::jsonb,
         '{"phase":"catalog","processed":0,"total":null}'::jsonb)
       RETURNING ${voiceSyncJobColumns}`,
      [scope, actor.id, actor.username, JSON.stringify(options)],
    );
  } catch (error) {
    const pgError = error as { code?: string; constraint?: string };
    if (pgError.code === '23505' && pgError.constraint === 'mio_admin_voice_sync_running_idx')
      throw new AdminError(HTTP_STATUS.CONFLICT, 'VOICE_SYNC_IN_PROGRESS');
    throw error;
  }
  await client.query(
    `DELETE FROM mio_admin_voice_sync_jobs
     WHERE status <> 'running' AND id NOT IN (
       SELECT id FROM mio_admin_voice_sync_jobs
       WHERE status <> 'running'
       ORDER BY finished_at DESC NULLS LAST,updated_at DESC,id DESC LIMIT 50
     )`,
  );
  return voiceSyncJobView(result.rows[0]!);
}

export async function updateVoiceSyncJob(
  client: AdminSettingsQuery,
  id: string,
  patch: VoiceSyncJobUpdate,
): Promise<VoiceSyncJob> {
  const assignments: string[] = [];
  const values: unknown[] = [id];
  const add = (sql: string, value: unknown) => {
    values.push(value);
    assignments.push(`${sql}=$${values.length}`);
  };
  if (patch.status !== undefined) add('status', patch.status);
  if (patch.progress !== undefined) add('progress', JSON.stringify(patch.progress));
  if (patch.summary !== undefined)
    add('summary', patch.summary === null ? null : JSON.stringify(patch.summary));
  if (patch.errorCode !== undefined) add('error_code', patch.errorCode);
  if (patch.errorMessage !== undefined) add('error_message', patch.errorMessage);
  if (patch.leaseUntil !== undefined) add('lease_until', patch.leaseUntil);
  if (patch.finishedAt !== undefined) add('finished_at', patch.finishedAt);
  assignments.push('updated_at=now()');
  const result = await client.query<VoiceSyncJobRow>(
    `UPDATE mio_admin_voice_sync_jobs SET ${assignments.join(',')}
     WHERE id=$1 AND status='running' AND lease_until >= now()
     RETURNING ${voiceSyncJobColumns}`,
    values,
  );
  const row = result.rows[0];
  if (!row) throw new AdminError(HTTP_STATUS.CONFLICT, 'VOICE_SYNC_LEASE_LOST');
  return voiceSyncJobView(row);
}

export async function renewVoiceSyncLease(client: AdminSettingsQuery, id: string): Promise<void> {
  const result = await client.query<{ id: string }>(
    `UPDATE mio_admin_voice_sync_jobs SET lease_until=now()+interval '60 seconds',updated_at=now()
     WHERE id=$1 AND status='running' AND lease_until >= now()
     RETURNING id`,
    [id],
  );
  if (!result.rows.length) throw new AdminError(HTTP_STATUS.CONFLICT, 'VOICE_SYNC_LEASE_LOST');
}

export async function cancelVoiceSyncJob(client: AdminSettingsQuery, id: string): Promise<void> {
  await client.query(
    `UPDATE mio_admin_voice_sync_jobs
     SET status='failed',error_code='VOICE_SYNC_CANCELLED',
       error_message=NULL,finished_at=now(),updated_at=now()
     WHERE id=$1 AND status='running'`,
    [id],
  );
}

export async function expireVoiceSyncJob(
  client: AdminSettingsQuery,
  id: string,
): Promise<VoiceSyncJob | null> {
  const result = await client.query<VoiceSyncJobRow>(
    `UPDATE mio_admin_voice_sync_jobs
     SET status='failed',error_code='VOICE_SYNC_LEASE_LOST',
       error_message='Voice sync lease lost',finished_at=now(),updated_at=now()
     WHERE id=$1 AND status='running' AND lease_until < now()
     RETURNING ${voiceSyncJobColumns}`,
    [id],
  );
  return result.rows[0] ? voiceSyncJobView(result.rows[0]) : null;
}

export async function reconcileVoiceCatalog(
  client: AdminSettingsQuery,
  actor: AdminAccountView,
  items: readonly VoiceCatalogItem[],
): Promise<{ created: number; enriched: number; skipped: number }> {
  const incoming = new Map<
    string,
    { upstreamId: string; name: string; description: string | null }
  >();
  let skipped = 0;
  for (const item of items) {
    const upstreamId = item.upstreamId.trim();
    if (!upstreamId) {
      skipped += 1;
      continue;
    }
    if (incoming.has(upstreamId)) {
      skipped += 1;
      continue;
    }
    incoming.set(upstreamId, {
      upstreamId,
      name: item.name?.trim() || upstreamId,
      description: normalizeDescription(item.description, item.descriptions),
    });
  }
  if (!incoming.size) return { created: 0, enriched: 0, skipped };
  const values = [...incoming.values()];
  const inserted = await client.query<{ id: string; upstream_id: string }>(
    `WITH incoming AS (
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS i("upstreamId" text,name text,description text)
     ), added AS (
       INSERT INTO mio_official_voices(upstream_id,name,description,tags,published)
       SELECT "upstreamId",name,description,'[]'::jsonb,false FROM incoming
       ORDER BY "upstreamId" COLLATE "C"
       ON CONFLICT (upstream_id) DO NOTHING
       RETURNING id,upstream_id
     ), logged AS (
       INSERT INTO mio_admin_audit_logs
         (id,actor_id,actor_name,action,target_id,summary,after_state)
       SELECT gen_random_uuid(),$2,$3,'voice.create',a.id,'Created official voice from catalog',
         jsonb_build_object('upstreamId',i."upstreamId",'name',i.name,'description',i.description,
           'published',false,'hasPreview',false,'hasSample',false)
       FROM added a JOIN incoming i ON i."upstreamId"=a.upstream_id
     )
     SELECT id,upstream_id FROM added`,
    [JSON.stringify(values), actor.id, actor.username],
  );
  await client.query(
    `SELECT id,upstream_id,description FROM mio_official_voices
     WHERE upstream_id=ANY($1::text[]) ORDER BY upstream_id COLLATE "C" FOR NO KEY UPDATE`,
    [values.map((item) => item.upstreamId)],
  );
  const enriched = await client.query<{ id: string }>(
    `WITH incoming AS (
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS i("upstreamId" text,description text)
     ), changed AS (
       UPDATE mio_official_voices AS voice
       SET description=incoming.description,updated_at=clock_timestamp()
       FROM incoming
       WHERE voice.upstream_id=incoming."upstreamId"
         AND voice.description IS NULL AND incoming.description IS NOT NULL
       RETURNING voice.id,voice.description
     ), logged AS (
       INSERT INTO mio_admin_audit_logs
         (id,actor_id,actor_name,action,target_id,summary,before_state,after_state)
       SELECT gen_random_uuid(),$2,$3,'voice.update',changed.id,'Enriched voice description',
         '{"description":null}'::jsonb,jsonb_build_object('description',changed.description)
       FROM changed
     )
     SELECT id FROM changed`,
    [JSON.stringify(values), actor.id, actor.username],
  );
  return {
    created: inserted.rows.length,
    enriched: enriched.rows.length,
    skipped: skipped + values.length - inserted.rows.length - enriched.rows.length,
  };
}

export async function listVoicePreviewTargets(
  db: AdminSettingsQuery,
  ids: readonly string[] | null,
  maxVoices: number,
): Promise<VoicePreviewTarget[]> {
  const result = ids
    ? await db.query<{ id: string; upstreamId: string; hasPreview: boolean }>(
        `SELECT id,upstream_id AS "upstreamId",preview_key IS NOT NULL AS "hasPreview"
         FROM mio_official_voices WHERE id=ANY($1::uuid[]) ORDER BY updated_at DESC,id DESC`,
        [ids],
      )
    : await db.query<{ id: string; upstreamId: string; hasPreview: boolean }>(
        `SELECT id,upstream_id AS "upstreamId",preview_key IS NOT NULL AS "hasPreview"
         FROM mio_official_voices WHERE preview_key IS NULL ORDER BY updated_at DESC,id DESC LIMIT $1`,
        [maxVoices],
      );
  return result.rows;
}

export async function readVoicePreview(db: AdminSettingsQuery, id: string) {
  const { rows } = await db.query<Recording>(
    'SELECT preview_key AS key,preview_etag AS etag,preview_sha256 AS sha256,preview_size AS "sizeBytes" FROM mio_official_voices WHERE id=$1',
    [id],
  );
  if (!rows[0]) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
  if (!rows[0].key) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'VOICE_PREVIEW_NOT_FOUND');
  return rows[0];
}

export async function readVoiceAudit(db: AdminSettingsQuery, id: string) {
  const { rows } = await db.query<{
    actorName: string;
    action: string;
    createdAt: Date;
    before: unknown;
    after: unknown;
  }>(
    `SELECT a.actor_name AS "actorName", a.action, a.created_at AS "createdAt",
        a.before_state AS "before", a.after_state AS "after"
     FROM mio_official_voices o LEFT JOIN mio_admin_audit_logs a ON a.target_id=o.id::text
       AND a.action IN ('voice.create','voice.update','voice.publish','voice.unpublish','voice.preview')
     WHERE o.id=$1 ORDER BY a.created_at DESC,a.id DESC`,
    [id],
  );
  if (!rows.length) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
  return {
    items: rows
      .filter((row) => row.action)
      .map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
  };
}

export async function insertVoices(
  client: AdminSettingsQuery,
  actor: AdminAccountView,
  voices: VoiceInput[],
  published = false,
) {
  const { rows } = await client.query<{ id: string; upstream_id: string }>(
    `WITH incoming AS (
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS i("upstreamId" text,name text,language text,
         accent text,gender text,age text,style text,description text,tags jsonb)
     ), added AS (
       INSERT INTO mio_official_voices(upstream_id,name,language,accent,gender,age,style,description,tags,published)
       SELECT "upstreamId",name,language,accent,gender,age,style,description,tags,$4::boolean
       FROM incoming ORDER BY "upstreamId" COLLATE "C" ON CONFLICT(upstream_id) DO NOTHING
       RETURNING id,upstream_id
     ), logged AS (
       INSERT INTO mio_admin_audit_logs(id,actor_id,actor_name,action,target_id,summary,after_state)
       SELECT gen_random_uuid(),$2,$3,'voice.create',a.id::text,'Created official voice',
         to_jsonb(i) || jsonb_build_object('published',$4::boolean,'hasPreview',false,'hasSample',false)
       FROM added a JOIN incoming i ON i."upstreamId" COLLATE "C"=a.upstream_id
     )
     SELECT id,upstream_id FROM added`,
    [JSON.stringify(voices), actor.id, actor.username, published],
  );
  if (published && rows.length)
    await linkOfficialVoices(client, { voiceIds: rows.map((r) => r.id) });
  return new Map(rows.map((row) => [row.upstream_id, row.id]));
}

export async function createVoice(
  client: AdminSettingsQuery,
  actor: AdminAccountView,
  voice: VoiceInput,
) {
  const id = (await insertVoices(client, actor, [voice])).get(voice.upstreamId);
  if (!id) throw new AdminError(HTTP_STATUS.CONFLICT, 'VOICE_ALREADY_EXISTS');
  return readVoice(client, id);
}

async function audit(
  client: AdminSettingsQuery,
  actor: AdminAccountView,
  id: string,
  action: 'voice.update' | 'voice.publish' | 'voice.unpublish' | 'voice.preview',
  before: object,
  after: object,
) {
  await client.query(
    `INSERT INTO mio_admin_audit_logs
       (id,actor_id,actor_name,action,target_id,summary,before_state,after_state,created_at)
     VALUES($1,$2,$3,$4,$5,$4,$6,$7,clock_timestamp())`,
    [createId(), actor.id, actor.username, action, id, before, after],
  );
}

export async function publishVoices(
  client: AdminSettingsQuery,
  actor: AdminAccountView,
  ids: string[],
  published: boolean,
) {
  const { rows } = await client.query<{ id: string; published: boolean }>(
    'SELECT id,published FROM mio_official_voices WHERE id=ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
    [ids],
  );
  if (rows.length !== ids.length) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
  const changed = rows.filter((row) => row.published !== published).map((row) => row.id);
  if (changed.length) {
    await client.query(
      `WITH updated AS (
         UPDATE mio_official_voices SET published=$2,updated_at=clock_timestamp()
         WHERE id=ANY($1::uuid[]) RETURNING id
       )
       INSERT INTO mio_admin_audit_logs (id,actor_id,actor_name,action,target_id,summary,before_state,after_state,created_at)
       SELECT gen_random_uuid(),$3,$4,$5,id::text,$5,
         jsonb_build_object('published',NOT $2::boolean),jsonb_build_object('published',$2::boolean),clock_timestamp()
       FROM updated`,
      [
        changed,
        published,
        actor.id,
        actor.username,
        published ? 'voice.publish' : 'voice.unpublish',
      ],
    );
    if (published) await linkOfficialVoices(client, { voiceIds: changed });
  }
  return { updated: changed.length };
}

export async function updateVoice(
  client: AdminSettingsQuery,
  actor: AdminAccountView,
  id: string,
  patch: VoicePatch,
) {
  const before = (
    await client.query<VoiceState>(
      `SELECT ${voiceStateColumns} FROM mio_official_voices WHERE id=$1 FOR NO KEY UPDATE`,
      [id],
    )
  ).rows[0];
  if (!before) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
  const next = { ...before, ...patch };
  if (isDeepStrictEqual(before, next)) return readVoice(client, id);
  await client.query(
    `UPDATE mio_official_voices SET name=$2,language=$3,accent=$4,gender=$5,age=$6,style=$7,
       description=$8,tags=$9,published=$10,updated_at=clock_timestamp() WHERE id=$1`,
    [
      id,
      next.name,
      next.language,
      next.accent,
      next.gender,
      next.age,
      next.style,
      next.description,
      JSON.stringify(next.tags),
      next.published,
    ],
  );
  if (next.published && !before.published) await linkOfficialVoices(client, { voiceIds: [id] });
  const action =
    before.published === next.published
      ? 'voice.update'
      : next.published
        ? 'voice.publish'
        : 'voice.unpublish';
  const saved = await readVoice(client, id);
  await audit(client, actor, id, action, before, next);
  return saved;
}

export async function replaceVoicePreview(
  client: AdminSettingsQuery,
  actor: AdminAccountView,
  id: string,
  { preview, sample }: OfficialPreview,
  onlyIfMissing = false,
) {
  const current = await client.query<{
    previewVersion: string | null;
    keys: string[];
    hasPreview: boolean;
    hasSample: boolean;
  }>(
    `SELECT preview_version AS "previewVersion",preview_key IS NOT NULL AS "hasPreview",
      array_remove(ARRAY[preview_key,sample_key],NULL) AS keys,
      sample_key IS NOT NULL AS "hasSample" FROM mio_official_voices WHERE id=$1 FOR NO KEY UPDATE`,
    [id],
  );
  const row = current.rows[0];
  if (!row) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
  const { keys, ...before } = row;
  if (onlyIfMissing && row.hasPreview)
    return { voice: await readVoice(client, id), previousKeys: [], skipped: true };
  const previewVersion = createId();
  await client.query(
    `UPDATE mio_official_voices SET preview_version=$2,preview_key=$3,preview_etag=$4,
       preview_sha256=$5,preview_size=$6,preview_duration_ms=$7,
       sample_key=$8,sample_etag=$9,sample_sha256=$10,sample_size=$11,sample_duration_ms=$12,
       updated_at=clock_timestamp() WHERE id=$1`,
    [
      id,
      previewVersion,
      preview.key,
      preview.etag,
      preview.sha256,
      preview.sizeBytes,
      preview.durationMs,
      sample?.key,
      sample?.etag,
      sample?.sha256,
      sample?.sizeBytes,
      sample?.durationMs,
    ],
  );
  await audit(client, actor, id, 'voice.preview', before, {
    previewVersion,
    hasPreview: true,
    hasSample: !!sample,
  });
  return { voice: await readVoice(client, id), previousKeys: keys };
}
