import { sha256Utf8 } from '@mio/foundation/hash';
import type { InputMediaFormats } from '../../assets/media-formats.ts';
import { isValidModelRef } from '../../providers/model-ref.ts';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { GenerationError } from '../errors.ts';

export const VIDEO_MAX_HTTP_BODY_BYTES = 256 * 1024;
export const VIDEO_MAX_PROMPT_CODEPOINTS = 5_000;
/** Parser-level array cap; a model route may impose a smaller value. */
const VIDEO_MAX_INPUT_ITEMS = 16;
export const VIDEO_USER_QUOTA = 5;
export const VIDEO_GLOBAL_QUOTA = 50;

export const SEEDANCE_ARK_V2_MODEL_IDS = [
  'doubao-seedance-2.0',
  'doubao-seedance-2-0',
  'doubao-seedance-2-0-260128',
  'doubao-seedance-2-0-mini-260615',
  'doubao-seedance-2-0-fast',
  'doubao-seedance-2-0-fast-260128',
  'doubao-seedance-2-0-fast-v1',
] as const;
export const SEEDANCE_ARK_V25_MODEL_ID = 'doubao-seedance-2-5-260628';
export const SEEDANCE_ARK_V25_PLUS_MODEL_IDS = [
  SEEDANCE_ARK_V25_MODEL_ID,
  'doubao-seedance-2-5-flash-261115',
  'doubao-seedance-2-6-261215',
  'doubao-seedance-2-6-flash-261215',
] as const;

export const VIDEO_MODES = [
  'text_to_video',
  'first_frame',
  'last_frame',
  'start_end',
  'reference_subjects',
  'full',
  'video_ref',
  'video_edit',
  'avatar',
  'multiframe',
] as const;
export type VideoMode = (typeof VIDEO_MODES)[number];

export const VIDEO_DRIVERS = [
  'volcengine-ark-videos',
  'kling-videos',
  'vidu-videos',
  'veo-videos',
  'happyhorse-videos',
  'wanxiang-videos',
] as const;
export type VideoDriver = (typeof VIDEO_DRIVERS)[number];

export const VIDEO_JOB_STATES = [
  'accepted',
  'submitted',
  'processing',
  'materializing',
  'completed',
  'partial',
  'materialization_failed',
  'unknown',
  'failed',
  'rejected',
  'cancelled',
] as const;
export type VideoJobState = (typeof VIDEO_JOB_STATES)[number];

type VideoExecutionPhase =
  'ready' | 'submitting' | 'waiting' | 'querying' | 'materializing' | 'done';
type VideoOutputPhase = 'pending' | 'staging' | 'probed' | 'registered' | 'failed';

export interface VideoAssetReference {
  assetId: string;
  mediaType?: 'image' | 'audio' | 'video';
  role?: string;
}

export interface CertifiedVideoSlot {
  readonly index: number;
  readonly materialId: string;
}

export interface VideoRequestParameters {
  mode: VideoMode;
  prompt: string;
  ratio?: string;
  resolution?: string;
  durationSeconds?: number;
  generateAudio?: boolean;
  audioType?: string;
  audioSetting?: string;
  watermark?: boolean;
  offPeak?: boolean;
  firstFrame?: { assetId: string };
  lastFrame?: { assetId: string };
  references?: VideoAssetReference[];
  subjects?: { name: string; images: { assetId: string }[] }[];
  multiShot?: boolean;
  shots?: { prompt: string; durationSeconds: number }[];
  multiframeSegments?: {
    prompt: string;
    keyImage: { assetId: string };
    durationSeconds: number;
  }[];
}

export type PublicVideoParameters = Omit<VideoRequestParameters, 'references'> & {
  references?: (VideoAssetReference | { materialId: string })[];
};

// The stored business request uses this legacy name for native video editing scenes.
export type VideoUpscaleSceneKey = VideoSceneRequest['sceneKey'];

export interface VideoUpscaleRequest {
  requestId: string;
  sceneKey: 'video.smart_upscale_1080p' | 'video.smart_upscale_4k';
  parameters: { sourceAssetId: string };
}

export interface SubtitleRemovalRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type VideoSceneRequest =
  | VideoUpscaleRequest
  | {
      requestId: string;
      sceneKey: 'video.subtitle_remove';
      parameters: { sourceAssetId: string; region?: SubtitleRemovalRegion };
    };

export interface VideoCreateRequest {
  /** Set only by server-side scene planning. */
  sceneKey?: VideoSceneRequest['sceneKey'];
  requestId: string;
  modelRef: string;
  expectedCapabilitiesVersion: string;
  parameters: VideoRequestParameters;
}

export interface VideoCapabilityMode {
  mode: VideoMode;
  supported: boolean;
  parameters?: Record<string, unknown> & { allowedInputMedia?: InputMediaFormats };
}

export interface VideoCapabilitiesView {
  modelRef: string;
  capabilitiesVersion: string;
  available: boolean;
  unavailableReason: string | null;
  modes: VideoCapabilityMode[];
  cancellation: { supported: boolean };
}

export interface VideoJobView {
  id: string;
  requestId: string;
  modelRef: string;
  mode: VideoMode;
  state: VideoJobState;
  stage: VideoExecutionPhase;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  effectiveParameters: PublicVideoParameters;
  inputSnapshot: VideoAssetReference[];
  outputs: VideoOutputView[];
  error: { code: string; message: string | null } | null;
  cancellation: {
    requested: boolean;
    supported: boolean;
    status: 'pending' | 'confirmed' | 'not_supported' | 'rejected' | 'unknown' | 'too_late' | null;
  };
  recovery: { available: boolean; reason: string | null };
}

interface VideoOutputView {
  index: number;
  assetId: string | null;
  mediaType: 'video';
  status: VideoOutputPhase;
  errorCode: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  hasAudio: boolean | null;
}

const ROOT_FIELDS = new Set(['requestId', 'modelRef', 'expectedCapabilitiesVersion', 'parameters']);
const PARAMETER_FIELDS = new Set([
  'mode',
  'prompt',
  'ratio',
  'resolution',
  'durationSeconds',
  'generateAudio',
  'audioType',
  'audioSetting',
  'watermark',
  'offPeak',
  'firstFrame',
  'lastFrame',
  'references',
  'subjects',
  'multiShot',
  'shots',
  'multiframeSegments',
]);
const ASSET_REFERENCE_FIELDS = new Set(['assetId']);
const MEDIA_REFERENCE_FIELDS = new Set(['assetId', 'mediaType', 'role']);
const SUBJECT_FIELDS = new Set(['name', 'images']);
const SHOT_FIELDS = new Set(['prompt', 'durationSeconds']);
const MULTIFRAME_FIELDS = new Set(['prompt', 'keyImage', 'durationSeconds']);

function invalid(publicMessage?: string): never {
  throw new GenerationError(
    HTTP_STATUS.BAD_REQUEST,
    'VIDEO_INPUT_INVALID',
    undefined,
    publicMessage ? { publicMessage } : undefined,
  );
}

function tooManyInputs(total: number): never {
  return invalid(`参考素材总数（${total} 个）超出上限（最多 ${VIDEO_MAX_INPUT_ITEMS} 个）`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactFields(value: Record<string, unknown>, fields: ReadonlySet<string>): void {
  if (Object.keys(value).some((key) => !fields.has(key))) invalid();
}

function text(value: unknown, maxBytes?: number): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !value.includes('\0') &&
    (maxBytes === undefined || Buffer.byteLength(value, 'utf8') <= maxBytes)
  );
}

export function videoPromptCodepoints(value: string): number {
  let count = 0;
  for (let offset = 0; offset < value.length; count++) {
    offset += value.codePointAt(offset)! > 0xffff ? 2 : 1;
  }
  return count;
}

function assetReference(value: unknown): { assetId: string } {
  if (!isPlainObject(value)) return invalid();
  exactFields(value, ASSET_REFERENCE_FIELDS);
  if (typeof value.assetId !== 'string' || !isUuidV4(value.assetId)) return invalid();
  return { assetId: value.assetId };
}

function boundedDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function decodeVideoPrompt(
  value: unknown,
  source: 'submit' | 'display' | 'reserved' = 'submit',
): string {
  if (!text(value)) return invalid();
  const preserveDisplay = source === 'display';
  const prompt = preserveDisplay ? value : value.trim();
  if (!preserveDisplay && !prompt)
    return invalid(source === 'reserved' ? undefined : '请填写视频提示词或连接包含文本的上游节点');
  const count = videoPromptCodepoints(prompt);
  if (Buffer.byteLength(prompt, 'utf8') > 20_000 || count > VIDEO_MAX_PROMPT_CODEPOINTS)
    return invalid(
      source === 'reserved'
        ? undefined
        : `视频提示词共 ${count} 字，超出单次最高 ${VIDEO_MAX_PROMPT_CODEPOINTS} 字上限（当前所选模型上限可能更低，请精简后重试）`,
    );
  return prompt;
}

function decodeParameters(
  value: unknown,
  certified?: CertifiedVideoSlot[],
): VideoRequestParameters {
  if (!isPlainObject(value)) return invalid();
  exactFields(value, PARAMETER_FIELDS);
  if (!VIDEO_MODES.includes(value.mode as VideoMode)) return invalid();
  const prompt = decodeVideoPrompt(value.prompt);
  const mode = value.mode as VideoMode;
  if (value.ratio !== undefined) {
    if (!text(value.ratio)) return invalid();
    if (!value.ratio || Buffer.byteLength(value.ratio) > 16) return invalid('请选择有效的视频比例');
  }
  if (value.resolution !== undefined) {
    if (!text(value.resolution)) return invalid();
    if (!value.resolution || Buffer.byteLength(value.resolution) > 24)
      return invalid('请选择有效的视频分辨率');
  }
  if (
    value.durationSeconds !== undefined &&
    value.durationSeconds !== -1 &&
    !boundedDuration(value.durationSeconds)
  )
    return invalid(
      value.durationSeconds === 0 ? '请设置大于 0 秒的视频时长或选择自动时长' : undefined,
    );
  if (value.generateAudio !== undefined && typeof value.generateAudio !== 'boolean')
    return invalid();
  if (value.watermark !== undefined && typeof value.watermark !== 'boolean') return invalid();
  if (value.offPeak !== undefined && typeof value.offPeak !== 'boolean') return invalid();
  if (value.audioType !== undefined && (!text(value.audioType, 64) || !value.audioType))
    return invalid();
  if (value.audioSetting !== undefined && (!text(value.audioSetting, 128) || !value.audioSetting))
    return invalid();
  if (value.multiShot !== undefined && typeof value.multiShot !== 'boolean') return invalid();

  const firstFrame = value.firstFrame === undefined ? undefined : assetReference(value.firstFrame);
  const lastFrame = value.lastFrame === undefined ? undefined : assetReference(value.lastFrame);
  const references = value.references;
  if (references !== undefined && !Array.isArray(references)) return invalid();
  if (references && references.length > VIDEO_MAX_INPUT_ITEMS)
    return tooManyInputs(references.length);
  const decodedReferences = references?.flatMap((entry, index) => {
    if (!isPlainObject(entry)) return invalid();
    if (certified && 'materialId' in entry) {
      if (
        Object.keys(entry).length !== 1 ||
        typeof entry.materialId !== 'string' ||
        !isUuidV4(entry.materialId)
      )
        return invalid();
      certified.push({ index, materialId: entry.materialId });
      return [];
    }
    exactFields(entry, MEDIA_REFERENCE_FIELDS);
    if (typeof entry.assetId !== 'string' || !isUuidV4(entry.assetId)) return invalid();
    if (
      entry.mediaType !== undefined &&
      entry.mediaType !== 'image' &&
      entry.mediaType !== 'audio' &&
      entry.mediaType !== 'video'
    )
      return invalid();
    if (entry.role !== undefined && (!text(entry.role, 64) || !entry.role)) return invalid();
    return [
      {
        assetId: entry.assetId,
        ...(entry.mediaType !== undefined
          ? { mediaType: entry.mediaType as 'image' | 'audio' | 'video' }
          : {}),
        ...(entry.role !== undefined ? { role: entry.role as string } : {}),
      },
    ];
  });
  if (certified?.length && mode !== 'full')
    throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_MATERIAL_MODE_UNSUPPORTED');

  const subjects = value.subjects;
  if (subjects !== undefined && !Array.isArray(subjects)) return invalid();
  if (subjects && subjects.length > VIDEO_MAX_INPUT_ITEMS)
    return invalid(
      `参考主体数量（${subjects.length} 个）超出上限（最多 ${VIDEO_MAX_INPUT_ITEMS} 个）`,
    );
  const decodedSubjects = subjects?.map((entry) => {
    if (!isPlainObject(entry)) return invalid();
    exactFields(entry, SUBJECT_FIELDS);
    if (!text(entry.name, 128)) return invalid();
    if (!entry.name.trim()) return invalid('请填写参考主体名称');
    if (!Array.isArray(entry.images)) return invalid();
    if (!entry.images.length) return invalid('每个参考主体至少需要 1 张参考图');
    if (entry.images.length > VIDEO_MAX_INPUT_ITEMS)
      return invalid(
        `单个主体参考图数量（${entry.images.length} 张）超出上限（最多 ${VIDEO_MAX_INPUT_ITEMS} 张）`,
      );
    return { name: entry.name.trim(), images: entry.images.map(assetReference) };
  });
  if (
    decodedSubjects &&
    new Set(decodedSubjects.map((subject) => subject.name)).size !== decodedSubjects.length
  )
    return invalid('参考主体名称不能重复');

  const shots = value.shots;
  if (shots !== undefined && (!Array.isArray(shots) || shots.length > VIDEO_MAX_INPUT_ITEMS))
    return invalid();
  const decodedShots = shots?.map((entry) => {
    if (!isPlainObject(entry)) return invalid();
    exactFields(entry, SHOT_FIELDS);
    if (!boundedDuration(entry.durationSeconds)) return invalid();
    return {
      prompt: decodeVideoPrompt(entry.prompt, 'reserved'),
      durationSeconds: entry.durationSeconds,
    };
  });

  const segments = value.multiframeSegments;
  if (
    segments !== undefined &&
    (!Array.isArray(segments) || segments.length > VIDEO_MAX_INPUT_ITEMS)
  )
    return invalid();
  const decodedSegments = segments?.map((entry) => {
    if (!isPlainObject(entry)) return invalid();
    exactFields(entry, MULTIFRAME_FIELDS);
    if (!boundedDuration(entry.durationSeconds)) return invalid();
    return {
      prompt: decodeVideoPrompt(entry.prompt, 'reserved'),
      keyImage: assetReference(entry.keyImage),
      durationSeconds: entry.durationSeconds,
    };
  });

  const hasFrames = Boolean(firstFrame || lastFrame);
  const hasReferences = Boolean(decodedReferences?.length || certified?.length);
  const hasSubjects = Boolean(decodedSubjects?.length);
  const hasShots = Boolean(decodedShots?.length);
  const hasSegments = Boolean(decodedSegments?.length);
  const hasVideoReference =
    decodedReferences?.some((reference) => reference.mediaType === 'video') ?? false;
  const totalInputs =
    Number(Boolean(firstFrame)) +
    Number(Boolean(lastFrame)) +
    (decodedReferences?.length ?? 0) +
    (certified?.length ?? 0) +
    (decodedSubjects?.reduce((total, subject) => total + subject.images.length, 0) ?? 0) +
    (decodedSegments?.length ?? 0);
  if (value.multiShot && !['text_to_video', 'first_frame'].includes(mode))
    return invalid('多镜头仅支持文生视频或首帧生视频，请切换模式或关闭多镜头');
  if (hasShots && !value.multiShot) return invalid();
  if (hasSegments && mode !== 'multiframe') return invalid();
  if (totalInputs > VIDEO_MAX_INPUT_ITEMS) return tooManyInputs(totalInputs);

  if (mode === 'first_frame' && (!firstFrame || lastFrame || hasReferences || hasSubjects))
    return invalid('首帧生视频需要 1 张首帧图，且不能同时传入尾帧或参考素材');
  if (mode === 'last_frame' && (!lastFrame || firstFrame || hasReferences || hasSubjects))
    return invalid('尾帧生视频需要 1 张尾帧图，且不能同时传入首帧或参考素材');
  if (mode === 'start_end' && (!firstFrame || !lastFrame || hasReferences || hasSubjects))
    return invalid('首尾帧生视频需要同时提供首帧和尾帧图片，且不能同时传入其他参考素材');
  if (mode === 'text_to_video' && (hasFrames || hasReferences || hasSubjects))
    return invalid('文生视频模式不支持传入首尾帧或参考素材');
  if (mode === 'reference_subjects' && (!hasSubjects || hasFrames || hasReferences))
    return invalid('参考主体模式需要提供主体参考图，且不能同时传入首尾帧或其他参考素材');
  if (mode === 'full' && (hasFrames || hasSubjects))
    return invalid('全能参考模式仅支持参考素材，不能同时传入首尾帧或主体');
  if (
    mode === 'avatar' &&
    (!firstFrame ||
      lastFrame ||
      hasSubjects ||
      decodedReferences?.length !== 1 ||
      decodedReferences[0]?.mediaType !== 'audio' ||
      decodedReferences[0].assetId === firstFrame.assetId)
  )
    return invalid('数字人视频需要 1 张人像图片和 1 段独立的音频');
  if (
    (mode === 'video_ref' || mode === 'video_edit') &&
    (!hasVideoReference || hasFrames || hasSubjects)
  )
    return invalid('当前模式至少需要 1 个参考视频，且不能同时传入首尾帧或主体');
  if (
    mode === 'multiframe' &&
    (!hasSegments || hasFrames || hasReferences || hasSubjects || hasShots || value.multiShot)
  )
    return invalid();
  const durationTotal =
    (decodedShots?.reduce((total, shot) => total + shot.durationSeconds, 0) ?? 0) +
    (decodedSegments?.reduce((total, segment) => total + segment.durationSeconds, 0) ?? 0);
  if (!Number.isFinite(durationTotal)) return invalid();

  return {
    mode,
    prompt,
    ...(value.ratio !== undefined ? { ratio: value.ratio as string } : {}),
    ...(value.resolution !== undefined ? { resolution: value.resolution as string } : {}),
    ...(value.durationSeconds !== undefined
      ? { durationSeconds: value.durationSeconds as number }
      : {}),
    ...(value.generateAudio !== undefined ? { generateAudio: value.generateAudio as boolean } : {}),
    ...(value.audioType !== undefined ? { audioType: value.audioType as string } : {}),
    ...(value.audioSetting !== undefined ? { audioSetting: value.audioSetting as string } : {}),
    ...(value.watermark !== undefined ? { watermark: value.watermark as boolean } : {}),
    ...(value.offPeak !== undefined ? { offPeak: value.offPeak as boolean } : {}),
    ...(firstFrame ? { firstFrame } : {}),
    ...(lastFrame ? { lastFrame } : {}),
    ...(decodedReferences ? { references: decodedReferences } : {}),
    ...(decodedSubjects ? { subjects: decodedSubjects } : {}),
    ...(value.multiShot !== undefined ? { multiShot: value.multiShot as boolean } : {}),
    ...(decodedShots ? { shots: decodedShots } : {}),
    ...(decodedSegments ? { multiframeSegments: decodedSegments } : {}),
  };
}

export function decodeVideoUpscaleRequest(value: Record<string, unknown>): VideoSceneRequest {
  exactFields(value, new Set(['requestId', 'sceneKey', 'parameters']));
  const { requestId, sceneKey, parameters } = value;
  if (
    typeof requestId !== 'string' ||
    !isUuidV4(requestId) ||
    (sceneKey !== 'video.smart_upscale_1080p' &&
      sceneKey !== 'video.smart_upscale_4k' &&
      sceneKey !== 'video.subtitle_remove') ||
    !isPlainObject(parameters)
  )
    return invalid();
  const { sourceAssetId, region } = parameters;
  exactFields(
    parameters,
    new Set(sceneKey === 'video.subtitle_remove' ? ['sourceAssetId', 'region'] : ['sourceAssetId']),
  );
  if (typeof sourceAssetId !== 'string' || !isUuidV4(sourceAssetId)) return invalid();
  if (sceneKey === 'video.subtitle_remove' && region !== undefined) {
    if (!isPlainObject(region)) return invalid();
    exactFields(region, new Set(['x', 'y', 'width', 'height']));
    const { x, y, width, height } = region;
    if (
      typeof x !== 'number' ||
      typeof y !== 'number' ||
      typeof width !== 'number' ||
      typeof height !== 'number' ||
      !(x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1)
    )
      return invalid();
    return { requestId, sceneKey, parameters: { sourceAssetId, region: { x, y, width, height } } };
  }
  return { requestId, sceneKey, parameters: { sourceAssetId } };
}

export function decodeVideoCreateRequest(
  value: Record<string, unknown>,
  certified?: CertifiedVideoSlot[],
): VideoCreateRequest {
  exactFields(value, ROOT_FIELDS);
  if (
    typeof value.requestId !== 'string' ||
    !isUuidV4(value.requestId) ||
    typeof value.modelRef !== 'string' ||
    !isVideoModelRef(value.modelRef) ||
    typeof value.expectedCapabilitiesVersion !== 'string' ||
    !value.expectedCapabilitiesVersion ||
    value.expectedCapabilitiesVersion.length > 200
  )
    return invalid();
  return {
    requestId: value.requestId,
    modelRef: value.modelRef,
    expectedCapabilitiesVersion: value.expectedCapabilitiesVersion,
    parameters: decodeParameters(value.parameters, certified),
  };
}

export function isVideoModelRef(ref: string) {
  return (
    ref.length <= 300 &&
    (isValidModelRef(ref) ||
      (ref.startsWith('onelink:video:') &&
        ref.length > 'onelink:video:'.length &&
        ref.isWellFormed() &&
        !ref.includes('\0')))
  );
}

/** Keep the serialized bytes used before the first persisted video request. */
export function videoRequestHash(
  request: VideoCreateRequest | VideoSceneRequest,
  certified: readonly CertifiedVideoSlot[] = [],
): string {
  return sha256Utf8(JSON.stringify(certified.length ? [request, certified] : request));
}
