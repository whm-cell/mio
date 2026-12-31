import { linkOfficialVoices } from '../audio/voices/official.ts';
import { readMaterialAuthSettings } from '../admin/material-auth-settings.ts';
import { AudioError } from '../audio/contracts.ts';
import { createAudioStore } from '../audio/jobs/store.ts';
import { VoiceError } from '../audio/voices/contracts.ts';
import { createVoiceStore } from '../audio/voices/store.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import { createId } from '@mio/foundation/identifiers';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { platformDefaultOperations, ProviderError } from './contracts.ts';
import type {
  Discovery,
  ProviderView,
  Category,
  PlatformRouteRecord,
  ProviderOperation,
  RoutedPlatformDefaultUsage,
  RouteRevisionAction,
  RouteRevisionActor,
  VerificationSnapshot,
} from './contracts.ts';
import type { ProviderConfig } from './config.ts';
import type { DiscoveredModel } from '../integrations/onelink/models.ts';
import { decryptCredential, encryptCredential } from './credentials.ts';
import { checkProviderSchema } from './schema.ts';
import {
  providerModelStateSQL,
  providerSceneStateSQL,
  providerStateSQL,
  providerView,
} from './state.ts';
import type {
  ProviderCatalogState,
  ProviderRow,
  ProviderSceneState,
  ProviderState,
} from './state.ts';
import {
  hasVisibleModelUsage,
  findModel,
  legacyReference,
  modelReferenceKey,
  platformModelError,
  platformDefaultDeclarationError,
  platformRouteError,
  voiceTtsAvailability,
  modelReference,
  resolveEffectiveChat,
  resolveEffectiveImage,
  resolveEffectiveVideo,
  resolveUsageRoute,
} from './catalog.ts';
import {
  bindRouteImport,
  canonicalRouteComparable,
  serializeRouteInputSnapshot,
} from './onelink/router.ts';
import type { ValidatedModelRoute } from './onelink/router.ts';
import { findDynamicSceneDefinition, sceneOperationDeclarationError } from './scene-routing.ts';
import { resolveProviderAudioRoute, selectAudioModel } from './audio-admission.ts';

const log = createLogger('app', 'provider-store');

function maskCredential(apiKey: string): ProviderView['masked'] {
  return apiKey.length > 8 ? `${apiKey.slice(0, 4)}********${apiKey.slice(-4)}` : '********';
}

function modelStateParameters(owner: string, ref: string) {
  const legacy = legacyReference(ref);
  return [owner, modelReferenceKey(ref), legacy?.id ?? null, legacy ? null : ref];
}

export interface SettingsPatch {
  enabled?: boolean;
  defaultImageWatermark?: boolean;
  defaultVideoWatermark?: boolean;
}
export interface ModelPatch {
  hidden?: true;
  enabled?: boolean;
  isDefault?: boolean;
  usage?: Category;
  name?: string | null;
  description?: string | null;
}
export interface RouteRevisionResult {
  id: string;
  rawModelId: string;
  operation: ProviderOperation;
  declarationVersion: number;
  action: RouteRevisionAction;
}

export interface RouteImportSummary {
  total: number;
  inserted: number;
  updated: number;
  unchanged: number;
  revisions: RouteRevisionResult[];
}
export type ProviderMutationKind = 'platform' | 'userStats';
/** Owner changes and verification lock configuration; platform routes lock catalog keys. */
export class ProviderStore {
  readonly voices: ReturnType<typeof createVoiceStore>;
  readonly audio: ReturnType<typeof createAudioStore>;
  private readonly pool: Pool;
  private readonly config: ProviderConfig;
  private readonly mutationListeners = new Set<(kind: ProviderMutationKind) => void>();
  private closing: Promise<void> | undefined;
  constructor(
    pool: Pool,
    config: ProviderConfig,
    wakeCanvasAudio?: (downstreamId: string) => Promise<void>,
  ) {
    this.pool = pool;
    this.config = config;
    const query = <Row extends object>(sql: string, values?: unknown[]) =>
      pool.query<Row>(sql, values);
    this.voices = createVoiceStore(query, Boolean(config.catalogWhitelist));
    this.audio = createAudioStore(
      query,
      (action) =>
        this.transaction((client) =>
          action(<Row extends object>(sql: string, values?: unknown[]) =>
            client.query<Row>(sql, values),
          ),
        ),
      Boolean(config.catalogWhitelist),
      wakeCanvasAudio,
    );
  }

  async resolveModelNames(ownerId: string, refs: readonly string[]) {
    const { rows } = await this.pool.query<{ ref: string; name: string }>(
      `WITH wanted AS (SELECT ref,split_part(ref,':',3)::uuid AS key FROM unnest($2::text[]) ref)
       SELECT w.ref,COALESCE(NULLIF(m.display_name,''),NULLIF(c.display_label,''),c.raw_model_id) AS name
       FROM wanted w JOIN mio_provider_catalog_models c ON c.model_key=w.key
       LEFT JOIN mio_provider_configs p ON p.owner_id=$1
       LEFT JOIN mio_provider_models m ON m.provider_id=p.id AND m.raw_model_id=c.raw_model_id
       WHERE w.ref LIKE 'onelink:model:%'
       UNION ALL
       SELECT w.ref,COALESCE(NULLIF(m.display_name,''),NULLIF(c.display_label,''),m.raw_model_id)
       FROM wanted w JOIN mio_provider_models m ON m.model_key=w.key
       JOIN mio_provider_configs p ON p.id=m.provider_id AND p.owner_id=$1
       LEFT JOIN mio_provider_catalog_models c ON c.raw_model_id=m.raw_model_id
       WHERE w.ref LIKE 'onelink:model:%' AND m.raw_model_id IS NOT NULL
       UNION ALL
       SELECT w.ref,COALESCE(NULLIF(m.display_name,''),m.raw_model_id)
       FROM wanted w JOIN mio_custom_provider_models m ON m.owner_id=$1 AND m.model_key=w.key
       WHERE w.ref LIKE 'custom:model:%'`,
      [ownerId, refs],
    );
    return new Map(rows.map(({ ref, name }) => [ref, name]));
  }

  // A provider without a display label can echo its upstream identifier as the catalog name.
  async privateVoiceLabels(ownerId: string, jobIds: readonly string[]) {
    const { rows } = await this.pool.query<{ id: string }>(
      `SELECT id FROM mio_audio_jobs WHERE owner_id=$1 AND id=ANY($2::uuid[])
        AND input->>'voiceName'=left(btrim(input->>'upstreamVoiceId'),100)`,
      [ownerId, jobIds],
    );
    return new Set(rows.map((row) => row.id));
  }

  async resolveVoiceNames(ownerId: string, refs: readonly string[]) {
    const { rows } = await this.pool.query<{ id: string; name: string }>(
      `SELECT v.id,v.name FROM mio_provider_voices v JOIN mio_provider_configs p ON p.id=v.provider_id
        WHERE p.owner_id=$1 AND v.id=ANY($2::uuid[]) AND v.name IS DISTINCT FROM left(btrim(v.upstream_id),100)
       UNION ALL
       SELECT id,name FROM mio_custom_provider_voices
        WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND name<>left(btrim(upstream_id),100)`,
      [ownerId, refs],
    );
    return new Map(rows.map(({ id, name }) => [id, name]));
  }

  /** Identity only. Freezing or claiming an example never registers or refreshes a voice. */
  async exampleVoices(ownerId: string, by: 'voiceRef' | 'officialVoiceId', ids: readonly string[]) {
    const predicate =
      by === 'voiceRef'
        ? 'v.id=ANY($2::uuid[])'
        : `v.official_voice_id=ANY($2::uuid[]) AND p.enabled AND v.present AND v.deleted_at IS NULL
        AND v.clone_status='ready' AND EXISTS(SELECT 1 FROM mio_official_voices o WHERE o.id=v.official_voice_id AND o.published)`;
    const { rows } = await this.pool.query<{ voiceRef: string; officialVoiceId: string }>(
      `SELECT v.id AS "voiceRef",v.official_voice_id AS "officialVoiceId"
       FROM mio_provider_voices v JOIN mio_provider_configs p ON p.id=v.provider_id
       WHERE p.owner_id=$1 AND v.official_voice_id IS NOT NULL AND ${predicate}`,
      [ownerId, ids],
    );
    return rows;
  }

  /** An API replica without the admin HTTP surface can share the same provider database. */
  async materialAuthSettingsReader(environmentOrigin: string | null) {
    const { rows } = await this.pool.query<{ installed: boolean }>(
      "SELECT to_regclass('mio_admin_global_settings') IS NOT NULL AS installed",
    );
    if (!rows[0]!.installed) return;
    return () => readMaterialAuthSettings(this.pool, { available: true, environmentOrigin });
  }

  private async transaction<T>(action: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    const disconnected = () => {
      discard = true;
    };
    // The pool handles errors only while this client is idle.
    client.on('error', disconnected);
    try {
      await client.query('BEGIN');
      const value = await action(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      if (!discard) {
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
        }
      }
      throw error instanceof ProviderError ||
        error instanceof VoiceError ||
        error instanceof AudioError
        ? error
        : new ProviderError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'PROVIDER_UNAVAILABLE');
    } finally {
      client.removeListener('error', disconnected);
      client.release(discard);
    }
  }
  private async locked(client: PoolClient, owner: string, expected?: number): Promise<ProviderRow> {
    const row = (
      await client.query<ProviderRow>(
        'SELECT * FROM mio_provider_configs WHERE owner_id=$1 FOR UPDATE',
        [owner],
      )
    ).rows[0];
    if (!row) throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_NOT_CONFIGURED');
    if (expected !== undefined && row.revision !== expected)
      throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_REVISION_CONFLICT');
    return row;
  }
  async current(owner: string): Promise<ProviderRow | null> {
    return (
      (
        await this.pool.query<ProviderRow>('SELECT * FROM mio_provider_configs WHERE owner_id=$1', [
          owner,
        ])
      ).rows[0] ?? null
    );
  }
  async get(owner: string, includeKeyHint = false): Promise<ProviderView | null> {
    const row = await this.current(owner);
    if (!row) return null;
    const view = providerView(row);
    if (!includeKeyHint) return view;
    try {
      const apiKey = decryptCredential(
        row,
        { ownerId: owner, providerId: row.id, credentialVersion: row.credential_version },
        this.config,
      );
      view.masked = maskCredential(apiKey);
    } catch (error) {
      // Keep the configuration editable so the owner can replace an unreadable key.
      if (!(error instanceof ProviderError && error.code === 'PROVIDER_CREDENTIAL_UNAVAILABLE'))
        throw error;
    }
    return view;
  }
  async enabledInputTypes() {
    const { rows } = await this.pool.query<{ mime: string }>(`
      SELECT DISTINCT mime FROM mio_provider_model_routes r
      CROSS JOIN LATERAL jsonb_array_elements_text(CASE operation
        WHEN 'chat' THEN capability_metadata->'allowedInputImageTypes'
        WHEN 'image.generate' THEN param_spec->'allowedInputImageTypes'
        WHEN 'audio.clone' THEN param_spec->'allowedSampleTypes'
        WHEN 'video.generate' THEN
          (param_spec#>'{parameters,allowedInputMedia,image}') ||
          (param_spec#>'{parameters,allowedInputMedia,video}') ||
          (param_spec#>'{parameters,allowedInputMedia,audio}')
      END) AS inputs(mime)
      WHERE r.provider_type='onelink' AND r.enabled`);
    return rows.map((row) => row.mime);
  }

  /** One MVCC statement; a platform catalog also exists for owners without a provider. */
  async catalogState(owner: string, includeCatalogDetails = true): Promise<ProviderCatalogState> {
    return (
      await this.pool.query<ProviderCatalogState>(providerStateSQL(includeCatalogDetails), [owner])
    ).rows[0]!;
  }
  async state(owner: string, includeVerifications = true): Promise<ProviderState | null> {
    const state = await this.catalogState(owner, includeVerifications);
    return state.id === null ? null : state;
  }
  /** One MVCC statement for an exact model; public state and default selection keep full discovery. */
  async modelState(owner: string, modelRef: string): Promise<ProviderState | null> {
    return (
      (
        await this.pool.query<ProviderState>(
          providerModelStateSQL,
          modelStateParameters(owner, modelRef),
        )
      ).rows[0] ?? null
    );
  }
  async save(owner: string, expected: number, apiKey: string): Promise<ProviderView> {
    return this.transaction(async (client) => {
      const old = (
        await client.query<ProviderRow>(
          'SELECT * FROM mio_provider_configs WHERE owner_id=$1 FOR UPDATE',
          [owner],
        )
      ).rows[0];
      if ((old?.revision ?? 0) !== expected)
        throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_REVISION_CONFLICT');
      const id = old?.id ?? createId();
      const version = (old?.credential_version ?? 0) + 1;
      const envelope = encryptCredential(
        apiKey,
        { ownerId: owner, providerId: id, credentialVersion: version },
        this.config,
      );
      const args = [
        id,
        owner,
        version,
        envelope.master_key_id,
        envelope.nonce,
        envelope.ciphertext,
        envelope.auth_tag,
      ];
      const result = old
        ? await client.query<ProviderRow>(
            `UPDATE mio_provider_configs SET credential_version=$3,master_key_id=$4,nonce=$5,ciphertext=$6,auth_tag=$7,
          discovery=NULL,credential_auth_state='unchecked',revision=revision+1,updated_at=now(),
          last_attempt_seq=NULL,last_attempt_credential_version=NULL,last_attempt_started_at=NULL,
          last_attempt_finished_at=NULL,last_attempt_status=NULL,last_attempt_error_code=NULL
          WHERE id=$1 AND owner_id=$2 RETURNING *`,
            args,
          )
        : await client.query<ProviderRow>(
            `INSERT INTO mio_provider_configs(id,owner_id,revision,credential_version,cipher_format,master_key_id,nonce,ciphertext,auth_tag)
            VALUES($1,$2,1,$3,1,$4,$5,$6,$7) ON CONFLICT(owner_id) DO NOTHING RETURNING *`,
            args,
          );
      if (!result.rows[0])
        throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_REVISION_CONFLICT');
      if (old) {
        await client.query(
          "UPDATE mio_provider_models SET membership_state='historical' WHERE provider_id=$1",
          [id],
        );
        await client.query(
          "UPDATE mio_provider_model_verifications SET verification_status='unverified' WHERE provider_id=$1",
          [id],
        );
      }
      return { ...providerView(result.rows[0]), masked: maskCredential(apiKey) };
    });
  }
  async settings(owner: string, expected: number, patch: SettingsPatch): Promise<ProviderView> {
    return this.transaction(async (client) => {
      const row = await this.locked(client, owner, expected);
      const updated = (
        await client.query<ProviderRow>(
          `UPDATE mio_provider_configs SET enabled=$2,default_image_watermark=$3,default_video_watermark=$4,
          revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *`,
          [
            row.id,
            patch.enabled ?? row.enabled,
            patch.defaultImageWatermark ?? row.default_image_watermark,
            patch.defaultVideoWatermark ?? row.default_video_watermark,
          ],
        )
      ).rows[0]!;
      return providerView(updated);
    });
  }
  async hasPersonalDefault(owner: string, usage: Category): Promise<boolean> {
    const { rows } = await this.pool.query<{ present: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM mio_provider_configs c
        JOIN mio_provider_model_preferences p ON p.provider_id=c.id
        WHERE c.owner_id=$1 AND p.usage=$2 AND p.is_default) AS present`,
      [owner, usage],
    );
    return rows[0]!.present;
  }
  async preference(
    owner: string,
    expected: number,
    modelRef: string | null,
    usage: Category | undefined,
    patch: ModelPatch,
  ): Promise<ProviderView> {
    return this.transaction(async (client) => {
      const row = await this.locked(client, owner, expected);
      if (
        patch.isDefault === false &&
        usage !== undefined &&
        !('enabled' in patch || 'name' in patch || 'description' in patch || 'hidden' in patch)
      ) {
        await client.query(
          'UPDATE mio_provider_model_preferences SET is_default=false,updated_at=now() WHERE provider_id=$1 AND usage=$2 AND is_default',
          [row.id, usage],
        );
        return this.advancePreferenceRevision(client, row.id);
      }
      if (modelRef === null) throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
      const state = (
        await client.query<ProviderState>(
          providerModelStateSQL,
          modelStateParameters(owner, modelRef),
        )
      ).rows[0]!;
      const platform = state.catalog_models[0];
      const personal = state.models[0];
      if (usage && ('enabled' in patch || 'isDefault' in patch || patch.hidden)) {
        const old = state.preferences.find((p) => p.usage === usage);
        if (old?.hidden_credential_version != null)
          throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_HIDDEN');
        const reason =
          usage === 'voice'
            ? voiceTtsAvailability(
                state,
                personal,
                platform,
                state.routes.find((route) => route.operation === 'audio.tts'),
                Boolean(this.config.catalogWhitelist),
              ).reason
            : (platformModelError(state, modelRef) ??
              (usage === 'music'
                ? platform!.category === 'music'
                  ? null
                  : 'MODEL_USAGE_UNSUPPORTED'
                : platformRouteError(
                    resolveUsageRoute(state.routes, platform!.raw_model_id, usage),
                    undefined,
                    true,
                  )));
        if (reason) throw new ProviderError(HTTP_STATUS.CONFLICT, reason);
        const target = usage === 'voice' ? personal! : platform!;
        if (patch.hidden) {
          if (old?.enabled !== false)
            throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_MUST_BE_DISABLED');
          await client.query(
            `UPDATE mio_provider_model_preferences SET hidden_credential_version=$4,
              enabled=false,is_default=false,updated_at=now()
              WHERE provider_id=$1 AND raw_model_id=$2 AND usage=$3`,
            [row.id, target.raw_model_id, usage, row.credential_version],
          );
          return this.advancePreferenceRevision(client, row.id);
        }
        const enabled = patch.enabled ?? old?.enabled ?? true;
        if (patch.isDefault && !enabled)
          throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_DISABLED');
        // Disabling preserves the default target; effective eligibility is evaluated when read.
        const isDefault = patch.isDefault ?? old?.is_default ?? false;
        if (isDefault && !old?.is_default)
          await client.query(
            'UPDATE mio_provider_model_preferences SET is_default=false,updated_at=now() WHERE provider_id=$1 AND usage=$2 AND is_default',
            [row.id, usage],
          );
        await client.query(
          `INSERT INTO mio_provider_model_preferences(provider_id,raw_model_id,usage,enabled,is_default,model_ref)
            VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(provider_id,raw_model_id,usage)
            DO UPDATE SET enabled=$4,is_default=$5,model_ref=$6,updated_at=now()`,
          [
            row.id,
            target.raw_model_id,
            usage,
            enabled,
            isDefault,
            modelReference(target.model_key),
          ],
        );
      }
      if ('name' in patch || 'description' in patch) {
        if (
          !hasVisibleModelUsage(
            platform,
            personal,
            state.routes,
            state.preferences,
            Boolean(this.config.catalogWhitelist),
          )
        )
          throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_HIDDEN');
        const rawModelId = platform?.raw_model_id ?? personal!.raw_model_id;
        await client.query(
          `INSERT INTO mio_provider_models(provider_id,raw_model_id,display_name,description_override)
           VALUES($1,$2,$4,$6)
           ON CONFLICT(provider_id,raw_model_id) DO UPDATE SET
             display_name=CASE WHEN $3 THEN $4 ELSE mio_provider_models.display_name END,
             description_override=CASE WHEN $5 THEN $6 ELSE mio_provider_models.description_override END`,
          [
            row.id,
            rawModelId,
            'name' in patch,
            patch.name ?? null,
            'description' in patch,
            patch.description ?? null,
          ],
        );
      }
      return this.advancePreferenceRevision(client, row.id);
    });
  }
  private async advancePreferenceRevision(
    client: PoolClient,
    providerId: string,
  ): Promise<ProviderView> {
    const updated = await client.query<ProviderRow>(
      'UPDATE mio_provider_configs SET revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',
      [providerId],
    );
    return providerView(updated.rows[0]!);
  }
  onDataMutated(listener: (kind: ProviderMutationKind) => void): () => void {
    this.mutationListeners.add(listener);
    return () => {
      this.mutationListeners.delete(listener);
    };
  }

  private emitMutation(kind: ProviderMutationKind): void {
    for (const listener of this.mutationListeners) listener(kind);
  }

  /** Controlled deployment or admin route import. Never creates user catalog members or sets verified. */
  async importRouteEntries(
    entries: readonly ValidatedModelRoute[],
    actor?: RouteRevisionActor,
    expectedDeclarationVersions?: readonly number[],
  ): Promise<RouteImportSummary> {
    const resolvedActor: RouteRevisionActor = actor ?? {
      actorType: 'cli',
      actorId: null,
      actorName: 'providers:route',
      summary: null,
      actionOverride: 'cli-import',
    };
    try {
      return await this.transaction(async (client) => {
        const firstByModel = new Map<string, (typeof entries)[number]>();
        for (const entry of entries) {
          const first = firstByModel.get(entry.rawModelId);
          if (!first || (entry.enabled && !first.enabled))
            firstByModel.set(entry.rawModelId, { ...(first ?? entry), enabled: entry.enabled });
        }
        const catalogEntries = [...firstByModel.values()];
        await client.query(
          `INSERT INTO mio_provider_catalog_models (
        provider_type,raw_model_id,vendor_label,category,user_visible,origin_source,updated_by
      ) SELECT 'onelink',i."rawModelId",i.vendor,i.classification,i.enabled,'route-import',$2
        FROM jsonb_to_recordset($1::jsonb) AS i("rawModelId" text,vendor text,classification text,enabled boolean)
        ORDER BY i."rawModelId" COLLATE "C"
        ON CONFLICT(provider_type,raw_model_id) DO UPDATE SET raw_model_id=EXCLUDED.raw_model_id WHERE false`,
          [JSON.stringify(catalogEntries), resolvedActor.actorName],
        );
        const current = (
          await client.query<{
            raw_model_id: string;
            operation: string;
            route: PlatformRouteRecord | null;
            last_version: number;
          }>(
            `WITH incoming AS MATERIALIZED (
            SELECT * FROM jsonb_to_recordset($1::jsonb) AS i("rawModelId" text,operation text)
          ), existing AS MATERIALIZED (
            SELECT r.* FROM mio_provider_model_routes r JOIN incoming i ON r.provider_type='onelink'
              AND r.raw_model_id=i."rawModelId" COLLATE "C" AND r.operation=i.operation
            ORDER BY r.raw_model_id COLLATE "C",r.operation COLLATE "C" FOR UPDATE OF r
          )
          SELECT i."rawModelId" AS raw_model_id,i.operation,
            CASE WHEN r.raw_model_id IS NOT NULL THEN to_jsonb(r) END AS route,
            COALESCE(r.declaration_version,(
              SELECT max(h.declaration_version) FROM mio_provider_model_route_revisions h
              WHERE h.provider_type='onelink' AND h.raw_model_id=i."rawModelId" COLLATE "C"
                AND h.operation=i.operation
            ),0) AS last_version
          FROM incoming i LEFT JOIN existing r ON r.raw_model_id=i."rawModelId" COLLATE "C"
            AND r.operation=i.operation`,
            [JSON.stringify(entries)],
          )
        ).rows;
        const currentByKey = new Map(
          current.map((row) => [`${row.raw_model_id}\0${row.operation}`, row]),
        );
        let inserted = 0,
          updated = 0,
          unchanged = 0;
        const revisions: RouteRevisionResult[] = [];
        const writes: Record<string, unknown>[] = [];
        const history: Record<string, unknown>[] = [];
        const disabledModels = new Set<string>();
        for (const [index, entry] of entries.entries()) {
          const { route: existing, last_version } = currentByKey.get(
            `${entry.rawModelId}\0${entry.operation}`,
          )!;
          if (
            expectedDeclarationVersions &&
            (!existing || existing.declaration_version !== expectedDeclarationVersions[index])
          ) {
            throw new ProviderError(HTTP_STATUS.CONFLICT, 'ROUTE_REVISION_CONFLICT');
          }
          if (existing && canonicalRouteComparable(existing) === canonicalRouteComparable(entry)) {
            unchanged += 1;
            continue;
          }
          const declarationVersion = last_version + 1;
          if (existing?.enabled && !entry.enabled) disabledModels.add(entry.rawModelId);
          const onlyEnabledToggled =
            existing &&
            existing.enabled !== entry.enabled &&
            canonicalRouteComparable({ ...existing, enabled: entry.enabled }) ===
              canonicalRouteComparable(entry);
          const action: RouteRevisionAction =
            resolvedActor.actionOverride ??
            (!existing
              ? 'create'
              : onlyEnabledToggled
                ? entry.enabled
                  ? 'enable'
                  : 'disable'
                : 'update');
          const revision = {
            id: createId(),
            rawModelId: entry.rawModelId,
            operation: entry.operation,
            declarationVersion,
            action,
          };
          revisions.push(revision);
          writes.push({
            ...entry,
            declarationVersion,
            isNew: !existing,
          });
          history.push({
            ...revision,
            before_route: existing ? serializeRouteInputSnapshot(existing) : null,
            after_route: serializeRouteInputSnapshot(entry),
          });
          if (existing) updated += 1;
          else inserted += 1;
        }
        if (writes.length) {
          const changedRefs = await client.query<
            PlatformRouteRecord & { ref_kind: 'default' | 'scene'; ref_key: string }
          >(
            `WITH incoming AS MATERIALIZED (
          SELECT * FROM jsonb_to_recordset($1::jsonb) AS i(
            "providerType" text,"rawModelId" text,operation text,vendor text,driver text,classification text,
            "submitPath" text,"editPath" text,"queryPathTemplate" text,"paramSpec" jsonb,
            "requestDefaults" jsonb,"outputSpec" jsonb,"capabilityMetadata" jsonb,
            "sourceKind" text,source text,"sourceVersion" text,enabled boolean,"declarationVersion" integer,"isNew" boolean)
        ), inserted AS (
          INSERT INTO mio_provider_model_routes (
            provider_type,raw_model_id,operation,vendor,driver,classification,submit_path,edit_path,
            query_path_template,param_spec,request_defaults,output_spec,capability_metadata,
            source_kind,source,source_version,enabled,declaration_version
          ) SELECT "providerType","rawModelId",operation,vendor,driver,classification,"submitPath","editPath",
            "queryPathTemplate","paramSpec","requestDefaults","outputSpec","capabilityMetadata",
            "sourceKind",source,"sourceVersion",enabled,"declarationVersion" FROM incoming WHERE "isNew"
            ORDER BY "rawModelId" COLLATE "C",operation COLLATE "C" RETURNING *
        ), updated AS (
          UPDATE mio_provider_model_routes r SET vendor=i.vendor,driver=i.driver,classification=i.classification,
          submit_path=i."submitPath",edit_path=i."editPath",query_path_template=i."queryPathTemplate",
          param_spec=i."paramSpec",request_defaults=i."requestDefaults",output_spec=i."outputSpec",
          capability_metadata=i."capabilityMetadata",source_kind=i."sourceKind",source=i.source,
          source_version=i."sourceVersion",enabled=i.enabled,declaration_version=i."declarationVersion",updated_at=now()
          FROM incoming i WHERE NOT i."isNew" AND r.provider_type=i."providerType"
            AND r.raw_model_id=i."rawModelId" COLLATE "C" AND r.operation=i.operation
          RETURNING r.*
        ), changed AS (
          SELECT * FROM inserted UNION ALL SELECT * FROM updated
        )
        SELECT 'default'::text AS ref_kind, d.usage AS ref_key, changed.*
        FROM mio_provider_platform_defaults d
        JOIN changed
          ON changed.provider_type=d.provider_type AND changed.raw_model_id=d.raw_model_id
            AND changed.operation=($2::jsonb ->> d.usage)
        WHERE d.provider_type='onelink'
        UNION ALL
        SELECT 'scene'::text AS ref_kind, b.scene_key AS ref_key, changed.*
        FROM mio_provider_scene_bindings b
        JOIN mio_provider_scene_binding_models m
          ON m.scene_key = b.scene_key AND m.provider_type = b.provider_type
        JOIN changed
          ON changed.provider_type = m.provider_type AND changed.raw_model_id = m.raw_model_id COLLATE "C"
        WHERE b.provider_type = 'onelink' AND b.enabled = true`,
            [JSON.stringify(writes), JSON.stringify(platformDefaultOperations)],
          );
          // This statement starts after acquiring the catalog locks and sees prior committed defaults/scenes.
          for (const route of changedRefs.rows) {
            if (route.ref_kind === 'default') {
              if (
                platformDefaultDeclarationError(route, route.ref_key as RoutedPlatformDefaultUsage)
              )
                throw new ProviderError(HTTP_STATUS.CONFLICT, 'PLATFORM_DEFAULT_IN_USE');
            } else {
              const scene = findDynamicSceneDefinition(route.ref_key);
              if (
                scene &&
                scene.requiredOperation === route.operation &&
                sceneOperationDeclarationError(route, scene) !== null
              ) {
                throw new ProviderError(HTTP_STATUS.CONFLICT, 'SCENE_BINDING_IN_USE');
              }
            }
          }
          await client.query(
            `INSERT INTO mio_provider_model_route_revisions (
          id,provider_type,raw_model_id,operation,declaration_version,action,actor_type,actor_id,actor_name,summary,before_route,after_route
        ) SELECT i.id,'onelink',i."rawModelId",i.operation,i."declarationVersion",i.action,$2,$3,$4,$5,i.before_route,i.after_route
          FROM jsonb_to_recordset($1::jsonb) AS i(id uuid,"rawModelId" text,operation text,"declarationVersion" integer,
            action text,before_route jsonb,after_route jsonb)`,
            [
              JSON.stringify(history),
              resolvedActor.actorType,
              resolvedActor.actorId ?? null,
              resolvedActor.actorName,
              resolvedActor.summary ?? null,
            ],
          );
        }
        if (disabledModels.size) await hideCatalogWithoutRoutes(client, [...disabledModels]);
        return { total: entries.length, inserted, updated, unchanged, revisions };
      });
    } finally {
      this.emitMutation('platform');
    }
  }

  async deleteRoutes(
    rawModelId: string,
    actor: RouteRevisionActor,
    operation?: ProviderOperation,
  ): Promise<RouteRevisionResult[]> {
    try {
      return await this.transaction(async (client) => {
        const catalog = await client.query(
          "SELECT model_key FROM mio_provider_catalog_models WHERE provider_type='onelink' AND raw_model_id=$1 FOR UPDATE",
          [rawModelId],
        );
        // A miss does not lock the key. A later statement could see a concurrently created model.
        if (!catalog.rows.length) return [];
        return deleteProviderRoutes(client, rawModelId, actor, operation);
      });
    } finally {
      this.emitMutation('platform');
    }
  }
  async beginRefresh(owner: string): Promise<ProviderRow> {
    return this.transaction(async (client) => {
      const row = await this.locked(client, owner);
      return (
        await client.query<ProviderRow>(
          `UPDATE mio_provider_configs SET latest_refresh_seq=latest_refresh_seq+1,
          last_attempt_seq=latest_refresh_seq+1,last_attempt_credential_version=credential_version,
          last_attempt_started_at=now(),last_attempt_finished_at=NULL,last_attempt_status='running',
          last_attempt_error_code=NULL,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *`,
          [row.id],
        )
      ).rows[0]!;
    });
  }
  async finishRefresh(
    owner: string,
    start: ProviderRow,
    discovery: Discovery,
    models: DiscoveredModel[],
  ): Promise<void> {
    try {
      await this.transaction(async (client) => {
        const row = await this.locked(client, owner);
        if (row.id !== start.id || row.credential_version !== start.credential_version)
          throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_CREDENTIAL_CHANGED');
        if (row.latest_refresh_seq !== start.latest_refresh_seq)
          throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_REFRESH_SUPERSEDED');
        if (discovery.status === 'connected') {
          await client.query(
            `UPDATE mio_provider_model_preferences SET hidden_credential_version=NULL,
            enabled=true,updated_at=now() WHERE provider_id=$1
            AND hidden_credential_version IS NOT NULL AND hidden_credential_version < $2`,
            [row.id, row.credential_version],
          );
          const version = (row.catalog_version ?? 0) + 1;
          await client.query(
            `UPDATE mio_provider_models SET membership_state='removed'
            WHERE provider_id=$1 AND membership_state='current'
              AND NOT EXISTS (
                SELECT 1 FROM unnest($2::text[]) AS incoming(id)
                WHERE incoming.id COLLATE "C" = mio_provider_models.raw_model_id
              )`,
            [row.id, models.map((model) => model.id)],
          );
          await client.query(
            `INSERT INTO mio_provider_models(provider_id,raw_model_id,supplier_metadata,metadata_source,
            credential_version,catalog_version,first_seen_at,last_seen_at,membership_state)
            SELECT $1,m.id,m.metadata,'onelink-v1-models',$2,$3,now(),now(),'current'
            FROM jsonb_to_recordset($4::jsonb) AS m(id text,metadata jsonb)
            ON CONFLICT(provider_id,raw_model_id) DO UPDATE SET supplier_metadata=EXCLUDED.supplier_metadata,
              metadata_source=EXCLUDED.metadata_source,credential_version=$2,catalog_version=$3,
              first_seen_at=COALESCE(mio_provider_models.first_seen_at,EXCLUDED.first_seen_at),
              last_seen_at=EXCLUDED.last_seen_at,membership_state='current'`,
            [row.id, row.credential_version, version, JSON.stringify(models)],
          );
          await client.query(
            `UPDATE mio_provider_configs SET catalog_version=$2,catalog_credential_version=credential_version,
          catalog_succeeded_at=now(),credential_auth_state='valid' WHERE id=$1`,
            [row.id, version],
          );
          await client.query(
            "UPDATE mio_provider_model_verifications SET verification_status='unverified' WHERE provider_id=$1 AND operation LIKE 'audio.%'",
            [row.id],
          );
          await linkOfficialVoices(client, { providerId: row.id });
        } else if (discovery.error === 'UPSTREAM_AUTH_REJECTED') {
          await client.query(
            "UPDATE mio_provider_configs SET credential_auth_state='rejected' WHERE id=$1",
            [row.id],
          );
        }
        await client.query(
          `UPDATE mio_provider_configs SET discovery=$2::jsonb,last_attempt_finished_at=now(),last_attempt_status=$3,
          last_attempt_error_code=$4,revision=revision+1,updated_at=now() WHERE id=$1`,
          [row.id, JSON.stringify(discovery), discovery.status, discovery.error],
        );
      });
    } finally {
      this.emitMutation('userStats');
    }
  }
  /** Registers a legacy owner-scoped system voice outside the official catalog. */
  async registerSystemVoice(
    input: {
      ownerId: string;
      modelRef: string;
      upstreamId: string;
      name: string;
      evidence?: string;
    },
    apply: boolean,
    onlyMissing = false,
  ) {
    for (const [value, max] of [
      [input.ownerId, 256],
      [input.modelRef, 256],
      [input.upstreamId, 256],
      [input.name, 100],
      ...(input.evidence === undefined ? [] : [[input.evidence, 500] as const]),
    ] as const) {
      if (
        typeof value !== 'string' ||
        !value.trim() ||
        !value.isWellFormed() ||
        Array.from(value).length > max ||
        /[\x00-\x1f\x7f]/.test(value)
      )
        throw new VoiceError(HTTP_STATUS.BAD_REQUEST, 'VOICE_REGISTRATION_INVALID');
    }
    if (Buffer.byteLength(input.upstreamId) > 256)
      throw new VoiceError(HTTP_STATUS.BAD_REQUEST, 'VOICE_REGISTRATION_INVALID');
    const register = async (client: Pick<Pool, 'query'> | PoolClient) => {
      const state = (
        await client.query<ProviderState>(
          providerModelStateSQL,
          modelStateParameters(input.ownerId, input.modelRef),
        )
      ).rows[0];
      if (!state) throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_NOT_CONFIGURED');
      const { model } = selectAudioModel(
        state,
        input.modelRef,
        'tts',
        Boolean(this.config.catalogWhitelist),
      );
      if (input.modelRef !== modelReference(model.model_key))
        throw new VoiceError(HTTP_STATUS.BAD_REQUEST, 'VOICE_REGISTRATION_INVALID');
      const existing = (
        await client.query<{
          id: string;
          registration_model_key: string | null;
          official_voice_id: string | null;
        }>(
          `SELECT id,registration_model_key,official_voice_id FROM mio_provider_voices
         WHERE provider_id=$1 AND source='system' AND upstream_id=$2`,
          [state.id, input.upstreamId],
        )
      ).rows[0];
      const managed = await client.query('SELECT 1 FROM mio_official_voices WHERE upstream_id=$1', [
        input.upstreamId,
      ]);
      if (
        managed.rowCount ||
        existing?.official_voice_id ||
        (existing?.registration_model_key && existing.registration_model_key !== model.model_key)
      )
        throw new VoiceError(HTTP_STATUS.CONFLICT, 'VOICE_REGISTRATION_MODEL_CONFLICT');
      const result = {
        modelRef: input.modelRef,
        voiceRef: existing?.id ?? null,
        exists: Boolean(existing),
      };
      if (!apply || (onlyMissing && existing)) return result;
      const saved = await client.query<{ id: string }>(
        `INSERT INTO mio_provider_voices (
           provider_id,source,upstream_id,name,descriptions,seen_seq,registration_model_key,registration_evidence
         ) VALUES ($1,'system',$2,$3,'[]'::jsonb,1,$4,$5)
         ON CONFLICT(provider_id,source,upstream_id) ${
           onlyMissing
             ? 'DO NOTHING'
             : `DO UPDATE SET name=EXCLUDED.name,present=true,
           registration_model_key=EXCLUDED.registration_model_key,
           registration_evidence=COALESCE(EXCLUDED.registration_evidence,mio_provider_voices.registration_evidence),updated_at=now()
         WHERE mio_provider_voices.official_voice_id IS NULL AND (mio_provider_voices.name,mio_provider_voices.present,
                mio_provider_voices.registration_model_key,mio_provider_voices.registration_evidence)
           IS DISTINCT FROM (EXCLUDED.name,true,EXCLUDED.registration_model_key,COALESCE(EXCLUDED.registration_evidence,mio_provider_voices.registration_evidence))`
         }
         RETURNING id`,
        [
          state.id,
          input.upstreamId,
          input.name.trim(),
          model.model_key,
          input.evidence?.trim() ?? null,
        ],
      );
      return { ...result, voiceRef: saved.rows[0]?.id ?? existing?.id ?? null };
    };
    return apply
      ? this.transaction(async (client) => {
          await client.query('SELECT id FROM mio_provider_configs WHERE owner_id=$1 FOR UPDATE', [
            input.ownerId,
          ]);
          return register(client);
        })
      : register(this.pool);
  }

  /** Only an observed successful runtime call may mark the exact tested tuple; old references stay visible. */
  async recordVerification(
    owner: string,
    snapshot: VerificationSnapshot,
    evidence: string,
  ): Promise<void> {
    try {
      await this.transaction(async (client) => {
        const row = (
          await client.query<Pick<ProviderRow, 'id' | 'credential_version' | 'catalog_version'>>(
            'SELECT id,credential_version,catalog_version FROM mio_provider_configs WHERE owner_id=$1 FOR UPDATE',
            [owner],
          )
        ).rows[0];
        if (!row) throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_NOT_CONFIGURED');
        if (row.id !== snapshot.providerConfigId)
          throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_NOT_FOUND');
        const audio = snapshot.operation.startsWith('audio.');
        // A late audio completion must match the current successful discovery. Platform observations
        // are tied to the credential and declaration even when discovery has never run.
        if (
          row.credential_version !== snapshot.credentialVersion ||
          (audio &&
            (row.catalog_version === null || row.catalog_version !== snapshot.catalogVersion))
        )
          return;
        const ref = modelReference(snapshot.modelKey);
        const state = (
          await client.query<ProviderState>(providerModelStateSQL, modelStateParameters(owner, ref))
        ).rows[0]!;
        const personal = audio ? findModel(state.models, ref) : undefined;
        const model = audio ? personal : state.catalog_models[0];
        if (!model?.raw_model_id) return;
        const id = model.raw_model_id;
        const operation = snapshot.operation;
        let effective;
        if (
          operation === 'chat' ||
          operation === 'image.generate' ||
          operation === 'video.generate'
        ) {
          effective =
            operation === 'chat'
              ? resolveEffectiveChat(state.routes, id)
              : operation === 'image.generate'
                ? resolveEffectiveImage(state.routes, id)
                : resolveEffectiveVideo(state.routes, id);
          if (platformRouteError(effective, undefined, true)) return;
        } else {
          effective = resolveProviderAudioRoute(
            state,
            personal!,
            operation,
            Boolean(this.config.catalogWhitelist),
          );
        }
        if (
          !effective ||
          effective.declarationVersion !== snapshot.adaptationVersion ||
          effective.profile !== snapshot.profile
        )
          return;
        const tuple = {
          credentialVersion: snapshot.credentialVersion,
          catalogVersion: snapshot.catalogVersion,
          adaptationVersion: snapshot.adaptationVersion,
          operation: snapshot.operation,
          profile: snapshot.profile,
        };
        await client.query(
          `INSERT INTO mio_provider_model_verifications (
          provider_id, raw_model_id, operation, declaration_version, driver,
          verification_status, verified_at, verification_evidence, tested_tuple
        ) VALUES ($1, $2, $3, $4, $5, 'verified', now(), $6, $7::jsonb)
        ON CONFLICT (provider_id, raw_model_id, operation) DO UPDATE SET
          declaration_version=$4, driver=$5,
          verification_status='verified', verified_at=now(),
          verification_evidence=$6, tested_tuple=$7::jsonb`,
          [
            row.id,
            id,
            snapshot.operation,
            snapshot.adaptationVersion,
            snapshot.profile,
            evidence,
            JSON.stringify(tuple),
          ],
        );
      });
    } finally {
      this.emitMutation('userStats');
    }
  }
  async readSceneBindingState(
    ownerId: string,
    sceneKey: string,
    requiredOperation: ProviderOperation,
  ): Promise<ProviderSceneState> {
    return (
      await this.pool.query<ProviderSceneState>(providerSceneStateSQL, [
        ownerId,
        sceneKey,
        requiredOperation,
      ])
    ).rows[0]!;
  }
  close(): Promise<void> {
    this.mutationListeners.clear();
    return (this.closing ??= this.pool.end());
  }
}

/** Mutation callers hold the model catalog lock while checking these references. */
export async function readPlatformDefaultUsages(client: PoolClient, rawModelId: string) {
  const { rows } = await client.query<{ usage: Category }>(
    'SELECT usage FROM mio_provider_platform_defaults WHERE provider_type=\'onelink\' AND raw_model_id=$1 COLLATE "C"',
    [rawModelId],
  );
  return rows.map(({ usage }) => usage);
}

/** Mutation callers hold the model catalog lock while checking vertical scene references. */
async function readSceneBindingsForModel(client: PoolClient, rawModelId: string) {
  const { rows } = await client.query<{
    scene_key: string;
    enabled: boolean;
    priority: number;
  }>(
    `SELECT b.scene_key, b.enabled, m.priority
     FROM mio_provider_scene_binding_models m
     JOIN mio_provider_scene_bindings b ON b.scene_key = m.scene_key
     WHERE m.provider_type = 'onelink' AND m.raw_model_id = $1 COLLATE "C"
     ORDER BY b.scene_key COLLATE "C"`,
    [rawModelId],
  );
  return rows.map((row) => ({
    sceneKey: row.scene_key,
    enabled: row.enabled,
    priority: row.priority,
  }));
}

async function hideCatalogWithoutRoutes(client: PoolClient, rawIds: string[]) {
  await client.query(
    `UPDATE mio_provider_catalog_models c SET user_visible=false,updated_at=now()
     WHERE c.provider_type='onelink' AND c.raw_model_id=ANY($1::text[]) AND c.user_visible
       AND NOT EXISTS(
         SELECT 1 FROM mio_provider_model_routes r
         WHERE r.provider_type=c.provider_type AND r.raw_model_id=c.raw_model_id AND r.enabled
       )`,
    [rawIds],
  );
}

/** Caller owns the transaction and catalog-key lock, in catalog-before-route order. */
export async function deleteProviderRoutes(
  client: PoolClient,
  rawModelId: string,
  actor: RouteRevisionActor,
  operation?: ProviderOperation,
): Promise<RouteRevisionResult[]> {
  const defaults = await readPlatformDefaultUsages(client, rawModelId);
  if (
    defaults.some(
      (usage) =>
        usage !== 'music' &&
        (operation === undefined || platformDefaultOperations[usage] === operation),
    )
  )
    throw new ProviderError(HTTP_STATUS.CONFLICT, 'PLATFORM_DEFAULT_IN_USE');
  const sceneRefs = await readSceneBindingsForModel(client, rawModelId);
  if (
    operation === undefined
      ? sceneRefs.length > 0
      : sceneRefs.some(
          (ref) =>
            ref.enabled &&
            findDynamicSceneDefinition(ref.sceneKey)?.requiredOperation === operation,
        )
  )
    throw new ProviderError(HTTP_STATUS.CONFLICT, 'SCENE_BINDING_IN_USE');
  const rows = (
    await client.query<PlatformRouteRecord>(
      `SELECT * FROM mio_provider_model_routes WHERE provider_type='onelink'
      AND raw_model_id=$1 COLLATE "C" AND ($2::text IS NULL OR operation=$2)
      ORDER BY operation COLLATE "C" FOR UPDATE`,
      [rawModelId, operation ?? null],
    )
  ).rows;
  const changes = rows.map((row) => ({
    id: createId(),
    rawModelId: row.raw_model_id,
    operation: row.operation,
    declarationVersion: row.declaration_version + 1,
    action: 'delete' as const,
    before_route: serializeRouteInputSnapshot(row),
  }));
  if (changes.length) {
    await client.query(
      `DELETE FROM mio_provider_model_routes WHERE provider_type='onelink'
      AND raw_model_id=$1 COLLATE "C" AND operation=ANY($2::text[])`,
      [rawModelId, changes.map((row) => row.operation)],
    );
    await hideCatalogWithoutRoutes(client, [rawModelId]);
    await client.query(
      `INSERT INTO mio_provider_model_route_revisions (
      id,provider_type,raw_model_id,operation,declaration_version,action,
      actor_type,actor_id,actor_name,summary,before_route,after_route
    ) SELECT r.id,'onelink',$1,r.operation,r."declarationVersion",'delete',$3,$4,$5,$6,r.before_route,NULL
      FROM jsonb_to_recordset($2::jsonb) AS r(id uuid,operation text,"declarationVersion" integer,before_route jsonb)`,
      [
        rawModelId,
        JSON.stringify(changes),
        actor.actorType,
        actor.actorId ?? null,
        actor.actorName,
        actor.summary ?? null,
      ],
    );
  }
  return changes.map(({ id, rawModelId, operation, declarationVersion, action }) => ({
    id,
    rawModelId,
    operation,
    declarationVersion,
    action,
  }));
}

export async function createProviderStore(
  config: ProviderConfig,
  wakeCanvasAudio?: (downstreamId: string) => Promise<void>,
) {
  const pool = new Pool({
    connectionString: config.databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 8000,
    application_name: 'mio-providers',
  });
  pool.on('error', () => log.error('PROVIDER_DATABASE_CONNECTION_ERROR'));
  try {
    await checkProviderSchema(pool);
    const store = new ProviderStore(pool, config, wakeCanvasAudio);
    return Object.assign(store, {
      importRoutes: bindRouteImport(store.importRouteEntries.bind(store)),
    });
  } catch {
    await pool.end();
    throw new Error('PROVIDER_SCHEMA: run providers:migrate; database unavailable or incompatible');
  }
}
