import { modelDefaultUsages } from './contracts.ts';
import type { CredentialEnvelope } from './credentials.ts';
import type { SceneBindingRecord } from './scene-routing.ts';
import type {
  Discovery,
  ProviderView,
  ModelRecord,
  ModelPreference,
  PlatformCatalogModelRecord,
  PlatformDefaultTarget,
  PlatformRouteRecord,
  VerificationRecord,
} from './contracts.ts';

export interface ProviderRow extends CredentialEnvelope {
  id: string;
  owner_id: string;
  enabled: boolean;
  default_image_watermark: boolean;
  default_video_watermark: boolean;
  revision: number;
  credential_version: number;
  discovery: Discovery | null;
  catalog_version: number | null;
  catalog_credential_version: number | null;
  catalog_succeeded_at: Date | null;
  latest_refresh_seq: number;
  last_attempt_seq: number | null;
  last_attempt_credential_version: number | null;
  last_attempt_started_at: Date | null;
  last_attempt_finished_at: Date | null;
  last_attempt_status: 'running' | 'connected' | 'failed' | null;
  last_attempt_error_code: string | null;
  credential_auth_state: 'unchecked' | 'valid' | 'rejected';
}
interface ProviderModelData {
  models: ModelRecord[];
  preferences: ModelPreference[];
  routes: PlatformRouteRecord[];
  catalog_models: PlatformCatalogModelRecord[];
  verifications?: VerificationRecord[];
}

export type ProviderState = ProviderRow & ProviderModelData;
export type ProviderCatalogState = (ProviderState | ({ id: null } & ProviderModelData)) & {
  platform_defaults: PlatformDefaultTarget[];
  scene_bindings?: readonly SceneBindingRecord[];
};

export type ProviderSceneAccountRow = CredentialEnvelope &
  Pick<
    ProviderRow,
    | 'id'
    | 'enabled'
    | 'credential_auth_state'
    | 'credential_version'
    | 'default_image_watermark'
    | 'revision'
    | 'catalog_version'
  >;

export type ProviderSceneState = (ProviderSceneAccountRow | { id: null }) & {
  scene_bindings: readonly SceneBindingRecord[];
};

const providerOwnerSQL = `FROM (VALUES ('onelink'::text)) platform(provider_type)
  LEFT JOIN mio_provider_configs c ON c.owner_id=$1 AND c.provider_type=platform.provider_type`;

function sceneBindingsSQL(targetScene = false) {
  return `COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'scene_key', b.scene_key, 'enabled', b.enabled, 'revision', b.revision,
      'models', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'priority', m.priority, 'raw_model_id', m.raw_model_id, 'model_key', cat.model_key,
          'routes', COALESCE((
            SELECT jsonb_agg(r)
            FROM mio_provider_model_routes r
            WHERE r.provider_type=m.provider_type AND r.raw_model_id=m.raw_model_id${targetScene ? ' AND r.operation=$3' : ''}
          ),'[]')
        ) ORDER BY m.priority)
        FROM mio_provider_scene_binding_models m
        JOIN mio_provider_catalog_models cat USING (provider_type, raw_model_id)
        WHERE m.scene_key=b.scene_key AND m.provider_type=b.provider_type
      ),'[]')
    ) ORDER BY b.scene_key COLLATE "C")
    FROM mio_provider_scene_bindings b
    WHERE b.provider_type=platform.provider_type${targetScene ? ' AND b.scene_key=$2' : ''}
  ),'[]')`;
}

/** The same statement reads the account and one ordered binding with its required routes. */
export const providerSceneStateSQL = `SELECT c.id,c.enabled,c.credential_auth_state,c.credential_version,
  c.default_image_watermark,c.revision,c.catalog_version,
  c.cipher_format,c.master_key_id,c.nonce,c.ciphertext,c.auth_tag,
  ${sceneBindingsSQL(true)} AS scene_bindings
  ${providerOwnerSQL}`;

export const providerStateSQL = (includeCatalogDetails = true) => `SELECT c.*,
  COALESCE((SELECT jsonb_agg(m ORDER BY m.raw_model_id COLLATE "C",m.model_key)
    FROM mio_provider_models m WHERE m.provider_id=c.id),'[]') AS models,
  COALESCE((SELECT jsonb_agg(p) FROM mio_provider_model_preferences p WHERE p.provider_id=c.id),'[]') AS preferences,
  scoped.routes, scoped.catalog_models, scoped.platform_defaults${
    includeCatalogDetails
      ? `,
  ${sceneBindingsSQL()} AS scene_bindings,
  COALESCE((SELECT jsonb_agg(v) FROM mio_provider_model_verifications v WHERE v.provider_id=c.id),'[]') AS verifications`
      : ''
  }
  ${providerOwnerSQL}
  CROSS JOIN LATERAL (
    WITH defaults AS MATERIALIZED (
      SELECT usage,raw_model_id FROM mio_provider_platform_defaults
      WHERE provider_type=platform.provider_type
        AND usage IN (${modelDefaultUsages.map((usage) => `'${usage}'`).join(',')})
    ), catalog AS MATERIALIZED (
      SELECT cat.* FROM mio_provider_catalog_models cat
      WHERE cat.provider_type=platform.provider_type AND (
        (cat.user_visible AND EXISTS (
          SELECT 1 FROM mio_provider_model_routes r WHERE r.provider_type=cat.provider_type
            AND r.raw_model_id=cat.raw_model_id AND r.enabled AND r.operation NOT LIKE 'audio.%'
        )) OR cat.raw_model_id IN (SELECT raw_model_id FROM defaults) OR EXISTS (
          SELECT 1 FROM mio_provider_model_preferences p
          WHERE p.provider_id=c.id AND p.raw_model_id=cat.raw_model_id
        ) OR EXISTS (
          SELECT 1 FROM mio_provider_models m WHERE m.provider_id=c.id AND m.raw_model_id=cat.raw_model_id
        )
      )
    )
    SELECT
      COALESCE((SELECT jsonb_agg(d) FROM defaults d),'[]') AS platform_defaults,
      COALESCE((SELECT jsonb_agg(r ORDER BY r.raw_model_id COLLATE "C",r.operation)
        FROM mio_provider_model_routes r
        WHERE r.provider_type=platform.provider_type AND (
          r.raw_model_id IN (SELECT raw_model_id FROM catalog) OR (
            r.operation LIKE 'audio.%' AND EXISTS (
              SELECT 1 FROM mio_provider_models m WHERE m.provider_id=c.id AND m.raw_model_id=r.raw_model_id
            )
          )
        )),'[]') AS routes,
      COALESCE((SELECT jsonb_agg(cat ORDER BY cat.raw_model_id COLLATE "C") FROM catalog cat),'[]') AS catalog_models
  ) scoped`;

/** Resolve platform UUID first, then this owner's legacy row or exact legacy raw ID. */
export const providerModelStateSQL = `WITH config AS MATERIALIZED (
  SELECT id,owner_id,provider_type,enabled,default_image_watermark,default_video_watermark,
    revision,credential_version,cipher_format,master_key_id,nonce,ciphertext,auth_tag,
    catalog_version,catalog_credential_version,catalog_succeeded_at,latest_refresh_seq,
    last_attempt_seq,last_attempt_credential_version,last_attempt_started_at,last_attempt_finished_at,
    last_attempt_status,last_attempt_error_code,credential_auth_state,NULL::jsonb AS discovery
  FROM mio_provider_configs WHERE owner_id=$1
), platform_target AS MATERIALIZED (
  SELECT cat.raw_model_id FROM config c JOIN mio_provider_catalog_models cat
    ON cat.provider_type=c.provider_type AND cat.model_key=$2::uuid
), personal_target AS MATERIALIZED (
  SELECT m.* FROM mio_provider_models m JOIN platform_target p USING(raw_model_id)
    WHERE m.provider_id=(SELECT id FROM config)
  UNION ALL
  (SELECT m.* FROM mio_provider_models m WHERE m.provider_id=(SELECT id FROM config)
    AND NOT EXISTS(SELECT 1 FROM platform_target)
    AND (m.model_key=$2::uuid OR m.raw_model_id=$3 COLLATE "C" OR m.legacy_ref=$4)
    ORDER BY m.raw_model_id COLLATE "C",m.model_key LIMIT 1)
), target AS (
  SELECT COALESCE((SELECT raw_model_id FROM platform_target),
    (SELECT raw_model_id FROM personal_target),$3) COLLATE "C" AS raw_model_id
)
SELECT c.*,
  COALESCE((SELECT jsonb_agg(m) FROM personal_target m),'[]') AS models,
  COALESCE((SELECT jsonb_agg(p) FROM mio_provider_model_preferences p
    WHERE p.provider_id=c.id AND p.raw_model_id=t.raw_model_id),'[]') AS preferences,
  COALESCE((SELECT jsonb_agg(r ORDER BY r.operation) FROM mio_provider_model_routes r
    WHERE r.provider_type=c.provider_type AND r.raw_model_id=t.raw_model_id),'[]') AS routes,
  COALESCE((SELECT jsonb_agg(cat) FROM mio_provider_catalog_models cat
    WHERE cat.provider_type=c.provider_type AND cat.raw_model_id=t.raw_model_id),'[]') AS catalog_models
FROM config c CROSS JOIN target t`;

export function providerView(row: ProviderRow): ProviderView {
  const current =
    row.catalog_version !== null && row.catalog_credential_version === row.credential_version;
  return {
    id: row.id,
    type: 'onelink',
    enabled: row.enabled,
    hasKey: true,
    masked: '********',
    credentialVersion: row.credential_version,
    revision: row.revision,
    defaultImageWatermark: row.default_image_watermark,
    defaultVideoWatermark: row.default_video_watermark,
    discovery: row.last_attempt_seq === null ? null : row.discovery,
    catalog: {
      version: row.catalog_version,
      credentialVersion: row.catalog_credential_version,
      succeededAt: row.catalog_succeeded_at?.toISOString() ?? null,
      current,
      stale: current && row.last_attempt_status === 'failed',
    },
    credentialAuthState: row.credential_auth_state,
    lastAttempt:
      row.last_attempt_seq === null
        ? null
        : {
            seq: row.last_attempt_seq,
            credentialVersion: row.last_attempt_credential_version!,
            startedAt: row.last_attempt_started_at!.toISOString(),
            finishedAt: row.last_attempt_finished_at?.toISOString() ?? null,
            status: row.last_attempt_status!,
            error: row.last_attempt_error_code,
          },
  };
}
