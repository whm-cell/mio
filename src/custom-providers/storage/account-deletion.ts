import type { AccountDomainStore } from '../../account-deletion/domain-store.ts';

export async function revokeCustomProviderAccount(
  store: AccountDomainStore,
  owner: string,
  finalizedAt: Date,
) {
  await store.closeAccount(owner, finalizedAt);
  await store.transaction(owner, async (client) => {
    await client.query(
      `UPDATE mio_custom_provider_configs SET enabled=false,ciphertext=''::bytea,
        nonce=decode(repeat('00',12),'hex'),auth_tag=decode(repeat('00',16),'hex'),
        revision=revision+1,credential_version=credential_version+1,updated_at=clock_timestamp()
      WHERE owner_id=$1 AND (enabled OR octet_length(ciphertext)>0)`,
      [owner],
    );
  });
  return { done: true, remaining: 0 };
}

/** Drain child rows first so provider FKs never cascade an unbounded cleanup batch. */
export async function deleteCustomProviderAccount(store: AccountDomainStore, owner: string) {
  return store.batch(owner, 'custom-providers', async (client) => {
    await client.query('DELETE FROM mio_custom_provider_active_defaults WHERE owner_id=$1', [
      owner,
    ]);
    await client.query(
      `DELETE FROM mio_custom_provider_models WHERE model_key IN (
        SELECT model_key FROM mio_custom_provider_models WHERE owner_id=$1 ORDER BY model_key LIMIT 100
      )`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_custom_provider_voices WHERE id IN (
        SELECT id FROM mio_custom_provider_voices WHERE owner_id=$1 ORDER BY id LIMIT 100
      )`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_custom_provider_configs p WHERE owner_id=$1 AND NOT EXISTS (
        SELECT 1 FROM mio_custom_provider_models m WHERE m.provider_id=p.id
      ) AND NOT EXISTS (SELECT 1 FROM mio_custom_provider_voices v WHERE v.provider_id=p.id)`,
      [owner],
    );
    const { rows } = await client.query<{ remaining: number }>(
      `SELECT (
        (SELECT count(*) FROM mio_custom_provider_configs WHERE owner_id=$1) +
        (SELECT count(*) FROM mio_custom_provider_models WHERE owner_id=$1) +
        (SELECT count(*) FROM mio_custom_provider_voices WHERE owner_id=$1) +
        (SELECT count(*) FROM mio_custom_provider_active_defaults WHERE owner_id=$1)
      )::int AS remaining`,
      [owner],
    );
    return rows[0]!.remaining;
  });
}
