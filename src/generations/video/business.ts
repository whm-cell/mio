import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { HistoryContext } from '../../asset-library/contracts.ts';
import type { MaterialAssetType } from '../../materials/contracts.ts';
import type {
  VideoMaterialObservation,
  VideoMaterialReference,
  VideoMaterialReservation,
} from '../../materials/video-references.ts';
import type { VideoRouteConfig } from '../../providers/contracts.ts';
import {
  diagnoseVideoParameters,
  videoBusinessCapabilities,
} from '../../providers/onelink/video-route.ts';
import { GenerationError } from '../errors.ts';
import { canonicalImageValue } from '../image/routes.ts';
import { decodeVideoCreateRequest, decodeVideoPrompt } from './contracts.ts';
import type {
  CertifiedVideoSlot,
  PublicVideoParameters,
  VideoAssetReference,
  VideoCreateRequest,
  VideoRequestParameters,
  VideoUpscaleSceneKey,
} from './contracts.ts';

export interface VideoBusinessHistory {
  readonly context: HistoryContext;
  readonly sourceLabel: string;
  readonly sourceSnapshot: Readonly<Record<string, unknown>>;
  readonly outputKind?: 'edit';
  readonly publish?: false;
}

type ProbedVideoInput = {
  readonly assetId: string;
  readonly key: string;
  readonly etag: string;
};

/** Server-only input. The normal request carries the display prompt and ordinary assets. */
export interface VideoBusinessCreateRequest extends Omit<VideoCreateRequest, 'parameters'> {
  readonly sceneKey?: VideoUpscaleSceneKey;
  readonly parameters: Omit<VideoRequestParameters, 'references'> & {
    references?: (VideoAssetReference | { materialId: string })[];
  };
  readonly providerPrompt: string;
  readonly history: VideoBusinessHistory;
  readonly probedInput?: ProbedVideoInput;
}

/** Private observations can survive the orchestration queue without another remote lookup. */
export interface VideoBusinessPreflight {
  readonly modelRef: string;
  readonly expectedCapabilitiesVersion: string;
  readonly materials: readonly VideoMaterialObservation[];
}

interface TypedVideoMaterialSlot extends CertifiedVideoSlot {
  readonly mediaType?: MaterialAssetType;
}

export interface CertifiedVideoMaterial extends TypedVideoMaterialSlot {
  /** Filled during the executor's cross-line preparation transaction. */
  readonly upstreamAssetId: string | null;
}

export function decodeBusinessVideo(input: VideoBusinessCreateRequest) {
  const certified: CertifiedVideoSlot[] = [];
  const normalized = decodeVideoCreateRequest(
    {
      requestId: input.requestId,
      modelRef: input.modelRef,
      expectedCapabilitiesVersion: input.expectedCapabilitiesVersion,
      parameters: { ...input.parameters, prompt: input.providerPrompt },
    },
    certified,
  );
  const providerPrompt = normalized.parameters.prompt;
  const request: VideoCreateRequest = {
    ...normalized,
    parameters: {
      ...normalized.parameters,
      prompt: decodeVideoPrompt(input.parameters.prompt, 'display'),
    },
  };
  const inputHash = sha256Utf8(
    JSON.stringify([
      request,
      certified,
      providerPrompt,
      canonicalImageValue(input.history),
      ...(input.probedInput === undefined ? [] : [input.probedInput]),
    ]),
  );
  return {
    request,
    certified,
    providerPrompt,
    inputHash,
    history: input.history,
    probedInput: input.probedInput,
  };
}

export type DecodedBusinessVideo = ReturnType<typeof decodeBusinessVideo>;

export function matchVideoMaterialSlots(
  slots: readonly CertifiedVideoSlot[],
  byId: ReadonlyMap<string, VideoMaterialObservation>,
): VideoMaterialReference[] {
  return slots.map(({ index, materialId }) => {
    const material = byId.get(materialId);
    if (!material) throw new GenerationError(HTTP_STATUS.CONFLICT, 'MATERIAL_NOT_ACTIVE');
    return { index, material };
  });
}

export function businessVideoReservations(
  inputs: readonly {
    request: Pick<VideoCreateRequest, 'requestId' | 'modelRef' | 'expectedCapabilitiesVersion'>;
    certified: readonly CertifiedVideoSlot[];
  }[],
  preflight: VideoBusinessPreflight,
): VideoMaterialReservation[] {
  const byId = new Map(preflight.materials.map((material) => [material.materialId, material]));
  return inputs.flatMap(({ request, certified }) => {
    if (
      request.modelRef !== preflight.modelRef ||
      request.expectedCapabilitiesVersion !== preflight.expectedCapabilitiesVersion
    )
      throw new GenerationError(HTTP_STATUS.CONFLICT, 'VIDEO_CAPABILITIES_STALE');
    return matchVideoMaterialSlots(certified, byId).map((reference) => ({
      ...reference,
      requestId: request.requestId,
    }));
  });
}

function restoreCertifiedSlots<T>(
  ordinary: readonly VideoAssetReference[],
  slots: readonly TypedVideoMaterialSlot[],
  material: (slot: TypedVideoMaterialSlot) => T,
): (VideoAssetReference | T)[] {
  const byIndex = new Map(slots.map((slot) => [slot.index, slot]));
  const length = ordinary.length + slots.length;
  if (
    byIndex.size !== slots.length ||
    slots.some(({ index }) => !Number.isSafeInteger(index) || index < 0 || index >= length)
  )
    throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_INPUT_INVALID');
  let offset = 0;
  return Array.from({ length }, (_, index) => {
    const slot = byIndex.get(index);
    return slot === undefined ? ordinary[offset++]! : material(slot);
  });
}

/** Apply the same typed reference limits in admission and when a durable command submits. */
export function requireVideoParameters(
  parameters: VideoRequestParameters,
  route: VideoRouteConfig,
  modelId: string,
  slots: readonly TypedVideoMaterialSlot[] = [],
  effectiveAudioDefault?: boolean,
): VideoRequestParameters {
  let resolved = parameters;
  if (slots.length) {
    const { certifiedImages, certifiedVideos } = videoBusinessCapabilities(
      route,
      modelId,
      parameters.mode,
    );
    if (
      slots.some(({ mediaType = 'image' }) =>
        mediaType === 'video' ? !certifiedVideos : !certifiedImages,
      )
    )
      throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_MATERIAL_MODE_UNSUPPORTED');
    resolved = {
      ...parameters,
      references: restoreCertifiedSlots(
        parameters.references ?? [],
        slots,
        ({ materialId, mediaType = 'image' }) => ({
          assetId: materialId,
          mediaType,
          role: `reference_${mediaType}`,
        }),
      ),
    };
  }
  const publicMessage = diagnoseVideoParameters(resolved, route, effectiveAudioDefault);
  if (publicMessage !== null)
    throw new GenerationError(
      HTTP_STATUS.BAD_REQUEST,
      'VIDEO_INPUT_INVALID',
      undefined,
      publicMessage ? { publicMessage } : undefined,
    );
  return resolved;
}

/** Public reads and history retain the original mix of local asset and material references. */
export function publicVideoParameters(
  parameters: VideoRequestParameters,
  slots: readonly CertifiedVideoSlot[] | undefined,
): PublicVideoParameters {
  if (!slots?.length) return parameters;
  return {
    ...parameters,
    references: restoreCertifiedSlots(parameters.references ?? [], slots, ({ materialId }) => ({
      materialId,
    })),
  };
}
