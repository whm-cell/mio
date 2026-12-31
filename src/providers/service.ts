import { createProviderAudioService } from './audio.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { utcISOString } from '@mio/foundation/time';
import { createHash } from 'node:crypto';
import type { VideoCapabilitiesView } from '../generations/video/contracts.ts';
import { ProviderError, supportsChatReasoning } from './contracts.ts';
import type {
  Category,
  Discovery,
  ProviderPrincipal,
  ProviderOperation,
  ChatReasoningEffort,
  ChatSelection,
  ChatRuntimeSnapshot,
  ImageAdmissionSnapshot,
  SceneImageAdmissionSnapshot,
  SceneUnavailableReason,
  RouteRevisionActor,
  VerificationSnapshot,
  AccountCredentialSnapshot,
  VideoAdmissionSnapshot,
} from './contracts.ts';
import type { ProviderConfig } from './config.ts';
import type { ProviderMutationKind, ProviderStore, SettingsPatch, ModelPatch } from './store.ts';
import {
  decryptCredential,
  decryptCredentialSnapshot,
  decryptMaterialAuth,
  encryptMaterialAuth,
  serializeCredentialSnapshot,
} from './credentials.ts';
import {
  catalogView,
  imageModelListItem,
  platformModelError,
  platformRouteError,
  providerReadinessError,
  resolveEffectiveChat,
  resolveEffectiveImage,
  resolveEffectiveVideo,
  resolveModelDefault,
  runnableImageModelCandidates,
  scenePreflightError,
  modelDisplayName,
  modelReference,
  modelReferenceKey,
  legacyReference,
} from './catalog.ts';
import { resolveChatRoute, validateRouteImportPayload } from './onelink/router.ts';
import type {
  ResolvedChatRoute,
  ResolvedImageRoute,
  ResolvedVideoRoute,
  ValidatedModelRoute,
} from './onelink/router.ts';
import { videoCapabilityModes } from './onelink/video-route.ts';
import { findDynamicSceneDefinition, readySceneBindingModels } from './scene-routing.ts';
import type {
  DynamicSceneDefinition,
  PlatformSceneRouteResolution,
  SceneBindingRecord,
  SceneRouteResolution,
} from './scene-routing.ts';
import type { ProviderSceneAccountRow } from './state.ts';
import { discoverModels, DiscoveryError } from '../integrations/onelink/models.ts';
import type { ModelTransport, DiscoveredModel } from '../integrations/onelink/models.ts';

function capabilityVersion(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

export function sceneRouteError(code: Extract<SceneRouteResolution, { ok: false }>['code']) {
  return new ProviderError(
    code === 'PROVIDER_NOT_CONFIGURED' || code === 'SCENE_NOT_FOUND'
      ? HTTP_STATUS.NOT_FOUND
      : HTTP_STATUS.CONFLICT,
    code,
  );
}

export interface SceneRouteProvider {
  resolveSceneRouteCandidates(
    actor: Pick<ProviderPrincipal, 'userId'>,
    sceneKey: string,
  ): Promise<SceneRouteResolution>;
}

export async function assertSceneRouteAvailable(
  providers: Partial<SceneRouteProvider> | undefined,
  ownerId: string,
  sceneKey: string,
) {
  const state = await providers?.resolveSceneRouteCandidates?.({ userId: ownerId }, sceneKey);
  if (!state?.ok) throw sceneRouteError(state?.code ?? 'PROVIDER_NOT_CONFIGURED');
}

function openChatAccount(ownerId: string, row: ProviderSceneAccountRow, config: ProviderConfig) {
  return {
    providerConfigId: row.id,
    credentialVersion: row.credential_version,
    providerRevision: row.revision,
    catalogVersion: row.catalog_version,
    apiKey: decryptCredential(
      row,
      { ownerId, providerId: row.id, credentialVersion: row.credential_version },
      config,
    ),
  };
}

function chatSnapshot(
  account: ReturnType<typeof openChatAccount>,
  modelId: string,
  modelKey: string,
  adaptation: ResolvedChatRoute,
): ChatRuntimeSnapshot {
  const { cacheRetention, reasoning, streamIdleTimeoutMs, allowedInputImageTypes } =
    adaptation.capabilityMetadata;
  const frozenReasoning =
    reasoning?.supported && reasoning.efforts
      ? Object.freeze({ ...reasoning, efforts: Object.freeze([...reasoning.efforts]) })
      : reasoning && Object.freeze({ ...reasoning });
  return Object.freeze({
    ...account,
    modelId,
    modelKey,
    modelRef: modelReference(modelKey),
    protocol: adaptation.profile,
    adaptationVersion: adaptation.declarationVersion,
    vendor: adaptation.vendor,
    operation: 'chat',
    profile: adaptation.profile,
    submitPath: adaptation.submitPath,
    maxOutputTokens: adaptation.maxOutputTokens,
    capabilityVersion: `onelink-text:${adaptation.declarationVersion}`,
    inputModalities: Object.freeze([...adaptation.inputModalities]),
    ...(allowedInputImageTypes && {
      allowedInputImageTypes: Object.freeze([...allowedInputImageTypes]),
    }),
    imageBudget: Object.freeze({ ...adaptation.imageBudget }),
    ...(adaptation.contextWindow ? { contextWindow: adaptation.contextWindow } : {}),
    ...(cacheRetention !== undefined ? { cacheRetention } : {}),
    ...(frozenReasoning !== undefined ? { reasoning: frozenReasoning } : {}),
    ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
  });
}

function imageAccountSnapshot(row: ProviderSceneAccountRow) {
  return {
    ...serializeCredentialSnapshot(row),
    defaultImageWatermark: row.default_image_watermark,
    providerRevision: row.revision,
    catalogVersion: row.catalog_version,
  };
}

function imageModelSnapshot(modelId: string, modelKey: string, adaptation: ResolvedImageRoute) {
  return {
    modelId,
    modelKey,
    vendor: adaptation.vendor,
    profile: adaptation.profile,
    route: adaptation.route,
    capabilityMetadata: adaptation.capabilityMetadata,
    adaptationVersion: adaptation.declarationVersion,
  };
}

function videoAccountSnapshot(row: ProviderSceneAccountRow) {
  const account = serializeCredentialSnapshot(row);
  return {
    ...account,
    credential: Object.freeze(account.credential),
    defaultVideoWatermark: row.default_video_watermark,
    providerRevision: row.revision,
    catalogVersion: row.catalog_version,
  };
}

function videoModelSnapshot(modelId: string, modelKey: string, adaptation: ResolvedVideoRoute) {
  return {
    modelRef: modelReference(modelKey),
    modelId,
    modelKey,
    vendor: adaptation.vendor,
    profile: adaptation.profile,
    route: adaptation.route,
    adaptationVersion: adaptation.declarationVersion,
  };
}

type SceneState =
  | {
      resolution: Extract<PlatformSceneRouteResolution, { ok: true }>;
      snapshot: () => SceneImageAdmissionSnapshot;
      snapshotChat: () => readonly ChatRuntimeSnapshot[];
      snapshotVideo: () => readonly VideoAdmissionSnapshot[];
    }
  | { resolution: { readonly ok: false; readonly code: 'SCENE_NOT_FOUND' } }
  | {
      resolution: { readonly ok: false; readonly code: SceneUnavailableReason };
      scene: DynamicSceneDefinition;
      binding: SceneBindingRecord | undefined;
    };

/** Discovery is explicit; reads and model admission never issue a supplier request. */
export function createProviderService(
  store: ProviderStore,
  config: ProviderConfig,
  transport?: ModelTransport,
  videoRuntime = false,
) {
  const cancellation = new AbortController();
  const active = new Set<Promise<Discovery>>();
  let closing: Promise<void> | undefined;
  const assertOpen = () => {
    if (cancellation.signal.aborted)
      throw new ProviderError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'PROVIDER_UNAVAILABLE');
  };
  const whitelist = Boolean(config.catalogWhitelist);
  const videoState = async (actor: Pick<ProviderPrincipal, 'userId'>, modelRef: string) => {
    assertOpen();
    const row = await store.modelState(actor.userId, modelRef);
    assertOpen();
    const model = row?.catalog_models[0];
    const modelError = row ? platformModelError(row, modelRef) : 'PROVIDER_NOT_CONFIGURED';
    if (!row || !model?.user_visible)
      return {
        row,
        model: undefined,
        route: undefined,
        reason: modelError,
        capabilitiesVersion: capabilityVersion(['video-capabilities-v2', modelRef, modelError]),
      };
    const route = resolveEffectiveVideo(row.routes, model.raw_model_id);
    const preference = row.preferences.find((item) => item.usage === 'video');
    const reason =
      modelError ??
      (route ? platformRouteError(route, preference, videoRuntime) : 'ROUTE_NOT_CONFIGURED');
    const version = capabilityVersion([
      'video-capabilities-v2',
      row.id,
      row.credential_version,
      reason,
      model.model_key,
      route ? [route.profile, route.enabled, route.declarationVersion, route.route] : null,
      preference?.enabled ?? true,
      row.default_video_watermark,
    ]);
    return { row, model, route, reason, capabilitiesVersion: version };
  };
  const videoSnapshot = ({
    row,
    model,
    route,
    reason,
    capabilitiesVersion,
  }: Awaited<ReturnType<typeof videoState>>): VideoAdmissionSnapshot => {
    if (reason)
      throw new ProviderError(
        reason === 'PROVIDER_NOT_CONFIGURED' ? HTTP_STATUS.NOT_FOUND : HTTP_STATUS.CONFLICT,
        reason,
      );
    return Object.freeze({
      ...videoAccountSnapshot(row!),
      ...videoModelSnapshot(model!.raw_model_id, model!.model_key, route!),
      modelName: modelDisplayName(model!.raw_model_id, row!.models[0], model),
      capabilitiesVersion,
    });
  };
  const chatState = async (actor: ProviderPrincipal, modelRef?: string) => {
    assertOpen();
    const catalog =
      modelRef === undefined ? await store.catalogState(actor.userId, false) : undefined;
    const row = catalog ?? (await store.modelState(actor.userId, modelRef!));
    assertOpen();
    if (!row || row.id === null)
      throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_NOT_CONFIGURED');
    const admissionError = catalog
      ? providerReadinessError(row)
      : platformModelError(row, modelRef!);
    if (admissionError) throw new ProviderError(HTTP_STATUS.CONFLICT, admissionError);
    const selectedDefault = catalog && resolveModelDefault(catalog, 'chat', videoRuntime);
    if (selectedDefault?.view.source === null)
      throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_DEFAULT_NOT_SET');
    if (selectedDefault && !selectedDefault.view.effective)
      throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_DEFAULT_INVALID');
    const model = selectedDefault ? selectedDefault.model : row.catalog_models[0];
    const id = model!.raw_model_id;
    const adaptation = selectedDefault
      ? selectedDefault.route
      : resolveEffectiveChat(row.routes, id);
    const routeError = selectedDefault
      ? null
      : platformRouteError(
          adaptation,
          row.preferences.find((pref) => pref.raw_model_id === id && pref.usage === 'chat'),
          videoRuntime,
        );
    if (routeError || adaptation?.operation !== 'chat')
      throw new ProviderError(HTTP_STATUS.CONFLICT, routeError ?? 'MODEL_DEFAULT_INVALID');
    const selection: ChatSelection = Object.freeze({
      providerConfigId: row.id,
      modelRef: modelReference(model!.model_key),
      modelKey: model!.model_key,
      modelId: id,
      protocol: adaptation.profile,
    });
    return { row, selection, adaptation };
  };
  const boundChatState = async (actor: ProviderPrincipal, selected: ChatSelection) => {
    const state = await chatState(actor, selected.modelRef);
    const { selection } = state;
    if (
      selection.providerConfigId !== selected.providerConfigId ||
      selection.modelId !== selected.modelId ||
      (selected.modelKey !== undefined &&
        selected.modelKey !== selection.modelKey &&
        selected.modelKey !== state.row.models[0]?.model_key)
    )
      throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_NOT_FOUND');
    return state;
  };
  const selectChatRoute = async (
    actor: ProviderPrincipal,
    modelRef?: string,
    reasoningEffort?: ChatReasoningEffort,
  ) => {
    const { selection, adaptation } = await chatState(actor, modelRef);
    if (
      reasoningEffort !== undefined &&
      !supportsChatReasoning(adaptation.capabilityMetadata.reasoning, reasoningEffort)
    )
      throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_REASONING_UNSUPPORTED');
    return { selection, inputModalities: adaptation.inputModalities };
  };
  const discover = async (actor: ProviderPrincipal): Promise<Discovery> => {
    const row = await store.beginRefresh(actor.userId);
    const result: Discovery = {
      credentialVersion: row.credential_version,
      refreshSeq: row.latest_refresh_seq,
      checkedAt: utcISOString(),
      scope: 'models-only',
      status: 'failed',
      ids: [],
      error: null,
    };
    let models: DiscoveredModel[] = [];
    let credentialFailure: ProviderError | undefined;
    try {
      assertOpen();
      const apiKey = decryptCredential(
        row,
        { ownerId: actor.userId, providerId: row.id, credentialVersion: row.credential_version },
        config,
      );
      models = await discoverModels(apiKey, transport, 10_000, cancellation.signal);
      result.ids = models.map((model) => model.id);
      result.status = 'connected';
    } catch (error) {
      result.error =
        error instanceof DiscoveryError || error instanceof ProviderError
          ? error.code
          : 'UPSTREAM_UNAVAILABLE';
      if (error instanceof ProviderError) credentialFailure = error;
    }
    result.checkedAt = utcISOString();
    await store.finishRefresh(actor.userId, row, result, models);
    if (credentialFailure) throw credentialFailure;
    return result;
  };
  const imageState = async (actor: Pick<ProviderPrincipal, 'userId'>, modelRef: string) => {
    assertOpen();
    const row = await store.modelState(actor.userId, modelRef);
    assertOpen();
    if (!row) throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_NOT_CONFIGURED');
    const error = platformModelError(row, modelRef);
    if (error) throw new ProviderError(HTTP_STATUS.CONFLICT, error);
    const model = row.catalog_models[0]!;
    const adaptation = resolveEffectiveImage(row.routes, model.raw_model_id);
    const preference = row.preferences.find((pref) => pref.usage === 'image');
    const routeError = platformRouteError(adaptation, preference, videoRuntime);
    if (routeError) throw new ProviderError(HTTP_STATUS.CONFLICT, routeError);
    return { row, model, adaptation: adaptation! };
  };
  const readScene = async (
    actor: Pick<ProviderPrincipal, 'userId'>,
    sceneKey: string,
    requiredOperation?: ProviderOperation,
  ): Promise<SceneState> => {
    assertOpen();
    const scene = findDynamicSceneDefinition(sceneKey);
    if (
      !scene ||
      (requiredOperation !== undefined && scene.requiredOperation !== requiredOperation)
    )
      return { resolution: { ok: false, code: 'SCENE_NOT_FOUND' } };
    const state = await store.readSceneBindingState(
      actor.userId,
      sceneKey,
      scene.requiredOperation,
    );
    assertOpen();
    const provider = state.id === null ? null : state;
    const binding = state.scene_bindings[0];
    const preflightError = scenePreflightError(provider, binding);
    if (preflightError) return { resolution: { ok: false, code: preflightError }, scene, binding };
    const ready = readySceneBindingModels(binding!, scene, videoRuntime);
    if (typeof ready === 'string')
      return { resolution: { ok: false, code: ready }, scene, binding };
    const revision = binding!.revision;
    const candidates = ready.map(({ model, route }) => ({
      rawModelId: model.raw_model_id,
      modelKey: model.model_key,
      modelRef: modelReference(model.model_key),
      priority: model.priority,
      isFallback: model.priority > 0,
      route,
    }));
    return {
      resolution: { ok: true, scene, revision, candidates },
      snapshot: () => ({
        ...imageAccountSnapshot(provider!),
        providerKind: 'onelink',
        sceneKey,
        bindingRevision: revision,
        candidates: candidates.map(
          ({ rawModelId, modelKey, modelRef, priority, isFallback }, index) => {
            const { declaration } = ready[index]!;
            if (declaration?.operation !== 'image.generate')
              throw sceneRouteError('SCENE_NOT_FOUND');
            return {
              ...imageModelSnapshot(rawModelId, modelKey, declaration),
              modelRef,
              priority,
              isFallback,
            };
          },
        ),
      }),
      snapshotChat: () => {
        const account = openChatAccount(actor.userId, provider!, config);
        return Object.freeze(
          ready.map(({ model, declaration }) => {
            if (declaration?.operation !== 'chat') throw sceneRouteError('SCENE_NOT_FOUND');
            return chatSnapshot(account, model.raw_model_id, model.model_key, declaration);
          }),
        );
      },
      snapshotVideo: () => {
        const account = videoAccountSnapshot(provider!);
        return ready.map(({ model, declaration }) => {
          if (declaration?.operation !== 'video.generate') throw sceneRouteError('SCENE_NOT_FOUND');
          return Object.freeze({
            ...account,
            providerKind: 'onelink' as const,
            ...videoModelSnapshot(model.raw_model_id, model.model_key, declaration),
            capabilitiesVersion: capabilityVersion([
              'video-scene-v1',
              sceneKey,
              revision,
              account.providerConfigId,
              account.providerRevision,
              model.model_key,
              declaration.declarationVersion,
            ]),
          });
        });
      },
    };
  };
  const importRouteEntries = (
    entries: readonly ValidatedModelRoute[],
    actor?: RouteRevisionActor,
    expectedDeclarationVersions?: readonly number[],
  ) => {
    assertOpen();
    return store.importRouteEntries(entries, actor, expectedDeclarationVersions);
  };
  const audio = createProviderAudioService(store, config, assertOpen);
  return {
    ...audio,
    resolveModelNames(ownerId: string, refs: readonly string[]) {
      assertOpen();
      return store.resolveModelNames(ownerId, refs);
    },
    privateVoiceLabels(ownerId: string, jobIds: readonly string[]) {
      assertOpen();
      return store.privateVoiceLabels(ownerId, jobIds);
    },
    resolveVoiceNames(ownerId: string, refs: readonly string[]) {
      assertOpen();
      return store.resolveVoiceNames(ownerId, refs);
    },
    sealMaterialAuth(
      ownerId: string,
      sessionId: string,
      payload: { launchUrl: string; token: string },
    ) {
      assertOpen();
      return encryptMaterialAuth(payload, ownerId, sessionId, config);
    },
    openMaterialAuth(
      ownerId: string,
      sessionId: string,
      envelope: Parameters<typeof decryptMaterialAuth>[0],
    ) {
      assertOpen();
      return decryptMaterialAuth(envelope, ownerId, sessionId, config);
    },
    async snapshotAccount(
      ownerId: string,
      providerConfigId?: string,
    ): Promise<AccountCredentialSnapshot> {
      assertOpen();
      const row = await store.current(ownerId);
      assertOpen();
      if (
        !row ||
        (providerConfigId !== undefined && row.id !== providerConfigId) ||
        !row.enabled ||
        row.credential_auth_state === 'rejected'
      )
        throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_UNAVAILABLE');
      return serializeCredentialSnapshot(row);
    },
    openAccountSnapshot(ownerId: string, snapshot: AccountCredentialSnapshot): string {
      assertOpen();
      return decryptCredentialSnapshot(ownerId, snapshot, config);
    },
    async snapshotImage(
      actor: Pick<ProviderPrincipal, 'userId'>,
      modelRef: string,
    ): Promise<ImageAdmissionSnapshot> {
      const { row, model, adaptation } = await imageState(actor, modelRef);
      return {
        ...imageAccountSnapshot(row),
        ...imageModelSnapshot(model.raw_model_id, model.model_key, adaptation),
        // Same precedence as the catalog, including an explicit empty personal override.
        modelName: row.models[0]?.display_name ?? model.display_label ?? model.raw_model_id,
      };
    },
    async snapshotSceneImage(
      actor: Pick<ProviderPrincipal, 'userId'>,
      sceneKey: string,
    ): Promise<SceneImageAdmissionSnapshot> {
      const state = await readScene(actor, sceneKey, 'image.generate');
      if ('snapshot' in state) return state.snapshot();
      throw sceneRouteError(state.resolution.code);
    },
    async snapshotSceneChat(
      actor: Pick<ProviderPrincipal, 'userId'>,
      sceneKey: string,
    ): Promise<readonly ChatRuntimeSnapshot[]> {
      const state = await readScene(actor, sceneKey, 'chat');
      if ('snapshotChat' in state) return state.snapshotChat();
      throw sceneRouteError(state.resolution.code);
    },
    async snapshotSceneVideo(
      actor: Pick<ProviderPrincipal, 'userId'>,
      sceneKey: string,
    ): Promise<readonly VideoAdmissionSnapshot[]> {
      const state = await readScene(actor, sceneKey, 'video.generate');
      if ('snapshotVideo' in state) return state.snapshotVideo();
      if ('scene' in state && state.resolution.code === 'SCENE_MODEL_CAPABILITY_MISMATCH') {
        throw new ProviderError(HTTP_STATUS.CONFLICT, state.resolution.code, undefined, {
          publicMessage:
            state.scene.sceneKey === 'video.subtitle_remove'
              ? '视频去字幕场景绑定的模型不支持视频编辑和原声保留，请联系管理员检查配置'
              : `${state.scene.label} 场景绑定的模型不支持该清晰度或视频超清能力，请联系管理员检查配置`,
        });
      }
      throw sceneRouteError(state.resolution.code);
    },
    openImageSnapshot(ownerId: string, snapshot: AccountCredentialSnapshot): string {
      assertOpen();
      return decryptCredentialSnapshot(ownerId, snapshot, config);
    },
    async videoCapabilities(
      actor: Pick<ProviderPrincipal, 'userId'>,
      modelRef: string,
    ): Promise<VideoCapabilitiesView> {
      const { model, route, reason, capabilitiesVersion } = await videoState(actor, modelRef);
      const modes = route
        ? videoCapabilityModes(route.route, reason === null, model!.raw_model_id)
        : [];
      return {
        modelRef: model ? modelReference(model.model_key) : modelRef,
        capabilitiesVersion,
        available: reason === null,
        unavailableReason: reason,
        modes,
        cancellation: { supported: false },
      };
    },
    async videoAdmission(actor: Pick<ProviderPrincipal, 'userId'>, modelRef: string) {
      const state = await videoState(actor, modelRef);
      return {
        capabilitiesVersion: state.capabilitiesVersion,
        available: state.reason === null,
        unavailableReason: state.reason,
        supportedModes: state.route?.route.paramSpec.supportedModes ?? [],
        snapshot: () => videoSnapshot(state),
      };
    },
    async snapshotVideo(
      actor: Pick<ProviderPrincipal, 'userId'>,
      modelRef: string,
    ): Promise<VideoAdmissionSnapshot> {
      return videoSnapshot(await videoState(actor, modelRef));
    },
    /** Resolve only the current owner's credential for an already admitted task. */
    async resolveImageTaskCredential(ownerId: string, providerConfigId?: string) {
      assertOpen();
      const row = await store.current(ownerId);
      assertOpen();
      if (!row || (providerConfigId !== undefined && row.id !== providerConfigId))
        throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_NOT_CONFIGURED');
      return decryptCredential(
        row,
        { ownerId, providerId: row.id, credentialVersion: row.credential_version },
        config,
      );
    },
    async listImageModels(
      actor: Pick<ProviderPrincipal, 'userId'>,
      { allowUnavailable = false } = {},
    ) {
      assertOpen();
      const state = await store.catalogState(actor.userId, false);
      assertOpen();
      const reason = providerReadinessError(state.id === null ? null : state);
      if (reason) {
        if (allowUnavailable) return [];
        throw new ProviderError(
          reason === 'PROVIDER_NOT_CONFIGURED' ? HTTP_STATUS.NOT_FOUND : HTTP_STATUS.CONFLICT,
          reason,
        );
      }
      return runnableImageModelCandidates(state, videoRuntime).map(({ image, ...model }) =>
        imageModelListItem(model, image.route),
      );
    },
    async selectChat(
      actor: ProviderPrincipal,
      modelRef?: string,
      reasoningEffort?: ChatReasoningEffort,
    ): Promise<ChatSelection> {
      return (await selectChatRoute(actor, modelRef, reasoningEffort)).selection;
    },
    selectChatRoute,
    async assertChatRouteAvailable(
      actor: Pick<ProviderPrincipal, 'userId'>,
      selected: ChatSelection,
    ): Promise<void> {
      assertOpen();
      const row = await store.modelState(actor.userId, selected.modelRef);
      assertOpen();
      const model = row?.catalog_models[0];
      const personal = row?.models[0];
      const key = modelReferenceKey(selected.modelRef);
      const personalKey =
        personal?.raw_model_id === selected.modelId ? personal.model_key : undefined;
      // Historical work may have frozen this owner's personal UUID before platform UUIDs existed.
      if (
        !model ||
        row?.id !== selected.providerConfigId ||
        model.raw_model_id !== selected.modelId ||
        key === null ||
        (selected.modelKey !== undefined && selected.modelKey !== key) ||
        (model.model_key !== key && personalKey !== key)
      )
        throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_NOT_FOUND');
      if (!model.user_visible) throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_HIDDEN');

      const route = row.routes.find(
        ({ operation, raw_model_id }) => operation === 'chat' && raw_model_id === selected.modelId,
      );
      if (route?.enabled === false)
        throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_ROUTE_DISABLED');
      if (!route || !resolveChatRoute(route))
        throw new ProviderError(HTTP_STATUS.CONFLICT, 'ADAPTER_PENDING');
    },
    async chatContextWindow(
      actor: ProviderPrincipal,
      selected: ChatSelection,
    ): Promise<number | null> {
      const { adaptation } = await boundChatState(actor, selected);
      return adaptation.contextWindow ?? null;
    },
    async resolveChat(
      actor: ProviderPrincipal,
      selected: ChatSelection,
      options?: { readonly requireExplicitMaxOutputTokens: true },
    ): Promise<ChatRuntimeSnapshot> {
      const { row, selection, adaptation } = await boundChatState(actor, selected);
      if (
        options?.requireExplicitMaxOutputTokens &&
        adaptation.capabilityMetadata.maxOutputTokens === undefined
      )
        throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_MAX_OUTPUT_TOKENS_REQUIRED');
      return chatSnapshot(
        openChatAccount(actor.userId, row, config),
        selection.modelId,
        selection.modelKey!,
        adaptation,
      );
    },
    async recordVerification(
      actor: Pick<ProviderPrincipal, 'userId'>,
      snapshot: VerificationSnapshot,
      evidence: string,
    ) {
      assertOpen();
      await store.recordVerification(actor.userId, snapshot, evidence);
    },
    enabledInputTypes() {
      assertOpen();
      return store.enabledInputTypes();
    },
    importRouteEntries,
    async importRoutes(input: unknown, actor?: RouteRevisionActor) {
      return importRouteEntries(validateRouteImportPayload(input), actor);
    },
    deleteRoutes(rawModelId: string, actor: RouteRevisionActor, operation?: ProviderOperation) {
      assertOpen();
      return store.deleteRoutes(rawModelId, actor, operation);
    },
    get(actor: ProviderPrincipal, { includeKeyHint = false } = {}) {
      assertOpen();
      return store.get(actor.userId, includeKeyHint);
    },
    save(actor: ProviderPrincipal, expected: number, apiKey: string) {
      assertOpen();
      if (!apiKey || Buffer.byteLength(apiKey) > 4096 || /\s|[\u0000-\u001f\u007f*•]/.test(apiKey))
        throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'PROVIDER_KEY_INVALID');
      try {
        new Headers({ authorization: `Bearer ${apiKey}` });
      } catch {
        throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'PROVIDER_KEY_INVALID');
      }
      return store.save(actor.userId, expected, apiKey);
    },
    settings(actor: ProviderPrincipal, expected: number, patch: SettingsPatch) {
      assertOpen();
      return store.settings(actor.userId, expected, patch);
    },
    preference(
      actor: ProviderPrincipal,
      expected: number,
      modelRef: string | null,
      patch: ModelPatch,
    ) {
      assertOpen();
      const usage =
        patch.usage ?? (modelRef === null ? undefined : legacyReference(modelRef)?.usage);
      if (('enabled' in patch || 'isDefault' in patch || patch.hidden) && !usage)
        throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'MODEL_USAGE_REQUIRED');
      return store.preference(actor.userId, expected, modelRef, usage, patch);
    },
    async catalog(actor: Pick<ProviderPrincipal, 'userId'>, category?: Category) {
      assertOpen();
      return catalogView(await store.catalogState(actor.userId), category, whitelist, videoRuntime);
    },
    readScene,
    async resolveSceneRouteCandidates(
      actor: Pick<ProviderPrincipal, 'userId'>,
      sceneKey: string,
    ): Promise<PlatformSceneRouteResolution> {
      return (await readScene(actor, sceneKey)).resolution;
    },
    async discover(actor: ProviderPrincipal) {
      assertOpen();
      const action = discover(actor);
      active.add(action);
      try {
        return await action;
      } finally {
        active.delete(action);
      }
    },
    onDataMutated(listener: (kind: ProviderMutationKind) => void) {
      return store.onDataMutated?.(listener) ?? (() => {});
    },
    close() {
      if (!closing) {
        cancellation.abort();
        closing = (async () => {
          await Promise.allSettled([...active, audio.voices.close()]);
          await store.close();
        })();
      }
      return closing;
    },
  };
}
export type ProviderService = ReturnType<typeof createProviderService>;
