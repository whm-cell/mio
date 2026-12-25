import { MEDIA_MAX_MESSAGE_BYTES, parseMediaRequest } from '@mio/compute-contracts';
import type { MediaRequest } from '@mio/compute-contracts';
import type { AudioSegment } from '../audio/contracts.ts';
import { isValidModelRef } from '../providers/model-ref.ts';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { CanvasError, invalidBody } from './contracts.ts';
import { isNodeId, isStorableText } from './document.ts';
import type { ExecutionRequestIdentity, MediaExecutionInput } from './execution-contracts.ts';

type Body = Readonly<Record<string, unknown>>;
type NativeMediaEdit = Extract<
  MediaRequest,
  { operation: 'frames.extract' | 'video.trim' | 'composition.render' }
>;

export function parseMediaEditRequest<T extends NativeMediaEdit>(request: T): T {
  try {
    return parseMediaRequest(request) as T;
  } catch (error) {
    if (error instanceof Error && error.message === 'MEDIA_INPUT_INVALID') {
      if (Buffer.byteLength(JSON.stringify(request)) > MEDIA_MAX_MESSAGE_BYTES)
        throw new CanvasError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'CANVAS_EXECUTION_SNAPSHOT_TOO_LARGE');
      return invalidBody();
    }
    throw error;
  }
}

function audioSegment(value: unknown): AudioSegment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalidBody();
  const { text, emotion } = value as Body;
  if (
    Object.keys(value).some((key) => key !== 'text' && key !== 'emotion') ||
    !isStorableText(text) ||
    !text.trim() ||
    (emotion !== undefined && (!isStorableText(emotion) || !emotion.trim()))
  )
    return invalidBody();
  return emotion === undefined ? { text } : { text, emotion };
}

export function parseMediaExecution(
  body: Body,
  identity: ExecutionRequestIdentity,
  parameters: Body,
): MediaExecutionInput | undefined {
  const { operation, modelRef, expectedCapabilitiesVersion } = body;
  if (operation === 'video.generate') {
    if (
      typeof modelRef !== 'string' ||
      !isValidModelRef(modelRef) ||
      typeof expectedCapabilitiesVersion !== 'string' ||
      !expectedCapabilitiesVersion ||
      (parameters.prompt !== undefined && !isStorableText(parameters.prompt))
    )
      return invalidBody();
    return { ...identity, operation, modelRef, expectedCapabilitiesVersion, parameters };
  }
  if (operation === 'audio.generate') {
    const { voiceRef, text, segments, parameters: options } = parameters;
    if (
      typeof modelRef !== 'string' ||
      !isValidModelRef(modelRef) ||
      expectedCapabilitiesVersion !== undefined ||
      Object.keys(parameters).some(
        (key) => !['voiceRef', 'text', 'segments', 'parameters'].includes(key),
      ) ||
      typeof voiceRef !== 'string' ||
      !isUuidV4(voiceRef) ||
      (text !== undefined && !isStorableText(text))
    )
      return invalidBody();
    if (options !== undefined) {
      if (options === null || typeof options !== 'object' || Array.isArray(options))
        return invalidBody();
      for (const [key, value] of Object.entries(options)) {
        if (
          key === 'format' || key === 'emotion'
            ? !isStorableText(value) || !value.trim()
            : !['speed', 'volume', 'pitch'].includes(key) ||
              typeof value !== 'number' ||
              !Number.isFinite(value)
        )
          return invalidBody();
      }
    }
    const settings = options as Body | undefined;
    if (
      segments !== undefined &&
      (text !== undefined ||
        !Array.isArray(segments) ||
        segments.length === 0 ||
        settings?.format !== 'mp3' ||
        settings.emotion !== undefined)
    )
      return invalidBody();
    return {
      ...identity,
      operation,
      modelRef,
      parameters: {
        voiceRef,
        ...(text === undefined ? {} : { text }),
        ...(segments === undefined ? {} : { segments: segments.map(audioSegment) }),
        ...(options === undefined ? {} : { parameters: options }),
      },
    };
  }
  if (
    operation !== 'video.extract_frame' &&
    operation !== 'video.trim' &&
    operation !== 'video.subtitle_remove' &&
    operation !== 'video.upscale' &&
    operation !== 'clip.render'
  )
    return;
  const { targetNodeId, expectedTargetOutputVersion, ...options } = parameters;
  if (
    modelRef !== undefined ||
    expectedCapabilitiesVersion !== undefined ||
    !isNodeId(targetNodeId) ||
    targetNodeId === identity.nodeId ||
    (expectedTargetOutputVersion !== undefined &&
      (typeof expectedTargetOutputVersion !== 'number' ||
        !Number.isInteger(expectedTargetOutputVersion) ||
        expectedTargetOutputVersion < 0 ||
        expectedTargetOutputVersion > 2147483647))
  )
    return invalidBody();

  if (operation === 'clip.render') {
    if (identity.expectedOutputVersion !== 0 || Object.keys(parameters).length !== 1)
      return invalidBody();
    return { ...identity, operation, parameters: { targetNodeId } };
  }
  const target = {
    targetNodeId,
    ...(expectedTargetOutputVersion === undefined ? {} : { expectedTargetOutputVersion }),
  };
  if (operation === 'video.upscale') {
    const { resolution } = options;
    if (Object.keys(options).length !== 1 || (resolution !== '1080p' && resolution !== '4k'))
      return invalidBody();
    return {
      ...identity,
      operation,
      sceneKey: resolution === '4k' ? 'video.smart_upscale_4k' : 'video.smart_upscale_1080p',
      parameters: { ...target, resolution },
    };
  }
  if (operation === 'video.subtitle_remove') {
    const { region } = options;
    if (Object.keys(options).some((key) => key !== 'region')) return invalidBody();
    if (region === undefined)
      return { ...identity, operation, sceneKey: operation, parameters: target };
    if (
      !region ||
      typeof region !== 'object' ||
      Array.isArray(region) ||
      Object.keys(region).length !== 4
    )
      return invalidBody();
    const { x, y, width, height } = region as Body;
    if (
      typeof x !== 'number' ||
      typeof y !== 'number' ||
      typeof width !== 'number' ||
      typeof height !== 'number' ||
      !(x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1)
    )
      return invalidBody();
    return {
      ...identity,
      operation,
      sceneKey: operation,
      parameters: { ...target, region: { x, y, width, height } },
    };
  }
  if (operation === 'video.extract_frame') {
    const { timestampSeconds } = options;
    if (Object.keys(options).length !== 1 || typeof timestampSeconds !== 'number')
      return invalidBody();
    return { ...identity, operation, parameters: { ...target, timestampSeconds } };
  }
  const { startSeconds, endSeconds } = options;
  if (
    Object.keys(options).length !== 2 ||
    typeof startSeconds !== 'number' ||
    typeof endSeconds !== 'number'
  )
    return invalidBody();
  return { ...identity, operation, parameters: { ...target, startSeconds, endSeconds } };
}
