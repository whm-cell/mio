import { isDeepStrictEqual } from 'node:util';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { linkOfficialVoices } from '../audio/voices/official.ts';
import type { PlatformRouteRecord } from '../providers/contracts.ts';
import { AUDIO_ROUTES, resolveAudioRoute } from '../providers/onelink/audio.ts';
import { AdminError } from './contracts.ts';
import type { AdminAccountView, AdminSettingsQuery } from './contracts.ts';
import type { VoiceBinding, VoiceInput, VoicePatch, prepareVoicePreview } from './voice-library.ts';

type VoiceState = VoiceInput & {
  published: boolean;
  models: VoiceBinding[];
  hasPreview: boolean;
  hasSample: boolean;
};
type VoiceRow = VoiceState & {
  id: string;
  updatedAt: Date;
  linkedCount: number;
  unlinkedCount: number;
  unlinkedReasons: { reason: string; count: number }[];
};

// Discovery holds SHARE while waiting for a provider. TTS locks that provider before
// reading catalog and voice rows. Take the write lock before either row to avoid a cycle.
export const voiceWriteLock = 'LOCK TABLE mio_official_voices IN ROW EXCLUSIVE MODE';

// This projection also supplies audit snapshots. It must never contain audio bytes or account data.
const voiceStateColumns = `
  v.upstream_id AS "upstreamId",v.name,v.language,v.accent,v.gender,v.age,v.style,v.description,
  v.tags,v.published,v.preview_data IS NOT NULL AS "hasPreview",v.sample_data IS NOT NULL AS "hasSample",
  COALESCE((SELECT jsonb_agg(jsonb_build_object('modelId',c.raw_model_id,
      'catalogModelKey',c.model_key,'evidence',m.evidence)
      ORDER BY c.raw_model_id) FROM mio_official_voice_models m JOIN mio_provider_catalog_models c
      ON c.model_key=m.catalog_model_key WHERE m.voice_id=v.id), '[]') AS models`;

// Count references independently of bindings so a second model cannot double the count.
async function readVoices(db: AdminSettingsQuery, id?: string) {
  const { rows } = await db.query<VoiceRow>(
    `WITH selected AS (
      SELECT v.id, ${voiceStateColumns}, v.updated_at AS "updatedAt"
      FROM mio_official_voices v WHERE ($1::uuid IS NULL OR v.id=$1)
    ), reasons AS (
      SELECT o.id, CASE
        WHEN v.official_voice_id=o.id THEN NULL
        WHEN NOT o.published THEN '未发布'
        WHEN NOT v.present OR v.deleted_at IS NOT NULL OR v.clone_status<>'ready' THEN '停用 / 已删除'
        WHEN v.official_voice_id IS NOT NULL THEN '身份冲突'
        ELSE '原型号尚未核清' END AS reason, count(*)::integer AS n
      FROM selected o JOIN mio_provider_voices v ON v.upstream_id=o."upstreamId" AND v.source='system'
      JOIN mio_provider_configs p ON p.id=v.provider_id AND p.provider_type='onelink'
      GROUP BY o.id,reason
    ), counts AS (
      SELECT id, sum(n) FILTER(WHERE reason IS NULL)::integer AS linked,
        sum(n) FILTER(WHERE reason IS NOT NULL)::integer AS unlinked,
        jsonb_agg(jsonb_build_object('reason',reason,'count',n) ORDER BY reason)
          FILTER(WHERE reason IS NOT NULL) AS reasons
      FROM reasons GROUP BY id
    )
    SELECT o.*,
      COALESCE(s.linked,0) AS "linkedCount",COALESCE(s.unlinked,0) AS "unlinkedCount",
      COALESCE(s.reasons,'[]') AS "unlinkedReasons"
    FROM selected o LEFT JOIN counts s USING (id) ORDER BY o."updatedAt" DESC,o.id DESC`,
    [id ?? null],
  );
  return rows.map((row) => ({ ...row, updatedAt: row.updatedAt.toISOString() }));
}

async function readVoice(db: AdminSettingsQuery, id: string) {
  const voice = (await readVoices(db, id))[0];
  if (!voice) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
  return voice;
}

async function modelOptions(db: AdminSettingsQuery, ids?: string[]) {
  const { rows } = await db.query<{
    modelId: string;
    catalogModelKey: string;
    name: string;
    visible: boolean;
    route: PlatformRouteRecord | null;
  }>(
    `SELECT c.raw_model_id AS "modelId",c.model_key AS "catalogModelKey",
       COALESCE(NULLIF(c.display_label,''),c.raw_model_id) AS name,
       c.user_visible AS visible,to_jsonb(r) AS route
     FROM mio_provider_catalog_models c LEFT JOIN mio_provider_model_routes r
       ON r.provider_type=c.provider_type AND r.raw_model_id=c.raw_model_id
       AND r.operation=$1 AND r.driver=$2 AND r.vendor='minimax' AND r.classification='voice'
     WHERE c.provider_type='onelink' AND ($3::text[] IS NULL OR c.raw_model_id=ANY($3))
       AND (r.raw_model_id IS NOT NULL OR EXISTS (
         SELECT 1 FROM mio_official_voice_models m WHERE m.catalog_model_key=c.model_key))
     ORDER BY c.raw_model_id`,
    [AUDIO_ROUTES.tts.operation, AUDIO_ROUTES.tts.driver, ids ?? null],
  );
  return rows.map(({ modelId, catalogModelKey, name, visible, route }) => ({
    modelId,
    catalogModelKey,
    name,
    enabled: visible && !!route && !!resolveAudioRoute(route, 'tts'),
  }));
}

export async function readVoiceLibrary(db: AdminSettingsQuery) {
  const [items, models] = await Promise.all([readVoices(db), modelOptions(db)]);
  return { items, models };
}

export async function readVoicePreview(db: AdminSettingsQuery, id: string) {
  const { rows } = await db.query<{ preview_data: Buffer | null }>(
    'SELECT preview_data FROM mio_official_voices WHERE id=$1',
    [id],
  );
  if (!rows[0]) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
  if (!rows[0].preview_data) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'VOICE_PREVIEW_NOT_FOUND');
  return rows[0].preview_data;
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
) {
  const { rows } = await client.query<{ id: string; upstream_id: string }>(
    `WITH incoming AS (
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS i("upstreamId" text,name text,language text,
         accent text,gender text,age text,style text,description text,tags jsonb)
     ), added AS (
       INSERT INTO mio_official_voices(upstream_id,name,language,accent,gender,age,style,description,tags)
       SELECT "upstreamId",name,language,accent,gender,age,style,description,tags
       FROM incoming ORDER BY "upstreamId" COLLATE "C" ON CONFLICT(upstream_id) DO NOTHING
       RETURNING id,upstream_id
     ), logged AS (
       INSERT INTO mio_admin_audit_logs(id,actor_id,actor_name,action,target_id,summary,after_state)
       SELECT gen_random_uuid(),$2,$3,'voice.create',a.id::text,'Created official voice',
         to_jsonb(i) || '{"models":[],"published":false,"hasPreview":false,"hasSample":false}'::jsonb
       FROM added a JOIN incoming i ON i."upstreamId" COLLATE "C"=a.upstream_id
     )
     SELECT id,upstream_id FROM added`,
    [JSON.stringify(voices), actor.id, actor.username],
  );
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

async function replaceBindings(
  client: AdminSettingsQuery,
  id: string,
  bindings: VoiceBinding[],
  existing: ReadonlyMap<string, string>,
) {
  const options = await modelOptions(
    client,
    bindings.map(({ modelId }) => modelId),
  );
  if (
    options.length !== bindings.length ||
    options.some((m) => !m.enabled && !existing.has(m.catalogModelKey))
  )
    throw new AdminError(HTTP_STATUS.CONFLICT, 'VOICE_MODEL_UNAVAILABLE');
  await client.query('DELETE FROM mio_official_voice_models WHERE voice_id=$1', [id]);
  if (bindings.length)
    await client.query(
      `INSERT INTO mio_official_voice_models(voice_id,catalog_model_key,evidence)
     SELECT $1,m."catalogModelKey",m.evidence
     FROM jsonb_to_recordset($2::jsonb) AS m("catalogModelKey" uuid,evidence text)`,
      [id, JSON.stringify(bindings)],
    );
}

export async function updateVoice(
  client: AdminSettingsQuery,
  actor: AdminAccountView,
  id: string,
  patch: VoicePatch,
) {
  await client.query(voiceWriteLock);
  // The same raw ID may have been recreated while an editor was open. Check the reviewed
  // catalog identity under lock even when the submission otherwise looks unchanged.
  if (patch.models?.length) {
    const locked = await client.query<{ raw_model_id: string; model_key: string }>(
      `SELECT raw_model_id,model_key FROM mio_provider_catalog_models
       WHERE provider_type='onelink' AND raw_model_id=ANY($1::text[])
       ORDER BY raw_model_id COLLATE "C" FOR SHARE`,
      [patch.models.map(({ modelId }) => modelId)],
    );
    const keys = new Map(locked.rows.map((row) => [row.raw_model_id, row.model_key]));
    if (patch.models.some(({ modelId, catalogModelKey }) => keys.get(modelId) !== catalogModelKey))
      throw new AdminError(HTTP_STATUS.CONFLICT, 'VOICE_MODEL_UNAVAILABLE');
  }
  await client.query('SELECT id FROM mio_official_voices WHERE id=$1 FOR NO KEY UPDATE', [id]);
  const before = (
    await client.query<VoiceState>(
      `SELECT ${voiceStateColumns} FROM mio_official_voices v WHERE v.id=$1`,
      [id],
    )
  ).rows[0];
  if (!before) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
  const previous = new Map(
    before.models.map(({ catalogModelKey, evidence }) => [catalogModelKey, evidence]),
  );
  const bindingsChanged =
    patch.models &&
    (patch.models.length !== previous.size ||
      patch.models.some(
        ({ catalogModelKey, evidence }) => previous.get(catalogModelKey) !== evidence,
      ));
  const next = { ...before, ...patch };
  if (!bindingsChanged) next.models = before.models;
  if (next.published && !next.models.length)
    throw new AdminError(HTTP_STATUS.CONFLICT, 'VOICE_MODEL_REQUIRED');
  if (isDeepStrictEqual(before, next)) return readVoice(client, id);
  if (bindingsChanged) await replaceBindings(client, id, next.models, previous);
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
  if (next.published && (!before.published || bindingsChanged))
    await linkOfficialVoices(client, { voiceId: id });
  const action =
    before.published === next.published
      ? 'voice.update'
      : next.published
        ? 'voice.publish'
        : 'voice.unpublish';
  const saved = await readVoice(client, id);
  await audit(client, actor, id, action, before, { ...next, models: saved.models });
  return saved;
}

export async function replaceVoicePreview(
  client: AdminSettingsQuery,
  actor: AdminAccountView,
  id: string,
  preview: Awaited<ReturnType<typeof prepareVoicePreview>>,
) {
  await client.query(voiceWriteLock);
  const current = await client.query<{
    previewVersion: string | null;
    hasPreview: boolean;
    hasSample: boolean;
  }>(
    `SELECT preview_version AS "previewVersion",preview_data IS NOT NULL AS "hasPreview",
      sample_data IS NOT NULL AS "hasSample" FROM mio_official_voices WHERE id=$1 FOR NO KEY UPDATE`,
    [id],
  );
  const before = current.rows[0];
  if (!before) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
  const previewVersion = createId();
  await client.query(
    `UPDATE mio_official_voices SET preview_data=$2,sample_data=$3,sample_duration_ms=$4,
       preview_version=$5,updated_at=clock_timestamp() WHERE id=$1`,
    [id, preview.mp3, preview.sample, preview.durationMs, previewVersion],
  );
  await audit(client, actor, id, 'voice.preview', before, {
    previewVersion,
    hasPreview: true,
    hasSample: !!preview.sample,
    playbackAuthorized: true,
    generationAuthorized: preview.generationAuthorized,
  });
  return readVoice(client, id);
}

/** Caller holds the catalog row. Concurrent deletions of the same voice's other models
 * must serialize on the voice, then recheck the remaining bindings before FK cascade. */
export async function guardVoiceModelRemoval(
  client: AdminSettingsQuery,
  actor: AdminAccountView,
  key: string,
) {
  const affected = await client.query(
    `SELECT v.id FROM mio_official_voices v JOIN mio_official_voice_models m ON m.voice_id=v.id
     WHERE m.catalog_model_key=$1 ORDER BY v.id FOR NO KEY UPDATE OF v`,
    [key],
  );
  if (!affected.rows.length) return;
  const conflict = await client.query(
    `SELECT 1 FROM mio_official_voices v JOIN mio_official_voice_models m ON m.voice_id=v.id
     WHERE v.published AND m.catalog_model_key=$1 AND NOT EXISTS (
       SELECT 1 FROM mio_official_voice_models other WHERE other.voice_id=v.id AND other.catalog_model_key<>$1)
     LIMIT 1`,
    [key],
  );
  if (conflict.rows.length) throw new AdminError(HTTP_STATUS.CONFLICT, 'VOICE_MODEL_REQUIRED');
  await client.query(
    `WITH affected AS (
       UPDATE mio_official_voices v SET updated_at=clock_timestamp() FROM mio_official_voice_models m
       WHERE m.voice_id=v.id AND m.catalog_model_key=$1 RETURNING v.id
     ), bindings AS (
       SELECT a.id, m.catalog_model_key,
         jsonb_build_object('modelId',c.raw_model_id,'catalogModelKey',c.model_key,'evidence',m.evidence) AS binding
       FROM affected a JOIN mio_official_voice_models m ON m.voice_id=a.id
       JOIN mio_provider_catalog_models c ON c.model_key=m.catalog_model_key
     )
     INSERT INTO mio_admin_audit_logs
       (id,actor_id,actor_name,action,target_id,summary,before_state,after_state,created_at)
     SELECT gen_random_uuid(),$2,$3,'voice.update',id::text,'Removed deleted model from official voice',
       jsonb_build_object('models',jsonb_agg(binding ORDER BY binding->>'modelId')),
       jsonb_build_object('models',COALESCE(jsonb_agg(binding ORDER BY binding->>'modelId')
         FILTER (WHERE catalog_model_key<>$1),'[]')),clock_timestamp()
     FROM bindings GROUP BY id`,
    [key, actor.id, actor.username],
  );
}
