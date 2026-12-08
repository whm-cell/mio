import { sha256Utf8 } from '@mio/foundation/hash';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { epochMs } from '@mio/foundation/time';
import {
  IMAGE_GEOMETRY_EDGES,
  IMAGE_MAX_MESSAGE_BYTES,
  WORKBENCH_IMAGE_PARAMETER_KEYS,
  imagePromptWithinBudget,
  canonicalImageRouteConfig,
  canonicalImageValue,
  isImageDriver,
  isValidImageAssetObjectKey,
  imageReferencesWithinBudget,
  resolveImageWireSize,
  validImageGeometry,
  validateImageInputByRoute,
  validateImageRouteConfig,
} from './contracts.ts';
import type {
  ImageAssetRef,
  ImageGeometryEdge,
  ImageInput,
  ImageOperation,
  ImageRequestParameters,
} from './contracts.ts';
import { ProviderError } from '../../providers/contracts.ts';
import { modelReference } from '../../providers/catalog.ts';
import type { ImageAdmissionSnapshot } from '../../providers/contracts.ts';
import type { ProviderService } from '../../providers/service.ts';
import type { AssetObjectStore } from '../../assets/contracts.ts';
import type { GenerationRequest, ImageBusinessHistory } from './execution.ts';
import type { GenerationStore, ImageInputAsset, ImageRequestRecord } from './store.ts';
import { GenerationError } from '../errors.ts';

const parameterKinds = {
  prompt: 'string',
  async: 'boolean',
  operation: 'string',
  imageAssetId: 'string',
  imageAssetIds: 'assetIds',
  maskAssetId: 'string',
  geometry: 'geometry',
  n: 'number',
  background: 'string',
  moderation: 'string',
  quality: 'string',
  size: 'string',
  aspect_ratio: 'string',
  output_format: 'string',
  output_compression: 'number',
  user: 'string',
} as const satisfies Record<keyof ImageRequestParameters, string>;

const workbenchParameterKeys = new Set<string>(WORKBENCH_IMAGE_PARAMETER_KEYS);

function inputError(): never {
  throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'IMAGE_INPUT_INVALID');
}

function validateRequest(
  requestId: string,
  modelRef: string,
  parameters: ImageRequestParameters,
  workbench: boolean,
) {
  if (
    !isUuidV4(requestId) ||
    typeof modelRef !== 'string' ||
    !parameters ||
    typeof parameters.prompt !== 'string' ||
    !imagePromptWithinBudget(parameters.prompt)
  )
    inputError();
  // Check the input shape before hashing. Routing and asset checks still run
  // only after looking for an already admitted request.
  let replayOnly = false;
  for (const [key, value] of Object.entries(parameters)) {
    if (!Object.hasOwn(parameterKinds, key)) inputError();
    if (workbench && !workbenchParameterKeys.has(key)) replayOnly = true;
    if (value === undefined) continue;
    // Prior releases could save these null values in the request hash.
    if (
      value === null &&
      (key === 'operation' || (key === 'imageAssetIds' && parameters.operation === 'generate'))
    ) {
      replayOnly = true;
      continue;
    }
    const kind = parameterKinds[key as keyof ImageRequestParameters];
    if (kind === 'geometry') {
      if (!validImageGeometry(value)) inputError();
    } else if (kind === 'assetIds') {
      if (!Array.isArray(value) || value.some((id: unknown) => typeof id !== 'string'))
        inputError();
    } else if (typeof value !== kind) inputError();
  }
  return replayOnly;
}

function requestHash(modelRef: string, parameters: ImageRequestParameters): string {
  return sha256Utf8(JSON.stringify([modelRef, canonicalImageValue(parameters)]));
}

function geometryKeyOrders(edges: readonly ImageGeometryEdge[]): ImageGeometryEdge[][] {
  if (edges.length === 0) return [[]];
  return edges.flatMap((edge) =>
    geometryKeyOrders(edges.filter((other) => other !== edge)).map((rest) => [edge, ...rest]),
  );
}

const LEGACY_GEOMETRY_ORDERS = geometryKeyOrders(IMAGE_GEOMETRY_EDGES);

function matchesRequestHash(
  savedHash: string,
  modelRef: string,
  parameters: ImageRequestParameters,
  hash = requestHash(modelRef, parameters),
): boolean {
  if (savedHash === hash) return true;
  const { geometry } = parameters;
  if (geometry === undefined) return false;
  // Older hashes sorted only the top-level keys. Geometry has four keys and
  // is the only nested object in accepted inputs, so at most 24 orders can match.
  const normalized = canonicalImageValue(parameters) as ImageRequestParameters;
  return LEGACY_GEOMETRY_ORDERS.some((order) => {
    const ordered = Object.fromEntries(order.map((edge) => [edge, geometry[edge]]));
    return (
      savedHash === sha256Utf8(JSON.stringify([modelRef, { ...normalized, geometry: ordered }]))
    );
  });
}

function referenceOperation(supportsEdit: boolean | null, allowGenerateReferences: boolean | null) {
  return !supportsEdit && allowGenerateReferences ? 'generate' : 'edit';
}

function toolParameters(
  parameters: ImageRequestParameters,
  defaults: Pick<ImageRequestRecord, 'requiresAsync' | 'supportsEdit' | 'allowGenerateReferences'>,
): ImageRequestParameters {
  const async = parameters.async ?? (defaults.requiresAsync ? true : undefined);
  let operation = parameters.operation;
  if (operation === undefined) {
    if (parameters.maskAssetId !== undefined) operation = 'edit';
    else if (parameters.imageAssetIds?.length)
      operation = referenceOperation(defaults.supportsEdit, defaults.allowGenerateReferences);
  }
  return {
    ...parameters,
    ...(async !== undefined ? { async } : {}),
    ...(operation !== undefined ? { operation } : {}),
  };
}

function references(parameters: ImageRequestParameters, workbench = false) {
  // Bare references leave the operation open until the route is known.
  let operation = parameters.operation ?? undefined;
  if (operation === undefined) {
    if (parameters.geometry !== undefined) operation = 'outpaint';
    else if (parameters.maskAssetId !== undefined) operation = 'edit';
    else if (
      parameters.imageAssetId === undefined &&
      (parameters.imageAssetIds === undefined ||
        (workbench && parameters.imageAssetIds.length === 0))
    )
      operation = 'generate';
  }
  if (
    (operation === 'generate' &&
      (parameters.maskAssetId !== undefined || parameters.geometry !== undefined)) ||
    ((operation === 'edit' || operation === 'outpaint') &&
      parameters.imageAssetId === undefined &&
      parameters.imageAssetIds === undefined) ||
    (operation === 'outpaint' && parameters.geometry === undefined) ||
    (operation !== 'outpaint' && parameters.geometry !== undefined) ||
    (operation !== undefined && !['generate', 'edit', 'outpaint'].includes(operation)) ||
    (parameters.imageAssetId !== undefined && parameters.imageAssetIds !== undefined) ||
    (parameters.maskAssetId !== undefined && !isUuidV4(parameters.maskAssetId))
  )
    inputError();
  const ids =
    parameters.imageAssetIds ??
    (parameters.imageAssetId !== undefined ? [parameters.imageAssetId] : []);
  if (
    !Array.isArray(ids) ||
    ids.some((id) => typeof id !== 'string') ||
    new Set(ids).size !== ids.length ||
    (operation !== 'generate' && ids.length < 1)
  )
    inputError();
  return { operation, ids };
}

function capability(
  snapshot: ImageAdmissionSnapshot,
  parameters: ImageRequestParameters,
  requestedOperation: ImageOperation | undefined,
  imageCount: number,
) {
  const route = snapshot.route;
  if (
    !isImageDriver(snapshot.profile) ||
    !validateImageRouteConfig(route) ||
    route.driver !== snapshot.profile
  )
    throw new ProviderError(HTTP_STATUS.CONFLICT, 'ADAPTER_PENDING');
  const operation =
    requestedOperation ??
    referenceOperation(
      route.paramSpec.supportedOperations.includes('edit'),
      route.paramSpec.allowGenerateReferences,
    );
  const image = snapshot.capabilityMetadata?.image;
  if (
    (operation === 'generate' &&
      imageCount > 0 &&
      (!route.paramSpec.allowGenerateReferences || !image?.references)) ||
    ((operation === 'edit' || operation === 'outpaint') &&
      (!route.paramSpec.supportedOperations.includes(operation) ||
        !image?.modes.includes(operation))) ||
    (imageCount > 0 &&
      (!image?.references ||
        imageCount > image.references.maxImages ||
        imageCount > route.paramSpec.maxReferenceImages)) ||
    (operation === 'outpaint' && (!image?.geometry || !route.paramSpec.allowOutpaintGeometry)) ||
    (parameters.async === true && (!image?.async || !image.async.operations.includes(operation))) ||
    (parameters.maskAssetId !== undefined && (!image?.mask || !route.paramSpec.allowMaskPng))
  )
    throw new GenerationError(HTTP_STATUS.CONFLICT, 'IMAGE_OPERATION_UNSUPPORTED');
  const frozen = canonicalImageRouteConfig({
    ...route,
    effectiveWatermark: route.paramSpec.allowWatermarkOverride
      ? (snapshot.defaultImageWatermark ?? route.requestDefaults.watermark ?? null)
      : (route.effectiveWatermark ?? route.requestDefaults.watermark ?? null),
  });
  return { route: frozen, operation };
}

async function inputAsset(
  head: AssetObjectStore['head'],
  id: string,
  asset: ImageInputAsset | undefined,
  gcUnavailable: (key: string) => Promise<boolean>,
  mask: boolean,
  signal?: AbortSignal,
): Promise<ImageAssetRef> {
  if (
    !asset ||
    !asset.raw_key.startsWith(
      asset.asset_kind === 'derived' ? 'mio/derived/' : 'mio/raw/' + id + '/',
    ) ||
    !isValidImageAssetObjectKey(id, asset.raw_key, asset.content_type) ||
    (mask && asset.content_type !== 'image/png')
  )
    throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  const size = Number(asset.size_bytes);
  if (!Number.isSafeInteger(size) || size < 1)
    throw new GenerationError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
  let object: Awaited<ReturnType<AssetObjectStore['head']>>;
  try {
    object = await head(asset.raw_key, signal);
    signal?.throwIfAborted();
  } catch (error) {
    if (
      (error as { statusCode?: number } | null)?.statusCode === HTTP_STATUS.NOT_FOUND &&
      (await gcUnavailable(asset.raw_key))
    )
      throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    throw new GenerationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_STORAGE_UNAVAILABLE');
  }
  if (
    !object ||
    object.size !== size ||
    !object.etag ||
    object.etag.length > 256 ||
    /[\x00-\x1f\x7f]/.test(object.etag)
  )
    throw new GenerationError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
  return {
    assetId: id,
    key: asset.raw_key,
    sizeBytes: size,
    etag: object.etag,
    contentType: asset.content_type as ImageAssetRef['contentType'],
  };
}

export function createGenerationAdmission(
  store: GenerationStore,
  head: AssetObjectStore['head'],
  provider: () => ProviderService | undefined,
) {
  return async (
    actor: { readonly userId: string; readonly sessionId?: string },
    requestId: string,
    modelRef: string,
    intent: ImageRequestParameters,
    tool?: { signal: AbortSignal },
    source?: ImageBusinessHistory | 'workbench',
  ) => {
    const workbench = source === 'workbench';
    const history = workbench ? undefined : source;
    const replayOnly = validateRequest(requestId, modelRef, intent, workbench);
    tool?.signal.throwIfAborted();
    if (
      replayOnly &&
      (intent.operation === null || intent.imageAssetIds === null) &&
      references(intent).ids.some((id) => !isUuidV4(id))
    )
      inputError();
    const hashParameters = (parameters: ImageRequestParameters) =>
      history === undefined
        ? requestHash(modelRef, parameters)
        : sha256Utf8(
            JSON.stringify([
              modelRef,
              canonicalImageValue(parameters),
              canonicalImageValue(history),
            ]),
          );
    const httpHash = tool ? undefined : hashParameters(intent);
    // Tool retries use the winning job's defaults, including jobs admitted before this lookup.
    const existingRequest = {
      includeToolDefaults: Boolean(tool),
      matches(record: ImageRequestRecord) {
        const parameters = tool ? toolParameters(intent, record) : intent;
        return history === undefined
          ? matchesRequestHash(record.input_hash, modelRef, parameters, httpHash)
          : record.input_hash === hashParameters(parameters);
      },
    };
    const replay = async () => {
      const previous = await store.imageRequest(
        actor.userId,
        requestId,
        existingRequest.includeToolDefaults,
      );
      tool?.signal.throwIfAborted();
      if (!previous) return;
      if (!existingRequest.matches(previous))
        throw new GenerationError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
      return store.imageGet(actor.userId, previous.id);
    };
    const previous = await replay();
    if (previous) return previous;
    if (replayOnly) inputError();
    try {
      const providers = provider();
      if (!providers)
        throw new GenerationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
      const httpReferences = tool ? undefined : references(intent, workbench);
      tool?.signal.throwIfAborted();
      const snapshot = await providers.snapshotImage(actor, modelRef);
      tool?.signal.throwIfAborted();
      const { requiresAsync, paramSpec } = snapshot.route;
      const omitSingleN = workbench && paramSpec.allowExplicitN === false;
      if (omitSingleN && intent.n !== undefined && intent.n !== 1) inputError();
      const parameters = tool
        ? toolParameters(intent, {
            requiresAsync,
            supportsEdit: paramSpec.supportedOperations.includes('edit'),
            allowGenerateReferences: paramSpec.allowGenerateReferences,
          })
        : workbench && requiresAsync
          ? { ...intent, async: true }
          : intent;
      const { operation: requested, ids } = httpReferences ?? references(parameters);
      const { operation, route } = capability(
        snapshot,
        parameters,
        requested ?? (tool || history ? 'edit' : undefined),
        ids.length,
      );
      if (ids.some((id) => !isUuidV4(id))) inputError();
      const maskId = parameters.maskAssetId;
      const assetIds = maskId === undefined || ids.includes(maskId) ? ids : [...ids, maskId];
      const assets = await store.imageInputs(actor.userId, assetIds);
      const gcUnavailable = (key: string) => store.assetKeyUnavailable(actor.userId, key);
      const read = (id: string, mask: boolean) =>
        inputAsset(head, id, assets.get(id), gcUnavailable, mask, tool?.signal);
      const images = await Promise.all(ids.map((id) => read(id, false)));
      const mask = maskId === undefined ? undefined : await read(maskId, true);
      const {
        imageAssetId,
        imageAssetIds: _imageAssetIds,
        maskAssetId: _maskAssetId,
        geometry,
        ...rest
      } = parameters;
      void _imageAssetIds;
      void _maskAssetId;
      const input: ImageInput = {
        ...rest,
        model: snapshot.modelId,
        ...(operation === 'edit' || operation === 'outpaint'
          ? {
              operation,
              ...(imageAssetId !== undefined && images.length === 1
                ? { image: images[0]! }
                : { images }),
              ...(mask ? { mask } : {}),
              ...(operation === 'outpaint' ? { geometry } : {}),
            }
          : images.length
            ? { operation, images }
            : {}),
      };
      if (omitSingleN) delete input.n;
      const resolutionMap = route.paramSpec.resolutionSizeMap ?? null;
      const defaultSize = route.requestDefaults.defaultSize;
      if (
        resolutionMap !== null &&
        input.size === undefined &&
        input.aspect_ratio !== undefined &&
        typeof defaultSize === 'string' &&
        Object.hasOwn(resolutionMap, defaultSize)
      )
        input.size = defaultSize;
      if (
        route.driver === 'openai-images' &&
        resolutionMap !== null &&
        input.size !== undefined &&
        input.aspect_ratio === undefined &&
        Object.hasOwn(resolutionMap, input.size) &&
        Object.hasOwn(resolutionMap[input.size]!, '1:1')
      )
        input.aspect_ratio = '1:1';
      // Apply the multipart restriction to new admissions unless aspect_ratio maps to wire pixels.
      if (
        route.driver === 'openai-images' &&
        operation !== 'generate' &&
        input.aspect_ratio !== undefined &&
        resolveImageWireSize(route, input).sendAspectRatio
      )
        inputError();
      if (!validateImageInputByRoute(input, route)) inputError();
      if (!imageReferencesWithinBudget(input))
        throw new GenerationError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'IMAGE_REFERENCE_LIMIT');
      if (
        route.driver === 'volcengine-ark-images' &&
        input.size === undefined &&
        typeof defaultSize === 'string'
      )
        input.size = defaultSize;
      const async = snapshot.capabilityMetadata.image?.async;
      const command: GenerationRequest = {
        version: 1,
        type: 'image.request',
        messageId: createId(),
        jobId: createId(),
        ownerId: actor.userId,
        profile: snapshot.profile,
        route,
        input,
        ...(history === undefined ? {} : { history }),
        ...(workbench ? { source } : {}),
        expiresAt:
          epochMs() +
          (parameters.async === true
            ? Math.min(
                86_400_000,
                (route.paramSpec.async?.maxAgeSeconds ?? async?.maxAgeSeconds ?? 600) * 1000,
              )
            : 10 * 60_000),
      };
      if (Buffer.byteLength(JSON.stringify(command), 'utf8') > IMAGE_MAX_MESSAGE_BYTES)
        inputError();
      const admitted = {
        providerConfigId: snapshot.providerConfigId,
        providerRevision: snapshot.providerRevision,
        credentialVersion: snapshot.credentialVersion,
        catalogVersion: snapshot.catalogVersion,
        adaptationVersion: snapshot.adaptationVersion,
        vendor: snapshot.vendor,
        modelKey: snapshot.modelKey,
        ...(parameters.async === true && async ? { async } : {}),
        modelRef: modelReference(snapshot.modelKey),
        modelId: snapshot.modelId,
        profile: snapshot.profile,
        operation:
          input.operation === 'outpaint'
            ? 'image.outpaint'
            : input.operation === 'edit'
              ? 'image.edit'
              : 'image.generate',
      };
      tool?.signal.throwIfAborted();
      const hash = httpHash ?? hashParameters(parameters);
      const id = await store.imageCreate(
        actor.userId,
        requestId,
        hash,
        command,
        admitted,
        snapshot,
        existingRequest,
      );
      return store.imageGet(actor.userId, id);
    } catch (error) {
      // Another submit can commit between the first lookup and a failing fresh preflight.
      if (
        tool &&
        !tool.signal.aborted &&
        (error instanceof ProviderError ||
          (error instanceof GenerationError && error.code !== 'REQUEST_CONFLICT'))
      ) {
        const concurrent = await replay();
        if (concurrent) return concurrent;
      }
      throw error;
    }
  };
}
