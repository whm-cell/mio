import { MEDIA_TYPES, isFormatList } from '../../assets/media-formats.ts';
import {
  SEEDANCE_ARK_V2_MODEL_IDS,
  SEEDANCE_ARK_V25_MODEL_ID,
  VIDEO_DRIVERS,
  VIDEO_MAX_PROMPT_CODEPOINTS,
  VIDEO_MODES,
} from '../../generations/video/contracts.ts';
import type {
  VideoDriver,
  VideoMode,
  VideoRequestParameters,
} from '../../generations/video/contracts.ts';
import {
  isVideoProtocolModelId,
  KLING_OMNI_MODEL,
  KLING_OMNI_SUBMIT_PATH,
  KLING_TURBO_MODEL,
  VIDU_Q2_MODEL,
} from '../../generations/video/driver-capabilities.ts';
import { isSafeRouteIdentifier } from '../../generations/image/contracts.ts';
import { happyhorsePrompt } from '../../integrations/onelink/video/happyhorse-prompt.ts';
import type { VideoParameterSpec, VideoRouteConfig } from '../contracts.ts';

/** Enabled only when the matching executor and result materializer have been assembled. */
const VIDEO_RUNTIME_SUPPORTED_DRIVERS: ReadonlySet<VideoDriver> = new Set([
  'volcengine-ark-videos',
  'kling-videos',
  'vidu-videos',
  'happyhorse-videos',
]);

const SUBMIT_PATHS: Readonly<Record<VideoDriver, readonly string[]>> = {
  'volcengine-ark-videos': ['/volc/api/v3/contents/generations/tasks'],
  'kling-videos': [
    '/kling/v1/videos/text2video',
    '/kling/v1/videos/image2video',
    '/kling/v1/videos/multi-image2video',
    KLING_OMNI_SUBMIT_PATH,
  ],
  'vidu-videos': [
    '/vidu/ent/v2/text2video',
    '/vidu/ent/v2/img2video',
    '/vidu/ent/v2/start-end2video',
    '/vidu/ent/v2/reference2video',
  ],
  'veo-videos': ['/v1beta/models/{model}:predictLongRunning'],
  'happyhorse-videos': ['/happyhorse/v1/services/aigc/video-generation/video-synthesis'],
};
const FRAME_MODES: readonly VideoMode[] = ['text_to_video', 'first_frame', 'start_end'];
const SUBJECT_MODES: readonly VideoMode[] = ['text_to_video', 'reference_subjects'];
const KLING_OMNI_MODES: readonly VideoMode[] = [...FRAME_MODES, 'video_ref'];
const seedanceV2ReferenceModels = new Set<string>(SEEDANCE_ARK_V2_MODEL_IDS);

const DRIVER_MODES: Readonly<Record<VideoDriver, readonly VideoMode[]>> = {
  'volcengine-ark-videos': [...FRAME_MODES, 'last_frame', 'full', 'video_ref'],
  'kling-videos': FRAME_MODES,
  'vidu-videos': [...FRAME_MODES, 'reference_subjects'],
  'veo-videos': [...FRAME_MODES, 'reference_subjects'],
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

function durations(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length <= 120 &&
    value.every((item) => Number.isSafeInteger(item) && item >= 1 && item <= 120) &&
    new Set(value).size === value.length
  );
}

function parameterSpec(value: unknown): VideoParameterSpec | undefined {
  if (!object(value) || Object.keys(value).some((key) => !PARAMETER_FIELDS.has(key))) return;
  if (
    !strings(value.ratios) ||
    !strings(value.resolutions) ||
    !strings(value.audioSettings) ||
    !durations(value.durations) ||
    !durations(value.referenceDurations)
  )
    return;
  for (const name of [
    'generateAudio',
    'watermark',
    'offPeak',
    'requiresResolution',
    'referenceAudioRequiresVisual',
  ])
    if (typeof value[name] !== 'boolean') return;
  for (const name of [
    'maxImages',
    'maxVideos',
    'maxAudios',
    'maxInputs',
    'maxSubjects',
    'maxSubjectImages',
  ])
    if (!Number.isSafeInteger(value[name]) || Number(value[name]) < 0 || Number(value[name]) > 50)
      return;
  if (
    !Number.isSafeInteger(value.maxPromptCodepoints) ||
    Number(value.maxPromptCodepoints) < 1 ||
    Number(value.maxPromptCodepoints) > VIDEO_MAX_PROMPT_CODEPOINTS ||
    Number(value.maxInputs) > 16 ||
    Number(value.maxImages) > Number(value.maxInputs) ||
    Number(value.maxVideos) > Number(value.maxInputs) ||
    Number(value.maxAudios) > Number(value.maxInputs) ||
    (value.requiresResolution && value.resolutions.length === 0) ||
    (value.offPeak && !value.generateAudio)
  )
    return;
  // Pre-migration frozen commands omit this field. Live declarations require it below.
  const formats = value.allowedInputMedia;
  if (
    Object.hasOwn(value, 'allowedInputMedia') &&
    (!object(formats) ||
      Object.keys(formats).length !== 3 ||
      !isFormatList(formats.image, MEDIA_TYPES.image, value.maxImages !== 0) ||
      !isFormatList(formats.video, MEDIA_TYPES.video, value.maxVideos !== 0) ||
      !isFormatList(formats.audio, MEDIA_TYPES.audio, value.maxAudios !== 0))
  )
    return;
  return structuredClone(value) as unknown as VideoParameterSpec;
}

function queryPath(driver: VideoDriver, path: string): string {
  if (driver === 'volcengine-ark-videos')
    return '/volc/api/v3/contents/generations/tasks/{task_id}';
  if (driver === 'kling-videos') return `${path}/{task_id}`;
  if (driver === 'vidu-videos') return '/vidu/ent/v2/tasks/{task_id}/creations';
  if (driver === 'veo-videos') return '/v1beta/operations/{task_id}';
  return '/happyhorse/v1/tasks/{task_id}';
}

export function validateVideoRouteConfig(value: {
  driver: unknown;
  vendor: unknown;
  submitPath: unknown;
  editPath: unknown;
  queryPathTemplate: unknown;
  paramSpec: unknown;
  requestDefaults: unknown;
  outputSpec: unknown;
}): VideoRouteConfig | undefined {
  if (
    typeof value.driver !== 'string' ||
    !VIDEO_DRIVERS.includes(value.driver as VideoDriver) ||
    !isSafeRouteIdentifier(value.vendor)
  )
    return;
  const driver = value.driver as VideoDriver;
  if (
    typeof value.submitPath !== 'string' ||
    !SUBMIT_PATHS[driver].includes(value.submitPath) ||
    (value.editPath !== undefined && value.editPath !== null) ||
    value.queryPathTemplate !== queryPath(driver, value.submitPath)
  )
    return;
  if (
    !object(value.paramSpec) ||
    Object.keys(value.paramSpec).some((key) => key !== 'supportedModes' && key !== 'parameters')
  )
    return;
  const modes = value.paramSpec.supportedModes;
  if (
    !Array.isArray(modes) ||
    modes.length < 1 ||
    modes.length > VIDEO_MODES.length ||
    modes.some((mode) => !VIDEO_MODES.includes(mode as VideoMode) || mode === 'multiframe') ||
    new Set(modes).size !== modes.length
  )
    return;
  const parameters =
    value.paramSpec.parameters === undefined
      ? undefined
      : parameterSpec(value.paramSpec.parameters);
  if (value.paramSpec.parameters !== undefined && !parameters) return;
  const defaults = value.requestDefaults ?? {};
  const output = value.outputSpec ?? {};
  if (
    !object(defaults) ||
    Object.keys(defaults).length ||
    !object(output) ||
    Object.keys(output).length
  )
    return;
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

function executableRouteModes(route: VideoRouteConfig, model?: string): readonly VideoMode[] {
  const { driver, submitPath } = route;
  if (driver === 'volcengine-ark-videos') {
    if (model === 'doubao-seedance-1.5-pro' || model === 'vega-1.5-pro') return FRAME_MODES;
  } else if (driver === 'kling-videos') {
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
export function validateLiveVideoRoute(route: VideoRouteConfig, model?: string): boolean {
  if (model !== undefined && !isVideoProtocolModelId(model)) return false;
  const supported = executableRouteModes(route, model);
  const { supportedModes, parameters } = route.paramSpec;
  if (!supportedModes.every((mode) => supported.includes(mode))) return false;
  if (!parameters) return true;
  if (!parameters.allowedInputMedia) return false;
  if (route.driver === 'vidu-videos' && model === VIDU_Q2_MODEL)
    return (
      parameters.resolutions.length === 0 &&
      !parameters.watermark &&
      !parameters.offPeak &&
      parameters.audioSettings.length === 0
    );
  if (route.driver === 'kling-videos' && model === KLING_TURBO_MODEL)
    return (
      !parameters.generateAudio && !parameters.watermark && parameters.audioSettings.length === 0
    );
  if (route.driver === 'kling-videos' && supportedModes.includes('video_ref'))
    return parameters.maxVideos === 1 && parameters.maxAudios === 0;
  if (route.driver === 'happyhorse-videos' && supportedModes.includes('video_edit'))
    return parameters.maxAudios === 0;
  return true;
}

/** Legacy declarations without complete limits remain discoverable, but cannot admit requests. */
export function videoRouteRuntimeAvailable(route: VideoRouteConfig): boolean {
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
    (seedanceV2 || model === SEEDANCE_ARK_V25_MODEL_ID) &&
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

/** Only validation of a frozen submit command supplies the encoder default. */
export function validateVideoParameters(
  input: VideoRequestParameters,
  route: VideoRouteConfig,
  effectiveAudioDefault?: boolean,
): boolean {
  const spec = route.paramSpec.parameters;
  if (!spec || !route.paramSpec.supportedModes.includes(input.mode)) return false;
  const prompt = route.driver === 'happyhorse-videos' ? happyhorsePrompt(input) : input.prompt;
  if (Array.from(prompt).length > spec.maxPromptCodepoints) return false;
  if (
    input.ratio !== undefined &&
    (!spec.ratios.includes(input.ratio) ||
      (route.driver === 'vidu-videos' && input.mode !== 'text_to_video'))
  )
    return false;
  if (input.resolution !== undefined && !spec.resolutions.includes(input.resolution)) return false;
  if (spec.requiresResolution && input.resolution === undefined) return false;
  if (input.durationSeconds !== undefined && !spec.durations.includes(input.durationSeconds))
    return false;
  if (
    input.generateAudio !== undefined &&
    !spec.generateAudio &&
    input.generateAudio !== effectiveAudioDefault
  )
    return false;
  if (input.watermark !== undefined && !spec.watermark) return false;
  if (
    input.audioType !== undefined ||
    input.multiShot !== undefined ||
    input.shots?.length ||
    input.multiframeSegments?.length
  )
    return false;
  if (input.audioSetting !== undefined && !spec.audioSettings.includes(input.audioSetting))
    return false;
  if (
    input.offPeak !== undefined &&
    (!spec.offPeak || (input.offPeak && input.generateAudio !== true))
  )
    return false;
  const refs = input.references ?? [];
  let images = Number(Boolean(input.firstFrame)) + Number(Boolean(input.lastFrame));
  let videos = 0;
  let audios = 0;
  for (const ref of refs) {
    const media = ref.mediaType ?? 'image';
    if (ref.role !== undefined && ref.role !== `reference_${media}`) return false;
    if (media === 'image') images++;
    else if (media === 'video') videos++;
    else audios++;
  }
  const subjects = input.subjects ?? [];
  if (
    subjects.length > spec.maxSubjects ||
    subjects.some((subject) => subject.images.length > spec.maxSubjectImages)
  )
    return false;
  if (route.driver === 'vidu-videos' && missingViduMarkers(input).length) return false;
  images += subjects.reduce((count, subject) => count + subject.images.length, 0);
  if (
    images > spec.maxImages ||
    videos > spec.maxVideos ||
    audios > spec.maxAudios ||
    images + videos + audios > spec.maxInputs
  )
    return false;
  if (spec.referenceAudioRequiresVisual && audios > 0 && images + videos === 0) return false;
  if (
    images + videos + audios > 0 &&
    input.durationSeconds !== undefined &&
    spec.referenceDurations.length > 0 &&
    !spec.referenceDurations.includes(input.durationSeconds)
  )
    return false;
  return true;
}
