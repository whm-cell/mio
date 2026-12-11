import { HTTP_STATUS } from '@mio/foundation/http-status';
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
  const selectChatRoute: ProviderService['selectChatRoute'] = async (
    actor,
    modelRef,
    reasoningEffort,
  ) => {
    if (modelRef === undefined) {
      if (!(await custom.policy()).enabled)
        return onelink.selectChatRoute(actor, undefined, reasoningEffort);
      const [state, catalog] = await Promise.all([
        oneLinkStore.catalogState(actor.userId, false),
        readCustomCatalog(custom, actor.userId),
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
        ? await readCustomCatalog(custom, actor.userId, policy.allowLoopback)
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
      const groups = await readCustomModelGroups(custom, actor.userId, policy.allowLoopback);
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
        ? customVideoCapabilities(custom, actor.userId, modelRef)
        : onelink.videoCapabilities(actor, modelRef),
    videoAdmission: (actor: Pick<ProviderPrincipal, 'userId'>, modelRef: string) =>
      modelRef.startsWith(CUSTOM_MODEL_PREFIX)
        ? customVideoAdmission(custom, actor.userId, modelRef)
        : onelink.videoAdmission(actor, modelRef),
    snapshotVideo: (actor: Pick<ProviderPrincipal, 'userId'>, modelRef: string) =>
      modelRef.startsWith(CUSTOM_MODEL_PREFIX)
        ? snapshotCustomVideo(custom, actor.userId, modelRef)
        : onelink.snapshotVideo(actor, modelRef),
  };
}

export type ProviderBridge = ReturnType<typeof createProviderBridge>;
