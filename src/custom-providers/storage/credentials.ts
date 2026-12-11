import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { ProviderConfig } from '../../providers/config.ts';
import { ProviderError } from '../../providers/contracts.ts';
import type { AccountCredentialSnapshot } from '../../providers/contracts.ts';
import { serializeCredentialSnapshot } from '../../providers/credentials.ts';
import type { CredentialEnvelope } from '../../providers/credentials.ts';

export type CustomCredentialKey = Pick<ProviderConfig, 'masterKey' | 'masterKeyId'>;

function associatedData(ownerId: string, providerId: string, version: number, keyId: string) {
  return Buffer.from(
    JSON.stringify(['mio:custom-provider:credential:1', ownerId, providerId, version, keyId]),
  );
}

export function encryptCustomCredential(
  apiKey: string,
  ownerId: string,
  providerId: string,
  version: number,
  config: CustomCredentialKey,
): CredentialEnvelope {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', config.masterKey, nonce);
  cipher.setAAD(associatedData(ownerId, providerId, version, config.masterKeyId));
  return {
    cipher_format: 1,
    master_key_id: config.masterKeyId,
    nonce,
    ciphertext: Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()]),
    auth_tag: cipher.getAuthTag(),
  };
}

export function snapshotCustomCredential(
  row: Parameters<typeof serializeCredentialSnapshot>[0],
): AccountCredentialSnapshot {
  return { ...serializeCredentialSnapshot(row), providerKind: 'custom' };
}

export function openCustomCredential(
  ownerId: string,
  snapshot: AccountCredentialSnapshot,
  config: CustomCredentialKey,
): string {
  const { providerConfigId, credentialVersion, credential } = snapshot;
  try {
    const nonce = Buffer.from(credential.nonce, 'base64');
    const tag = Buffer.from(credential.authTag, 'base64');
    const ciphertext = Buffer.from(credential.ciphertext, 'base64');
    if (
      credential.cipherFormat !== 1 ||
      credential.masterKeyId !== config.masterKeyId ||
      nonce.length !== 12 ||
      tag.length !== 16 ||
      ciphertext.length === 0
    ) {
      throw new Error();
    }
    const cipher = createDecipheriv('aes-256-gcm', config.masterKey, nonce, { authTagLength: 16 });
    cipher.setAAD(associatedData(ownerId, providerConfigId, credentialVersion, config.masterKeyId));
    cipher.setAuthTag(tag);
    return Buffer.concat([cipher.update(ciphertext), cipher.final()]).toString('utf8');
  } catch {
    throw new ProviderError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'PROVIDER_CREDENTIAL_UNAVAILABLE');
  }
}
