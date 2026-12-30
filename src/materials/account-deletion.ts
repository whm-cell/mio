import type { AccountDomainStore } from '../account-deletion/domain-store.ts';

/**
 * Delete in FK order. The binding rows are disposable line state and never own
 * the source asset, so the logical material tombstone remains the only holder
 * decision for COS cleanup.
 */
export function deleteMaterialAccount(store: AccountDomainStore, userId: string) {
  return store.batch(userId, 'materials', async (client) => {
    const { rows } = await client.query<{ auth: boolean; references: boolean }>(
      `SELECT to_regclass('mio_material_auth_sessions') IS NOT NULL AS auth,
        to_regclass('mio_material_references') IS NOT NULL AS references`,
    );
    const tables = rows[0]!;
    let authRemaining = 0;
    if (tables.auth) {
      await client.query(
        `DELETE FROM mio_material_auth_sessions WHERE ctid IN (
          SELECT ctid FROM mio_material_auth_sessions WHERE owner_id=$1 LIMIT 100
        )`,
        [userId],
      );
      authRemaining = Number(
        (
          await client.query<{ count: string }>(
            'SELECT count(*)::text AS count FROM mio_material_auth_sessions WHERE owner_id=$1',
            [userId],
          )
        ).rows[0]!.count,
      );
    }
    await client.query(
      `DELETE FROM mio_material_operations WHERE ctid IN (
        SELECT ctid FROM mio_material_operations WHERE owner_id=$1 LIMIT 100
      )`,
      [userId],
    );
    await client.query(
      `DELETE FROM mio_material_references WHERE ctid IN (
        SELECT ctid FROM mio_material_references WHERE owner_id=$1 LIMIT 100
      )`,
      [userId],
    );
    await client.query(
      `DELETE FROM mio_material_asset_bindings WHERE ctid IN (
        SELECT ctid FROM mio_material_asset_bindings WHERE owner_id=$1 LIMIT 100
      )`,
      [userId],
    );
    // Parent rows are eligible only when every child row has been removed. This
    // keeps a large child fan-out resumable across scheduler batches instead of
    // rolling back the whole transaction on a deferred parent delete.
    await client.query(
      `DELETE FROM mio_materials m WHERE m.ctid IN (
        SELECT m2.ctid FROM mio_materials m2
        WHERE m2.owner_id=$1
          AND NOT EXISTS (SELECT 1 FROM mio_material_references r
            WHERE r.owner_id=m2.owner_id AND r.material_id=m2.id)
          AND NOT EXISTS (SELECT 1 FROM mio_material_asset_bindings b
            WHERE b.owner_id=m2.owner_id AND b.material_id=m2.id)
          AND NOT EXISTS (SELECT 1 FROM mio_material_operations o
            WHERE o.owner_id=m2.owner_id AND o.target_material_id=m2.id)
        LIMIT 100
      )`,
      [userId],
    );
    await client.query(
      `DELETE FROM mio_material_group_bindings b WHERE b.ctid IN (
        SELECT b2.ctid FROM mio_material_group_bindings b2
        WHERE b2.owner_id=$1
          AND NOT EXISTS (SELECT 1 FROM mio_material_asset_bindings a
            WHERE a.owner_id=b2.owner_id AND a.group_binding_id=b2.id)
        LIMIT 100
      )`,
      [userId],
    );
    await client.query(
      `DELETE FROM mio_material_groups g WHERE g.ctid IN (
        SELECT g2.ctid FROM mio_material_groups g2
        WHERE g2.owner_id=$1
          AND NOT EXISTS (SELECT 1 FROM mio_materials m
            WHERE m.owner_id=g2.owner_id AND m.group_id=g2.id)
          AND NOT EXISTS (SELECT 1 FROM mio_material_group_bindings b
            WHERE b.owner_id=g2.owner_id AND b.group_id=g2.id)
          AND NOT EXISTS (SELECT 1 FROM mio_material_operations o
            WHERE o.owner_id=g2.owner_id AND o.target_group_id=g2.id)
          ${
            tables.references
              ? `AND NOT EXISTS (SELECT 1 FROM mio_material_references r
            WHERE r.owner_id=g2.owner_id AND r.group_id=g2.id)`
              : ''
          }
          ${
            tables.auth
              ? `AND NOT EXISTS (SELECT 1 FROM mio_material_auth_sessions s
            WHERE s.owner_id=g2.owner_id AND s.group_id=g2.id)`
              : ''
          }
        LIMIT 100
      )`,
      [userId],
    );
    const result = await client.query<{ remaining: number }>(
      `SELECT (
        (SELECT count(*) FROM mio_material_operations WHERE owner_id=$1)+
        (SELECT count(*) FROM mio_material_references WHERE owner_id=$1)+
        (SELECT count(*) FROM mio_material_asset_bindings WHERE owner_id=$1)+
        (SELECT count(*) FROM mio_materials WHERE owner_id=$1)+
        (SELECT count(*) FROM mio_material_group_bindings WHERE owner_id=$1)+
        (SELECT count(*) FROM mio_material_groups WHERE owner_id=$1)
      )::integer AS remaining`,
      [userId],
    );
    return result.rows[0]!.remaining + authRemaining;
  });
}
