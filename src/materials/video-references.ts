import type { Pool, PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { MaterialError } from './contracts.ts';

export interface MaterialVideoSelection {
  materialId: string;
  positionKey: string;
}
export interface MaterialVideoContext {
  providerConfigId: string;
  credentialVersion: number;
  modelId: string;
}
export interface MaterialVideoSnapshot extends MaterialVideoSelection, MaterialVideoContext {
  groupId: string;
  upstreamGroupId: string;
  upstreamAssetId: string;
  groupRevision: number;
  materialRevision: number;
  sourceAssetId: string | null;
  sourceSnapshot: Record<string, unknown>;
}
type Query = Pick<Pool, 'query'> | PoolClient;

/** Read exact locally owned resources; a shared supplier pool is never an ownership authority. */
export async function readMaterialVideoInputs(
  database: Query,
  owner: string,
  selections: readonly MaterialVideoSelection[],
  context: MaterialVideoContext,
): Promise<MaterialVideoSnapshot[]> {
  if (!selections.length) return [];
  const rows = (
    await database.query<{
      id: string;
      group_id: string;
      upstream_asset_id: string;
      upstream_group_id: string;
      revision: number;
      group_revision: number;
      source_asset_id: string | null;
      raw_snapshot: Record<string, unknown>;
    }>(
      `SELECT m.id,m.group_id,m.upstream_asset_id,m.revision,m.source_asset_id,m.raw_snapshot,
      g.upstream_group_id,g.revision AS group_revision
    FROM mio_materials m JOIN mio_material_groups g ON g.id=m.group_id AND g.owner_id=m.owner_id
    WHERE m.owner_id=$1 AND m.id=ANY($2::uuid[]) AND m.state='active' AND g.state='ready'
      AND m.provider_type='onelink' AND g.provider_type='onelink' AND g.upstream_scope='onelink-volc-ark'
      AND ((g.group_type='real' AND g.auth_status='verified') OR (g.group_type='aigc' AND g.auth_status='not_applicable'))
      AND (g.sync_lease_until IS NULL OR g.sync_lease_until<=clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM mio_material_operations o WHERE o.owner_id=m.owner_id
        AND o.target_group_id=g.id AND o.state IN ('creating','deleting','unknown'))`,
      [owner, [...new Set(selections.map((input) => input.materialId))]],
    )
  ).rows;
  const byId = new Map(rows.map((row) => [row.id, row]));
  return selections.map((selection) => {
    const row = byId.get(selection.materialId);
    if (
      !row ||
      !/^group-[0-9]{14}-[A-Za-z0-9]{5}$/.test(row.upstream_group_id) ||
      !/^asset-[0-9]{14}-[A-Za-z0-9]{5}$/.test(row.upstream_asset_id)
    )
      throw new MaterialError(409, 'MATERIAL_NOT_ACTIVE');
    return {
      ...selection,
      ...context,
      groupId: row.group_id,
      upstreamGroupId: row.upstream_group_id,
      upstreamAssetId: row.upstream_asset_id,
      groupRevision: row.group_revision,
      materialRevision: row.revision,
      sourceAssetId: row.source_asset_id,
      sourceSnapshot: row.raw_snapshot,
    };
  });
}

/** Caller owns the generation transaction; lock groups before materials as deletion does. */
export async function bindMaterialVideoReferences(
  client: PoolClient,
  owner: string,
  jobId: string,
  inputs: readonly MaterialVideoSnapshot[],
): Promise<void> {
  if (!inputs.length) return;
  if (new Set(inputs.map((input) => input.positionKey)).size !== inputs.length)
    throw new MaterialError(409, 'MATERIAL_REFERENCE_CONFLICT');
  await client.query(
    'SELECT id FROM mio_material_groups WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
    [owner, [...new Set(inputs.map((input) => input.groupId))].sort()],
  );
  await client.query(
    'SELECT id FROM mio_materials WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
    [owner, [...new Set(inputs.map((input) => input.materialId))].sort()],
  );
  const current = await readMaterialVideoInputs(client, owner, inputs, inputs[0]!);
  for (const [index, input] of inputs.entries()) {
    const row = current[index]!;
    if (
      row.groupId !== input.groupId ||
      row.upstreamGroupId !== input.upstreamGroupId ||
      row.upstreamAssetId !== input.upstreamAssetId ||
      row.groupRevision !== input.groupRevision ||
      row.materialRevision !== input.materialRevision ||
      row.sourceAssetId !== input.sourceAssetId ||
      JSON.stringify(row.sourceSnapshot) !== JSON.stringify(input.sourceSnapshot)
    )
      throw new MaterialError(409, 'MATERIAL_REFERENCE_CONFLICT');
    await client.query(
      `INSERT INTO mio_material_references(id,owner_id,material_id,group_id,job_id,position_key,snapshot)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [
        createId(),
        owner,
        input.materialId,
        input.groupId,
        jobId,
        input.positionKey,
        JSON.stringify(input),
      ],
    );
  }
}

/** A group cascade must cover every in-flight member, including locally hidden members. */
export async function assertMaterialVideoIdle(
  client: PoolClient,
  owner: string,
  groupId: string,
  materialId?: string,
) {
  const used = await client.query(
    `SELECT 1 FROM mio_material_references WHERE owner_id=$1 AND group_id=$2
    AND ($3::uuid IS NULL OR material_id=$3) AND released_at IS NULL LIMIT 1`,
    [owner, groupId, materialId ?? null],
  );
  if (used.rowCount) throw new MaterialError(409, 'RESOURCE_IN_USE');
}

/** Keep the frozen audit after terminal reconciliation; unknown results remain held. */
export async function releaseMaterialVideoReferences(
  client: PoolClient,
  owner: string,
  jobId: string,
) {
  await client.query(
    'UPDATE mio_material_references SET released_at=now() WHERE owner_id=$1 AND job_id=$2 AND released_at IS NULL',
    [owner, jobId],
  );
}
