import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { AudioAdmission, AudioOperation } from '../../audio/contracts.ts';
import { VoiceError } from '../../audio/voices/contracts.ts';
import type { ImageProviderKind } from '../../generations/image/contracts.ts';
import { catalogView, imageModelListItem, legacyReference } from '../../providers/catalog.ts';
import { ProviderError, supportsChatReasoning } from '../../providers/contracts.ts';
import type {
  AccountCredentialSnapshot,
  Category,
  ChatReasoningEffort,
  ChatRuntimeSnapshot,
  ChatSelection,
  CustomProviderEndpoint,
  ImageTaskCredentialTarget,
  ProviderPrincipal,
  VerificationSnapshot,
} from '../../providers/contracts.ts';
import { CUSTOM_MODEL_PREFIX } from '../../providers/model-ref.ts';
import type { ProviderService } from '../../providers/service.ts';
import type { ProviderStore, ModelPatch } from '../../providers/store.ts';
import type { CustomProviderStore } from '../storage/index.ts';
import { requireCustomProviderTarget } from '../storage/input.ts';
import { aggregateCatalog, readCustomCatalog, readCustomModelGroups } from './aggregate.ts';
import { chooseProviderDefault } from './defaults.ts';
import type { CustomModelGroup } from './defaults.ts';
import {
  customAudioModelItem,
  customAudioVoiceRow,
  readCustomAudioSelection,
  snapshotCustomAudio,
} from './audio.ts';
import { createCustomVoiceFacade } from './voices.ts';
import { snapshotCustomImage } from './image.ts';
import { createSceneRoutes, projectSceneSources } from './scenes.ts';
import { createCustomTextRoutes } from './text.ts';
import { customVideoCapabilities, customVideoAdmission, snapshotCustomVideo } from './video.ts';

// OneLink precedes every custom sort order, including the minimum PostgreSQL integer.
const ONELINK_SORT_ORDER = -2_147_483_649;

export function createProviderBridge(
  onelink: ProviderService,
  oneLinkStore: Pick<ProviderStore, 'get' | 'catalogState'>,
  custom: CustomProviderStore,
  whitelist: boolean,
  videoRuntime: boolean,
) {
  const text = createCustomTextRoutes(custom);
  const scenes = createSceneRoutes(onelink, oneLinkStore, custom, whitelist, videoRuntime);
  const voices = createCustomVoiceFacade(onelink, custom);
  async function audioGroups(owner: string) {
    const policy = await custom.policy();
    return policy.enabled
      ? readCustomModelGroups(custom, owner, policy.allowLoopback, { usage: 'voice' })
      : [];
  }
  function audioItems(groups: readonly CustomModelGroup[]) {
    return groups.flatMap((group) =>
      group.models.flatMap((model) => {
        const template = group.voiceRoutes?.get(model.modelKey);
        return template ? [customAudioModelItem(model, template, group.provider.displayName)] : [];
      }),
    );
  }
  const selectChatRoute: ProviderService['selectChatRoute'] = async (
    actor,
    modelRef,
    reasoningEffort,
  ) => {
    if (modelRef === undefined) {
      const policy = await custom.policy();
      if (!policy.enabled) return onelink.selectChatRoute(actor, undefined, reasoningEffort);
      const [state, catalog] = await Promise.all([
        oneLinkStore.catalogState(actor.userId, false),
        readCustomCatalog(custom, actor.userId, policy.allowLoopback, { usage: 'chat' }),
      ]);
      modelRef =
        chooseProviderDefault(state, catalog.groups, catalog.activeDefaults, 'chat', videoRuntime)
          .modelRef ?? undefined;
      if (modelRef === undefined)
        throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_DEFAULT_NOT_SET');
    }
    if (!modelRef.startsWith(CUSTOM_MODEL_PREFIX))
      return onelink.selectChatRoute(actor, modelRef, reasoningEffort);
    const { selection, model } = await text.route(actor.userId, modelRef);
    if (
      reasoningEffort !== undefined &&
      !supportsChatReasoning(model.capabilityMetadata.reasoning, reasoningEffort)
    )
      throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_REASONING_UNSUPPORTED');
    return { selection, inputModalities: model.capabilityMetadata.inputModalities ?? ['text'] };
  };
  function resolveImageTaskCredential(ownerId: string): Promise<string>;
  function resolveImageTaskCredential(
    ownerId: string,
    providerConfigId: string | undefined,
    providerKind?: ImageProviderKind,
  ): Promise<string | ImageTaskCredentialTarget>;
  async function resolveImageTaskCredential(
    ownerId: string,
    providerConfigId?: string,
    providerKind?: ImageProviderKind,
  ) {
    if (providerKind === 'onelink' || providerConfigId === undefined)
      return onelink.resolveImageTaskCredential(ownerId, providerConfigId);
    const credential = await custom.getImageTaskCredential(ownerId, providerConfigId);
    if (credential) return credential;
    if (providerKind === 'custom')
      throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_NOT_CONFIGURED');
    return onelink.resolveImageTaskCredential(ownerId, providerConfigId);
  }
  return {
    voices,
    async listVoiceModels(actor: Pick<ProviderPrincipal, 'userId'>) {
      const [local, groups] = await Promise.all([
        onelink.listVoiceModels(actor),
        audioGroups(actor.userId),
      ]);
      return [
        ...local,
        ...groups.flatMap((group) =>
          group.models.flatMap((model) => {
            const template = group.voiceRoutes?.get(model.modelKey);
            if (!template) return [];
            return [
              {
                modelRef: model.modelRef,
                modelId: model.rawModelId,
                name: model.displayName,
                voice: {
                  enabled: true,
                  runnable: true,
                  unavailableReason: null,
                  generationAvailable: true,
                  adaptation: {
                    operation: template.operation,
                    profile: template.driver,
                    vendor: 'custom',
                    implementation: 'implemented' as const,
                    declarationVersion: model.declarationVersion,
                    source: 'custom',
                    sourceKind: 'protocol-reference' as const,
                    sourceVersion: String(model.declarationVersion),
                    metadata: {},
                    verification: {
                      status: 'unverified' as const,
                      at: null,
                      evidence: null,
                      testedTuple: null,
                    },
                  },
                },
              },
            ];
          }),
        ),
      ];
    },
    async listAudioModels(actor: Pick<ProviderPrincipal, 'userId'>, operation: AudioOperation) {
      const local = await onelink.listAudioModels(actor, operation);
      return operation === 'clone'
        ? local
        : [...local, ...audioItems(await audioGroups(actor.userId))];
    },
    async ttsModelCatalog(actor: Pick<ProviderPrincipal, 'userId'>) {
      const [local, state, policy] = await Promise.all([
        onelink.ttsModelCatalog(actor),
        oneLinkStore.catalogState(actor.userId),
        custom.policy(),
      ]);
      const oneLinkItems = local.items.map((item) => ({ ...item, providerName: 'OneLinkAI' }));
      if (!policy.enabled) return { ...local, items: oneLinkItems };
      const { groups, activeDefaults } = await readCustomCatalog(
        custom,
        actor.userId,
        policy.allowLoopback,
        { usage: 'voice' },
      );
      const items = [...oneLinkItems, ...audioItems(groups)];
      const selected = chooseProviderDefault(
        { ...state, catalogWhitelist: whitelist },
        groups,
        activeDefaults,
        'voice',
        videoRuntime,
      );
      return {
        items,
        defaultModelRef:
          selected.effective && items.some((item) => item.modelRef === selected.modelRef)
            ? selected.modelRef
            : null,
      };
    },
    snapshotAudio: (
      actor: Pick<ProviderPrincipal, 'userId'>,
      modelRef: string,
      operation: AudioOperation,
    ) =>
      modelRef.startsWith(CUSTOM_MODEL_PREFIX)
        ? snapshotCustomAudio(custom, actor.userId, modelRef, operation)
        : onelink.snapshotAudio(actor, modelRef, operation),
    async resolveAudioVoice(owner: string, voiceRef: string, admission: AudioAdmission) {
      if (admission.providerKind !== 'custom')
        return onelink.resolveAudioVoice(owner, voiceRef, admission);
      if (admission.operation !== 'tts' || !isUuidV4(voiceRef))
        throw new VoiceError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
      const row = await custom.voices.owned(owner, voiceRef, admission.providerConfigId);
      if (!row.present) throw new VoiceError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
      const selected = await readCustomAudioSelection(custom, owner, admission.modelRef);
      if (selected.account.providerConfigId !== admission.providerConfigId)
        throw new VoiceError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
      return customAudioVoiceRow(row, true);
    },
    openAudioSnapshot(owner: string, snapshot: AudioAdmission) {
      return snapshot.providerKind === 'custom'
        ? custom.openAccountSnapshot(owner, snapshot)
        : onelink.openAudioSnapshot(owner, snapshot);
    },
    async recordAudioVerification(owner: string, snapshot: AudioAdmission, evidence: string) {
      if (snapshot.providerKind !== 'custom')
        await onelink.recordAudioVerification(owner, snapshot, evidence);
    },
    async close() {
      await voices.close();
      await onelink.close();
    },
    get: onelink.get,
    save: onelink.save,
    settings: onelink.settings,
    catalog: onelink.catalog,
    discover: onelink.discover,
    async preference(
      actor: ProviderPrincipal,
      expected: number,
      modelRef: string | null,
      patch: ModelPatch,
    ) {
      const saved = await onelink.preference(actor, expected, modelRef, patch);
      const usage =
        patch.usage ?? (modelRef === null ? undefined : legacyReference(modelRef)?.usage);
      if (usage !== undefined && patch.hidden) {
        const state = await oneLinkStore.catalogState(actor.userId, false);
        if (!state.preferences.some((pref) => pref.usage === usage && pref.is_default))
          await custom.writeOneLinkDefault(actor.userId, usage, saved.id, false);
      }
      if (usage !== undefined && patch.isDefault !== undefined)
        await custom.writeOneLinkDefault(actor.userId, usage, saved.id, patch.isDefault);
      return saved;
    },
    async providers(actor: ProviderPrincipal) {
      const [policy, onelinkView, customProviders] = await Promise.all([
        custom.policy(),
        onelink.get(actor).then(async (configured) => {
          if (!configured) return null;
          const state = await oneLinkStore.catalogState(actor.userId, false);
          const { provider, items } = catalogView(state, undefined, whitelist, videoRuntime);
          return (
            provider && { ...provider, sortOrder: ONELINK_SORT_ORDER, modelCount: items.length }
          );
        }),
        custom.listProviders(actor.userId),
      ]);
      return {
        customProvidersEnabled: policy.enabled,
        customProvidersAllowLoopback: policy.enabled && policy.allowLoopback,
        onelink: onelinkView,
        customProviders,
      };
    },
    async models(actor: Pick<ProviderPrincipal, 'userId'>, category?: Category) {
      const [state, policy] = await Promise.all([
        oneLinkStore.catalogState(actor.userId),
        custom.policy(),
      ]);
      const { groups, activeDefaults } = policy.enabled
        ? await readCustomCatalog(custom, actor.userId, policy.allowLoopback, { videoRuntime })
        : { groups: [], activeDefaults: [] };
      const catalog = aggregateCatalog(
        state,
        groups,
        activeDefaults,
        category,
        whitelist,
        videoRuntime,
      );
      return {
        ...catalog,
        scenes: projectSceneSources(
          catalog.scenes,
          state.scene_bindings!,
          groups,
          catalog.defaults.find(({ usage }) => usage === 'image')!,
        ),
      };
    },
    async suggestionTargets(actor: ProviderPrincipal) {
      const state = await oneLinkStore.catalogState(actor.userId, false);
      return state.catalog_models
        .filter((model) => model.user_visible)
        .map((model) => model.raw_model_id);
    },
    selectChatRoute,
    async selectChat(
      actor: ProviderPrincipal,
      modelRef?: string,
      reasoningEffort?: ChatReasoningEffort,
    ) {
      return (await selectChatRoute(actor, modelRef, reasoningEffort)).selection;
    },
    resolveChat: (
      actor: ProviderPrincipal,
      selection: ChatSelection,
      options?: Parameters<ProviderService['resolveChat']>[2],
    ) =>
      selection.modelRef.startsWith(CUSTOM_MODEL_PREFIX)
        ? text.resolve(actor.userId, selection)
        : onelink.resolveChat(actor, selection, options),
    async chatContextWindow(actor: ProviderPrincipal, selection: ChatSelection) {
      if (!selection.modelRef.startsWith(CUSTOM_MODEL_PREFIX))
        return onelink.chatContextWindow(actor, selection);
      const { model } = await text.route(actor.userId, selection.modelRef, selection);
      return model.capabilityMetadata.contextWindow ?? null;
    },
    async assertChatRouteAvailable(
      actor: Pick<ProviderPrincipal, 'userId'>,
      selection: ChatSelection,
    ) {
      if (selection.modelRef.startsWith(CUSTOM_MODEL_PREFIX))
        await text.route(actor.userId, selection.modelRef, selection);
      else await onelink.assertChatRouteAvailable(actor, selection);
    },
    async assertNewDispatch(snapshot: ChatRuntimeSnapshot) {
      if (!snapshot.modelRef.startsWith(CUSTOM_MODEL_PREFIX)) return;
      const policy = await text.assertEnabled();
      // A saved card may have moved since this request froze its endpoint.
      if (snapshot.endpoint)
        requireCustomProviderTarget(snapshot.endpoint.baseUrl, policy.allowLoopback);
    },
    async snapshotAccount(
      ownerId: string,
      providerConfigId?: string,
    ): Promise<AccountCredentialSnapshot> {
      if (
        providerConfigId === undefined ||
        (await oneLinkStore.get(ownerId))?.id === providerConfigId
      )
        return onelink.snapshotAccount(ownerId, providerConfigId);
      const snapshot = await custom.snapshotAccount(ownerId, providerConfigId, {
        requirePolicyEnabled: true,
      });
      if (!snapshot) throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_UNAVAILABLE');
      return snapshot;
    },
    openAccountSnapshot(ownerId: string, snapshot: AccountCredentialSnapshot) {
      return snapshot.providerKind === 'custom'
        ? custom.openAccountSnapshot(ownerId, snapshot)
        : onelink.openAccountSnapshot(ownerId, snapshot);
    },
    async recordVerification(
      actor: Pick<ProviderPrincipal, 'userId'>,
      snapshot: VerificationSnapshot,
      evidence: string,
    ) {
      if ((await oneLinkStore.get(actor.userId))?.id === snapshot.providerConfigId)
        await onelink.recordVerification(actor, snapshot, evidence);
    },
    async listImageModels(actor: Pick<ProviderPrincipal, 'userId'>) {
      const policy = await custom.policy();
      if (!policy.enabled) return onelink.listImageModels(actor);
      const groups = await readCustomModelGroups(custom, actor.userId, policy.allowLoopback, {
        usage: 'image',
      });
      const items = groups.flatMap(({ models, imageRoutes }) =>
        models.flatMap((model) => {
          const route = imageRoutes?.get(model.modelKey);
          if (!route || model.operation !== 'image.generate') return [];
          const { modelRef, rawModelId: modelId, displayName: name } = model;
          return [imageModelListItem({ modelRef, modelId, name }, route)];
        }),
      );
      const oneLinkItems = await onelink.listImageModels(actor, {
        allowUnavailable: items.length > 0,
      });
      return [...oneLinkItems, ...items];
    },
    ...scenes,
    resolveImageTaskCredential,
    openImageSnapshot(ownerId: string, snapshot: AccountCredentialSnapshot) {
      return snapshot.providerKind === 'custom'
        ? custom.openAccountSnapshot(ownerId, snapshot)
        : onelink.openImageSnapshot(ownerId, snapshot);
    },
    async assertImageDispatch(endpoint: CustomProviderEndpoint) {
      const policy = await text.assertEnabled();
      requireCustomProviderTarget(endpoint.baseUrl, policy.allowLoopback);
    },
    snapshotImage: (actor: Pick<ProviderPrincipal, 'userId'>, modelRef: string) =>
      modelRef.startsWith(CUSTOM_MODEL_PREFIX)
        ? snapshotCustomImage(custom, actor.userId, modelRef)
        : onelink.snapshotImage(actor, modelRef),
    videoCapabilities: (actor: Pick<ProviderPrincipal, 'userId'>, modelRef: string) =>
      modelRef.startsWith(CUSTOM_MODEL_PREFIX)
        ? customVideoCapabilities(custom, actor.userId, modelRef, videoRuntime)
        : onelink.videoCapabilities(actor, modelRef),
    videoAdmission: (actor: Pick<ProviderPrincipal, 'userId'>, modelRef: string) =>
      modelRef.startsWith(CUSTOM_MODEL_PREFIX)
        ? customVideoAdmission(custom, actor.userId, modelRef, videoRuntime)
        : onelink.videoAdmission(actor, modelRef),
    snapshotVideo: (actor: Pick<ProviderPrincipal, 'userId'>, modelRef: string) =>
      modelRef.startsWith(CUSTOM_MODEL_PREFIX)
        ? snapshotCustomVideo(custom, actor.userId, modelRef, videoRuntime)
        : onelink.snapshotVideo(actor, modelRef),
  };
}

export type ProviderBridge = ReturnType<typeof createProviderBridge>;
