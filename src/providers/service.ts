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
  RouteRevisionActor,
  VerificationSnapshot,
  AccountCredentialSnapshot,
  VideoAdmissionSnapshot,
} from './contracts.ts';
import type { ProviderConfig } from './config.ts';
import type { ProviderStore, SettingsPatch, ModelPatch } from './store.ts';
import {
  decryptCredential,
  decryptCredentialSnapshot,
  decryptMaterialAuth,
  encryptMaterialAuth,
  serializeCredentialSnapshot,
} from './credentials.ts';
import {
  catalogView,
  platformModelError,
  platformRouteError,
  providerReadinessError,
  resolveEffectiveChat,
  resolveEffectiveImage,
  resolveEffectiveVideo,
  resolveModelDefault,
  modelReference,
  modelReferenceKey,
  legacyReference,
} from './catalog.ts';
import { resolveChatRoute, validateRouteImportPayload } from './onelink/router.ts';
import type { ValidatedModelRoute } from './onelink/router.ts';
import { videoCapabilityModes } from './onelink/video-route.ts';
import { findDynamicSceneDefinition, sceneOperationDeclarationError } from './scene-routing.ts';
import type { ResolvedSceneCandidate, SceneRouteResolution } from './scene-routing.ts';
import { discoverModels, DiscoveryError } from '../integrations/onelink/models.ts';
import type { ModelTransport, DiscoveredModel } from '../integrations/onelink/models.ts';

function capabilityVersion(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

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
    const credentialSnapshot = serializeCredentialSnapshot(row!);
    return Object.freeze({
      ...credentialSnapshot,
      credential: Object.freeze({ ...credentialSnapshot.credential }),
      modelRef: modelReference(model!.model_key),
      modelId: model!.raw_model_id,
      modelKey: model!.model_key,
      vendor: route!.vendor,
      profile: route!.profile,
      route: route!.route,
      defaultVideoWatermark: row!.default_video_watermark,
      providerRevision: row!.revision,
      catalogVersion: row!.catalog_version,
      adaptationVersion: route!.declarationVersion,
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
    async snapshotAccount(ownerId: string): Promise<AccountCredentialSnapshot> {
      assertOpen();
      const row = await store.current(ownerId);
      assertOpen();
      if (!row || !row.enabled || row.credential_auth_state === 'rejected')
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
        ...serializeCredentialSnapshot(row),
        modelId: model.raw_model_id,
        modelKey: model.model_key,
        vendor: adaptation.vendor,
        profile: adaptation.profile,
        route: adaptation.route,
        defaultImageWatermark: row.default_image_watermark,
        capabilityMetadata: adaptation.capabilityMetadata,
        providerRevision: row.revision,
        catalogVersion: row.catalog_version,
        adaptationVersion: adaptation.declarationVersion,
      };
    },
    openImageSnapshot(ownerId: string, snapshot: ImageAdmissionSnapshot): string {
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
    async resolveImageTaskCredential(ownerId: string) {
      assertOpen();
      const row = await store.current(ownerId);
      assertOpen();
      if (!row) throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_NOT_CONFIGURED');
      return decryptCredential(
        row,
        { ownerId, providerId: row.id, credentialVersion: row.credential_version },
        config,
      );
    },
    async listImageModels(actor: Pick<ProviderPrincipal, 'userId'>) {
      assertOpen();
      const state = await store.catalogState(actor.userId, false);
      assertOpen();
      const reason = providerReadinessError(state.id === null ? null : state);
      if (reason)
        throw new ProviderError(
          reason === 'PROVIDER_NOT_CONFIGURED' ? HTTP_STATUS.NOT_FOUND : HTTP_STATUS.CONFLICT,
          reason,
        );
      const { items } = catalogView(state, 'image', false, videoRuntime);
      return items.flatMap(({ modelRef, modelId, name, image }) => {
        if (!image.runnable) return [];
        const adaptation = image.adaptation!;
        const parameters = image.parameters!;
        return [
          {
            modelRef,
            modelId,
            name,
            vendor: adaptation.vendor,
            driver: adaptation.profile,
            supportedOperations: parameters.supportedOperations,
            requiresAsync: parameters.requiresAsync,
            maxN: parameters.maxN,
            allowExplicitN: parameters.allowExplicitN,
            allowedSizes: parameters.allowedSizes,
            defaultSize: parameters.defaultSize,
            allowCustomDimensions: parameters.allowCustomDimensions,
            allowedAspectRatios: parameters.allowedAspectRatios,
            maxReferenceImages: parameters.maxReferenceImages,
            allowGenerateReferences: parameters.allowGenerateReferences,
            allowMaskPng: parameters.allowMaskPng,
            allowedQualities: parameters.allowedQualities,
            allowedBackgrounds: parameters.allowedBackgrounds,
            allowedOutputFormats: parameters.allowedOutputFormats,
          },
        ];
      });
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
      const apiKey = decryptCredential(
        row,
        { ownerId: actor.userId, providerId: row.id, credentialVersion: row.credential_version },
        config,
      );
      const { cacheRetention, reasoning, streamIdleTimeoutMs } = adaptation.capabilityMetadata;
      const frozenReasoning =
        reasoning?.supported && reasoning.efforts
          ? Object.freeze({ ...reasoning, efforts: Object.freeze([...reasoning.efforts]) })
          : reasoning && Object.freeze({ ...reasoning });
      return Object.freeze({
        ...selection,
        modelKey: selection.modelKey!,
        providerRevision: row.revision,
        credentialVersion: row.credential_version,
        catalogVersion: row.catalog_version,
        adaptationVersion: adaptation.declarationVersion,
        vendor: adaptation.vendor,
        operation: 'chat',
        profile: adaptation.profile,
        submitPath: adaptation.submitPath,
        maxOutputTokens: adaptation.maxOutputTokens,
        capabilityVersion: `onelink-text:${adaptation.declarationVersion}`,
        inputModalities: Object.freeze([...adaptation.inputModalities]),
        imageBudget: Object.freeze({ ...adaptation.imageBudget }),
        ...(adaptation.contextWindow ? { contextWindow: adaptation.contextWindow } : {}),
        ...(cacheRetention !== undefined ? { cacheRetention } : {}),
        ...(frozenReasoning !== undefined ? { reasoning: frozenReasoning } : {}),
        ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
        apiKey,
      });
    },
    async recordVerification(
      actor: Pick<ProviderPrincipal, 'userId'>,
      snapshot: VerificationSnapshot,
      evidence: string,
    ) {
      assertOpen();
      await store.recordVerification(actor.userId, snapshot, evidence);
    },
    importRouteEntries,
    async importRoutes(input: unknown, actor?: RouteRevisionActor) {
      return importRouteEntries(validateRouteImportPayload(input), actor);
    },
    deleteRoutes(rawModelId: string, actor: RouteRevisionActor, operation?: ProviderOperation) {
      assertOpen();
      return store.deleteRoutes(rawModelId, actor, operation);
    },
    get(actor: ProviderPrincipal) {
      assertOpen();
      return store.get(actor.userId);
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
      if (('enabled' in patch || 'isDefault' in patch) && !usage)
        throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'MODEL_USAGE_REQUIRED');
      return store.preference(actor.userId, expected, modelRef, usage, patch);
    },
    async catalog(actor: Pick<ProviderPrincipal, 'userId'>, category?: Category) {
      assertOpen();
      return catalogView(await store.catalogState(actor.userId), category, whitelist, videoRuntime);
    },
    async resolveSceneRouteCandidates(
      actor: Pick<ProviderPrincipal, 'userId'>,
      sceneKey: string,
    ): Promise<SceneRouteResolution> {
      assertOpen();
      const scene = findDynamicSceneDefinition(sceneKey);
      if (!scene) return { ok: false, code: 'SCENE_NOT_FOUND' };
      const state = await store.readSceneBindingState(
        actor.userId,
        scene.sceneKey,
        scene.requiredOperation,
      );
      assertOpen();
      const readinessError = providerReadinessError(state.provider);
      if (readinessError) {
        return {
          ok: false,
          code: readinessError as
            'PROVIDER_NOT_CONFIGURED' | 'PROVIDER_DISABLED' | 'PROVIDER_AUTH_REJECTED',
        };
      }
      if (!state.binding?.enabled) return { ok: false, code: 'SCENE_NOT_ENABLED' };
      const ready: ResolvedSceneCandidate[] = [];
      for (const item of state.candidates) {
        if (!item.route) continue;
        if (
          sceneOperationDeclarationError(item.route, scene.requiredOperation, videoRuntime) !== null
        )
          continue;
        ready.push({
          rawModelId: item.rawModelId,
          modelKey: item.modelKey,
          modelRef: modelReference(item.modelKey),
          priority: item.priority,
          isFallback: item.priority > 0,
          route: item.route,
        });
      }
      if (!ready.length) return { ok: false, code: 'SCENE_MODEL_UNAVAILABLE' };
      return { ok: true, scene, revision: state.binding.revision, candidates: ready };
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
