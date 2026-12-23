import { isDeepStrictEqual } from 'node:util';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { linkOfficialVoices } from '../audio/voices/official.ts';
import type { OfficialPreview, Recording } from '../audio/voices/contracts.ts';
import { AdminError } from './contracts.ts';
import type { AdminAccountView, AdminSettingsQuery } from './contracts.ts';
import type { VoiceInput, VoicePatch } from './voice-library.ts';

type VoiceState = VoiceInput & { published: boolean; hasPreview: boolean; hasSample: boolean };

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
