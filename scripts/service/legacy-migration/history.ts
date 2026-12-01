import type { PoolClient } from 'pg';
import { handoffAssetBootstrap, lockAssetBinding } from '../../../src/asset-library/references.ts';
import type { MigrationPlan } from './load-model.ts';
import { inMediaTransaction, writeDomainRow } from './ledger.ts';

type LegacyHistory = MigrationPlan['history'][number];

/** Producer registration requires an observed completion time. Historical imports also carry null
 * and tombstones, with the same production identity and owned ready-asset checks as U1. */
export function importHistory(client: PoolClient, item: LegacyHistory, ownerId: string) {
  return inMediaTransaction(client, () =>
    writeDomainRow(client, 'history', item, async () => {
      const assetId = item.state === 'purged' ? null : item.assetId;
      if (assetId !== null) await lockAssetBinding(client, ownerId, [assetId], item.mediaType);
      const active = item.state === 'active';
      await client.query(
        `INSERT INTO mio_asset_history(id,owner_id,producer_kind,business_task_id,
          output_index,state,asset_id,media_type,completed_at,display_prompt,transcript,
          display_name,source_snapshot,source_deleted,project_id,context_type,context_id,
          width,height,duration_seconds)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18,$19,$20)`,
        [
          item.id,
          ownerId,
          item.producerKind,
          item.businessTaskId,
          item.outputIndex,
          item.state,
          assetId,
          item.mediaType,
          active ? item.completedAt : null,
          active ? item.displayPrompt : null,
          active ? item.transcript : null,
          active ? item.displayName : '',
          JSON.stringify(active ? item.sourceSnapshot : {}),
          active ? item.sourceDeleted : true,
          active ? item.projectId : null,
          active ? item.contextType : null,
          active ? item.contextId : null,
          active ? item.width : null,
          active ? item.height : null,
          active ? item.durationSeconds : null,
        ],
      );
      if (assetId !== null) {
        await client.query(
          `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
            VALUES($1,$2,'history',$3)`,
          [ownerId, assetId, item.id],
        );
        await handoffAssetBootstrap(client, ownerId, [assetId]);
      }
    }),
  );
}
