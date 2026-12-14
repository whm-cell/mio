import { parseMediaRequest } from '@mio/compute-contracts';
import type { MediaRequest } from '@mio/compute-contracts';
import { isValidModelRef } from '../providers/model-ref.ts';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { invalidBody } from './contracts.ts';
import { isNodeId, isStorableText } from './document.ts';
import type { ExecutionRequestIdentity, MediaExecutionInput } from './execution-contracts.ts';

type Body = Readonly<Record<string, unknown>>;
type NativeMediaEdit = Extract<MediaRequest, { operation: 'frames.extract' | 'video.trim' }>;

export function parseMediaEditRequest(request: NativeMediaEdit): NativeMediaEdit {
  try {
    return parseMediaRequest(request) as NativeMediaEdit;
  } catch (error) {
    if (error instanceof Error && error.message === 'MEDIA_INPUT_INVALID') return invalidBody();
    throw error;
  }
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
    const { voiceRef, text, parameters: options } = parameters;
    if (
      typeof modelRef !== 'string' ||
      !isValidModelRef(modelRef) ||
      expectedCapabilitiesVersion !== undefined ||
      Object.keys(parameters).some((key) => !['voiceRef', 'text', 'parameters'].includes(key)) ||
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
          key === 'format'
            ? typeof value !== 'string'
            : !['speed', 'volume', 'pitch'].includes(key) ||
              typeof value !== 'number' ||
              !Number.isFinite(value)
        )
          return invalidBody();
      }
    }
    return {
      ...identity,
      operation,
      modelRef,
      parameters: {
        voiceRef,
        ...(text === undefined ? {} : { text }),
        ...(options === undefined
          ? {}
          : { parameters: options as Readonly<Record<string, string | number>> }),
      },
    };
  }
  if (operation !== 'video.extract_frame' && operation !== 'video.trim') return;
  const { targetNodeId, expectedTargetOutputVersion, ...time } = parameters;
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

  const target = {
    targetNodeId,
    ...(expectedTargetOutputVersion === undefined ? {} : { expectedTargetOutputVersion }),
  };
  if (operation === 'video.extract_frame') {
    const { timestampSeconds } = time;
    if (Object.keys(time).length !== 1 || typeof timestampSeconds !== 'number')
      return invalidBody();
    return { ...identity, operation, parameters: { ...target, timestampSeconds } };
  }
  const { startSeconds, endSeconds } = time;
  if (
    Object.keys(time).length !== 2 ||
    typeof startSeconds !== 'number' ||
    typeof endSeconds !== 'number'
  )
    return invalidBody();
  return { ...identity, operation, parameters: { ...target, startSeconds, endSeconds } };
}
