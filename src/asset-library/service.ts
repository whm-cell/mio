import { isUuidV4 } from '@mio/foundation/identifiers';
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
import type { RecycleQuery } from './recycle-contracts.ts';
import { startRecycleExpiry } from './recycle-worker.ts';
import { createDownloads } from './download-service.ts';
import type { HistoryRow } from './history.ts';
import { createPersonalUploads } from '../personal-library/uploads.ts';
import { dramaExportMimeType, dramaSourceMimeTypes, readDramaImportFile } from './project-files.ts';
import type { DramaImportKind } from './project-files.ts';

interface AudioVoiceRecord {
  assetId: string;
  voiceSnapshot: { name: string | null; source: string | null };
}

function hasVoiceName(snapshot: unknown) {
  return (
    snapshot !== null &&
    typeof snapshot === 'object' &&
    'name' in snapshot &&
    typeof snapshot.name === 'string' &&
    snapshot.name.trim().length > 0
  );
}

/** Resolve signs from metadata only. Import reads are an internal, separately scoped entry point. */
export function createAssetLibraryService(
  store: AssetLibraryStore,
  objects: AssetObjectStore,
  hlsEnabled: boolean,
  expireRecycleBatches = false,
  onVideoReady?: () => void,
  readInputTypes?: () => Promise<readonly string[]>,
  readAudioVoiceSnapshots?: (
    ownerId: string,
    jobIds: readonly string[],
  ) => Promise<ReadonlyMap<string, AudioVoiceRecord>>,
) {
  const uploads = createPersonalUploads(store.uploads, objects, onVideoReady, readInputTypes);
  const expiry = expireRecycleBatches ? startRecycleExpiry(store.recycle) : undefined;
  function mediaPreview(
    asset: Pick<
      ResolvableAsset,
      'raw_key' | 'content_type' | 'width' | 'height' | 'duration_seconds' | 'transcript'
    >,
    derived: readonly AssetDerivative[],
    attachmentUrl?: string,
  ) {
    if (attachmentUrl === undefined && !objects.originalUrl)
      throw new Error('ASSET_LIBRARY_INLINE_SIGNER_REQUIRED');
    const signRole = (role: string) => {
      const file = derived.find((item) => item.role === role);
      return file ? objects.originalUrl!(file.raw_key, file.content_type) : null;
    };
    return {
      originalUrl: attachmentUrl ?? objects.originalUrl!(asset.raw_key, asset.content_type),
      thumbnailUrl: signRole('thumbnail'),
      posterUrl: signRole('poster'),
      previewVideoUrl: signRole('preview'),
      width: asset.width,
      height: asset.height,
      durationSeconds: asset.duration_seconds,
      transcript: asset.transcript,
    };
  }

  function preview(
    asset: ResolvableAsset,
    derived: readonly AssetDerivative[],
    filename: string,
  ): AssetPreview | (Omit<AssetPreview, 'expiresIn'> & { expiresIn: 300 }) {
    const mime = asset.content_type.toLowerCase();
    const attachment = mime === dramaExportMimeType || dramaSourceMimeTypes.includes(mime);
    const downloadUrl = objects.downloadUrl(asset.raw_key, filename);
    const hls = derived.find((item) => item.role === 'hls');
    return {
      ...mediaPreview(asset, derived, attachment ? downloadUrl : undefined),
      downloadUrl,
      hlsUrl: hlsEnabled && hls?.job_id ? mediaHlsPath(hls.job_id) : null,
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
    const missingVoices = new Set(
      page.filter(
        (row) =>
          row.media_type === 'audio' &&
          row.producer_kind === 'audio' &&
          isUuidV4(row.business_task_id) &&
          !hasVoiceName(row.source_snapshot.voiceSnapshot),
      ),
    );
    const [assets, derivatives, voices] = await Promise.all([
      store.resolve(actor.userId, { assetIds: ids, materialIds: [], context: null }),
      store.derivativePreviews(actor.userId, ids),
      readAudioVoiceSnapshots && missingVoices.size > 0
        ? readAudioVoiceSnapshots(
            actor.userId,
            Array.from(missingVoices, (row) => row.business_task_id),
          )
        : undefined,
    ]);
    const byId = new Map(assets.map((asset) => [asset.id, asset]));
    const items = page.map((row: HistoryRow) => {
      const asset = byId.get(row.asset_id);
      const record = missingVoices.has(row) ? voices?.get(row.business_task_id) : undefined;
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
        sourceSnapshot:
          record?.assetId === row.asset_id && hasVoiceName(record.voiceSnapshot)
            ? { ...row.source_snapshot, voiceSnapshot: record.voiceSnapshot }
            : row.source_snapshot,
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
    async listRecycle(actor: AssetPrincipal, query: RecycleQuery) {
      const page = await store.recycle.list(actor.userId, query);
      const rows = await store.recycle.historyOutputs(
        actor.userId,
        page.items.filter((item) => item.kind === 'history').map((item) => item.recycleBatchId),
      );
      const byBatch = new Map(rows.map((row) => [row.batch_id, row]));
      const derivatives = await store.derivativePreviews(
        actor.userId,
        rows.flatMap((row) => (row.raw_key === null ? [] : [row.asset_id])),
      );
      const items = page.items.map((item) => {
        if (item.kind !== 'history') return item;
        const row = byBatch.get(item.recycleBatchId);
        const inline = row?.raw_key
          ? { ...mediaPreview(row, derivatives.get(row.asset_id) ?? []), expiresIn: 600 }
          : null;
        return {
          ...item,
          assetId: row?.asset_id ?? null,
          mediaType: row?.media_type ?? null,
          completedAt: row?.completed_at ?? null,
          displayPrompt: row?.display_prompt ?? null,
          transcript: row?.transcript ?? null,
          available: inline !== null,
          preview: inline,
        };
      });
      return { items, nextCursor: page.nextCursor };
    },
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
      // A canvas grant can resolve media without revealing the other owner's filename.
      const present = (
        asset: ResolvableAsset,
      ): ReturnType<typeof preview> & {
        available: true;
        assetId: string;
        filename?: string;
        contentType: string;
        size: number;
      } => ({
        available: true,
        assetId: asset.id,
        filename: asset.filename,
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
