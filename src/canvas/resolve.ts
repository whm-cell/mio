import type { AssetLibraryService } from '../asset-library/service.ts';
import { mediaExtension } from '../assets/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { mediaHlsPath } from '../compute/media/hls.ts';
import { readGrantedAssets } from './granted-assets.ts';
import { videoDerivatives, type VideoDerivative } from './video-derivatives.ts';
import type { CanvasStore } from './store.ts';

interface Derivative {
  readonly asset_id: string;
  readonly role: 'thumbnail' | 'poster' | 'preview' | 'hls';
  readonly job_id: string;
  readonly raw_key: string;
  readonly content_type: string;
}

/** Extend the canvas context only. The asset library still owns authorization and original signing. */
export function withCanvasAssetResolution(
  library: AssetLibraryService,
  store: CanvasStore,
  objects: AssetObjectStore,
): AssetLibraryService {
  return {
    ...library,
    async resolve(actor, input) {
      if (input.context?.type !== 'canvas') return library.resolve(actor, input);
      const materialIds = input.materialIds;
      const bound =
        materialIds.length === 0
          ? new Set<string>()
          : await store.materialPositions(actor.userId, input.context.id, materialIds);
      const [resolved, granted] = await Promise.all([
        library.resolve(actor, {
          ...input,
          materialIds: materialIds.filter((id) => bound.has(id)),
        }),
        readGrantedAssets(store.pool, actor.userId, input.context.id, input.assetIds),
      ]);
      const grants = new Map(granted.map((asset) => [asset.id, asset]));
      // A frozen grant can have retained preview files even without a local compute worker.
      const grantedVideos = granted.flatMap((source) =>
        source.content_type.toLowerCase().startsWith('video/') ? [source.id] : [],
      );
      const previews = Map.groupBy(
        await videoDerivatives(store.pool, grantedVideos),
        (file) => file.sourceId,
      );
      const assets = resolved.assets.map((item) => {
        if (item.available) return item;
        const source = grants.get(item.assetId);
        if (!source || !objects.originalUrl) return item;
        const format = mediaExtension(source.content_type);
        const previewUrl = (role: VideoDerivative['role']) => {
          const file = previews
            .get(source.id)
            ?.find(
              (entry) => entry.sourceOwnerId === source.source_owner_id && entry.role === role,
            );
          return file ? objects.originalUrl!(file.key, file.contentType) : null;
        };
        return {
          assetId: source.id,
          available: true as const,
          contentType: source.content_type,
          size: Number(source.size_bytes),
          originalUrl: objects.originalUrl(source.raw_key, source.content_type),
          downloadUrl: objects.downloadUrl(
            source.raw_key,
            format === undefined ? 'media' : 'media.' + format,
          ),
          thumbnailUrl:
            previewUrl('thumbnail') ??
            (source.thumbnail_key && source.thumbnail_content_type
              ? objects.originalUrl(source.thumbnail_key, source.thumbnail_content_type)
              : null),
          posterUrl: previewUrl('poster'),
          previewVideoUrl: previewUrl('preview'),
          hlsUrl: null,
          width: null,
          height: null,
          durationSeconds: null,
          transcript: null,
          expiresIn: 600 as const,
        };
      });
      const materialsById = new Map(resolved.materials.map((item) => [item.materialId, item]));
      const materials = materialIds.map(
        (id) => materialsById.get(id) ?? { materialId: id, available: false as const },
      );
      if (!store.derivativesEnabled || !objects.originalUrl) return { assets, materials };

      const videos = resolved.assets.flatMap((item) =>
        item.available && item.contentType.startsWith('video/') ? [item.assetId] : [],
      );
      if (videos.length === 0) return { assets, materials };
      const { rows } = await store.pool.query<Derivative>(
        `SELECT DISTINCT ON(d.asset_id,f.role) d.asset_id,f.role,j.id AS job_id,a.raw_key,a.content_type
          FROM mio_canvas_derivatives d JOIN mio_media_jobs j ON j.owner_id=d.owner_id AND j.request_id=d.request_id
            AND (d.job_id=j.id OR d.job_id IS NULL)
            AND j.state='succeeded' AND j.operation='video.derivatives'
            AND j.inputs->0->>'assetId'=d.asset_id::text AND j.parameters->>'profile'='canvas'
          JOIN mio_media_files f ON f.job_id=j.id
          JOIN mio_assets a ON a.id=f.asset_id AND a.owner_id=d.owner_id AND a.state='ready'
          WHERE d.owner_id=$1 AND d.asset_id=ANY($2::uuid[]) AND a.raw_key IS NOT NULL
            AND f.role IN ('thumbnail','poster','preview','hls')
            AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
              AND g.state IN ('pending','deleting','deleted'))
          ORDER BY d.asset_id,f.role,f.ordinal,f.name`,
        [actor.userId, videos],
      );
      const byAsset = new Map<string, Map<Derivative['role'], Derivative>>();
      for (const item of rows) {
        let roles = byAsset.get(item.asset_id);
        if (!roles) byAsset.set(item.asset_id, (roles = new Map()));
        roles.set(item.role, item);
      }
      return {
        materials,
        assets: assets.map((item) => {
          if (!item.available) return item;
          const roles = byAsset.get(item.assetId);
          if (!roles) return item;
          const signRole = (role: Derivative['role'], fallback: string | null) => {
            const file = roles.get(role);
            return file ? objects.originalUrl!(file.raw_key, file.content_type) : fallback;
          };
          const hls = roles.get('hls');
          return {
            ...item,
            thumbnailUrl: signRole('thumbnail', item.thumbnailUrl),
            posterUrl: signRole('poster', item.posterUrl),
            previewVideoUrl: signRole('preview', item.previewVideoUrl),
            hlsUrl: hls ? mediaHlsPath(hls.job_id) : item.hlsUrl,
          };
        }),
      };
    },
  };
}
