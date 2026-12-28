import { AssetError } from '../assets/contracts.ts';
import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { MediaType } from '../asset-library/contracts.ts';
import {
  businessHolderType,
  ordinaryUploadSQL,
  savedPositionSQL,
} from '../asset-library/references.ts';
import { readGrantedAssets } from './granted-assets.ts';
import { CanvasError, invalidBody, requireProcessableCanvasMedia } from './contracts.ts';
import type { MediaSelection } from './contracts.ts';

export async function checkUploadCanvas(client: PoolClient, owner: string, canvasId: string) {
  const {
    rows: [canvas],
  } = await client.query<{ project_archived: boolean; archived: boolean }>(
    `SELECT p.archived_at IS NOT NULL AS project_archived,c.archived_at IS NOT NULL AS archived
      FROM mio_canvases c JOIN mio_canvas_projects p ON p.owner_id=c.owner_id AND p.id=c.project_id
      WHERE c.owner_id=$1 AND c.id=$2 FOR UPDATE OF p,c`,
    [owner, canvasId],
  );
  if (!canvas) throw new AssetError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  if (canvas.project_archived || canvas.archived)
    throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_INPUT_INVALID');
}

interface SelectableAsset {
  readonly id: string;
  readonly media_type: string;
  readonly content_type: string;
  readonly raw_key: string;
  readonly size_bytes: string;
  readonly direct_upload: boolean;
  readonly bootstrap: boolean;
}
interface SelectableMaterial {
  readonly id: string;
  readonly source_asset_id: string | null;
  readonly media_type: string;
}
interface RequestedMedia {
  readonly selection: MediaSelection;
  readonly mediaType: MediaType | null;
}
export interface BoundMedia {
  readonly assetIds: readonly string[];
  readonly grantedAssetId?: string;
  readonly uploadObject: { rawKey: string; size: number; contentType: string } | null;
  readonly bootstrapAssetId: string | null;
  readonly uploadedVideoId: string | null;
}

export async function authorizeCanvasMedia(
  client: Pick<PoolClient, 'query'>,
  owner: string,
  canvasId: string,
  requests: readonly RequestedMedia[],
  materialsInstalled: boolean,
  usage: 'save' | 'process' = 'process',
): Promise<readonly BoundMedia[]> {
  const assetIds = [
    ...new Set(
      requests.flatMap(({ selection }) =>
        selection.assetId === undefined ? [] : [selection.assetId],
      ),
    ),
  ];
  const materialIds = [
    ...new Set(
      requests.flatMap(({ selection }) =>
        selection.materialId === undefined ? [] : [selection.materialId],
      ),
    ),
  ];
  const assets =
    assetIds.length === 0
      ? []
      : (
          await client.query<SelectableAsset>(
            `WITH candidates AS (
        SELECT a.id,a.raw_key,a.owner_id,a.content_type,a.size_bytes,split_part(lower(a.content_type),'/',1) AS media_type,
          (a.staging_key='mio/staging/'||a.id
            OR (a.staging_key=a.raw_key AND a.expires_at>a.created_at))
            AND a.raw_key LIKE 'mio/raw/'||a.id||'/%'
            AND NOT EXISTS(SELECT 1 FROM mio_personal_uploads u WHERE u.owner_id=a.owner_id AND u.asset_id=a.id)
            AS direct_upload,
          EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id
            AND (${ordinaryUploadSQL}
              OR (h.holder_type='upload_lease' AND h.holder_id=$4 AND a.expires_at>statement_timestamp()))) AS bootstrap
        FROM mio_assets a WHERE a.owner_id=$1 AND a.id=ANY($2::uuid[])
          AND a.state='ready' AND a.raw_key IS NOT NULL AND lower(a.content_type)~'^(image|video|audio)/'
      )
      SELECT a.id,a.media_type,a.content_type,a.raw_key,a.size_bytes,a.direct_upload,a.bootstrap FROM candidates a
      WHERE (a.direct_upload AND a.bootstrap
        OR EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id
          AND h.holder_type=$3)
        OR ($5::boolean AND EXISTS(
          SELECT 1 FROM mio_canvases dst
          JOIN mio_canvases src ON src.owner_id=dst.owner_id AND src.project_id=dst.project_id
          JOIN mio_asset_holders h ON h.owner_id=src.owner_id AND h.holder_type='canvas:'||src.id::text
          WHERE dst.owner_id=a.owner_id AND dst.id=$4::text::uuid AND dst.archived_at IS NULL
            AND src.archived_at IS NULL AND h.asset_id=a.id AND ${savedPositionSQL}))
        OR EXISTS(SELECT 1 FROM mio_asset_history h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id AND h.state='active')
        OR EXISTS(SELECT 1 FROM mio_personal_items p JOIN mio_asset_holders h
          ON h.owner_id=p.owner_id AND h.asset_id=p.asset_id AND h.holder_type='personal_item' AND h.holder_id=p.id::text
          WHERE p.owner_id=a.owner_id AND p.asset_id=a.id AND p.state='active'))
        AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
          AND gc.state IN ('pending','deleting','deleted'))`,
            [
              owner,
              assetIds,
              businessHolderType({ type: 'canvas', id: canvasId }),
              canvasId,
              usage === 'save',
            ],
          )
        ).rows;
  const materials =
    materialIds.length === 0 || !materialsInstalled
      ? []
      : (
          await client.query<SelectableMaterial>(
            `SELECT m.id,m.source_asset_id,m.asset_type AS media_type FROM mio_materials m
        JOIN mio_material_groups g ON g.id=m.group_id AND g.owner_id=m.owner_id
        WHERE m.owner_id=$1 AND m.id=ANY($2::uuid[]) AND m.state='active' AND g.state='ready'`,
            [owner, materialIds],
          )
        ).rows;
  const assetById = new Map(assets.map((row) => [row.id, row]));
  const materialById = new Map(materials.map((row) => [row.id, row]));
  const grantById = new Map(
    (
      await readGrantedAssets(
        client,
        owner,
        canvasId,
        assetIds.filter((id) => !assetById.has(id)),
      )
    ).map((row) => [row.id, row]),
  );
  return requests.map(({ selection, mediaType }) => {
    if (selection.assetId !== undefined) {
      const asset = assetById.get(selection.assetId);
      if (!asset) {
        const granted = grantById.get(selection.assetId);
        if (!granted) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
        requireProcessableCanvasMedia(usage === 'process');
        if (mediaType !== null && !granted.content_type.toLowerCase().startsWith(mediaType + '/'))
          invalidBody();
        return {
          assetIds: [],
          grantedAssetId: granted.id,
          uploadObject: null,
          bootstrapAssetId: null,
          uploadedVideoId: null,
        };
      }
      if (mediaType !== null && mediaType !== asset.media_type) invalidBody();
      return {
        assetIds: [asset.id],
        uploadObject: asset.direct_upload
          ? {
              rawKey: asset.raw_key,
              size: Number(asset.size_bytes),
              contentType: asset.content_type,
            }
          : null,
        bootstrapAssetId: asset.direct_upload && asset.bootstrap ? asset.id : null,
        uploadedVideoId: asset.direct_upload && asset.media_type === 'video' ? asset.id : null,
      };
    }
    const material = materialById.get(selection.materialId);
    if (!material) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'MATERIAL_NOT_FOUND');
    if (mediaType !== null && mediaType !== material.media_type) invalidBody();
    return {
      assetIds: material.source_asset_id === null ? [] : [material.source_asset_id],
      uploadObject: null,
      bootstrapAssetId: null,
      uploadedVideoId: null,
    };
  });
}

export async function enqueueCanvasDerivatives(
  client: PoolClient,
  owner: string,
  assetIds: readonly string[],
) {
  if (assetIds.length === 0) return;
  const installed = (
    await client.query<{ installed: boolean }>(
      "SELECT to_regclass('mio_media_jobs') IS NOT NULL AS installed",
    )
  ).rows[0]!.installed;
  const previous = installed
    ? `
    SELECT DISTINCT ON (r.id) r.id,j.id AS job_id,j.request_id FROM requested r JOIN mio_media_jobs j
      ON j.owner_id=$1 AND j.inputs->0->>'assetId'=r.id::text
      AND j.operation='video.derivatives' AND j.parameters->>'profile'='canvas'
      AND j.state IN ('accepted','queued','running','reconciling','succeeded')
    ORDER BY r.id,(j.state='succeeded') DESC,j.created_at DESC,j.id DESC
  `
    : 'SELECT NULL::uuid AS id,NULL::uuid AS job_id,NULL::uuid AS request_id WHERE false';
  await client.query(
    `WITH requested AS (SELECT DISTINCT id FROM unnest($2::uuid[]) id), previous AS (${previous})
      INSERT INTO mio_canvas_derivatives(owner_id,asset_id,request_id,job_id)
      SELECT $1,r.id,COALESCE(p.request_id,gen_random_uuid()),p.job_id FROM requested r LEFT JOIN previous p ON p.id=r.id
      ON CONFLICT(owner_id,asset_id) DO NOTHING`,
    [owner, assetIds],
  );
}
