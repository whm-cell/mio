import type { AssetObjectStore, AssetPrincipal } from '../assets/contracts.ts';
import { mediaHlsPath } from '../compute/media/hls.ts';
import type {
  AssetPreview,
  HistoryClear,
  HistoryDeletion,
  HistoryQuery,
  ProjectHistoryContext,
  ResolveInput,
} from './contracts.ts';
import type { AssetDerivative, AssetLibraryStore, ResolvableAsset } from './store.ts';
import { startRecycleExpiry } from './recycle-worker.ts';
import { createDownloads } from './download-service.ts';
import type { HistoryRow } from './history.ts';
import { createPersonalUploads } from '../personal-library/uploads.ts';
import { dramaExportMimeType, dramaSourceMimeTypes, readDramaImportFile } from './project-files.ts';
import type { DramaImportKind } from './project-files.ts';

/** Resolve signs from metadata only. Import reads are an internal, separately scoped entry point. */
export function createAssetLibraryService(
  store: AssetLibraryStore,
  objects: AssetObjectStore,
  hlsEnabled: boolean,
  expireRecycleBatches = false,
  onVideoReady?: () => void,
  readInputTypes?: () => Promise<readonly string[]>,
) {
  const uploads = createPersonalUploads(store.uploads, objects, onVideoReady, readInputTypes);
  const expiry = expireRecycleBatches ? startRecycleExpiry(store.recycle) : undefined;
  function preview(
    asset: ResolvableAsset,
    derived: readonly AssetDerivative[],
    filename: string,
  ): AssetPreview | (Omit<AssetPreview, 'expiresIn'> & { expiresIn: 300 }) {
    const mime = asset.content_type.toLowerCase();
    const attachment = mime === dramaExportMimeType || dramaSourceMimeTypes.includes(mime);
    if (!attachment && !objects.originalUrl)
      throw new Error('ASSET_LIBRARY_INLINE_SIGNER_REQUIRED');
    const originalUrl = attachment ? null : objects.originalUrl!(asset.raw_key, asset.content_type);
    const downloadUrl = objects.downloadUrl(asset.raw_key, filename);
    const signRole = (role: string) => {
      const file = derived.find((item) => item.role === role);
      return file ? objects.originalUrl!(file.raw_key, file.content_type) : null;
    };
    const hls = derived.find((item) => item.role === 'hls');
    return {
      originalUrl: originalUrl ?? downloadUrl,
      downloadUrl,
      thumbnailUrl: signRole('thumbnail'),
      posterUrl: signRole('poster'),
      previewVideoUrl: signRole('preview'),
      hlsUrl: hlsEnabled && hls?.job_id ? mediaHlsPath(hls.job_id) : null,
      width: asset.width,
      height: asset.height,
      durationSeconds: asset.duration_seconds,
      transcript: asset.transcript,
      expiresIn: attachment ? 300 : 600,
    };
  }

  async function historyView(
    actor: AssetPrincipal,
    query: HistoryQuery,
    context?: ProjectHistoryContext,
  ) {
    const rows = await store.history.list(actor.userId, query, context);
    const page = rows.slice(0, query.limit);
    const ids = page.map((row) => row.asset_id);
    const [assets, derivatives] = await Promise.all([
      store.resolve(actor.userId, { assetIds: ids, materialIds: [], context: null }),
      store.derivativePreviews(actor.userId, ids),
    ]);
    const byId = new Map(assets.map((asset) => [asset.id, asset]));
    const items = page.map((row: HistoryRow) => {
      const asset = byId.get(row.asset_id);
      return {
        historyId: row.id,
        taskId: row.business_task_id,
        outputIndex: row.output_index,
        assetId: row.asset_id,
        mediaType: row.media_type,
        contentType: asset?.content_type ?? null,
        size: asset ? Number(asset.size_bytes) : null,
        displayName: row.display_name,
        displayPrompt: row.display_prompt,
        transcript: row.transcript,
        completedAt: row.completed_at,
        sourceSnapshot: row.source_snapshot,
        sourceDeleted: row.source_deleted,
        available: asset !== undefined,
        preview: asset ? preview(asset, derivatives.get(asset.id) ?? [], row.display_name) : null,
      };
    });
    const last = page.at(-1);
    return {
      items,
      nextCursor:
        rows.length > query.limit && last
          ? Buffer.from(
              JSON.stringify({
                ownerId: actor.userId,
                mediaType: query.mediaType,
                ...(context === undefined ? { source: query.source ?? null } : {}),
                completedAt: last.completed_at,
                historySeq: last.history_seq,
              }),
            ).toString('base64url')
          : null,
    };
  }

  return {
    uploads,
    recycle: store.recycle,
    downloads: createDownloads(store, objects),
    async readDramaImport(
      ownerId: string,
      projectId: string,
      assetId: string,
      kind: DramaImportKind,
      maxBytes: number,
    ) {
      return readDramaImportFile(
        objects,
        await store.dramaImportFile(ownerId, projectId, assetId),
        kind,
        maxBytes,
      );
    },
    history: (actor: AssetPrincipal, query: HistoryQuery) => historyView(actor, query),
    /** context has already been authorized by the calling project/canvas domain. */
    contextHistory: (actor: AssetPrincipal, query: HistoryQuery, context: ProjectHistoryContext) =>
      historyView(actor, query, context),
    deleteHistory: (actor: AssetPrincipal, input: HistoryDeletion) =>
      store.history.delete(actor.userId, input),
    clearHistory: (actor: AssetPrincipal, input: HistoryClear) =>
      store.history.clear(actor.userId, input),
    async resolve(actor: AssetPrincipal, input: ResolveInput) {
      const materials = await store.resolveMaterials(actor.userId, input.materialIds);
      const sourceIds = materials.flatMap((item) =>
        item.source_asset_id === null ? [] : [item.source_asset_id],
      );
      const [assets, sources] = await Promise.all([
        store.resolve(actor.userId, input),
        sourceIds.length
          ? store.resolve(actor.userId, { assetIds: sourceIds, materialIds: [], context: null })
          : Promise.resolve([]),
      ]);
      const all = [...assets, ...sources];
      const derivatives = await store.derivativePreviews(
        actor.userId,
        all.map((asset) => asset.id),
      );
      const byId = new Map(all.map((asset) => [asset.id, asset]));
      const availableAssets = new Set(assets.map((asset) => asset.id));
      const materialById = new Map(materials.map((item) => [item.id, item]));
      const present = (asset: ResolvableAsset) => ({
        available: true as const,
        assetId: asset.id,
        contentType: asset.content_type,
        size: Number(asset.size_bytes),
        ...preview(asset, derivatives.get(asset.id) ?? [], asset.display_name ?? asset.filename),
      });
      return {
        assets: input.assetIds.map((id) =>
          availableAssets.has(id)
            ? present(byId.get(id)!)
            : { assetId: id, available: false as const },
        ),
        materials: input.materialIds.map((id) => {
          const material = materialById.get(id);
          if (!material) return { materialId: id, available: false as const };
          if (material.source_asset_id === null)
            return { materialId: id, available: true as const, previewUnavailable: true as const };
          const asset = byId.get(material.source_asset_id);
          return asset
            ? { materialId: id, previewUnavailable: false as const, ...present(asset) }
            : { materialId: id, available: false as const };
        }),
      };
    },
    close: async () => {
      await Promise.all([uploads.close(), expiry?.close()]);
      await store.close();
    },
  };
}
export type AssetLibraryService = ReturnType<typeof createAssetLibraryService>;
