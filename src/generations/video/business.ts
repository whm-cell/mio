import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { HistoryContext } from '../../asset-library/contracts.ts';
import type {
  VideoMaterialObservation,
  VideoMaterialReservation,
} from '../../materials/video-references.ts';
import type { VideoAdmissionSnapshot } from '../../providers/contracts.ts';
import {
  validateVideoParameters,
  videoBusinessCapabilities,
} from '../../providers/onelink/video-route.ts';
import { GenerationError } from '../errors.ts';
import { canonicalImageValue } from '../image/routes.ts';
import { decodeVideoCreateRequest, decodeVideoPrompt } from './contracts.ts';
import type {
  VideoAssetReference,
  VideoCreateRequest,
  VideoRequestParameters,
} from './contracts.ts';

export interface VideoBusinessHistory {
  readonly context: HistoryContext;
  readonly sourceLabel: string;
  readonly sourceSnapshot: Readonly<Record<string, unknown>>;
}

/** Server-only input. The normal request carries the display prompt and ordinary assets. */
export interface VideoBusinessCreateRequest extends Omit<VideoCreateRequest, 'parameters'> {
  readonly parameters: Omit<VideoRequestParameters, 'references'> & {
    references?: (VideoAssetReference | { materialId: string })[];
  };
  readonly providerPrompt: string;
  readonly history: VideoBusinessHistory;
}

/** Private observations can survive the orchestration queue without another remote lookup. */
export interface VideoBusinessPreflight {
  readonly modelRef: string;
  readonly expectedCapabilitiesVersion: string;
  readonly materials: readonly VideoMaterialObservation[];
}

export interface CertifiedVideoImage {
  readonly index: number;
  readonly materialId: string;
  readonly upstreamAssetId: string;
}

type CertifiedSlot = Omit<CertifiedVideoImage, 'upstreamAssetId'>;

function certifiedSlot(materialId: string): VideoAssetReference {
  return { assetId: materialId, mediaType: 'image', role: 'reference_image' };
}

export function decodeBusinessVideo(input: VideoBusinessCreateRequest) {
  const { references, ...parameters } = input.parameters;
  const certified: CertifiedSlot[] = [];
  const normalized = decodeVideoCreateRequest({
    requestId: input.requestId,
    modelRef: input.modelRef,
    expectedCapabilitiesVersion: input.expectedCapabilitiesVersion,
    parameters: {
      ...parameters,
      prompt: input.providerPrompt,
      ...(references === undefined
        ? {}
        : {
            references: references.map((reference, index) => {
              if (
                reference === null ||
                typeof reference !== 'object' ||
                !('materialId' in reference)
              )
                return reference;
              if (Object.keys(reference).length !== 1)
                throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_INPUT_INVALID');
              certified.push({ index, materialId: reference.materialId });
              return certifiedSlot(reference.materialId);
            }),
          }),
    },
  });
  const providerPrompt = normalized.parameters.prompt;
  const privateParameters = normalized.parameters;
  const privateSlots = new Set(certified.map(({ index }) => index));
  const publicReferences = normalized.parameters.references?.filter(
    (_, index) => !privateSlots.has(index),
  );
  const request: VideoCreateRequest = {
    ...normalized,
    parameters: {
      ...normalized.parameters,
      prompt: decodeVideoPrompt(parameters.prompt, true),
      ...(publicReferences === undefined ? {} : { references: publicReferences }),
    },
  };
  const inputHash = sha256Utf8(
    JSON.stringify([request, certified, providerPrompt, canonicalImageValue(input.history)]),
  );
  return {
    request,
    certified,
    providerPrompt,
    privateParameters,
    inputHash,
    history: input.history,
  };
}

export type DecodedBusinessVideo = ReturnType<typeof decodeBusinessVideo>;

export function requireBusinessVideoParameters(
  input: DecodedBusinessVideo,
  snapshot: VideoAdmissionSnapshot,
): void {
  const { modelRef, expectedCapabilitiesVersion } = input.request;
  if (
    modelRef !== snapshot.modelRef ||
    expectedCapabilitiesVersion !== snapshot.capabilitiesVersion
  )
    throw new GenerationError(HTTP_STATUS.CONFLICT, 'VIDEO_CAPABILITIES_STALE');
  const { route, modelId } = snapshot;
  if (
    input.certified.length &&
    !videoBusinessCapabilities(route, modelId, input.privateParameters.mode).certifiedImages
  )
    throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_MATERIAL_MODE_UNSUPPORTED');
  if (!validateVideoParameters(input.privateParameters, route))
    throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_INPUT_INVALID');
}

export function businessVideoReservations(
  inputs: readonly {
    request: Pick<VideoCreateRequest, 'requestId' | 'modelRef' | 'expectedCapabilitiesVersion'>;
    certified: readonly CertifiedSlot[];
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
    return certified.map(({ index, materialId }) => {
      const material = byId.get(materialId);
      if (!material) throw new GenerationError(HTTP_STATUS.CONFLICT, 'MATERIAL_NOT_ACTIVE');
      return { requestId: request.requestId, index, material };
    });
  });
}

/** Restore reference positions without treating a Material ID as an Asset ID for resolution. */
export function withCertifiedVideoImages(
  parameters: VideoRequestParameters,
  images: readonly CertifiedVideoImage[],
): VideoRequestParameters {
  const ordinary = parameters.references ?? [];
  const byIndex = new Map(images.map((image) => [image.index, image.materialId]));
  const length = ordinary.length + images.length;
  if (
    byIndex.size !== images.length ||
    images.some(({ index }) => !Number.isSafeInteger(index) || index < 0 || index >= length)
  )
    throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_INPUT_INVALID');
  let offset = 0;
  return {
    ...parameters,
    references: Array.from({ length }, (_, index) => {
      const materialId = byIndex.get(index);
      return materialId === undefined ? ordinary[offset++]! : certifiedSlot(materialId);
    }),
  };
}
