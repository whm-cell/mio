import type { Pool } from 'pg';
import type { Category } from '../../providers/contracts.ts';
import type { CustomProviderActiveDefault } from './contracts.ts';

/** Called inside the transaction that commits the card's personal default. */
export async function setActiveProviderDefault(
  db: Pick<Pool, 'query'>,
  ownerId: string,
  usage: Category,
  providerKind: CustomProviderActiveDefault['providerKind'],
  providerId: string,
): Promise<void> {
  await db.query(
    `INSERT INTO mio_custom_provider_active_defaults(owner_id,usage,provider_kind,provider_id)
    VALUES($1,$2,$3,$4)
    ON CONFLICT (owner_id,usage) DO UPDATE
    SET provider_kind=EXCLUDED.provider_kind,provider_id=EXCLUDED.provider_id,
      updated_at=clock_timestamp()
    WHERE (mio_custom_provider_active_defaults.provider_kind,mio_custom_provider_active_defaults.provider_id)
      IS DISTINCT FROM (EXCLUDED.provider_kind,EXCLUDED.provider_id)`,
    [ownerId, usage, providerKind, providerId],
  );
}

export async function clearActiveProviderDefault(
  db: Pick<Pool, 'query'>,
  ownerId: string,
  usage: Category,
  providerKind: CustomProviderActiveDefault['providerKind'],
  providerId: string,
): Promise<void> {
  await db.query(
    `DELETE FROM mio_custom_provider_active_defaults
    WHERE owner_id=$1 AND usage=$2 AND provider_kind=$3 AND provider_id=$4`,
    [ownerId, usage, providerKind, providerId],
  );
}
