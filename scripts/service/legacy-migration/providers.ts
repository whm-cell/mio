import { createDecipheriv } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ProviderConfig } from '../../../src/providers/config.ts';
import type { Discovery } from '../../../src/providers/contracts.ts';
import { decryptCredential, encryptCredential } from '../../../src/providers/credentials.ts';
import type { ProviderStore } from '../../../src/providers/store.ts';
import { discoverModels, DiscoveryError } from '../../../src/integrations/onelink/models.ts';
import type { DiscoveredModel, ModelTransport } from '../../../src/integrations/onelink/models.ts';
import { transaction } from '../../../src/generations/transaction.ts';
import type { MigrationPlan } from './load-model.ts';
import { conflict, MigrationError, priorMapping, writeMapping } from './ledger.ts';

type LegacyProvider = MigrationPlan['providers'][number];
type Cipher = LegacyProvider['cipher'];
const receiptTable = 'mio_legacy_migration_receipts';

export function decodeLegacyKey(value: string | undefined): Buffer {
  const key = Buffer.from(value ?? '', 'base64');
  if (key.length !== 32 || key.toString('base64') !== value)
    throw new MigrationError('MIGRATION_LEGACY_KEY_INVALID');
  return key;
}

function legacyCredential(cipher: Cipher, key: Buffer): string {
  let plaintext: Buffer | undefined;
  try {
    if (cipher.format !== 'aes-256-gcm.v1') throw new Error();
    const decrypt = createDecipheriv('aes-256-gcm', key, Buffer.from(cipher.nonce, 'base64'), {
      authTagLength: 16,
    });
    if (cipher.aad !== undefined) decrypt.setAAD(Buffer.from(cipher.aad, 'base64'));
    decrypt.setAuthTag(Buffer.from(cipher.authTag, 'base64'));
    plaintext = Buffer.concat([
      decrypt.update(Buffer.from(cipher.ciphertext, 'base64')),
      decrypt.final(),
    ]);
    const apiKey = new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
    if (!apiKey || plaintext.length > 4096 || /\s|[\u0000-\u001f\u007f*•]/.test(apiKey))
      throw new Error();
    new Headers({ authorization: 'Bearer ' + apiKey });
    return apiKey;
  } catch {
    throw new MigrationError('MIGRATION_LEGACY_CREDENTIAL_INVALID');
  } finally {
    plaintext?.fill(0);
  }
}

export async function importProvider(
  media: PoolClient,
  providerPool: Pool,
  config: ProviderConfig,
  key: Buffer,
  source: LegacyProvider,
  ownerId: string,
) {
  const prior = await priorMapping(media, 'provider', source);
  if (prior !== undefined) {
    if (prior !== source.id) conflict('provider', source);
    return { inserted: false, repaired: false };
  }
  const inserted = await transaction(providerPool, async (client) => {
    const receipt = await priorMapping(client, 'provider', source, receiptTable);
    if (receipt !== undefined) {
      if (receipt !== source.id) conflict('provider', source);
      return false;
    }
    const binding = { ownerId, providerId: source.id, credentialVersion: 1 };
    const cipher = encryptCredential(legacyCredential(source.cipher, key), binding, config);
    await client.query(
      `INSERT INTO mio_provider_configs(id,owner_id,enabled,default_image_watermark,
        default_video_watermark,revision,credential_version,cipher_format,master_key_id,
        nonce,ciphertext,auth_tag,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,1,1,$6,$7,$8,$9,$10,COALESCE($11,now()),COALESCE($12,now()))`,
      [
        source.id,
        ownerId,
        source.enabled,
        source.defaultImageWatermark,
        source.defaultVideoWatermark,
        cipher.cipher_format,
        cipher.master_key_id,
        cipher.nonce,
        cipher.ciphertext,
        cipher.auth_tag,
        source.createdAt,
        source.updatedAt,
      ],
    );
    await writeMapping(client, 'provider', source, source.id, receiptTable);
    return true;
  });
  await writeMapping(media, 'provider', source, source.id);
  return { inserted, repaired: !inserted };
}

type DiscoveryState = 'dispatching' | 'connected' | 'rejected' | 'uncertain';
interface DiscoveryReceipt {
  readonly state: DiscoveryState;
  readonly refresh_seq: number;
  readonly error_code: string | null;
}

export interface DiscoveryAudit {
  readonly providerId: string;
  readonly state: Exclude<DiscoveryState, 'dispatching'>;
  readonly errorCode: string | null;
}

function discoveryTerminal(error: string | null): DiscoveryAudit['state'] {
  if (error === null) return 'connected';
  return error === 'UPSTREAM_AUTH_REJECTED' ? 'rejected' : 'uncertain';
}

async function finishDiscovery(
  media: PoolClient,
  providerId: string,
  errorCode: string | null,
): Promise<DiscoveryAudit> {
  const state = discoveryTerminal(errorCode);
  await media.query(
    `UPDATE mio_legacy_migration_discovery SET state=$2,error_code=$3
      WHERE provider_id=$1 AND state='dispatching'`,
    [providerId, state, errorCode],
  );
  return { providerId, state, errorCode };
}

export async function discoverMigratedProvider(
  media: PoolClient,
  store: ProviderStore,
  config: ProviderConfig,
  providerId: string,
  ownerId: string,
  transport: ModelTransport,
): Promise<DiscoveryAudit> {
  const prior = (
    await media.query<DiscoveryReceipt>(
      'SELECT state,refresh_seq,error_code FROM mio_legacy_migration_discovery WHERE provider_id=$1',
      [providerId],
    )
  ).rows[0];
  if (prior !== undefined && prior.state !== 'dispatching')
    return { providerId, state: prior.state, errorCode: prior.error_code };

  const current = await store.current(ownerId);
  if (prior) {
    const confirmed =
      current?.id === providerId &&
      current.credential_version === 1 &&
      current.latest_refresh_seq === prior.refresh_seq &&
      current.discovery?.refreshSeq === prior.refresh_seq &&
      current.discovery.credentialVersion === 1;
    const errorCode = confirmed ? current!.discovery!.error : 'MIGRATION_DISCOVERY_OUTCOME_UNKNOWN';
    // Make the running attempt readable as uncertain without reusing its dispatch right.
    if (
      !confirmed &&
      current?.id === providerId &&
      current.credential_version === 1 &&
      current.latest_refresh_seq === prior.refresh_seq &&
      current.last_attempt_status === 'running'
    ) {
      await store.finishRefresh(
        ownerId,
        current,
        {
          credentialVersion: 1,
          refreshSeq: prior.refresh_seq,
          checkedAt: new Date().toISOString(),
          scope: 'models-only',
          status: 'failed',
          ids: [],
          error: errorCode,
        },
        [],
      );
    }
    return finishDiscovery(media, providerId, errorCode);
  }
  if (current?.id !== providerId || current.credential_version !== 1)
    throw new MigrationError('MIGRATION_PROVIDER_CHANGED', 'provider', providerId);

  const start = await store.beginRefresh(ownerId);
  if (start.id !== providerId || start.credential_version !== 1)
    throw new MigrationError('MIGRATION_PROVIDER_CHANGED', 'provider', providerId);
  const apiKey = decryptCredential(start, { ownerId, providerId, credentialVersion: 1 }, config);
  // Commit the dispatch right before sending. A lost process may leave an unknown outcome.
  await media.query(
    `INSERT INTO mio_legacy_migration_discovery(provider_id,refresh_seq,state)
      VALUES($1,$2,'dispatching')`,
    [providerId, start.latest_refresh_seq],
  );
  let models: DiscoveredModel[] = [];
  let errorCode: string | null = null;
  try {
    models = await discoverModels(apiKey, transport);
  } catch (error) {
    errorCode = error instanceof DiscoveryError ? error.code : 'UPSTREAM_UNAVAILABLE';
  }
  const result: Discovery = {
    credentialVersion: 1,
    refreshSeq: start.latest_refresh_seq,
    checkedAt: new Date().toISOString(),
    scope: 'models-only',
    status: errorCode === null ? 'connected' : 'failed',
    ids: models.map((model) => model.id),
    error: errorCode,
  };
  await store.finishRefresh(ownerId, start, result, models);
  return finishDiscovery(media, providerId, errorCode);
}
