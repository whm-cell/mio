import { MEDIA_TYPES, isFormatList } from '../../assets/media-formats.ts';
import {
  SEEDANCE_ARK_V2_MODEL_IDS,
  SEEDANCE_ARK_V25_PLUS_MODEL_IDS,
  VIDEO_DRIVERS,
  VIDEO_MAX_PROMPT_CODEPOINTS,
  VIDEO_MODES,
  videoPromptCodepoints,
} from '../../generations/video/contracts.ts';
import type {
  VideoDriver,
  VideoMode,
  VideoRequestParameters,
} from '../../generations/video/contracts.ts';
import {
  isVideoProtocolModelId,
  KLING_OMNI_MODEL,
  KLING_AVATAR_MODEL,
  KLING_AVATAR_PATH,
  KLING_OMNI_SUBMIT_PATH,
  KLING_TURBO_MODEL,
  VIDU_Q2_MODEL,
  WAN_SUBMIT_PATH,
  WAN_QUERY_PATH,
  WAN_VIDEO_MODELS,
  WAN_MODES,
  WAN_RATIOS,
  WAN_RESOLUTIONS,
} from '../../generations/video/driver-capabilities.ts';
import { isSafeRouteIdentifier } from '../../generations/image/contracts.ts';
import { happyhorsePrompt } from '../../integrations/onelink/video/happyhorse-prompt.ts';
import type { VideoParameterSpec, VideoRouteConfig } from '../contracts.ts';

/** Enabled only when the matching executor and result materializer have been assembled. */
const VIDEO_RUNTIME_SUPPORTED_DRIVERS: ReadonlySet<string> = new Set([
  'volcengine-ark-videos',
  'kling-videos',
  'vidu-videos',
  'happyhorse-videos',
  'wanxiang-videos',
]);

const SUBMIT_PATHS: Readonly<Record<VideoDriver, readonly string[]>> = {
  'volcengine-ark-videos': ['/volc/api/v3/contents/generations/tasks'],
  'kling-videos': [
    '/kling/v1/videos/text2video',
    '/kling/v1/videos/image2video',
    '/kling/v1/videos/multi-image2video',
    KLING_OMNI_SUBMIT_PATH,
    KLING_AVATAR_PATH,
  ],
  'vidu-videos': [
    '/vidu/ent/v2/text2video',
    '/vidu/ent/v2/img2video',
    '/vidu/ent/v2/start-end2video',
    '/vidu/ent/v2/reference2video',
  ],
  'veo-videos': ['/v1beta/models/{model}:predictLongRunning'],
  'wanxiang-videos': [WAN_SUBMIT_PATH],
  'happyhorse-videos': ['/happyhorse/v1/services/aigc/video-generation/video-synthesis'],
};
const FRAME_MODES: readonly VideoMode[] = ['text_to_video', 'first_frame', 'start_end'];
const SUBJECT_MODES: readonly VideoMode[] = ['text_to_video', 'reference_subjects'];
const KLING_OMNI_MODES: readonly VideoMode[] = [...FRAME_MODES, 'video_ref'];
const seedanceV2ReferenceModels = new Set<string>(SEEDANCE_ARK_V2_MODEL_IDS);
const seedanceV25PlusModels = new Set<string>(SEEDANCE_ARK_V25_PLUS_MODEL_IDS);

const DRIVER_MODES: Readonly<Record<VideoDriver, readonly VideoMode[]>> = {
  'volcengine-ark-videos': [...FRAME_MODES, 'last_frame', 'full', 'video_ref'],
  'kling-videos': FRAME_MODES,
  'vidu-videos': [...FRAME_MODES, 'reference_subjects'],
  'veo-videos': [...FRAME_MODES, 'reference_subjects'],
  'wanxiang-videos': WAN_MODES,
  'happyhorse-videos': ['text_to_video', 'first_frame', 'reference_subjects', 'video_edit'],
};
const HAPPYHORSE_VARIANT_MODES: ReadonlyMap<string, VideoMode> = new Map([
  ['t2v', 'text_to_video'],
  ['i2v', 'first_frame'],
  ['r2v', 'reference_subjects'],
  ['video-edit', 'video_edit'],
]);
const PARAMETER_FIELDS = new Set([
  'ratios',
  'resolutions',
  'durations',
  'maxPromptCodepoints',
  'maxImages',
  'maxVideos',
  'maxAudios',
  'allowedInputMedia',
  'maxInputs',
  'maxSubjects',
  'maxSubjectImages',
  'generateAudio',
  'watermark',
  'offPeak',
  'audioSettings',
  'requiresResolution',
  'referenceAudioRequiresVisual',
  'referenceDurations',
]);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function strings(value: unknown, maximum = 32): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maximum &&
    value.every((item) => typeof item === 'string' && /^[A-Za-z0-9:_-]{1,32}$/.test(item)) &&
    new Set(value).size === value.length
  );
}

function durations(value: unknown, wan: boolean): value is number[] {
  return (
    Array.isArray(value) &&
    value.length <= 120 &&
    value.every(
      (item) =>
        Number.isSafeInteger(item) &&
        (wan ? item === -1 || (item >= 2 && item <= 30) : item >= 1 && item <= 120),
    ) &&
    new Set(value).size === value.length
  );
}

function parameterSpec(value: unknown, driver: VideoDriver): VideoParameterSpec | string {
  if (!object(value)) return 'Video paramSpec.parameters must be an object.';
  if (Object.keys(value).some((key) => !PARAMETER_FIELDS.has(key)))
    return 'Video paramSpec.parameters contains an unsupported field.';
  for (const name of ['ratios', 'resolutions', 'audioSettings']) {
    const items = value[name];
    if (!strings(items))
      return `Video ${name} must be an array of up to 32 distinct tokens of 1 to 32 letters, digits, colons, underscores or hyphens.`;
    if (name === 'resolutions' && value.requiresResolution === true && items.length === 0)
      return 'Video resolutions cannot be empty when requiresResolution is true.';
  }
  for (const name of ['durations', 'referenceDurations'])
    if (!durations(value[name], driver === 'wanxiang-videos'))
      return driver === 'wanxiang-videos'
        ? '万相视频时长须为 2 至 30 的整数或 -1（智能时长），不能重复。'
        : `Video ${name} must be an array of distinct whole seconds from 1 to 120.`;
  for (const name of [
    'generateAudio',
    'watermark',
    'offPeak',
    'requiresResolution',
    'referenceAudioRequiresVisual',
  ])
    if (typeof value[name] !== 'boolean') return `Video ${name} must be a boolean.`;
  for (const name of ['maxSubjects', 'maxSubjectImages'])
    if (!Number.isSafeInteger(value[name]) || Number(value[name]) < 0 || Number(value[name]) > 50)
      return `Video ${name} must be an integer from 0 to 50.`;
  if (
    !Number.isSafeInteger(value.maxPromptCodepoints) ||
    Number(value.maxPromptCodepoints) < 1 ||
    Number(value.maxPromptCodepoints) > VIDEO_MAX_PROMPT_CODEPOINTS
  )
    return `Video maxPromptCodepoints must be an integer from 1 to ${VIDEO_MAX_PROMPT_CODEPOINTS}.`;
  if (
    !Number.isSafeInteger(value.maxInputs) ||
    Number(value.maxInputs) < 0 ||
    Number(value.maxInputs) > 16
  )
    return 'Video maxInputs must be an integer from 0 to 16.';
  for (const name of ['maxImages', 'maxVideos', 'maxAudios'])
    if (
      !Number.isSafeInteger(value[name]) ||
      Number(value[name]) < 0 ||
      Number(value[name]) > Number(value.maxInputs)
    )
      return `Video ${name} must be an integer from 0 to maxInputs.`;
  if (value.offPeak && !value.generateAudio)
    return 'Video offPeak requires generateAudio to be enabled.';
  // Pre-migration frozen commands omit this field. Live declarations require it below.
  const formats = value.allowedInputMedia;
  if (Object.hasOwn(value, 'allowedInputMedia')) {
    if (!object(formats) || Object.keys(formats).length !== 3)
      return 'Video allowedInputMedia must contain only image, video and audio lists.';
    for (const [kind, limit] of [
      ['image', 'maxImages'],
      ['video', 'maxVideos'],
      ['audio', 'maxAudios'],
    ] as const)
      if (!isFormatList(formats[kind], MEDIA_TYPES[kind], value[limit] !== 0))
        return `Video allowedInputMedia.${kind} must be empty if ${limit} is zero. Otherwise list one or more distinct supported MIME types.`;
  }
  return structuredClone(value) as unknown as VideoParameterSpec;
}

function queryPath(driver: VideoDriver, path: string): string {
  if (driver === 'volcengine-ark-videos')
    return '/volc/api/v3/contents/generations/tasks/{task_id}';
  if (driver === 'kling-videos') return `${path}/{task_id}`;
  if (driver === 'vidu-videos') return '/vidu/ent/v2/tasks/{task_id}/creations';
  if (driver === 'veo-videos') return '/v1beta/operations/{task_id}';
  if (driver === 'wanxiang-videos') return WAN_QUERY_PATH;
  return '/happyhorse/v1/tasks/{task_id}';
}

interface VideoRouteInput {
  driver: unknown;
  vendor: unknown;
  submitPath: unknown;
  editPath: unknown;
  queryPathTemplate: unknown;
  paramSpec: unknown;
  requestDefaults: unknown;
  outputSpec: unknown;
}

function parseVideoRouteConfig(value: VideoRouteInput): VideoRouteConfig | string {
  if (typeof value.driver !== 'string' || !VIDEO_DRIVERS.includes(value.driver as VideoDriver))
    return 'Unsupported video driver.';
  if (!isSafeRouteIdentifier(value.vendor))
    return 'Video vendor must contain 1 to 64 lowercase letters, digits or hyphens.';
  const driver = value.driver as VideoDriver;
  if (typeof value.submitPath !== 'string' || !SUBMIT_PATHS[driver].includes(value.submitPath))
    return 'Video submitPath must match a fixed path for the selected driver.';
  if (value.editPath !== undefined && value.editPath !== null)
    return 'Video routes do not support editPath.';
  if (value.queryPathTemplate !== queryPath(driver, value.submitPath))
    return 'Video queryPathTemplate must match the driver and submitPath and include {task_id}.';
  if (
    !object(value.paramSpec) ||
    Object.keys(value.paramSpec).some((key) => key !== 'supportedModes' && key !== 'parameters')
  )
    return 'Video paramSpec must be an object containing only supportedModes and optional parameters.';
  const modes = value.paramSpec.supportedModes;
  if (
    !Array.isArray(modes) ||
    modes.length < 1 ||
    modes.length > VIDEO_MODES.length ||
    modes.some((mode) => !VIDEO_MODES.includes(mode as VideoMode) || mode === 'multiframe') ||
    new Set(modes).size !== modes.length
  )
    return 'Video supportedModes must be a nonempty array of distinct supported modes without multiframe.';
  const parameters =
    value.paramSpec.parameters === undefined
      ? undefined
      : parameterSpec(value.paramSpec.parameters, driver);
  if (typeof parameters === 'string') return parameters;
  const defaults = value.requestDefaults ?? {};
  const output = value.outputSpec ?? {};
  if (!object(defaults) || Object.keys(defaults).length)
    return 'Video requestDefaults must be empty.';
  if (!object(output) || Object.keys(output).length) return 'Video outputSpec must be empty.';
  return {
    driver,
    vendor: value.vendor,
    submitPath: value.submitPath,
    queryPathTemplate: value.queryPathTemplate as string,
    paramSpec: { supportedModes: [...modes] as VideoMode[], ...(parameters ? { parameters } : {}) },
    requestDefaults: {},
    outputSpec: {},
  };
}

export function validateVideoRouteConfig(value: VideoRouteInput): VideoRouteConfig | undefined {
  const result = parseVideoRouteConfig(value);
  return typeof result === 'string' ? undefined : result;
}

function executableRouteModes(route: VideoRouteConfig, model?: string): readonly VideoMode[] {
  const { driver, submitPath } = route;
  if (driver === 'volcengine-ark-videos') {
    if (model === 'doubao-seedance-1.5-pro' || model === 'vega-1.5-pro') return FRAME_MODES;
  } else if (driver === 'kling-videos') {
    if (submitPath === KLING_AVATAR_PATH) return ['avatar'];
    if (
      model === KLING_OMNI_MODEL ||
      (model === undefined && submitPath === KLING_OMNI_SUBMIT_PATH)
    )
      return KLING_OMNI_MODES;
    if (model === KLING_TURBO_MODEL) return ['text_to_video', 'first_frame'];
  } else if (driver === 'vidu-videos') {
    if (model === VIDU_Q2_MODEL) return SUBJECT_MODES;
    if (model === 'video-viduq3-pro') return FRAME_MODES;
  } else if (driver === 'happyhorse-videos') {
    const variant = model && /^happyhorse-1\.[01]-(.+)$/.exec(model)?.[1];
    const mode = variant && HAPPYHORSE_VARIANT_MODES.get(variant);
    if (mode) return [mode];
  }
  return DRIVER_MODES[driver];
}

/** Check live declarations. Already admitted jobs retain their frozen route shape. */
function liveVideoRouteError(route: VideoRouteConfig, model?: string): string | undefined {
  if (model !== undefined && !isVideoProtocolModelId(model))
    return 'Video rawModelId must contain 1 to 256 letters, digits, periods, underscores, colons or hyphens.';
  if (
    model !== undefined &&
    WAN_VIDEO_MODELS.includes(model) !== (route.driver === 'wanxiang-videos')
  )
    return '万相 3.0 的两个视频型号须与万相专用协议配对。';
  if (
    model !== undefined &&
    (model === KLING_AVATAR_MODEL) !== (route.submitPath === KLING_AVATAR_PATH)
  )
    return '可灵数字人须使用专用提交路径和数字人模式。';
  const supported = executableRouteModes(route, model);
  const { supportedModes, parameters } = route.paramSpec;
  if (!supportedModes.every((mode) => supported.includes(mode)))
    return 'Video supportedModes must match the selected driver, model and submitPath.';
  if (!parameters && (route.submitPath === KLING_AVATAR_PATH || route.driver === 'wanxiang-videos'))
    return '该视频协议需要完整的运行参数和输入格式。';
  if (!parameters) return;
  if (!parameters.allowedInputMedia)
    return 'Published video parameters must include allowedInputMedia.';
  if (
    route.submitPath === KLING_AVATAR_PATH &&
    (parameters.maxImages !== 1 ||
      parameters.maxAudios !== 1 ||
      parameters.maxInputs !== 2 ||
      parameters.maxVideos ||
      parameters.maxSubjects ||
      parameters.maxSubjectImages ||
      parameters.ratios.length ||
      parameters.resolutions.length ||
      parameters.durations.length ||
      parameters.referenceDurations.length ||
      parameters.generateAudio ||
      parameters.watermark ||
      parameters.offPeak ||
      parameters.audioSettings.length)
  )
    return '可灵数字人需要 1 张人物图和 1 段驱动音频，不使用通用视频时长、画幅或生音选项。';
  if (route.driver === 'wanxiang-videos') {
    if (
      parameters.resolutions.some((r) => !WAN_RESOLUTIONS.includes(r.toLowerCase())) ||
      parameters.ratios.some((r) => !WAN_RATIOS.includes(r)) ||
      parameters.offPeak ||
      parameters.audioSettings.length ||
      parameters.maxImages > 10 ||
      parameters.maxVideos > 5 ||
      parameters.maxAudios > 5 ||
      parameters.maxSubjects ||
      parameters.maxSubjectImages
    )
      return '万相仅支持规定的画幅、480P/720P/1080P、最多 10 张图及各 5 段音视频，不支持主体分组或错峰。';
    if (
      parameters.referenceAudioRequiresVisual &&
      parameters.maxAudios > 0 &&
      (parameters.maxInputs < 2 || (!parameters.maxImages && !parameters.maxVideos))
    )
      return '万相参考音频要求搭配视觉素材时，须允许至少 1 张图片或 1 段视频，且总输入上限至少为 2。';
    if (
      (supportedModes.includes('full') &&
        !parameters.maxImages &&
        !parameters.maxVideos &&
        !parameters.maxAudios) ||
      (supportedModes.includes('first_frame') && !parameters.maxImages) ||
      (supportedModes.includes('start_end') &&
        (parameters.maxImages < 2 || parameters.maxInputs < 2)) ||
      (supportedModes.some((m) => m === 'video_edit' || m === 'video_ref') && !parameters.maxVideos)
    )
      return '万相所选模式缺少对应的图片或视频输入额度。';
  }
  if (route.driver === 'vidu-videos' && model === VIDU_Q2_MODEL) {
    if (parameters.resolutions.length) return 'Vidu Q2 requires an empty resolutions list.';
    if (parameters.watermark) return 'Vidu Q2 does not support watermark.';
    if (parameters.offPeak) return 'Vidu Q2 does not support offPeak.';
    if (parameters.audioSettings.length) return 'Vidu Q2 requires an empty audioSettings list.';
  }
  if (route.driver === 'kling-videos' && model === KLING_TURBO_MODEL) {
    if (parameters.generateAudio) return 'Kling Turbo does not support generateAudio.';
    if (parameters.watermark) return 'Kling Turbo does not support watermark.';
    if (parameters.audioSettings.length) return 'Kling Turbo requires an empty audioSettings list.';
  }
  if (
    route.driver === 'kling-videos' &&
    supportedModes.includes('video_ref') &&
    (parameters.maxVideos !== 1 || parameters.maxAudios !== 0)
  )
    return 'Kling video_ref requires maxVideos of 1 and maxAudios of 0.';
  if (
    route.driver === 'happyhorse-videos' &&
    supportedModes.includes('video_edit') &&
    parameters.maxAudios !== 0
  )
    return 'HappyHorse video_edit requires maxAudios of 0.';
}

export function validateLiveVideoRoute(route: VideoRouteConfig, model?: string): boolean {
  return liveVideoRouteError(route, model) === undefined;
}

export function parseLiveVideoRoute(
  value: VideoRouteInput,
  model?: string,
): VideoRouteConfig | string {
  const route = parseVideoRouteConfig(value);
  if (typeof route === 'string') return route;
  return liveVideoRouteError(route, model) ?? route;
}

/** Legacy declarations without complete limits remain discoverable, but cannot admit requests. */
export function videoRouteRuntimeAvailable(route: {
  driver: string;
  paramSpec: Readonly<Record<string, unknown>>;
}): boolean {
  return (
    VIDEO_RUNTIME_SUPPORTED_DRIVERS.has(route.driver) && route.paramSpec.parameters !== undefined
  );
}

/** Certified media and dialogue tracks share Seedance's full reference content. */
export function videoBusinessCapabilities(route: VideoRouteConfig, model: string, mode: VideoMode) {
  const { parameters, supportedModes } = route.paramSpec;
  const seedanceV2 = seedanceV2ReferenceModels.has(model);
  const fullSeedance =
    route.driver === 'volcengine-ark-videos' &&
    route.vendor === 'volcengine' &&
    (seedanceV2 || seedanceV25PlusModels.has(model)) &&
    mode === 'full' &&
    supportedModes.includes(mode) &&
    parameters !== undefined &&
    parameters.maxInputs > 0;
  const audioTypes = parameters?.allowedInputMedia?.audio;
  const referenceAudio =
    fullSeedance &&
    parameters.maxAudios > 0 &&
    parameters.generateAudio &&
    audioTypes !== undefined;
  return {
    certifiedImages: fullSeedance && parameters.maxImages > 0,
    certifiedVideos: fullSeedance && parameters.maxVideos > 0,
    referenceAudio,
    ...(referenceAudio
      ? {
          referenceAudioLimits: {
            maxAudios: parameters.maxAudios,
            maxInputs: parameters.maxInputs,
            requiresVisual: parameters.referenceAudioRequiresVisual,
            minDurationMs: 2000,
            maxDurationMs: 15_000,
            contentTypes: audioTypes,
            ...(seedanceV2 ? { maxTotalDurationMs: 15_000 } : {}),
          },
        }
      : {}),
  };
}

function catalogVideoModes(route: VideoRouteConfig, supported: boolean) {
  const { supportedModes, parameters: spec } = route.paramSpec;
  return supportedModes.map((mode) => {
    if (!spec) return { mode, supported };
    if (mode === 'text_to_video') return { mode, supported, parameters: { ...spec } };
    const parameters: Omit<VideoParameterSpec, 'ratios'> & { ratios?: readonly string[] } = {
      ...spec,
    };
    if (route.driver === 'vidu-videos') delete parameters.ratios;
    return { mode, supported, parameters };
  });
}

/** Catalog and tool callers keep their existing parameter shape. */
export function videoCapabilityModes(
  route: VideoRouteConfig,
  supported: boolean,
): ReturnType<typeof catalogVideoModes>;
export function videoCapabilityModes(
  route: VideoRouteConfig,
  supported: boolean,
  modelId: string,
): {
  mode: VideoMode;
  supported: boolean;
  parameters: Pick<
    ReturnType<typeof videoBusinessCapabilities>,
    'certifiedImages' | 'certifiedVideos' | 'referenceAudioLimits'
  > &
    Pick<VideoParameterSpec, 'allowedInputMedia'>;
}[];
export function videoCapabilityModes(
  route: VideoRouteConfig,
  supported: boolean,
  modelId?: string,
) {
  const modes = catalogVideoModes(route, supported);
  if (modelId === undefined) return modes;
  return modes.map((mode) => {
    const business = videoBusinessCapabilities(route, modelId, mode.mode);
    return {
      ...mode,
      parameters: {
        ...mode.parameters,
        certifiedImages: business.certifiedImages,
        certifiedVideos: mode.supported && business.certifiedVideos,
        ...(mode.supported && business.referenceAudio
          ? { referenceAudioLimits: business.referenceAudioLimits }
          : {}),
      },
    };
  });
}

function missingViduMarkers(input: VideoRequestParameters) {
  return (input.subjects ?? [])
    .map(({ name }) => `[@${name}]`)
    .filter((marker) => !input.prompt.includes(marker));
}

/** Canvas and shot requests carry a private prompt separate from the display text. */
export function videoBusinessParameters(
  route: VideoRouteConfig,
  parameters: VideoRequestParameters,
  providerPrompt: string,
): VideoRequestParameters {
  const input = { ...parameters, prompt: providerPrompt };
  if (route.driver === 'vidu-videos' && input.mode === 'reference_subjects')
    input.prompt = [providerPrompt, ...missingViduMarkers(input)].join('\n');
  return input;
}

/** null accepts the request. An empty reason rejects a protocol field without exposing it. */
export function diagnoseVideoParameters(
  input: VideoRequestParameters,
  route: VideoRouteConfig,
  effectiveAudioDefault?: boolean,
): string | null {
  if (
    input.audioType !== undefined ||
    input.multiShot !== undefined ||
    input.shots !== undefined ||
    input.multiframeSegments !== undefined
  )
    return '';
  let images = Number(Boolean(input.firstFrame)) + Number(Boolean(input.lastFrame));
  let videos = 0;
  let audios = 0;
  for (const ref of input.references ?? []) {
    const media = ref.mediaType ?? 'image';
    if (ref.role !== undefined && ref.role !== `reference_${media}`) return '';
    if (media === 'image') images++;
    else if (media === 'video') videos++;
    else audios++;
  }
  const spec = route.paramSpec.parameters;
  if (!spec || !route.paramSpec.supportedModes.includes(input.mode))
    return '当前模型不支持所选视频生成模式';
  if (route.submitPath === KLING_AVATAR_PATH) {
    if (
      !input.firstFrame ||
      input.lastFrame ||
      input.references?.length !== 1 ||
      audios !== 1 ||
      input.references[0]?.assetId === input.firstFrame.assetId
    )
      return '数字人视频需要 1 张人像图片和 1 段独立的音频';
    if (input.generateAudio !== undefined) return '数字人视频使用上传的音频，请移除生成音频选项';
  }
  if (route.driver === 'wanxiang-videos') {
    if ((input.firstFrame || input.lastFrame) && input.references?.length)
      return '万相首尾帧模式不能同时传入参考素材';
    if (input.durationSeconds === 30 && videos)
      return '万相参考视频和生成视频的总时长不能超过 30 秒';
    if (input.mode === 'full' && !input.references?.length)
      return '万相全能参考模式至少需要 1 个参考素材';
  }
  const prompt = route.driver === 'happyhorse-videos' ? happyhorsePrompt(input) : input.prompt;
  const count = videoPromptCodepoints(prompt);
  if (count > spec.maxPromptCodepoints)
    return `视频提示词共 ${count} 字，超出当前模型 ${spec.maxPromptCodepoints} 字上限，请精简后重试`;
  if (input.ratio !== undefined) {
    if (route.driver === 'vidu-videos' && input.mode !== 'text_to_video')
      return '当前模型的非文生视频模式不支持自定义画面比例';
    if (!spec.ratios.includes(input.ratio))
      return spec.ratios.length
        ? `当前模型不支持画面比例 ${input.ratio}（可选：${spec.ratios.join('、')}）`
        : '当前模型不支持自定义画面比例';
  }
  if (input.resolution !== undefined && !spec.resolutions.includes(input.resolution))
    return spec.resolutions.length
      ? `当前模型不支持清晰度 ${input.resolution}（可选：${spec.resolutions.join('、')}）`
      : '当前模型不支持自定义清晰度';
  if (spec.requiresResolution && input.resolution === undefined) return '当前模型需要指定清晰度';
  if (input.durationSeconds !== undefined && !spec.durations.includes(input.durationSeconds))
    return spec.durations.length
      ? `当前模型不支持 ${input.durationSeconds} 秒时长（可选：${spec.durations.join('、')} 秒）`
      : '当前模型不支持自定义时长';
  // Only a frozen submit command supplies the encoder default.
  if (
    input.generateAudio !== undefined &&
    !spec.generateAudio &&
    input.generateAudio !== effectiveAudioDefault
  )
    return '当前模型不支持生成音频';
  if (input.watermark !== undefined && !spec.watermark) return '当前模型不支持自定义水印开关';
  if (input.audioSetting !== undefined && !spec.audioSettings.includes(input.audioSetting))
    return '当前模型不支持所选音频设置';
  if (input.offPeak !== undefined && !spec.offPeak) return '当前模型不支持错峰模式';
  if (input.offPeak && input.generateAudio !== true) return '开启错峰模式时需同时开启音频生成';

  const subjects = input.subjects ?? [];
  if (subjects.length > spec.maxSubjects)
    return `主体数量超出当前模型上限（最多 ${spec.maxSubjects} 个）`;
  for (const subject of subjects) {
    if (subject.images.length > spec.maxSubjectImages)
      return `单个主体参考图数量超出上限（最多 ${spec.maxSubjectImages} 张）`;
    images += subject.images.length;
  }
  if (route.driver === 'vidu-videos') {
    const missing = missingViduMarkers(input);
    if (missing.length) return `提示词中缺少主体引用标记（${missing.join('、')}）`;
  }
  if (images > spec.maxImages)
    return `参考图片数量（${images}）超出当前模型上限（最多 ${spec.maxImages}）`;
  if (videos > spec.maxVideos)
    return `参考视频数量（${videos}）超出当前模型上限（最多 ${spec.maxVideos}）`;
  if (audios > spec.maxAudios)
    return `参考音频数量（${audios}）超出当前模型上限（最多 ${spec.maxAudios}）`;
  const total = images + videos + audios;
  if (total > spec.maxInputs)
    return `参考素材数量（${total}）超出当前模型上限（最多 ${spec.maxInputs}）`;
  if (spec.referenceAudioRequiresVisual && audios > 0 && images + videos === 0)
    return '当前模型传入参考音频时，必须同时提供至少 1 张参考图或 1 个参考视频';
  if (
    total > 0 &&
    input.durationSeconds !== undefined &&
    spec.referenceDurations.length > 0 &&
    !spec.referenceDurations.includes(input.durationSeconds)
  )
    return `传入参考素材时，当前模型仅支持 ${spec.referenceDurations.join('、')} 秒时长`;
  return null;
}
