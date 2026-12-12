import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { withAuthTransaction } from '../../auth/transaction.ts';
import type { ProviderConfig } from '../../providers/config.ts';
import { ProviderError } from '../../providers/contracts.ts';
import type {
  AccountCredentialSnapshot,
  Category,
  ImageTaskCredentialTarget,
} from '../../providers/contracts.ts';
import type { CredentialEnvelope } from '../../providers/credentials.ts';
import {
  CUSTOM_PROVIDER_LIMIT,
  type CreateCustomModel,
  type CreateCustomProvider,
  type CustomModelPatch,
  type CustomProviderActiveDefault,
  type CustomProviderCredentialPatch,
  type CustomProviderPatch,
  type CustomProviderTestError,
  type CustomProviderView,
} from './contracts.ts';
import {
  encryptCustomCredential,
  openCustomCredential,
  snapshotCustomCredential,
} from './credentials.ts';
import type { CustomCredentialKey } from './credentials.ts';
import { clearActiveProviderDefault, setActiveProviderDefault } from './defaults.ts';
import { requireCustomProviderTarget } from './input.ts';
import { insertModel, updateModel } from './models.ts';
import { lockEnabledCustomProviderPolicy, readCustomProviderPolicy } from './policy.ts';
import { modelView, providerView, publicProviderColumns } from './rows.ts';
import type { ModelRow, ProviderCredentialRow, ProviderPublicRow } from './rows.ts';
import { checkCustomProviderSchema } from './schema.ts';
import { createCustomVoiceStore } from './voices.ts';

const log = createLogger('app', 'custom-providers');

interface ActiveDefaultRow {
  usage: Category;
  provider_kind: CustomProviderActiveDefault['providerKind'];
  provider_id: string;
}
type CredentialPolicy = { policy_enabled: boolean; policy_allow_loopback: boolean };
type CredentialLookup = CredentialPolicy & (ProviderCredentialRow | { id: null });
type ImageAdmissionRow = CredentialPolicy &
  ((ModelRow & CredentialEnvelope & { provider: ProviderPublicRow }) | { model_key: null });
const credentialColumns = 'p.cipher_format,p.master_key_id,p.nonce,p.ciphertext,p.auth_tag';

function requireRevision(row: ProviderPublicRow, expected: number): void {
  if (row.revision !== expected)
    throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_REVISION_CONFLICT');
}

function requireEnabledEndpoint(provider: ProviderPublicRow, allowLoopback: boolean) {
  if (!provider.enabled) throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_DISABLED');
  if (!provider.has_key)
    throw new ProviderError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'PROVIDER_CREDENTIAL_UNAVAILABLE');
  const target = requireCustomProviderTarget(provider.base_url, allowLoopback);
  return { ...target, authMode: provider.auth_mode };
}

export class CustomProviderStore {
  readonly voices: ReturnType<typeof createCustomVoiceStore>;
  private readonly pool: Pool;
  private readonly config: CustomCredentialKey;

  constructor(pool: Pool, config: CustomCredentialKey) {
    this.pool = pool;
    this.config = config;
    this.voices = createCustomVoiceStore(
      (sql, values) => pool.query(sql, values),
      (owner, providerId, expected, action) =>
        this.mutate(async (client, policy) => {
          const provider = await this.lockProvider(client, owner, providerId);
          if (expected) {
            // A late /get_voice response belongs to its original target, independent of renames.
            const endpoint = requireEnabledEndpoint(provider, policy.allowLoopback);
            if (
              endpoint.baseUrl !== expected.baseUrl ||
              endpoint.authMode !== expected.authMode ||
              provider.credential_version !== expected.credentialVersion
            )
              throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_REVISION_CONFLICT');
          }
          return action((sql, values) => client.query(sql, values));
        }),
    );
  }

  close(): Promise<void> {
    return this.pool.end();
  }

  policy() {
    return readCustomProviderPolicy(this.pool);
  }

  async listProviders(ownerId: string) {
    const { rows } = await this.pool.query<ProviderPublicRow & { model_count: number }>(
      `SELECT ${publicProviderColumns},
        (SELECT count(*)::int FROM mio_custom_provider_models m WHERE m.provider_id=p.id) AS model_count
      FROM mio_custom_provider_configs p WHERE p.owner_id=$1
      ORDER BY p.sort_order,p.created_at,p.id`,
      [ownerId],
    );
    return rows.map((row) => ({ ...providerView(row), modelCount: row.model_count }));
  }

  private async lockProvider(
    db: PoolClient,
    ownerId: string,
    id: string,
  ): Promise<ProviderPublicRow> {
    const { rows } = await db.query<ProviderPublicRow>(
      `SELECT ${publicProviderColumns} FROM mio_custom_provider_configs p
      WHERE p.owner_id=$1 AND p.id=$2 FOR UPDATE`,
      [ownerId, id],
    );
    if (!rows[0]) throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_NOT_CONFIGURED');
    return rows[0];
  }

  private async mutate<T>(
    run: (client: PoolClient, policy: { allowLoopback: boolean }) => Promise<T>,
  ): Promise<T> {
    return withAuthTransaction(this.pool, async (client) => {
      const policy = await lockEnabledCustomProviderPolicy(client);
      return run(client, policy);
    });
  }

  async createProvider(ownerId: string, input: CreateCustomProvider): Promise<CustomProviderView> {
    return this.mutate(async (client, policy) => {
      const { baseUrl } = requireCustomProviderTarget(input.baseUrl, policy.allowLoopback);
      // A stable owner lock also serializes the first two creations when there are no rows to lock.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('mio:custom-provider:limit:'||$1,0))",
        [ownerId],
      );
      const {
        rows: [current],
      } = await client.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM mio_custom_provider_configs WHERE owner_id=$1',
        [ownerId],
      );
      if (current!.count >= CUSTOM_PROVIDER_LIMIT)
        throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_LIMIT_REACHED');
      const id = createId();
      const key = encryptCustomCredential(input.apiKey, ownerId, id, 1, this.config);
      const { rows } = await client.query<ProviderPublicRow>(
        `INSERT INTO mio_custom_provider_configs AS p (id,owner_id,display_name,base_url,auth_mode,
          default_protocol,sort_order,enabled,default_image_watermark,default_video_watermark,
          cipher_format,master_key_id,nonce,ciphertext,auth_tag)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING ${publicProviderColumns}`,
        [
          id,
          ownerId,
          input.displayName,
          baseUrl,
          input.authMode,
          input.defaultProtocol,
          input.sortOrder ?? 0,
          input.enabled ?? true,
          input.defaultImageWatermark ?? false,
          input.defaultVideoWatermark ?? false,
          key.cipher_format,
          key.master_key_id,
          key.nonce,
          key.ciphertext,
          key.auth_tag,
        ],
      );
      return providerView(rows[0]!);
    });
  }

  async patchProvider(ownerId: string, id: string, expected: number, patch: CustomProviderPatch) {
    return this.mutate(async (client, policy) => {
      const current = await this.lockProvider(client, ownerId, id);
      requireRevision(current, expected);
      const baseUrl =
        patch.baseUrl !== undefined || patch.enabled === true
          ? requireCustomProviderTarget(patch.baseUrl ?? current.base_url, policy.allowLoopback)
              .baseUrl
          : current.base_url;
      if (
        baseUrl !== current.base_url &&
        new URL(baseUrl).origin !== new URL(current.base_url).origin
      )
        throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'PROVIDER_CREDENTIAL_REQUIRED');
      const auth = patch.authMode ?? current.auth_mode;
      const protocol = patch.defaultProtocol ?? current.default_protocol;
      const clearTest =
        baseUrl !== current.base_url ||
        auth !== current.auth_mode ||
        protocol !== current.default_protocol;
      const { rows } = await client.query<ProviderPublicRow>(
        `UPDATE mio_custom_provider_configs p SET
          display_name=$2,base_url=$3,auth_mode=$4,default_protocol=$5,sort_order=$6,enabled=$7,
          default_image_watermark=$8,default_video_watermark=$9,
          last_test_status=CASE WHEN $10 THEN NULL ELSE last_test_status END,
          last_test_at=CASE WHEN $10 THEN NULL ELSE last_test_at END,
          last_test_error=CASE WHEN $10 THEN NULL ELSE last_test_error END,
          revision=revision+1,updated_at=clock_timestamp()
        WHERE id=$1 RETURNING ${publicProviderColumns}`,
        [
          id,
          patch.displayName ?? current.display_name,
          baseUrl,
          auth,
          protocol,
          patch.sortOrder ?? current.sort_order,
          patch.enabled ?? current.enabled,
          patch.defaultImageWatermark ?? current.default_image_watermark,
          patch.defaultVideoWatermark ?? current.default_video_watermark,
          clearTest,
        ],
      );
      return providerView(rows[0]!);
    });
  }

  async putCredential(
    ownerId: string,
    id: string,
    expected: number,
    apiKey: string,
    patch: CustomProviderCredentialPatch = {},
  ) {
    return this.mutate(async (client, policy) => {
      const current = await this.lockProvider(client, ownerId, id);
      requireRevision(current, expected);
      const { baseUrl } = requireCustomProviderTarget(
        patch.baseUrl ?? current.base_url,
        policy.allowLoopback,
      );
      const version = current.credential_version + 1;
      const key = encryptCustomCredential(apiKey, ownerId, id, version, this.config);
      const { rows } = await client.query<ProviderPublicRow>(
        `UPDATE mio_custom_provider_configs p SET
          credential_version=$2,cipher_format=$3,master_key_id=$4,nonce=$5,ciphertext=$6,auth_tag=$7,
          display_name=$8,base_url=$9,auth_mode=$10,default_protocol=$11,
          last_test_status=NULL,last_test_at=NULL,last_test_error=NULL,
          revision=revision+1,updated_at=clock_timestamp()
        WHERE id=$1 RETURNING ${publicProviderColumns}`,
        [
          id,
          version,
          key.cipher_format,
          key.master_key_id,
          key.nonce,
          key.ciphertext,
          key.auth_tag,
          patch.displayName ?? current.display_name,
          baseUrl,
          patch.authMode ?? current.auth_mode,
          patch.defaultProtocol ?? current.default_protocol,
        ],
      );
      return providerView(rows[0]!);
    });
  }

  async deleteProvider(ownerId: string, id: string): Promise<void> {
    await withAuthTransaction(this.pool, async (client) => {
      await this.lockProvider(client, ownerId, id);
      await client.query(
        `DELETE FROM mio_custom_provider_active_defaults
        WHERE owner_id=$1 AND provider_kind='custom' AND provider_id=$2`,
        [ownerId, id],
      );
      await client.query('DELETE FROM mio_custom_provider_configs WHERE id=$1', [id]);
    });
  }

  async listModels(ownerId: string, providerId: string, usage?: Category) {
    // A LEFT JOIN distinguishes an empty card from a missing or foreign card in one snapshot.
    const { rows } = await this.pool.query<ModelRow | { model_key: null }>(
      `SELECT m.* FROM mio_custom_provider_configs p
      LEFT JOIN mio_custom_provider_models m ON m.provider_id=p.id AND m.owner_id=p.owner_id
        AND ($3::text IS NULL OR m.usage=$3)
      WHERE p.owner_id=$1 AND p.id=$2 ORDER BY m.created_at,m.model_key`,
      [ownerId, providerId, usage ?? null],
    );
    if (!rows.length) throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_NOT_CONFIGURED');
    return rows.flatMap((row) => (row.model_key === null ? [] : [modelView(row)]));
  }

  async listAllModels(ownerId: string) {
    const { rows } = await this.pool.query<ModelRow>(
      `SELECT m.* FROM mio_custom_provider_models m JOIN mio_custom_provider_configs p
        ON p.id=m.provider_id AND p.owner_id=m.owner_id
      WHERE m.owner_id=$1 ORDER BY m.created_at,m.model_key`,
      [ownerId],
    );
    return rows.map(modelView);
  }

  async findModel(ownerId: string, modelKey: string) {
    const { rows } = await this.pool.query<ModelRow & { provider: ProviderPublicRow }>(
      `SELECT m.*,(SELECT to_jsonb(card) FROM (SELECT ${publicProviderColumns}) card) AS provider
      FROM mio_custom_provider_models m JOIN mio_custom_provider_configs p
        ON p.id=m.provider_id AND p.owner_id=m.owner_id
      WHERE m.owner_id=$1 AND m.model_key=$2`,
      [ownerId, modelKey],
    );
    const row = rows[0];
    return row ? { provider: providerView(row.provider), model: modelView(row) } : null;
  }

  async findImageAdmission(ownerId: string, modelKey: string) {
    // Route, endpoint and encrypted credential are frozen from one MVCC snapshot.
    const { rows } = await this.pool.query<ImageAdmissionRow>(
      `SELECT coalesce(policy.enabled,false) AS policy_enabled,
        coalesce(policy.allow_loopback,false) AS policy_allow_loopback,m.*,
        (SELECT to_jsonb(card) FROM (SELECT ${publicProviderColumns}) card) AS provider,
        ${credentialColumns}
      FROM (VALUES (1)) AS singleton(id)
      LEFT JOIN mio_custom_provider_policy policy ON policy.id=singleton.id
      LEFT JOIN mio_custom_provider_models m ON policy.enabled AND m.owner_id=$1 AND m.model_key=$2
        AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts WHERE user_id=$1)
      LEFT JOIN mio_custom_provider_configs p ON p.id=m.provider_id AND p.owner_id=m.owner_id`,
      [ownerId, modelKey],
    );
    const row = rows[0]!;
    if (!row.policy_enabled)
      throw new ProviderError(HTTP_STATUS.FORBIDDEN, 'CUSTOM_PROVIDER_DISABLED');
    if (row.model_key === null) return null;
    const provider = row.provider;
    const endpoint = requireEnabledEndpoint(provider, row.policy_allow_loopback);
    return {
      model: modelView(row),
      defaultVideoWatermark: provider.default_video_watermark,
      account: {
        ...snapshotCustomCredential({ ...row, ...provider }),
        endpoint,
        defaultImageWatermark: provider.default_image_watermark,
        providerRevision: provider.revision,
        catalogVersion: null,
      },
    };
  }

  async createModel(ownerId: string, providerId: string, input: CreateCustomModel) {
    return this.mutate(async (client, policy) => {
      const provider = await this.lockProvider(client, ownerId, providerId);
      const model = await insertModel(client, ownerId, provider, input, policy.allowLoopback);
      return { model: modelView(model), revision: provider.revision };
    });
  }

  async patchModel(ownerId: string, providerId: string, modelKey: string, patch: CustomModelPatch) {
    return this.mutate(async (client, policy) => {
      const provider = await this.lockProvider(client, ownerId, providerId);
      const model = await updateModel(
        client,
        ownerId,
        provider,
        modelKey,
        patch,
        policy.allowLoopback,
      );
      return { model: modelView(model), revision: provider.revision };
    });
  }

  async deleteModel(ownerId: string, providerId: string, modelKey: string): Promise<void> {
    await withAuthTransaction(this.pool, async (client) => {
      await this.lockProvider(client, ownerId, providerId);
      const {
        rows: [deleted],
      } = await client.query<Pick<ModelRow, 'usage' | 'is_default'>>(
        `DELETE FROM mio_custom_provider_models WHERE owner_id=$1 AND provider_id=$2
          AND model_key=$3 RETURNING usage,is_default`,
        [ownerId, providerId, modelKey],
      );
      if (!deleted) throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_MODEL_NOT_FOUND');
      if (deleted.is_default)
        await clearActiveProviderDefault(client, ownerId, deleted.usage, 'custom', providerId);
    });
  }

  async activeDefaults(ownerId: string): Promise<CustomProviderActiveDefault[]> {
    const { rows } = await this.pool.query<ActiveDefaultRow>(
      'SELECT usage,provider_kind,provider_id FROM mio_custom_provider_active_defaults WHERE owner_id=$1',
      [ownerId],
    );
    return rows.map((row) => ({
      usage: row.usage,
      providerKind: row.provider_kind,
      providerId: row.provider_id,
    }));
  }

  async writeOneLinkDefault(
    ownerId: string,
    usage: Category,
    providerId: string,
    selected: boolean,
  ): Promise<void> {
    const update = selected ? setActiveProviderDefault : clearActiveProviderDefault;
    await update(this.pool, ownerId, usage, 'onelink', providerId);
  }

  private async findCredential(
    ownerId: string,
    id: string,
    admittedTask = false,
  ): Promise<CredentialLookup> {
    const { rows } = await this.pool.query<CredentialLookup>(
      `SELECT coalesce(policy.enabled,false) AS policy_enabled,
        coalesce(policy.allow_loopback,false) AS policy_allow_loopback,${publicProviderColumns},
        ${credentialColumns}
      FROM (VALUES (1)) AS singleton(id)
      LEFT JOIN mio_custom_provider_policy policy ON policy.id=singleton.id
      LEFT JOIN mio_custom_provider_configs p ON (policy.enabled OR $3) AND p.owner_id=$1 AND p.id=$2
        AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts WHERE user_id=$1)`,
      [ownerId, id, admittedTask],
    );
    return rows[0]!;
  }

  private requireCredential(
    row: CredentialLookup,
    credentialVersion?: number,
  ): CredentialPolicy & ProviderCredentialRow {
    if (!row.policy_enabled)
      throw new ProviderError(HTTP_STATUS.FORBIDDEN, 'CUSTOM_PROVIDER_DISABLED');
    if (row.id === null) throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_NOT_CONFIGURED');
    if (
      !row.has_key ||
      (credentialVersion !== undefined && row.credential_version !== credentialVersion)
    )
      throw new ProviderError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'PROVIDER_CREDENTIAL_UNAVAILABLE');
    return row;
  }

  private openCredentialTarget(ownerId: string, row: CredentialPolicy & ProviderCredentialRow) {
    const endpoint = requireCustomProviderTarget(row.base_url, row.policy_allow_loopback);
    return {
      apiKey: this.openAccountSnapshot(ownerId, snapshotCustomCredential(row)),
      provider: providerView(row),
      endpoint,
    };
  }

  async getChatCredential(ownerId: string, id: string, credentialVersion?: number) {
    const row = this.requireCredential(await this.findCredential(ownerId, id), credentialVersion);
    if (!row.enabled) throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_DISABLED');
    return this.openCredentialTarget(ownerId, row);
  }

  /** Admitted polling uses the current key for this card and the task's frozen endpoint. */
  async getImageTaskCredential(
    ownerId: string,
    id: string,
  ): Promise<ImageTaskCredentialTarget | null> {
    const row = await this.findCredential(ownerId, id, true);
    if (row.id === null) return null;
    return {
      apiKey: this.openAccountSnapshot(ownerId, snapshotCustomCredential(row)),
      baseUrl: row.base_url,
      authMode: row.auth_mode,
    };
  }

  async snapshotAccount(
    ownerId: string,
    id: string,
    { requirePolicyEnabled = false }: { requirePolicyEnabled?: boolean } = {},
  ): Promise<AccountCredentialSnapshot | null> {
    const row = await this.findCredential(ownerId, id);
    if (requirePolicyEnabled && !row.policy_enabled)
      throw new ProviderError(HTTP_STATUS.FORBIDDEN, 'CUSTOM_PROVIDER_DISABLED');
    if (row.id === null || !row.enabled || !row.has_key) return null;
    requireCustomProviderTarget(row.base_url, row.policy_allow_loopback);
    return snapshotCustomCredential(row);
  }

  openAccountSnapshot(ownerId: string, snapshot: AccountCredentialSnapshot): string {
    return openCustomCredential(ownerId, snapshot, this.config);
  }

  async testTarget(ownerId: string, id: string) {
    const row = this.requireCredential(await this.findCredential(ownerId, id));
    return this.openCredentialTarget(ownerId, row);
  }

  async recordTest(
    ownerId: string,
    id: string,
    expected: number,
    error: CustomProviderTestError | null,
  ): Promise<CustomProviderView> {
    // A test admitted before the toggle closed may finish. Its result cannot overwrite a newer card config.
    const { rows } = await this.pool.query<ProviderPublicRow>(
      `UPDATE mio_custom_provider_configs p
      SET last_test_status=$4,last_test_at=clock_timestamp(),last_test_error=$5
      WHERE owner_id=$1 AND id=$2 AND revision=$3 RETURNING ${publicProviderColumns}`,
      [ownerId, id, expected, error === null ? 'connected' : 'failed', error],
    );
    if (!rows[0]) throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_REVISION_CONFLICT');
    return providerView(rows[0]);
  }
}

export async function createCustomProviderStore(
  config: ProviderConfig,
): Promise<CustomProviderStore> {
  const pool = new Pool({
    connectionString: config.databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 8000,
    application_name: 'mio-custom-providers',
  });
  pool.on('error', () => log.error('CUSTOM_PROVIDER_DATABASE_CONNECTION_ERROR'));
  try {
    await checkCustomProviderSchema(pool);
    return new CustomProviderStore(pool, config);
  } catch {
    await pool.end();
    throw new Error(
      'CUSTOM_PROVIDER_SCHEMA: run custom-providers:migrate --apply; database unavailable or incompatible',
    );
  }
}
