import type { Recording } from './contracts.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { VoiceError } from './contracts.ts';
import { linkOfficialVoices, unlinkedOfficialVoices } from './official.ts';
import { AUDIO_ROUTES } from '../../providers/onelink/audio.ts';
import { VOICE_DRIVER, VOICE_OPERATION, VOICE_PATH } from '../../providers/onelink/voices.ts';
import type { AudioAdmission } from '../contracts.ts';
import type { VoiceFilterOptions, VoiceFilters, VoiceRow } from './contracts.ts';
import { voiceAgeFilterMatch } from './age.ts';

/** Narrow access to the existing provider-owned pool/transaction, without a second pool or pg adapter. */
type VoiceQuery = <Row extends object>(sql: string, values?: unknown[]) => Promise<{ rows: Row[] }>;
export interface VoiceCatalogState {
  status: 'running' | 'connected' | 'failed' | 'empty';
  errorCode: string | null;
  succeededAt: string | null;
  current: boolean;
  stale: boolean;
}
const currentProvider = `c.enabled AND c.credential_auth_state<>'rejected'
  AND c.catalog_credential_version=c.credential_version`;

function currentModelRoute(whitelist: boolean) {
  return `m.membership_state='current'
    AND m.catalog_version=c.catalog_version AND m.credential_version=c.credential_version
    AND m.unavailable_reason IS NULL AND r.enabled AND r.vendor='minimax'
    AND r.classification='voice' AND r.edit_path IS NULL AND r.query_path_template IS NULL
    AND r.request_defaults='{}'::jsonb AND r.output_spec='{}'::jsonb AND r.capability_metadata='{}'::jsonb
    AND COALESCE(cat.user_visible,${!whitelist})
    AND NOT EXISTS(SELECT 1 FROM mio_provider_model_preferences p WHERE p.provider_id=c.id
      AND p.raw_model_id=m.raw_model_id AND p.usage='voice' AND NOT p.enabled)`;
}

const routeJoin = `JOIN mio_provider_model_routes r
  ON r.raw_model_id=m.raw_model_id COLLATE "C" AND r.provider_type=c.provider_type
  LEFT JOIN mio_provider_catalog_models cat
  ON cat.provider_type=c.provider_type AND cat.raw_model_id=m.raw_model_id COLLATE "C"`;

/** Both readers bind owner at $1; owned builds any exact predicate from its local bind slots. */
function routeReadiness(whitelist: boolean, exact = '') {
  return `WITH owned_provider AS MATERIALIZED (
    SELECT id,owner_id,provider_type,enabled,credential_auth_state,catalog_credential_version,
      credential_version,catalog_version FROM mio_provider_configs WHERE owner_id=$1
  ), tts_models AS MATERIALIZED (
    SELECT m.provider_id,array_agg(m.model_key ORDER BY m.model_key) AS keys FROM owned_provider c
    JOIN mio_provider_models m ON m.provider_id=c.id ${routeJoin}
    WHERE ${currentProvider} AND ${currentModelRoute(whitelist)} ${exact}
      AND r.operation='${AUDIO_ROUTES.tts.operation}' AND r.driver='${AUDIO_ROUTES.tts.driver}'
      AND r.submit_path='${AUDIO_ROUTES.tts.path}'
    GROUP BY m.provider_id
  ), dynamic_catalog_ready AS MATERIALIZED (
    SELECT s.provider_id,s.succeeded_seq FROM owned_provider c
    JOIN mio_provider_voice_catalogs s ON s.provider_id=c.id
    WHERE s.credential_version=c.credential_version AND s.catalog_version=c.catalog_version
      AND EXISTS(SELECT 1 FROM mio_provider_models m ${routeJoin}
        WHERE m.provider_id=c.id AND ${currentModelRoute(whitelist)}
          AND m.model_key=s.model_key AND m.raw_model_id=s.raw_model_id
          AND r.declaration_version=s.declaration_version
          AND r.operation='${VOICE_OPERATION}' AND r.driver='${VOICE_DRIVER}'
          AND r.submit_path='${VOICE_PATH}' AND r.param_spec='{}'::jsonb)
  )`;
}

const admittedShotJoin = `LEFT JOIN mio_official_voices o ON o.id=v.official_voice_id
    LEFT JOIN tts_models compatible ON compatible.provider_id=v.provider_id`;
const officialJoin = `${admittedShotJoin} AND (v.official_voice_id IS NULL OR o.published)`;

// The list, preview and all new video-reference uses share the exact same owner
// and model predicates. $1 is the owner, $2 the requested local voice UUIDs.
export function eligibleOfficialVoices(whitelist: boolean, exact = false) {
  return `${routeReadiness(whitelist, exact ? 'AND m.model_key=$3::uuid' : '')},
    eligible_official AS (
      SELECT v.id,v.official_voice_id FROM mio_provider_voices v
      JOIN tts_models m ON m.provider_id=v.provider_id
      JOIN mio_official_voices o ON o.id=v.official_voice_id AND o.published
      WHERE v.id=ANY($2::uuid[]) AND v.present AND v.deleted_at IS NULL AND v.clone_status='ready'
    )`;
}

function voiceColumns() {
  const tts = `(compatible.keys IS NOT NULL AND (v.official_voice_id IS NOT NULL
    OR v.registration_model_key IS NULL OR v.registration_model_key=ANY(compatible.keys)))`;
  return `v.id,v.upstream_id,v.source,COALESCE(o.name,v.name) AS name,
    CASE WHEN o.id IS NULL THEN v.descriptions WHEN o.description IS NULL THEN '[]'::jsonb
       ELSE jsonb_build_array(o.description) END AS descriptions,
    v.favorite,v.preview_asset_id,v.registration_model_key,v.official_voice_id,
    o.language,o.accent,o.gender,o.age,o.style,compatible.keys AS model_keys,
    (o.preview_version IS NOT NULL AND o.published) AS has_preview,
    v.clone_status,coalesce(o.tags,v.tags) AS tags,v.notes,v.error_code,
    CASE WHEN v.source='voice_cloning' AND v.clone_status='failed' THEN
      (SELECT j.error_message FROM mio_audio_jobs j WHERE j.id=v.local_clone_job_id
        AND j.owner_id=c.owner_id AND j.kind='clone' AND j.status='failed')
    END AS error_message,
    (v.clone_status='ready' AND ${tts}) AS generation_available,
    COALESCE(v.present AND v.clone_status='ready' AND ${currentProvider} AND (CASE WHEN v.source='system' THEN ${tts}
      ELSE EXISTS(SELECT 1 FROM mio_audio_jobs cj WHERE cj.id=v.local_clone_job_id
        AND cj.kind='clone' AND cj.owner_id=c.owner_id AND cj.upstream_voice_id=v.upstream_id
        AND cj.admission->>'providerConfigId'=c.id::text
        AND cj.admission->>'credentialVersion'=c.credential_version::text)
        OR EXISTS(SELECT 1 FROM dynamic_catalog_ready s
          WHERE s.provider_id=c.id AND v.seen_seq=s.succeeded_seq) END),false) AS available,
    to_char(v.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
    to_char(v.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time`;
}

export function createVoiceStore(query: VoiceQuery, whitelist = false) {
  const columns = voiceColumns();
  const readiness = routeReadiness(whitelist);
  return {
    async localCount(owner: string) {
      const row = (
        await query<{ count: number }>(
          `SELECT count(v.id)::integer AS count FROM mio_provider_configs c
           LEFT JOIN mio_provider_voices v ON v.provider_id=c.id AND v.present AND v.deleted_at IS NULL
             AND (v.official_voice_id IS NULL OR EXISTS(SELECT 1 FROM mio_official_voices o
               WHERE o.id=v.official_voice_id AND o.published))
           WHERE c.owner_id=$1`,
          [owner],
        )
      ).rows[0];
      return row?.count ?? 0;
    },
    async list(owner: string, filters: VoiceFilters) {
      const { search, source, favorite, limit, before } = filters;
      const escaped = search.replace(/[\\%_]/g, '\\$&');
      const ageMatch = voiceAgeFilterMatch(filters.age);
      // Page and freshness come from one MVCC statement; no window of cross-credential readiness.
      const readPage = () =>
        query<{
          catalog: VoiceCatalogState;
          items: VoiceRow[];
          total: number;
          filterOptions?: VoiceFilterOptions;
          pendingProviderId?: string;
        }>(
          `${readiness}, visible AS MATERIALIZED (
            SELECT ${columns},greatest(v.updated_at,o.updated_at) AS modified
            FROM owned_provider c JOIN mio_provider_voices v ON v.provider_id=c.id
            ${officialJoin}
            WHERE v.present AND v.deleted_at IS NULL AND (v.official_voice_id IS NULL OR o.published)
          ), scoped AS MATERIALIZED (
            SELECT * FROM visible v WHERE ($3::text IS NULL OR v.source=$3)
              AND ($8::uuid IS NULL OR CASE WHEN v.official_voice_id IS NULL
                  THEN v.registration_model_key IS NULL OR v.registration_model_key=$8
                  ELSE $8=ANY(v.model_keys) END)
          ), matching AS MATERIALIZED (
            SELECT * FROM scoped v WHERE ($2::text='' OR v.name ILIKE '%'||$2||'%' OR v.upstream_id ILIKE '%'||$2||'%'
              OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(v.descriptions) d WHERE d ILIKE '%'||$2||'%'))
              AND ($4::boolean IS NULL OR v.favorite=$4)
              AND ($9::text IS NULL OR v.language=$9) AND ($10::text IS NULL OR v.accent=$10)
              AND ($11::text IS NULL OR v.gender=$11)
              AND ($12::text[] IS NULL OR v.age = ANY($12::text[])
                OR (cardinality($13::text[]) > 0 AND v.age IS NOT NULL
                  AND lower(v.age) = ANY($13::text[])))
          )
          SELECT jsonb_build_object('status',CASE WHEN count(*)>0 THEN 'connected' ELSE 'empty' END,
            'errorCode',NULL,'succeededAt',max(modified),'current',count(*)>0,'stale',false) AS catalog,
            CASE WHEN $5::timestamptz IS NULL AND ($3::text IS NULL OR $3='system') THEN (
              SELECT p.id ${unlinkedOfficialVoices} AND p.owner_id=$1
                AND EXISTS(SELECT 1 FROM tts_models t WHERE t.provider_id=p.id) LIMIT 1
            ) END AS "pendingProviderId",
            (SELECT count(*)::int FROM matching) AS total,
            CASE WHEN $5::timestamptz IS NULL THEN (
              SELECT jsonb_build_object(
                'languages',COALESCE(array_agg(DISTINCT language ORDER BY language) FILTER(WHERE language IS NOT NULL),'{}'),
                'accents',COALESCE(array_agg(DISTINCT accent ORDER BY accent) FILTER(WHERE accent IS NOT NULL),'{}'),
                'genders',COALESCE(array_agg(DISTINCT gender ORDER BY gender) FILTER(WHERE gender IS NOT NULL),'{}'),
                'ages',COALESCE(array_agg(DISTINCT age ORDER BY age) FILTER(WHERE age IS NOT NULL),'{}'))
              FROM scoped
            ) END AS "filterOptions",
            COALESCE((SELECT jsonb_agg(item ORDER BY item.cursor_time DESC,item.id DESC) FROM
              (SELECT * FROM matching v WHERE $5::timestamptz IS NULL OR (v.cursor_time::timestamptz,v.id)<($5::timestamptz,$6::uuid)
               ORDER BY v.cursor_time DESC,v.id DESC LIMIT $7) item),'[]'::jsonb) AS items
          FROM visible`,
          [
            owner,
            escaped,
            source,
            favorite,
            before?.time ?? null,
            before?.id ?? null,
            limit + 1,
            filters.modelKey ?? null,
            filters.language ?? null,
            filters.accent ?? null,
            filters.gender ?? null,
            ageMatch.values,
            ageMatch.lowered ?? [],
          ],
        );
      let row = (await readPage()).rows[0];
      // Discovery and publication may overlap, or the first TTS route may be enabled later.
      if (row?.pendingProviderId) {
        await linkOfficialVoices({ query }, { providerId: row.pendingProviderId });
        row = (await readPage()).rows[0];
      }
      return (
        row ?? {
          catalog: {
            status: 'empty' as const,
            errorCode: null,
            succeededAt: null,
            current: false,
            stale: false,
          },
          items: [],
          total: 0,
        }
      );
    },
    async owned(owner: string, id: string, admission?: AudioAdmission, use?: 'admitted-shot') {
      const values: unknown[] = [owner, id];
      const bind = (value: unknown) => `$${values.push(value)}`;
      const exact = admission
        ? `AND m.model_key=${bind(admission.modelKey)}::uuid
           AND r.declaration_version=${bind(admission.adaptationVersion)}::integer`
        : '';
      const provider = admission
        ? `AND c.id=${bind(admission.providerConfigId)}::uuid
           AND c.credential_version=${bind(admission.credentialVersion)}::integer
           AND c.catalog_version=${bind(admission.catalogVersion)}::integer`
        : '';
      // Only a previously accepted, server-frozen shot may finish after unpublishing.
      const join = use === 'admitted-shot' && admission ? admittedShotJoin : officialJoin;
      const row = (
        await query<VoiceRow>(
          `${routeReadiness(whitelist, exact)}
         SELECT ${columns}
         FROM mio_provider_voices v JOIN owned_provider c ON c.id=v.provider_id
         ${join}
         WHERE c.owner_id=$1 AND v.id=$2 AND v.deleted_at IS NULL ${provider}`,
          values,
        )
      ).rows[0];
      if (!row) throw new VoiceError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
      if (admission) {
        if (row.clone_status !== 'ready')
          throw new VoiceError(HTTP_STATUS.CONFLICT, 'VOICE_UNAVAILABLE');
        if (!row.available || !row.generation_available || !row.upstream_id)
          throw new VoiceError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
      }
      return row;
    },
    async preview(owner: string, id: string) {
      const row = (
        await query<Recording>(
          `${eligibleOfficialVoices(whitelist)}
          SELECT o.preview_key AS key,o.preview_etag AS etag,o.preview_sha256 AS sha256,o.preview_size AS "sizeBytes" FROM eligible_official v
          JOIN mio_official_voices o ON o.id=v.official_voice_id WHERE o.preview_version IS NOT NULL`,
          [owner, [id]],
        )
      ).rows[0];
      if (!row) throw new VoiceError(404, 'VOICE_NOT_FOUND');
      return row;
    },
    async favorite(owner: string, id: string, favorite: boolean) {
      const row = (
        await query<{ id: string }>(
          `UPDATE mio_provider_voices v SET favorite=$3,updated_at=now() FROM mio_provider_configs c
         WHERE v.provider_id=c.id AND c.owner_id=$1 AND v.id=$2 AND v.deleted_at IS NULL RETURNING v.id`,
          [owner, id, favorite],
        )
      ).rows[0];
      if (!row) throw new VoiceError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
    },
  };
}
export type VoiceStore = ReturnType<typeof createVoiceStore>;
