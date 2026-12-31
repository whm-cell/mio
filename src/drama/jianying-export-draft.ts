import {
  compositionDimensions,
  compositionVideoWindowFits,
  mediaWindowFits,
} from '@mio/compute-contracts';
import type {
  MediaParameters,
  MediaProbe,
  TimelineItem,
  TimelineTrack,
} from '@mio/compute-contracts';
import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { mediaExtension } from '../assets/contracts.ts';
import type { JianyingExportFormat } from './composition-contracts.ts';
import { DramaError } from './contracts.ts';
import {
  draftDefaults,
  draftMaterials,
  draftSegment,
  draftSubtitle,
  draftVisualClip,
} from './jianying-export-format.ts';

type CompositionParameters = MediaParameters['composition.render'];
type DraftItem = Omit<TimelineItem, 'inputIndex'> & { readonly assetId?: string };

export interface JianyingShotListRow {
  readonly shotNumber: number;
  readonly kind: 'image' | 'video' | 'audio';
  readonly assetId?: string;
  readonly startSeconds: number;
  readonly durationSeconds: number;
  readonly dialogue: string;
  readonly description: string;
}

export interface JianyingDraft {
  readonly name: string;
  readonly resolution: CompositionParameters['resolution'];
  readonly aspectRatio: NonNullable<CompositionParameters['aspectRatio']>;
  readonly tracks: readonly TimelineTrack[];
  readonly items: readonly DraftItem[];
  readonly shotList?: readonly JianyingShotListRow[];
}

export interface JianyingAsset {
  readonly assetId: string;
  readonly key: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  /** Video dimensions already include the probe's rotation and sample aspect ratio. */
  readonly width: number | null;
  readonly height: number | null;
  readonly durationSeconds: number | null;
  readonly hasAudio?: boolean;
  readonly rotation?: number;
  readonly sampleAspectRatio?: string;
  readonly sourceRanges?: MediaProbe['sourceRanges'];
  readonly etag?: string;
}

export interface JianyingIdentity {
  readonly id: string;
  readonly createdAt: Date;
}

type Resource = Omit<JianyingAsset, 'width' | 'height'> & {
  readonly path: string;
  readonly filename: string;
  readonly kind: 'video' | 'photo' | 'music';
  readonly duration: number;
  width: number | null;
  height: number | null;
};

const MAX_DRAFT_ITEMS = 4096;
const MAX_DRAFT_JSON_BYTES = 2 * 1024 * 1024;
const STILL_DURATION = 10_800_000_000; // Jianying's still-image duration in microseconds.
// Literal expanded by Jianying to the imported draft's local folder, even after renaming.
const NATIVE_DRAFT_ROOT = '##_draftpath_placeholder_0E685133-18CE-45ED-8CB8-2904A212EC80_##';

export function jianyingDraftName(name: string): string {
  const cleaned = Array.from(
    name
      .normalize('NFC')
      .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_')
      .trim(),
  )
    .slice(0, 64)
    .join('')
    .replace(/^[. ]+|[. ]+$/g, '');
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleaned)) return '_' + cleaned;
  return cleaned || 'Jianying';
}

function microseconds(seconds: number): number {
  const value = Math.round(seconds * 1_000_000);
  if (!Number.isSafeInteger(value) || value < 0)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_TIMELINE_INVALID');
  return value;
}

function itemTrack(item: DraftItem): string {
  return `${item.kind === 'image' ? 'video' : item.kind}:${item.track}`;
}

function draftCanvas(draft: JianyingDraft, first?: Resource) {
  const { aspectRatio, resolution } = draft;
  if (aspectRatio !== 'auto') {
    return {
      ...compositionDimensions(resolution, aspectRatio),
      ratio: aspectRatio,
      background: null,
    };
  }
  const [width, height] =
    first?.width && first.height ? ([first.width, first.height] as const) : ([16, 9] as const);
  const size = { '720p': 720, '1080p': 1080, '4k': 2160 }[resolution];
  const factor = size / Math.min(width, height);
  return {
    width: Math.round((width * factor) / 2) * 2,
    height: Math.round((height * factor) / 2) * 2,
    ratio: 'original',
    background: null,
  };
}

export function checkJianyingItemCount(count: number): void {
  if (count > MAX_DRAFT_ITEMS)
    throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'JIANYING_EXPORT_TOO_LARGE');
}

export function checkJianyingTextBudget(bytes: number): void {
  if (bytes > MAX_DRAFT_JSON_BYTES)
    throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'JIANYING_EXPORT_TOO_LARGE');
}

export function jianyingResourceName(
  asset: Pick<JianyingAsset, 'assetId' | 'contentType' | 'sizeBytes'>,
): string {
  const extension = mediaExtension(asset.contentType);
  if (!extension || !Number.isSafeInteger(asset.sizeBytes) || asset.sizeBytes < 1)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');
  return `${asset.assetId}.${extension}`;
}

export function jianyingResourcePath(format: JianyingExportFormat, filename: string) {
  return `${format === 'jypack' ? 'materials' : 'Resources'}/${filename}`;
}

export function planJianyingDraft(
  draft: JianyingDraft,
  assets: readonly JianyingAsset[],
  format: JianyingExportFormat,
) {
  checkJianyingItemCount(draft.items.length);
  const byId = new Map(assets.map((asset) => [asset.assetId, asset]));
  const resources = new Map<string, Resource>();
  for (const item of draft.items) {
    if (item.kind === 'subtitle') continue;
    const id = item.assetId;
    if (!id || !isUuidV4(id))
      throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');

    let resource = resources.get(id);
    if (!resource) {
      const asset = byId.get(id);
      if (!asset) throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');
      const filename = jianyingResourceName(asset);
      const mime = asset.contentType.toLowerCase();
      const kind = mime.startsWith('video/')
        ? 'video'
        : mime.startsWith('image/')
          ? 'photo'
          : 'music';
      const duration =
        kind === 'photo' ? STILL_DURATION : Math.round((asset.durationSeconds ?? 0) * 1_000_000);
      if (
        (kind !== 'photo' &&
          (!Number.isSafeInteger(duration) ||
            duration <= 0 ||
            typeof asset.hasAudio !== 'boolean' ||
            !asset.etag)) ||
        (kind === 'video' &&
          (!asset.width ||
            !asset.height ||
            !Number.isSafeInteger(asset.width) ||
            !Number.isSafeInteger(asset.height) ||
            asset.width < 1 ||
            asset.height < 1))
      )
        throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');
      resource = {
        ...asset,
        path: jianyingResourcePath(format, filename),
        filename,
        kind,
        duration,
      };
      resources.set(id, resource);
    }
    if (
      (item.kind === 'video' && (resource.kind !== 'video' || !resource.sourceRanges?.video)) ||
      (item.kind === 'image' && resource.kind !== 'photo') ||
      (item.kind === 'audio' &&
        (resource.kind === 'photo' || resource.hasAudio !== true || !resource.sourceRanges?.audio))
    )
      throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');
  }
  if (!resources.size) throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_MEDIA_REQUIRED');
  return { name: jianyingDraftName(draft.name), resources, format };
}

const trackOrder = { video: 0, audio: 1, subtitle: 2 } as const;

export function prepareJianyingDraft(
  draft: JianyingDraft,
  plan: ReturnType<typeof planJianyingDraft>,
  identity: JianyingIdentity,
) {
  const { name, resources, format } = plan;
  // Rebuild the same package if the private PUT returns no receipt.
  let sequence = 0;
  const nextId = () => {
    const hash = sha256Utf8(`${identity.id}:${sequence++}`);
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  };
  const localIds = new Map([...resources.keys()].map((id) => [id, nextId()]));
  const items = [...draft.items].sort((a, b) => a.startSeconds - b.startSeconds);
  const tracks = [...draft.tracks]
    .sort((a, b) => trackOrder[a.kind] - trackOrder[b.kind] || a.index - b.index)
    .map((track, index) => ({
      track,
      index,
      id: nextId(),
      segments: [] as ReturnType<typeof draftSegment>[],
    }));
  const trackByKey = new Map(
    tracks.map((value) => [`${value.track.kind}:${value.track.index}`, value]),
  );
  const first = items.find(
    (item) =>
      (item.kind === 'image' || item.kind === 'video') &&
      !item.hidden &&
      trackByKey.get(itemTrack(item))?.track.hidden !== true,
  );
  const canvas = draftCanvas(draft, first ? resources.get(first.assetId!) : undefined);
  const materials = draftMaterials();
  const mediaByRole = new Map<string, string>();
  let duration = 0;
  let subtitleBytes = 0;
  for (const item of items) {
    const track = trackByKey.get(itemTrack(item));
    if (!track) throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_TIMELINE_INVALID');
    const start = microseconds(item.startSeconds);
    const end = microseconds(item.startSeconds + item.durationSeconds);
    if (end <= start) throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_TIMELINE_INVALID');
    const target = { start, duration: end - start };
    duration = Math.max(duration, end);

    let id: string;
    let clip: ReturnType<typeof draftVisualClip> | null = null;
    const resource = item.assetId === undefined ? undefined : resources.get(item.assetId);
    const timedSource = item.kind === 'video' || item.kind === 'audio' ? item.kind : undefined;
    const speed = timedSource ? (item.speed ?? 1) : 1;
    const offset = timedSource ? (item.sourceStartSeconds ?? 0) : 0;
    const length = item.durationSeconds * speed;
    const sourceStart = microseconds(offset);
    const sourceEnd = microseconds(offset + length);
    const source = { start: sourceStart, duration: sourceEnd - sourceStart };
    if (source.duration <= 0)
      throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_TIMELINE_INVALID');
    if (timedSource) {
      const { video, audio } = resource!.sourceRanges!;
      const fits =
        timedSource === 'video'
          ? compositionVideoWindowFits(offset, length, video, audio, resource!.durationSeconds ?? 0)
          : mediaWindowFits(offset, length, audio);
      if (!fits) throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_SOURCE_WINDOW_INVALID');
    }

    const refs: string[] = [];
    if (item.kind === 'subtitle') {
      const text = item.text ?? '';
      subtitleBytes += Buffer.byteLength(text);
      checkJianyingTextBudget(subtitleBytes);
      const subtitle = draftSubtitle(nextId(), text, item.style, canvas);
      id = subtitle.material.id;
      materials.texts.push(subtitle.material);
      clip = subtitle.clip;
    } else {
      const media = resource!;
      const role = item.kind === 'audio' ? 'audio' : 'visual';
      const key = `${item.assetId}:${role}`;
      const existing = mediaByRole.get(key);
      id = existing ?? nextId();
      if (!existing) mediaByRole.set(key, id);
      const speedId = nextId();
      materials.speeds.push({ id: speedId, type: 'speed', mode: 0, speed, curve_speed: null });
      refs.push(speedId);
      if (role === 'visual')
        clip = draftVisualClip(
          item.transform,
          { width: media.width!, height: media.height! },
          canvas,
        );
    }
    track.segments.push(
      draftSegment({
        id: nextId(),
        materialId: id,
        clip,
        refs,
        source,
        target,
        speed,
        item,
        track: track.track,
        trackIndex: track.index,
      }),
    );
  }

  const metaMaterials = [...resources.values()].map((media) => {
    const name = media.filename;
    const path = format === 'jypack' ? `${NATIVE_DRAFT_ROOT}/${media.path}` : media.path;
    const width = media.kind === 'music' ? 0 : media.width!;
    const height = media.kind === 'music' ? 0 : media.height!;
    const duration = media.duration;
    const localId = localIds.get(media.assetId)!;
    const visualId = mediaByRole.get(`${media.assetId}:visual`);
    const audioId = mediaByRole.get(`${media.assetId}:audio`);
    if (visualId)
      materials.videos.push({
        id: visualId,
        local_material_id: localId,
        type: media.kind,
        path,
        media_path: '',
        material_name: name,
        duration,
        width,
        height,
        has_audio: media.kind === 'video' && media.hasAudio === true,
        category_name: 'local',
        check_flag: 63487,
        crop_ratio: 'free',
        crop_scale: 1,
        crop: {
          upper_left_x: 0,
          upper_left_y: 0,
          upper_right_x: 1,
          upper_right_y: 0,
          lower_left_x: 0,
          lower_left_y: 1,
          lower_right_x: 1,
          lower_right_y: 1,
        },
      });
    if (audioId)
      materials.audios.push({
        id: audioId,
        local_material_id: localId,
        type: media.kind === 'video' ? 'video_original_sound' : 'extract_music',
        path,
        name,
        duration: microseconds(media.sourceRanges!.audio!.end),
        category_name: 'local',
        check_flag: 3,
        copyright_limit_type: 'none',
        wave_points: [],
      });
    return {
      id: localId,
      file_Path: path,
      metetype: media.kind,
      extra_info: name,
      duration,
      width,
      height,
      type: 0,
      item_source: 1,
    };
  });

  const id = identity.id;
  const created = identity.createdAt.getTime() * 1000;
  const content = {
    ...draftDefaults,
    id,
    name,
    version: 360000,
    new_version: format === 'jypack' ? '185.0.0' : '114.0.0',
    fps: 30,
    create_time: created,
    update_time: created,
    canvas_config: format === 'jypack' ? { ...canvas, ratio: 'original' } : canvas,
    duration,
    materials,
    tracks: tracks.map(({ track, id, segments }) => ({
      id,
      type: track.kind === 'subtitle' ? 'text' : track.kind,
      flag: track.kind === 'video' && track.index > 0 ? 2 : 0,
      attribute: Number(track.kind === 'audio' && (track.hidden || track.volume === 0)),
      name: '',
      is_default_name: true,
      segments,
    })),
  };
  const totalBytes = [...resources.values()].reduce((sum, asset) => sum + asset.sizeBytes, 0);
  const meta = {
    draft_id: id,
    draft_name: name,
    draft_fold_path: '',
    draft_json_file: '',
    draft_root_path: '',
    draft_timeline_materials_size: totalBytes,
    ...(format === 'jypack' ? { draft_timeline_materials_size_: totalBytes } : {}),
    tm_draft_create: created,
    tm_draft_modified: created,
    tm_duration: duration,
    draft_materials: Array.from({ length: 7 }, (_, type) => ({
      type,
      value: type === 0 ? metaMaterials : [],
    })),
  };
  const contentJson = Buffer.from(JSON.stringify(content));
  const metaJson = Buffer.from(JSON.stringify(meta));
  checkJianyingTextBudget(contentJson.length + metaJson.length);
  return { contentJson, metaJson };
}
