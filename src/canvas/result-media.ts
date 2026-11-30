import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { CanvasError } from './contracts.ts';
import type { ResultSource } from './result-input.ts';
import { canvasSelectionKey, readCanvasSelections } from './selection.ts';

/** Authorization and publication share the canvas transaction; signing is never a preflight. */
export async function authorizeResultMedia(
  client: PoolClient,
  owner: string,
  assetId: string,
  nodeType: string,
  source: ResultSource,
) {
  const asset = (
    await client.query<{ content_type: string }>(
      `SELECT content_type FROM mio_assets WHERE id=$1 AND owner_id=$2 AND state='ready'
     AND raw_key IS NOT NULL FOR UPDATE`,
      [assetId, owner],
    )
  ).rows[0];
  if (!asset || asset.content_type.split('/')[0] !== nodeType)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'RESULT_MEDIA_UNAVAILABLE');
  const selected = (await readCanvasSelections(client, owner, [source], true)).get(
    canvasSelectionKey(source),
  );
  if (selected?.asset_id !== assetId)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'RESULT_SOURCE_UNAVAILABLE');
}
