import type { AdmissionTransaction } from '../transaction.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { sha256Utf8 } from '@mio/foundation/hash';
import { canonicalImageValue } from '../image/routes.ts';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import type { VideoMaterialReference } from '../../materials/video-references.ts';
import { MaterialError } from '../../materials/contracts.ts';
import type { MaterialService } from '../../materials/service.ts';
import {
  releaseReservedVideoMaterials,
  reserveVideoMaterials,
} from '../../materials/video-references.ts';
import { ProviderError } from '../../providers/contracts.ts';
import type { ProviderPrincipal, VideoAdmissionSnapshot } from '../../providers/contracts.ts';
import type { ProviderService } from '../../providers/service.ts';
import type { VideoGenerationStore } from './store.ts';
import { GenerationError } from '../errors.ts';
import { isVideoModelRef, videoRequestHash } from './contracts.ts';
import { defaultVideoGenerateAudio } from './driver-capabilities.ts';
import {
  videoBusinessCapabilities,
  videoBusinessParameters,
} from '../../providers/onelink/video-route.ts';
import {
  businessVideoReservations,
  decodeBusinessVideo,
  matchVideoMaterialSlots,
  requireVideoParameters,
} from './business.ts';
import type {
  DecodedBusinessVideo,
  VideoBusinessCreateRequest,
  VideoBusinessHistory,
  VideoBusinessPreflight,
} from './business.ts';
import type { createVideoInputResolver } from './inputs.ts';
import type {
  CertifiedVideoSlot,
  VideoCreateRequest,
  VideoCapabilitiesView,
  VideoMode,
  VideoSceneRequest,
  SubtitleRemovalRegion,
} from './contracts.ts';
import {
  planVideoSceneRoute,
  subtitleRemovalPrompt,
  upscalePrompt,
  videoSceneRequest,
} from './upscale.ts';
import { freezeVideoSnapshot, type VideoJobCommand } from './execution.ts';
import type { VideoJobCursor } from './store.ts';

type VideoReferenceTransaction = Parameters<typeof reserveVideoMaterials>[0];

type WorkbenchVideoAdmission = {
  source: 'workbench';
  certifiedSlots: readonly CertifiedVideoSlot[];
  persist?: AdmissionTransaction<{ jobId: string; created: boolean }>;
};

function parseCursor(value: string | undefined): VideoJobCursor | undefined {
  if (value === undefined) return;
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(value))
    throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_CURSOR_INVALID');
  try {
    const json = Buffer.from(value, 'base64url').toString('utf8');
    if (Buffer.from(json).toString('base64url') !== value) throw new Error();
    const decoded: unknown = JSON.parse(json);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error();
    const cursor = decoded as Record<string, unknown>;
    if (
      Object.keys(cursor).length !== 2 ||
      typeof cursor.createdAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.createdAt) ||
      !Number.isFinite(Date.parse(cursor.createdAt)) ||
      typeof cursor.id !== 'string' ||
      !isUuidV4(cursor.id)
    )
      throw new Error();
    const timestamp = cursor.createdAt.slice(0, 23);
    if (new Date(cursor.createdAt).toISOString().slice(0, 23) !== timestamp) throw new Error();
    return { createdAt: cursor.createdAt, id: cursor.id };
  } catch {
    throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_CURSOR_INVALID');
  }
}

function inputSnapshot(request: VideoCreateRequest): VideoJobCommand['inputSnapshot'] {
  const { parameters } = request;
  const inputs: VideoJobCommand['inputSnapshot'] = [];
  if (parameters.firstFrame)
    inputs.push({
      assetId: parameters.firstFrame.assetId,
      mediaType: 'image',
      role: 'first_frame',
    });
  if (parameters.lastFrame)
    inputs.push({ assetId: parameters.lastFrame.assetId, mediaType: 'image', role: 'last_frame' });
  for (const reference of parameters.references ?? []) {
    inputs.push({
      assetId: reference.assetId,
      ...(reference.mediaType ? { mediaType: reference.mediaType } : {}),
      ...(reference.role ? { role: reference.role } : {}),
    });
  }
  for (const subject of parameters.subjects ?? []) {
    for (const image of subject.images)
      inputs.push({ assetId: image.assetId, mediaType: 'image', role: `subject:${subject.name}` });
  }
  return inputs;
}

function videoMaterialSlots(references: readonly VideoMaterialReference[]) {
  return references.map(({ index, material }) => ({
    index,
    materialId: material.materialId,
    upstreamAssetId: material.upstreamAssetId,
    mediaType: material.assetType,
  }));
}

function requireCertifiedSlotCapacity(
  request: VideoCreateRequest,
  snapshot: VideoAdmissionSnapshot,
  slots: readonly CertifiedVideoSlot[],
): void {
  if (!slots.length) return;
  if (snapshot.endpoint)
    throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_MATERIAL_MODE_UNSUPPORTED');
  const { route, modelId } = snapshot;
  const { certifiedImages, certifiedVideos } = videoBusinessCapabilities(
    route,
    modelId,
    request.parameters.mode,
  );
  if (!certifiedImages && !certifiedVideos)
    throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_MATERIAL_MODE_UNSUPPORTED');
  // Certified slots are only admitted in full mode, which takes references alone.
  const total = slots.length + (request.parameters.references?.length ?? 0);
  const { maxInputs } = route.paramSpec.parameters!;
  if (total > maxInputs)
    throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_INPUT_INVALID', undefined, {
      publicMessage: `参考素材总数（${total} 个）超出当前模型上限（最多 ${maxInputs} 个）`,
    });
}

const unavailableMessages = new Map([
  ['MODEL_DISABLED', '当前视频模型已停用，请启用或更换模型'],
  ['MODEL_ROUTE_DISABLED', '当前视频模型的生成通道已停用，请更换模型'],
  ['ROUTE_NOT_CONFIGURED', '当前视频模型尚未配置生成通道，请更换模型'],
  ['ADAPTER_PENDING', '当前视频模型尚未完成适配，请更换模型'],
]);

function videoUnavailable(reason?: string | null): GenerationError {
  const publicMessage = reason ? unavailableMessages.get(reason) : undefined;
  return new GenerationError(
    HTTP_STATUS.SERVICE_UNAVAILABLE,
    'VIDEO_UNAVAILABLE',
    undefined,
    publicMessage ? { publicMessage } : undefined,
  );
}

function requireVideoModelEligibility(
  admission: Awaited<ReturnType<ProviderService['videoAdmission']>>,
): void {
  const reason = admission.unavailableReason;
  if (
    reason === 'MODEL_HIDDEN' ||
    reason === 'PROVIDER_NOT_CONFIGURED' ||
    reason === 'PROVIDER_DISABLED' ||
    reason === 'PROVIDER_AUTH_REJECTED'
  )
    throw new ProviderError(
      reason === 'PROVIDER_NOT_CONFIGURED' ? HTTP_STATUS.NOT_FOUND : HTTP_STATUS.CONFLICT,
      reason,
    );
}

function requireVideoMode(
  admission: Awaited<ReturnType<ProviderService['videoAdmission']>>,
  mode: VideoMode,
): void {
  if (!admission.available) throw videoUnavailable(admission.unavailableReason);
  if (!admission.supportedModes.includes(mode))
    throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_MODE_UNSUPPORTED', undefined, {
      publicMessage: '当前视频模型不支持所选生成模式，请切换模式或模型',
    });
}

/** Exposes video capability, durable job reads, and admission through the wired executor. */
export function createVideoGenerationService(
  store: VideoGenerationStore,
  provider: () =>
    | (Pick<ProviderService, 'videoAdmission' | 'videoCapabilities'> &
        Partial<Pick<ProviderService, 'snapshotSceneVideo'>>)
    | undefined,
  executor?: { readonly signal: AbortSignal; wake(): void },
  inspectInputs?: ReturnType<typeof createVideoInputResolver>['inspect'],
  materials?: Pick<MaterialService, 'resolveVideoMaterials'>,
) {
  let closing: Promise<void> | undefined;
  const stop = new AbortController();
  const executorStop = new AbortController();
  // Normalize the executor's stop reason without interrupting durable reads or replay.
  const stopExecutorAdmission = () => executorStop.abort(videoUnavailable());
  if (!executor || executor.signal.aborted) stopExecutorAdmission();
  else
    executor.signal.addEventListener('abort', stopExecutorAdmission, {
      once: true,
      signal: stop.signal,
    });
  const writable = AbortSignal.any([stop.signal, executorStop.signal]);
  const active = new Set<Promise<unknown>>();
  const admit = <T>(run: () => Promise<T>): Promise<T> => {
    stop.signal.throwIfAborted();
    const action = run();
    active.add(action);
    void action.then(
      () => active.delete(action),
      () => active.delete(action),
    );
    return action;
  };

  const currentProvider = () => {
    const current = provider();
    if (!current) throw videoUnavailable();
    return current;
  };

  const capabilities = (
    actor: Pick<ProviderPrincipal, 'userId'>,
    modelRef: string,
  ): Promise<VideoCapabilitiesView> =>
    admit(async () => {
      if (!isVideoModelRef(modelRef))
        throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_INPUT_INVALID');
      const view = await currentProvider().videoCapabilities(actor, modelRef);
      return {
        ...view,
        modes: view.modes.map((mode) => ({
          ...mode,
          parameters: {
            ...mode.parameters,
            certifiedImages: mode.parameters?.certifiedImages === true && Boolean(materials),
            certifiedVideos: mode.parameters?.certifiedVideos === true && Boolean(materials),
          },
        })),
      };
    });

  const currentSnapshot = async (
    actor: Pick<ProviderPrincipal, 'userId'>,
    modelRef: string,
    expectedCapabilitiesVersion: string,
    mode: VideoMode,
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    const admission = await currentProvider().videoAdmission(actor, modelRef);
    signal.throwIfAborted();
    requireVideoModelEligibility(admission);
    if (admission.capabilitiesVersion !== expectedCapabilitiesVersion)
      throw new GenerationError(HTTP_STATUS.CONFLICT, 'VIDEO_CAPABILITIES_STALE');
    requireVideoMode(admission, mode);
    return admission.snapshot();
  };

  const sceneCandidates = (actor: Pick<ProviderPrincipal, 'userId'>, sceneKey: string) => {
    const service = currentProvider();
    if (!service.snapshotSceneVideo) throw videoUnavailable();
    return service.snapshotSceneVideo(actor, sceneKey);
  };

  const create = async (
    actor: Pick<ProviderPrincipal, 'userId'>,
    input: VideoCreateRequest | VideoSceneRequest,
    turnSignal: AbortSignal | undefined,
    {
      toolSnapshot,
      sceneHistory,
      subtitleModel,
      business,
      workbench,
    }: {
      sceneHistory?: VideoBusinessHistory;
      subtitleModel?: Pick<
        VideoBusinessCreateRequest,
        'modelRef' | 'expectedCapabilitiesVersion' | 'providerPrompt'
      >;
      toolSnapshot?: () => VideoAdmissionSnapshot;
      business?: { input: DecodedBusinessVideo; preflight: VideoBusinessPreflight };
      workbench?: WorkbenchVideoAdmission;
    },
  ) => {
    const readSignal = turnSignal ? AbortSignal.any([turnSignal, stop.signal]) : stop.signal;
    readSignal.throwIfAborted();
    const certifiedSlots = workbench?.certifiedSlots;
    const hash = sceneHistory
      ? sha256Utf8(
          JSON.stringify(
            canonicalImageValue(
              subtitleModel ? [input, sceneHistory, subtitleModel] : [input, sceneHistory],
            ),
          ),
        )
      : (business?.input.inputHash ?? videoRequestHash(input, certifiedSlots));
    const replay = async () => {
      const previous = await store.byRequest(actor.userId, input.requestId);
      readSignal.throwIfAborted();
      if (!previous) return;
      if (previous.inputHash !== hash)
        throw new GenerationError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
      const job = await store.get(actor.userId, previous.jobId);
      readSignal.throwIfAborted();
      return { created: false, job };
    };
    const previous = await replay();
    if (previous) return previous;

    const signal = turnSignal ? AbortSignal.any([turnSignal, writable]) : writable;
    signal.throwIfAborted();
    let snapshot: VideoAdmissionSnapshot;
    let request: VideoCreateRequest;
    let candidates: readonly VideoAdmissionSnapshot[] | undefined;
    try {
      if (!('modelRef' in input)) {
        candidates = subtitleModel
          ? [
              await currentSnapshot(
                actor,
                subtitleModel.modelRef,
                subtitleModel.expectedCapabilitiesVersion,
                'video_edit',
                signal,
              ),
            ]
          : await sceneCandidates(actor, input.sceneKey);
        snapshot = candidates[0]!;
        request = videoSceneRequest(input, snapshot);
      } else {
        request = input;
        snapshot =
          toolSnapshot?.() ??
          (await currentSnapshot(
            actor,
            request.modelRef,
            request.expectedCapabilitiesVersion,
            request.parameters.mode,
            signal,
          ));
      }
    } catch (error) {
      readSignal.throwIfAborted();
      // A concurrent admission may commit before the fresh provider preflight fails.
      if (error instanceof ProviderError || error instanceof GenerationError) {
        const concurrent = await replay();
        if (concurrent) return concurrent;
      }
      signal.throwIfAborted();
      if (
        certifiedSlots?.length &&
        error instanceof GenerationError &&
        error.code === 'VIDEO_MODE_UNSUPPORTED'
      )
        throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_MATERIAL_MODE_UNSUPPORTED');
      throw error;
    }
    let attached: VideoMaterialReference[] | undefined;
    if (certifiedSlots?.length) {
      requireCertifiedSlotCapacity(request, snapshot, certifiedSlots);
      if (!materials)
        throw new GenerationError(
          HTTP_STATUS.SERVICE_UNAVAILABLE,
          'MATERIAL_VERIFICATION_UNAVAILABLE',
        );
      const materialIds = [...new Set(certifiedSlots.map(({ materialId }) => materialId))];
      let observed;
      try {
        observed = await materials.resolveVideoMaterials(
          actor,
          materialIds,
          snapshot,
          AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        );
      } catch (error) {
        if (error instanceof MaterialError || error instanceof GenerationError) {
          readSignal.throwIfAborted();
          const concurrent = await replay();
          if (concurrent) return concurrent;
        }
        if (error instanceof MaterialError && error.code === 'MATERIAL_UNAVAILABLE')
          throw new GenerationError(
            HTTP_STATUS.SERVICE_UNAVAILABLE,
            'MATERIAL_VERIFICATION_UNAVAILABLE',
          );
        throw error;
      }
      signal.throwIfAborted();
      const byId = new Map(observed.map((material) => [material.materialId, material]));
      attached = matchVideoMaterialSlots(certifiedSlots, byId);
    }

    const references = business
      ? businessVideoReservations([business.input], business.preflight)
      : (attached ?? []);
    if (
      business &&
      references.some(({ material }) => material.providerConfigId !== snapshot.providerConfigId)
    )
      throw new GenerationError(
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        'MATERIAL_VERIFICATION_UNAVAILABLE',
      );
    const frozenMaterials = videoMaterialSlots(references);
    const submission = business
      ? videoBusinessParameters(snapshot.route, request.parameters, business.input.providerPrompt)
      : request.parameters;
    const effective = { ...request.parameters };
    if (!candidates) {
      requireVideoParameters(submission, snapshot.route, snapshot.modelId, frozenMaterials);
      if (effective.watermark === undefined && snapshot.route.paramSpec.parameters?.watermark)
        effective.watermark = snapshot.defaultVideoWatermark;
      const audioDefault = defaultVideoGenerateAudio(
        snapshot.route.driver,
        snapshot.modelId,
        snapshot.providerKind ?? 'onelink',
      );
      if (effective.generateAudio === undefined && audioDefault !== undefined)
        effective.generateAudio = audioDefault;
    }
    const command: VideoJobCommand = {
      request: { ...request, modelRef: snapshot.modelRef, parameters: effective },
      inputSnapshot: inputSnapshot(request),
      ...(workbench === undefined ? {} : { source: workbench.source }),
    };
    if (candidates) {
      const region = 'region' in input.parameters ? input.parameters.region : undefined;
      command.providerPrompt =
        request.sceneKey === 'video.subtitle_remove'
          ? subtitleModel
            ? subtitleModel.providerPrompt
            : subtitleRemovalPrompt(region)
          : upscalePrompt(effective.resolution!);
      if (sceneHistory) command.history = sceneHistory;
      command.upscale = {
        ...(region === undefined ? {} : { region }),
        probeId: createId(),
        outputProbeId: createId(),
        postprocessId: createId(),
        ...(subtitleModel ? { explicitModel: true } : {}),
        fallbacks:
          request.sceneKey === 'video.subtitle_remove'
            ? []
            : candidates.slice(1).map((candidate) => candidate.capabilitiesVersion),
      };
    }
    if (business) {
      command.providerPrompt = submission.prompt;
      command.history = business.input.history;
    }
    if (frozenMaterials.length) command.certifiedImages = frozenMaterials;
    const { admitted, executionSnapshot, routeSnapshot } = freezeVideoSnapshot(snapshot);
    let stored;
    try {
      if (command.inputSnapshot.length) {
        if (!inspectInputs) throw videoUnavailable();
        try {
          const probed = business?.input.probedInput;
          command.inputObjects = await inspectInputs(
            actor.userId,
            command.inputSnapshot,
            AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            snapshot.providerKind === 'custom'
              ? null
              : snapshot.route.paramSpec.parameters!.allowedInputMedia!,
            probed === undefined
              ? undefined
              : { [probed.assetId]: { key: probed.key, etag: probed.etag } },
          );
        } catch (error) {
          readSignal.throwIfAborted();
          if (error instanceof GenerationError && (!signal.aborted || error === signal.reason))
            throw error;
          throw videoUnavailable();
        }
      }
      signal.throwIfAborted();
      stored = await store.create(
        actor.userId,
        request,
        hash,
        command,
        admitted,
        executionSnapshot,
        routeSnapshot,
        signal,
        attached,
        workbench?.persist,
      );
    } catch (error) {
      // The losing write was stopped, but another admission may have committed its request.
      if (!executorStop.signal.aborted || error !== executorStop.signal.reason) throw error;
      readSignal.throwIfAborted();
      const concurrent = await replay();
      if (!concurrent) throw error;
      return concurrent;
    }
    if (stored.created && !writable.aborted) executor?.wake();
    return { created: stored.created, job: await store.get(actor.userId, stored.jobId) };
  };

  return {
    capabilities,
    admissionForBusiness(
      actor: Pick<ProviderPrincipal, 'userId'>,
      modelRef: string,
      expectedCapabilitiesVersion: string,
      mode: VideoMode,
    ) {
      return admit(async () => {
        const snapshot = await currentSnapshot(
          actor,
          modelRef,
          expectedCapabilitiesVersion,
          mode,
          writable,
        );
        return {
          ...videoBusinessCapabilities(snapshot.route, snapshot.modelId, mode),
          modelName: snapshot.modelName ?? null,
        };
      });
    },
    createSceneForBusiness(
      actor: Pick<ProviderPrincipal, 'userId'>,
      request: VideoSceneRequest,
      history: VideoBusinessHistory,
      turnSignal?: AbortSignal,
    ) {
      return admit(() => create(actor, request, turnSignal, { sceneHistory: history }));
    },
    planSubtitleRemoveForBusiness(
      actor: Pick<ProviderPrincipal, 'userId'>,
      requestId: string,
      sourceAssetId: string,
      input: {
        modelRef: string;
        expectedCapabilitiesVersion: string;
        region?: SubtitleRemovalRegion;
      },
      history: VideoBusinessHistory,
    ): Promise<VideoBusinessCreateRequest> {
      return admit(async () => {
        const snapshot = await currentSnapshot(
          actor,
          input.modelRef,
          input.expectedCapabilitiesVersion,
          'video_edit',
          writable,
        );
        const sceneKey = 'video.subtitle_remove';
        const route = planVideoSceneRoute(snapshot.route, sceneKey);
        if (snapshot.providerKind === 'custom' || route?.resolution?.toLowerCase() !== '1080p')
          throw new GenerationError(HTTP_STATUS.CONFLICT, 'VIDEO_MODE_UNSUPPORTED');
        return {
          ...videoSceneRequest({ requestId, sceneKey, parameters: { sourceAssetId } }, snapshot),
          history,
          providerPrompt: subtitleRemovalPrompt(input.region),
        };
      });
    },
    planUpscaleForBusiness(
      actor: Pick<ProviderPrincipal, 'userId'>,
      requestId: string,
      sourceAssetId: string,
      resolution: '1080p' | '4k',
      history: VideoBusinessHistory,
    ): Promise<VideoBusinessCreateRequest> {
      return admit(async () => {
        writable.throwIfAborted();
        const sceneKey =
          resolution === '4k' ? 'video.smart_upscale_4k' : 'video.smart_upscale_1080p';
        const candidates = await sceneCandidates(actor, sceneKey);
        return {
          ...videoSceneRequest(
            { requestId, sceneKey, parameters: { sourceAssetId } },
            candidates[0]!,
          ),
          history,
          providerPrompt: upscalePrompt(resolution),
        };
      });
    },
    preflightForBusiness(
      actor: Pick<ProviderPrincipal, 'userId'>,
      requests: readonly VideoBusinessCreateRequest[],
      turnSignal?: AbortSignal,
    ): Promise<VideoBusinessPreflight> {
      return admit(async () => {
        if (requests.length === 1 && requests[0]!.sceneKey) {
          const { modelRef, expectedCapabilitiesVersion } = requests[0]!;
          return { modelRef, expectedCapabilitiesVersion, materials: [] };
        }
        const inputs = requests.map(decodeBusinessVideo);
        const first = inputs[0]?.request;
        if (!first) throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_INPUT_INVALID');
        const signal = AbortSignal.any([
          writable,
          AbortSignal.timeout(30_000),
          ...(turnSignal ? [turnSignal] : []),
        ]);
        const snapshot = await currentSnapshot(
          actor,
          first.modelRef,
          first.expectedCapabilitiesVersion,
          first.parameters.mode,
          signal,
        );
        if (
          inputs.some(
            ({ request }) =>
              request.modelRef !== first.modelRef ||
              request.expectedCapabilitiesVersion !== snapshot.capabilitiesVersion,
          )
        )
          throw new GenerationError(HTTP_STATUS.CONFLICT, 'VIDEO_CAPABILITIES_STALE');
        for (const { request, certified } of inputs)
          requireCertifiedSlotCapacity(request, snapshot, certified);
        const ids = [
          ...new Set(
            inputs.flatMap(({ certified }) => certified.map(({ materialId }) => materialId)),
          ),
        ];
        if (ids.length && !materials)
          throw new GenerationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'MATERIAL_UNAVAILABLE');
        const observed = ids.length
          ? await materials!.resolveVideoMaterials(actor, ids, snapshot, signal)
          : [];
        const byId = new Map(observed.map((material) => [material.materialId, material]));
        for (const { request, providerPrompt, certified } of inputs) {
          requireVideoParameters(
            videoBusinessParameters(snapshot.route, request.parameters, providerPrompt),
            snapshot.route,
            snapshot.modelId,
            videoMaterialSlots(matchVideoMaterialSlots(certified, byId)),
          );
        }
        return {
          modelRef: first.modelRef,
          expectedCapabilitiesVersion: first.expectedCapabilitiesVersion,
          materials: observed,
        };
      });
    },
    reserveForBusiness(
      client: VideoReferenceTransaction,
      actor: Pick<ProviderPrincipal, 'userId'>,
      requests: readonly VideoBusinessCreateRequest[],
      preflight: VideoBusinessPreflight,
    ) {
      writable.throwIfAborted();
      return reserveVideoMaterials(
        client,
        actor.userId,
        businessVideoReservations(
          requests.map((request) => ({
            request,
            certified: (request.parameters.references ?? []).flatMap((reference, index) =>
              'materialId' in reference ? [{ index, materialId: reference.materialId }] : [],
            ),
          })),
          preflight,
        ),
      );
    },
    releaseForBusiness(
      client: VideoReferenceTransaction,
      actor: Pick<ProviderPrincipal, 'userId'>,
      requestIds: readonly string[],
    ) {
      return releaseReservedVideoMaterials(client, actor.userId, requestIds);
    },
    createForBusiness(
      actor: Pick<ProviderPrincipal, 'userId'>,
      request: VideoBusinessCreateRequest,
      preflight: VideoBusinessPreflight,
      turnSignal?: AbortSignal,
    ) {
      return admit(() => {
        if (request.sceneKey) {
          const reference = request.parameters.references![0]!;
          if ('materialId' in reference)
            throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_INPUT_INVALID');
          const common = {
            requestId: request.requestId,
            parameters: { sourceAssetId: reference.assetId },
          };
          const {
            sceneKey,
            history: sceneHistory,
            modelRef,
            expectedCapabilitiesVersion,
            providerPrompt,
          } = request;
          if (sceneKey === 'video.subtitle_remove')
            return create(actor, { ...common, sceneKey }, turnSignal, {
              sceneHistory,
              subtitleModel: { modelRef, expectedCapabilitiesVersion, providerPrompt },
            });
          return create(actor, { ...common, sceneKey }, turnSignal, { sceneHistory });
        }
        const input = decodeBusinessVideo(request);
        return create(actor, input.request, turnSignal, { business: { input, preflight } });
      });
    },
    findByRequest(actor: Pick<ProviderPrincipal, 'userId'>, requestId: string) {
      return admit(async () => {
        if (!isUuidV4(requestId)) return null;
        const previous = await store.byRequest(actor.userId, requestId);
        return previous ? store.get(actor.userId, previous.jobId) : null;
      });
    },
    create(
      actor: Pick<ProviderPrincipal, 'userId'>,
      request: VideoCreateRequest | VideoSceneRequest,
      turnSignal?: AbortSignal,
      workbench?: WorkbenchVideoAdmission,
    ) {
      return admit(() =>
        create(actor, request, turnSignal, workbench === undefined ? {} : { workbench }),
      );
    },
    createFromTool(
      actor: Pick<ProviderPrincipal, 'userId'>,
      intent: Omit<VideoCreateRequest, 'expectedCapabilitiesVersion'>,
      turnSignal?: AbortSignal,
    ) {
      return admit(async () => {
        turnSignal?.throwIfAborted();
        const admission = await currentProvider().videoAdmission(actor, intent.modelRef);
        turnSignal?.throwIfAborted();
        // The tool checks availability and mode before looking up its durable request.
        requireVideoModelEligibility(admission);
        requireVideoMode(admission, intent.parameters.mode);
        // Property order is part of the stored video request hash.
        const request: VideoCreateRequest = {
          requestId: intent.requestId,
          modelRef: intent.modelRef,
          expectedCapabilitiesVersion: admission.capabilitiesVersion,
          parameters: intent.parameters,
        };
        return create(actor, request, turnSignal, { toolSnapshot: admission.snapshot });
      });
    },
    get(actor: Pick<ProviderPrincipal, 'userId'>, jobId: string) {
      return admit(async () => {
        if (!isUuidV4(jobId)) throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
        return store.get(actor.userId, jobId);
      });
    },
    recover(actor: Pick<ProviderPrincipal, 'userId'>, jobId: string) {
      return admit(async () => {
        if (!isUuidV4(jobId)) throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
        writable.throwIfAborted();
        await store.recover(actor.userId, jobId, writable);
        if (!writable.aborted) executor?.wake();
        return store.get(actor.userId, jobId);
      });
    },
    list(actor: Pick<ProviderPrincipal, 'userId'>, limit: number, cursor?: string) {
      return admit(async () => {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
          throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_INPUT_INVALID');
        return store.list(actor.userId, limit, parseCursor(cursor));
      });
    },
    close() {
      if (!closing) {
        stop.abort(videoUnavailable());
        closing = (async () => {
          await Promise.allSettled([...active]);
        })();
      }
      return closing;
    },
  };
}
