import { createHomeExamples, type HomeExamples } from './home-examples/service.ts';
import { checkHomeExamplesSchema } from './home-examples/schema.ts';
import { createHomeExamplesHandler } from './home-examples/http.ts';
import { createDramaStore } from './drama/store.ts';
import { createDramaService } from './drama/service.ts';
import { createDramaHandler } from './drama/http.ts';
import { DramaError } from './drama/contracts.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createAccountDeletionRuntime } from './account-deletion/runtime.ts';
import type { AccountDeletionRuntime } from './account-deletion/runtime.ts';
import { reclaimDeletedMedia, reclaimDeletedTranscode } from './compute/deleted-results.ts';
import { createStorageAccounting } from './assets/storage-store.ts';
import { startStorageReconciliation } from './assets/storage-worker.ts';
import { createStorageUsageHandler } from './assets/storage-http.ts';
import { defaultStoragePolicy } from './assets/storage.ts';
import type { StorageHolderSource } from './assets/storage-worker.ts';
import { createCreationLogStore } from './notifications/creation-store.ts';
import { createCreationLogHandler } from './notifications/creation-http.ts';
import { startAudioCreationDelivery } from './audio/jobs/creation-outbox.ts';
import { startAudioAssetDelivery } from './audio/jobs/asset-outbox.ts';
import { monotonicMs } from '@mio/foundation/time';
import { createLogger } from '@mio/foundation/logging';
import { createId } from '@mio/foundation/identifiers';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-host-webserver';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type {} from '@deepseek-ai/dsh-tools';
import z from '@deepseek-ai/schemastery';
import { openLegacyProjects } from './legacy-projects.ts';
import { createHandler } from './http.ts';
import {
  AUTH_BASE_PATH,
  readAuthConfig,
  readAuthRateLimitBackend,
  resolveAllowedOneLinkClientIds,
} from './auth/config.ts';
import type { AuthRuntimePolicy, OneLinkSsoPolicyReader } from './auth/config.ts';
import { createAuthentication } from './auth/service.ts';
import { createAuthHandler } from './auth/http.ts';
import { createRedisRateLimit } from './auth/rate-limit.ts';
import {
  createRedisResource,
  probeRedisMetrics,
  readRedisConfig,
  readRedisMonitorConfig,
} from './integrations/redis.ts';
import {
  probeRabbitmqMetrics,
  readRabbitmqMonitorConfig,
} from './integrations/rabbitmq-monitor.ts';
import { denyModelTools } from './dsh/policy.ts';
import { readConversationConfig } from './conversations/config.ts';
import { createConversationStore } from './conversations/store.ts';
import { createConversationService } from './conversations/service.ts';
import type { ConversationService } from './conversations/service.ts';
import type { ConversationImageTools, ConversationVideoTools } from './conversations/contracts.ts';
import type { ConversationProjectContextResolver } from './conversations/project-context.ts';
import { createConversationHandler } from './conversations/http.ts';
import { createDshConversationEngine } from './dsh/conversations.ts';
import { applyConversationPolicies } from './dsh/conversation-checkpoints.ts';
import { installConversationTitles } from './dsh/conversation-titles.ts';
import { createConversationVision } from './dsh/vision.ts';
import * as imageOffload from '@deepseek-ai/dsh-compaction-image-offload';
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import { readProviderConfig } from './providers/config.ts';
import { createProviderStore } from './providers/store.ts';
import { createProviderService } from './providers/service.ts';
import { createPromptRuntime } from './prompts/runner.ts';
import type { PromptRuntime } from './prompts/runner.ts';
import { callPromptModel } from './dsh/prompt-caller.ts';
import type { ProviderService } from './providers/service.ts';
import { createProviderHandler } from './providers/http.ts';
import { createProviderBridge } from './custom-providers/bridge/index.ts';
import type { ProviderBridge } from './custom-providers/bridge/index.ts';
import { createCustomProviderHandler } from './custom-providers/http.ts';
import { createCustomProviderStore } from './custom-providers/storage/index.ts';
import type { CustomProviderStore } from './custom-providers/storage/index.ts';
import {
  readCustomProviderPolicy,
  writeCustomProviderPolicy,
} from './custom-providers/storage/policy.ts';
import { readAssetConfig, readMediaGcConfig } from './assets/config.ts';
import { createAssetStore } from './assets/store.ts';
import { checkUploadCanvas } from './canvas/media-bindings.ts';
import type { AssetStore } from './assets/store.ts';
import type { AssetObjectStore } from './assets/contracts.ts';
import { createAudioHandler } from './audio/http.ts';
import { createAudioJobService, readWorkbenchJobs } from './audio/jobs/service.ts';
import type { AudioJobService } from './audio/jobs/service.ts';
import { createAudioMediaClient } from './audio/media.ts';
import { createAssetService } from './assets/service.ts';
import { startAssetDerivatives } from './assets/derivatives.ts';
import { createAssetHandler } from './assets/http.ts';
import { createAssetLibraryStore } from './asset-library/store.ts';
import { createAssetLibraryService } from './asset-library/service.ts';
import { createAssetLibraryHandler } from './asset-library/http.ts';
import { downloadName } from './asset-library/download-paths.ts';
import { createPersonalLibraryHandler } from './personal-library/http.ts';
import { createCanvasHandler } from './canvas/http.ts';
import { createCanvasService } from './canvas/service.ts';
import { openCanvasStore } from './canvas/store.ts';
import { withCanvasAssetResolution } from './canvas/resolve.ts';
import { startCanvasDerivatives } from './canvas/derivatives.ts';
import { startCanvasMediaExecutions } from './canvas/media-worker.ts';
import type { CanvasMediaPorts } from './canvas/media-worker.ts';
import { startCanvasExecutions } from './canvas/execution-worker.ts';
import type { CanvasTextPorts } from './canvas/text-prompt.ts';
import { startCanvasTextExecutions } from './canvas/text-worker.ts';
import { createCosStorage } from './integrations/cos.ts';
import { readComputeConfig } from './compute/config.ts';
import { createComputeStore } from './compute/transcode/store.ts';
import { createComputeService } from './compute/transcode/service.ts';
import { createComputeHandler } from './compute/transcode/http.ts';
import { createMediaHandler } from './compute/media/http.ts';
import { createMediaService } from './compute/media/service.ts';
import { createMediaStore } from './compute/media/store.ts';
import { createComputeOpsHandler } from './compute/observability/http.ts';
import {
  openWorkerObservabilityPools,
  WorkerObservabilityStore,
} from './compute/observability/store.ts';
import { WorkerObservabilityQueries } from './compute/observability/queries.ts';
import { startWorkerObservability, WorkerControlStore } from './compute/observability/control.ts';
import { ComputeBroker } from './integrations/rabbitmq.ts';
import { createMaterialAuthService } from './materials/auth-service.ts';
import { readMaterialConfig, readMaterialAuthConfig } from './materials/config.ts';
import { createMaterialStore } from './materials/store.ts';
import { createMaterialService } from './materials/service.ts';
import type { MaterialService } from './materials/service.ts';
import { createMaterialHandler } from './materials/http.ts';
import {
  createMaterialUpstream,
  createMaterialAuthUpstream,
} from './integrations/onelink/materials.ts';
import { readOneLinkSsoConfig } from './integrations/onelink/sso.ts';
import { readGenerationConfig } from './generations/config.ts';
import { createGenerationStore } from './generations/image/store.ts';
import { createPublicHttpsDownloader } from './integrations/outbound/http.ts';
import { createGenerationService } from './generations/image/service.ts';
import type { GenerationService } from './generations/image/service.ts';
import { createCreationHandler } from './creation-sessions/http.ts';
import { createCreationService } from './creation-sessions/service.ts';
import { createGenerationHandler } from './generations/image/http.ts';
import { createVideoGenerationService } from './generations/video/service.ts';
import { createVideoGenerationHandler } from './generations/video/http.ts';
import { createVideoExecutor } from './generations/video/executor.ts';
import { createVideoMaterializer, createVideoCleanup } from './generations/video/media.ts';
import { checkWanMedia } from './generations/video/wan-media.ts';
import { createVideoInputResolver } from './generations/video/inputs.ts';
import { createVideoProtocol } from './integrations/onelink/video/index.ts';
import { readAdminConfig } from './admin/config.ts';
import { createAdminStore } from './admin/store.ts';
import { createAdminService } from './admin/service.ts';
import type { AdminService } from './admin/service.ts';
import { createAdminHandler, readAdminSessionCookie } from './admin/http.ts';
import { readNotificationsConfig } from './notifications/config.ts';
import { createNotificationStore } from './notifications/store.ts';
import { createNotificationService } from './notifications/service.ts';
import { createNotificationHandler } from './notifications/http.ts';

export const name = 'mio-foundation';
const log = createLogger('app', 'plugin');
export const inject = ['webServer', 'tools'];

declare module '@deepseek-ai/cordis' {
  interface Context {
    mioConversationProjectContext: ConversationProjectContextResolver;
    mioPromptRuntime: PromptRuntime;
  }
}

class ConversationTokenMeter extends TokenMeter {
  // The parent retains sessionProjections until its conversation work drains.
  static override inject = [];
}

export interface Config {
  tokenEnv: string;
  allowedOrigins: string[];
}

export const Config = z.object({
  tokenEnv: z.string().default('MIO_API_TOKEN'),
  allowedOrigins: z.array(z.string()).default([]),
});

async function closeMioResources(...steps: Array<() => Promise<void> | undefined>): Promise<void> {
  const failures: unknown[] = [];
  for (const close of steps) {
    try {
      await close();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Mio resource cleanup failed');
}

async function closeVideoResources(
  admission: ReturnType<typeof createVideoGenerationService> | undefined,
  executor: Awaited<ReturnType<typeof createVideoExecutor>> | undefined,
): Promise<void> {
  // Each async call starts its stop synchronously and captures even a synchronous throw.
  const settled = await Promise.allSettled([
    (async () => admission?.close())(),
    (async () => executor?.close())(),
  ]);
  const failures = settled.filter((result) => result.status === 'rejected');
  if (failures.length)
    throw new AggregateError(
      failures.map((result) => result.reason),
      'Video cleanup failed',
    );
}

/** Mount foundation and configured account routes. No global model-facing tool is authorized. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  // Deny before awaiting optional dependencies, including when authentication startup fails.
  denyModelTools(ctx);
  const authConfig = readAuthConfig();
  const providerConfig = readProviderConfig();
  const materialConfig = readMaterialConfig();
  const materialAuthConfig = readMaterialAuthConfig();
  const environmentOrigin = materialAuthConfig?.publicOrigin ?? null;
  // A materials-only installation shares the media URL but does not opt into COS/assets.
  // Any partial COS configuration still reaches the existing strict asset validation.
  const materialDatabaseOnly =
    materialConfig &&
    process.env.MIO_COMPUTE_ENABLED === undefined &&
    process.env.MIO_GENERATIONS_ENABLED === undefined &&
    [
      'MIO_COS_BUCKET',
      'MIO_COS_REGION',
      'MIO_COS_SECRET_ID',
      'MIO_COS_SECRET_KEY',
      'MIO_COS_SESSION_TOKEN',
    ].every((key) => process.env[key] === undefined);
  const assetConfig = readAssetConfig(
    materialDatabaseOnly ? { ...process.env, MIO_ASSETS_DATABASE_URL: undefined } : process.env,
  );
  const mediaGcConfig = assetConfig && readMediaGcConfig(assetConfig);
  const computeConfig = readComputeConfig();
  const conversationConfig = readConversationConfig(process.env, Boolean(providerConfig));
  const generationConfig = readGenerationConfig();
  const adminConfig = readAdminConfig(process.env, authConfig?.origins);
  const notificationsConfig = readNotificationsConfig();
  if (notificationsConfig && !authConfig)
    throw new Error('NOTIFICATIONS_CONFIG: authentication required');
  const oneLinkSsoConfig = readOneLinkSsoConfig();
  const rabbitmqMonitorConfig = adminConfig ? readRabbitmqMonitorConfig() : undefined;
  const redisMonitorConfig = adminConfig ? readRedisMonitorConfig() : undefined;
  const imageEnabled = Boolean(generationConfig);
  if (oneLinkSsoConfig && !authConfig)
    throw new Error('ONELINK_SSO_CONFIG: authentication required');
  if (adminConfig && (!authConfig || !providerConfig))
    throw new Error('ADMIN_CONFIG: authentication and providers required');
  if (materialConfig && (!authConfig || !providerConfig))
    throw new Error('MATERIAL_CONFIG: authentication and providers required');
  if (generationConfig && (!authConfig || !assetConfig || !providerConfig))
    throw new Error('GENERATION_CONFIG: authentication, assets and providers are required');
  const handler = createHandler({
    token: process.env[config.tokenEnv] ?? '',
    allowedOrigins: config.allowedOrigins,
    instanceId: createId(),
    sessions: Boolean(conversationConfig),
  });

  if (conversationConfig && !authConfig)
    throw new Error('CONVERSATION_CONFIG: authentication required');
  if (providerConfig && !authConfig) throw new Error('PROVIDER_CONFIG: authentication required');
  if (assetConfig && !authConfig) throw new Error('ASSET_CONFIG: authentication required');
  if (computeConfig && (!authConfig || !assetConfig))
    throw new Error('COMPUTE_CONFIG: authentication and assets required');
  const backend = readAuthRateLimitBackend();
  if (backend === 'redis' && !authConfig)
    throw new Error('AUTH_CONFIG: authentication is required for Redis rate limiting');
  if (authConfig) {
    const deletionRef: { current?: AccountDeletionRuntime } = {};
    const closeDeletion = () => deletionRef.current?.close();
    let drama: ReturnType<typeof createDramaService> | undefined;
    const closeDrama = () => drama?.close();
    let videoAccountDrain: ((owner: string) => Promise<void>) | undefined;
    let admin: AdminService | undefined;
    let notifications: ReturnType<typeof createNotificationService> | undefined;
    let creationLogs: Awaited<ReturnType<typeof createCreationLogStore>> | undefined;
    let creationDelivery: ReturnType<typeof startAudioCreationDelivery> | undefined;
    const closeCreationLogs = () =>
      closeMioResources(
        closeDeletion,
        () => creationDelivery?.close(),
        () => creationLogs?.close(),
      );
    const getAuthPolicy = (): AuthRuntimePolicy =>
      admin?.getAuthPolicy() ?? {
        emailPasswordEnabled: authConfig.emailPasswordEnabled,
        smsMode: 'live',
        smsBypassCode: null,
      };
    const defaultOneLinkClientName = oneLinkSsoConfig?.clientName ?? 'miioo';
    const getOneLinkSsoPolicy: OneLinkSsoPolicyReader = () =>
      admin?.getOneLinkSsoPolicy() ?? {
        enabled: false,
        clientName: defaultOneLinkClientName,
        allowedClientIds: resolveAllowedOneLinkClientIds(defaultOneLinkClientName, null, null),
      };
    const redisConfig = backend === 'redis' ? readRedisConfig() : undefined;
    const deadline = monotonicMs() + 5000;
    const redis = redisConfig ? await createRedisResource(redisConfig, deadline) : undefined;
    let auth;
    try {
      const rateLimit =
        redis && (await createRedisRateLimit(redis, redisConfig!.namespace, deadline));
      auth = await createAuthentication(authConfig, rateLimit, undefined, getAuthPolicy, {
        ...(oneLinkSsoConfig ? { config: oneLinkSsoConfig } : {}),
        getPolicy: getOneLinkSsoPolicy,
      });
      const acquired = auth;
      ctx.effect(() => async () => {
        await closeMioResources(
          closeDeletion,
          closeDrama,
          () => acquired.close(),
          () => redis?.close(),
        );
      });
    } catch (error) {
      // The fiber may have been disposed while either dependency was connecting.
      await Promise.all([auth?.close(), redis?.close()]);
      throw error;
    }
    let conversations: ConversationService | undefined;
    if (notificationsConfig) {
      const store = await createNotificationStore(notificationsConfig.databaseURL);
      try {
        const acquired = (notifications = createNotificationService(store, (actor, action, id) => {
          if (!admin) throw new Error('ADMIN_UNAVAILABLE');
          return admin.recordAnnouncementOperation(actor, action, id);
        }));
        ctx.effect(() => () => closeMioResources(closeDeletion, () => acquired.close()));
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/announcements',
            handler: createNotificationHandler(acquired, auth.identity, authConfig.origins),
          }),
        );
      } catch (error) {
        await (notifications ? notifications.close() : store.close());
        throw error;
      }
    }
    let generations: GenerationService | undefined;
    let videoGenerations: ReturnType<typeof createVideoGenerationService> | undefined;
    const closeWithVideo = (
      drains: Array<() => Promise<void> | undefined>,
      ...dependencies: Array<() => Promise<void> | undefined>
    ) => {
      const deletionDrain = closeDeletion();
      const dramaDrain = closeDrama();
      const video = videoGenerations?.close();
      // Cordis disposes sibling effects concurrently. Stop consumers immediately, then join
      // their drains before releasing shared dependencies, even if another consumer closes slowly.
      void video?.catch(() => {});
      void dramaDrain?.catch(() => {});
      return closeMioResources(
        () => deletionDrain,
        () => dramaDrain,
        ...drains,
        () => video,
        ...dependencies,
      );
    };
    let materials: MaterialService | undefined;
    let readMaterialSettings: AdminService['getMaterialAuthSettings'] | undefined;
    let assets: ReturnType<typeof createAssetService> | undefined;
    let assetLibrary: ReturnType<typeof createAssetLibraryService> | undefined;
    let onelinkProviders: ProviderService | undefined;
    let providers: ProviderBridge | undefined;
    let canvasStore: Awaited<ReturnType<typeof openCanvasStore>>;
    let canvasDerivatives: ReturnType<typeof startCanvasDerivatives> | undefined;
    let canvasExecutions: ReturnType<typeof startCanvasExecutions> | undefined;
    let canvasMediaExecutions: ReturnType<typeof startCanvasMediaExecutions> | undefined;
    const wakeCanvasMedia = async (id: string) => canvasMediaExecutions?.wakeDownstream(id);
    let canvasMedia: CanvasMediaPorts = {};
    let canvasComputeMedia: CanvasMediaPorts['media'];
    let canvasTextExecutions: ReturnType<typeof startCanvasTextExecutions> | undefined;
    let canvasText: CanvasTextPorts | undefined;
    let storage: Awaited<ReturnType<typeof createStorageAccounting>> | undefined;
    let storageWorker: ReturnType<typeof startStorageReconciliation> | undefined;
    let mediaGcWorker: ReturnType<AssetStore['startMediaGc']> | undefined;
    let storageClosing: Promise<void> | undefined;
    const getStoragePolicy = () => (admin ? admin.getStoragePolicy() : defaultStoragePolicy);
    const closeStorage = () =>
      (storageClosing ??= (async () => {
        await closeDeletion();
        await mediaGcWorker?.close();
        await storageWorker?.close();
        await storage?.close();
      })());
    const syncAvatarHolder = (owner: string) =>
      storage?.store.replaceHolder(owner, async () => {
        const avatarAssetId = await auth.avatarAssetId(owner);
        return {
          type: 'avatar',
          id: owner,
          assetIds: avatarAssetId ? [avatarAssetId] : [],
        };
      }) ?? Promise.resolve();
    const syncStorageHolders = (owner: string, id: string, read: () => Promise<string[]>) =>
      storage?.store.replaceHolder(owner, async () => ({
        type: 'conversation',
        id,
        assetIds: await read(),
      })) ?? Promise.resolve();
    let derivatives: ReturnType<typeof startAssetDerivatives> | undefined;
    const derivativesEnabled = Boolean(computeConfig);
    const wakeDerivatives = () => derivatives?.wake();
    let audio: AudioJobService | undefined;
    let audioAssetDelivery: ReturnType<typeof startAudioAssetDelivery> | undefined;
    const closeAudioAssetDelivery = () => audioAssetDelivery?.close();
    let assetResources: { store: AssetStore; objects: AssetObjectStore } | undefined;
    let vision: ReturnType<typeof createConversationVision> | undefined;
    if (process.env.MIO_LEGACY_PROJECTS_ENABLED === 'true') {
      const projects = await openLegacyProjects(
        authConfig.databaseURL,
        auth.identity,
        authConfig.origins,
        process.env.MIO_REHEARSAL_MEDIA_ROOT,
      );
      ctx.effect(() => () => projects.close());
      for (const path of [
        '/api/projects',
        '/api/assets',
        '/api/canvas-documents',
        '/api/models',
        '/api/providers',
        '/api/notifications',
        '/api/announcements',
        '/api/users/me/storage-usage',
      ])
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path,
            handler: projects.handler,
          }),
        );
    }
    const authHandler = createAuthHandler(
      authConfig,
      auth,
      (identity, assetId) =>
        assets?.verifyAvatar(identity, assetId) ?? Promise.resolve('unavailable'),
      getAuthPolicy,
      {
        accountDeleted: (owner, finalizedAt) =>
          deletionRef.current?.wake(owner, new Date(finalizedAt)),
        hasEnabledProvider: async (identity) =>
          (await onelinkProviders?.get(identity))?.enabled ?? false,
        avatarChanged: syncAvatarHolder,
        avatarProtect: (owner, assetId) =>
          storage!.store.protectHolder(owner, {
            type: 'avatar',
            id: owner,
            assetIds: [assetId],
          }),
        ...(assetConfig && {
          avatarUrl: (identity, assetId) => assets!.avatarUrl(identity, assetId),
        }),
        normalizeAvatar: (identity, sourceAssetId) => {
          if (!assets) throw new Error('ASSET_UNAVAILABLE');
          return assets.normalizeAvatar(identity, sourceAssetId);
        },
      },
    );
    if (assetConfig) {
      // Opening the canvas store starts its copy worker. Check installation at request time
      // so the asset schema is validated before that worker can consume queued operations.
      const store = await createAssetStore(
        assetConfig.databaseURL,
        derivativesEnabled,
        (client, owner, canvasId) => canvasStore && checkUploadCanvas(client, owner, canvasId),
      );
      try {
        storage = await createStorageAccounting(assetConfig.databaseURL, getStoragePolicy);
        const objects = createCosStorage(assetConfig);
        assetResources = { store, objects };
        const acquired = (assets = createAssetService(store, objects, wakeDerivatives));
        const libraryStore = await createAssetLibraryStore(
          assetConfig.databaseURL,
          derivativesEnabled,
        );
        const library = (assetLibrary = createAssetLibraryService(
          libraryStore,
          objects,
          derivativesEnabled,
          true,
          wakeDerivatives,
          providerConfig ? () => onelinkProviders!.enabledInputTypes() : undefined,
          async (owner, jobIds) =>
            onelinkProviders?.audioStore.voiceSnapshotsByJobIds(owner, jobIds) ?? new Map(),
        ));
        canvasStore = await openCanvasStore(assetConfig.databaseURL, Boolean(computeConfig));
        const canvas = canvasStore;
        vision = createConversationVision(acquired.readVisionSource);
        ctx.effect(
          () => () =>
            closeWithVideo(
              [
                () => conversations?.close(),
                () => materials?.close(),
                () => audio?.close(),
                closeAudioAssetDelivery,
                () => derivatives?.close(),
                () => canvasDerivatives?.close(),
                () => canvasExecutions?.close(),
                () => canvasMediaExecutions?.close(),
                () => canvasTextExecutions?.close(),
                () => canvas?.close(),
                () => library.close(),
                closeStorage,
              ],
              () => acquired.close(),
            ),
        );
        if (canvas) {
          const handler = createCanvasHandler(
            createCanvasService(
              canvas,
              () => Boolean(generations),
              () => {
                canvasExecutions?.wake();
                canvasMediaExecutions?.wake();
                canvasTextExecutions?.wake();
              },
              objects,
              () => canvasText,
              (id) => canvasTextExecutions?.cancelLocal(id),
              () => canvasMedia,
              () => providers,
            ),
            auth.identity,
            authConfig.origins,
            library,
          );
          for (const path of [
            '/api/v1/canvas-projects',
            '/api/v1/canvases',
            '/api/v1/canvas-project-imports',
            '/api/v1/canvas-operations',
            '/api/v1/canvas-shares',
          ]) {
            ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path, handler }));
          }
        }
        const libraryHandler = createAssetLibraryHandler(
          canvas ? withCanvasAssetResolution(library, canvas, objects) : library,
          auth.identity,
          authConfig.origins,
        );
        for (const path of [
          '/api/v1/asset-history',
          '/api/v1/asset-history/deletions',
          '/api/v1/asset-history/clear',
          '/api/v1/assets/resolve',
          '/api/v1/downloads/resolve',
          '/api/v1/downloads/manifest',
          '/api/v1/recycle-bin',
          '/api/v1/recycle-bin/restores',
          '/api/v1/recycle-bin/purges',
          '/api/v1/recycle-bin/empty',
        ]) {
          ctx.effect(() =>
            ctx.webServer.register({ kind: 'exact', path, handler: libraryHandler }),
          );
        }
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/personal-library',
            handler: createPersonalLibraryHandler(
              libraryStore.personal,
              auth.identity,
              authConfig.origins,
              library.uploads,
            ),
          }),
        );
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/assets',
            handler: createAssetHandler(acquired, auth.identity, authConfig.origins),
          }),
        );
      } catch (error) {
        await closeMioResources(
          () => canvasStore?.close(),
          () => assetLibrary?.close(),
          closeStorage,
          () => (assets ? assets.close() : store.close()),
        );
        throw error;
      }
    }
    let prompts: PromptRuntime | undefined;
    let compute: ReturnType<typeof createComputeService> | undefined;
    if (computeConfig && assetConfig && assetResources) {
      const store = await createComputeStore(
        assetConfig.databaseURL,
        derivativesEnabled,
        wakeDerivatives,
      );
      let ownedCompute: ReturnType<typeof createComputeService> | undefined;
      try {
        const acquired =
          (compute =
          ownedCompute =
            createComputeService(
              store,
              assetResources.objects,
              computeConfig,
              async (attempt, result) => {
                if (!deletionRef.current?.gc)
                  throw new Error('ACCOUNT_DELETION_CLEANUP_UNAVAILABLE');
                await reclaimDeletedTranscode(attempt, result, deletionRef.current!.gc);
              },
            ));
        // Parent/child effects may unload concurrently: drain conversations before closing compute.
        ctx.effect(
          () => () => closeWithVideo([() => conversations?.close()], () => acquired.close()),
        );
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/compute',
            handler: createComputeHandler(acquired, auth.identity, authConfig.origins),
          }),
        );
      } catch (error) {
        await (ownedCompute ? ownedCompute.close() : store.close());
        throw error;
      }
    }
    let media: ReturnType<typeof createMediaService> | undefined;
    if (computeConfig && assetConfig && assetResources) {
      const store = await createMediaStore(
        assetConfig.databaseURL,
        wakeCanvasMedia,
        derivativesEnabled,
        wakeDerivatives,
      );
      try {
        const acquired = (media = createMediaService(
          store,
          assetResources.objects,
          computeConfig,
          async (attempt, result, signal) => {
            if (!deletionRef.current?.gc) throw new Error('ACCOUNT_DELETION_CLEANUP_UNAVAILABLE');
            await reclaimDeletedMedia(
              attempt,
              result,
              assetResources!.objects,
              deletionRef.current!.gc,
              signal,
            );
          },
        ));
        derivatives = startAssetDerivatives(assetResources.store, acquired);
        if (canvasStore) {
          canvasComputeMedia = acquired;
          canvasDerivatives = startCanvasDerivatives(canvasStore, acquired);
        }
        ctx.effect(() => () => {
          const scheduler = derivatives?.close();
          const canvasScheduler = canvasDerivatives?.close();
          return closeMioResources(
            closeDrama,
            () => scheduler,
            () => canvasScheduler,
            () => canvasMediaExecutions?.close(),
            () => acquired.close(),
          );
        });
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/compute/media',
            handler: createMediaHandler(acquired, auth.identity, authConfig.origins),
          }),
        );
      } catch (error) {
        const scheduler = derivatives?.close();
        await closeMioResources(
          () => canvasDerivatives?.close(),
          () => (media ? media.close() : store.close()),
          () => scheduler,
        );
        throw error;
      }
    }
    let computeOps:
      | {
          view: WorkerObservabilityQueries;
          control: WorkerControlStore;
          wake: () => void;
        }
      | undefined;
    if (computeConfig?.workerInstances?.length && assetConfig) {
      const pools = await openWorkerObservabilityPools(assetConfig.databaseURL);
      let telemetry: ReturnType<typeof startWorkerObservability> | undefined;
      try {
        const instances = computeConfig.workerInstances;
        const observations = new WorkerObservabilityStore(pools.write, instances);
        const control = adminConfig ? new WorkerControlStore(pools.write, instances) : undefined;
        const ownedTelemetry = (telemetry = startWorkerObservability(
          (stop) =>
            ComputeBroker.connect(
              computeConfig.brokerURL,
              computeConfig.brokerUser,
              computeConfig.expectedResultUser,
              stop,
              computeConfig.workerUsers,
            ),
          observations,
          control,
        ));
        ctx.effect(
          () => () =>
            closeMioResources(
              () => ownedTelemetry.close(),
              () => pools.close(),
            ),
        );
        if (adminConfig && control) {
          computeOps = {
            view: new WorkerObservabilityQueries(pools.read, instances),
            control,
            wake: ownedTelemetry.wake,
          };
        }
      } catch (error) {
        await closeMioResources(
          () => telemetry?.close(),
          () => pools.close(),
        );
        throw error;
      }
    }
    if (providerConfig) {
      const store = await createProviderStore(providerConfig, wakeCanvasMedia);
      let ownedProviders: ProviderService | undefined;
      let customProviders: CustomProviderStore | undefined;
      let providerClosing: Promise<void> | undefined;
      // Both normal teardown and startup failure join the same drain before touching the pool.
      const closeProviders = () =>
        (providerClosing ??= closeMioResources(
          closeDrama,
          closeAudioAssetDelivery,
          () => canvasTextExecutions?.close(),
          () => prompts?.close(),
          () => providers?.voices.close(),
          () => customProviders?.close(),
          () => (ownedProviders ? ownedProviders.close() : store.close()),
        ));
      try {
        if (materialConfig && !adminConfig)
          readMaterialSettings = await store.materialAuthSettingsReader(environmentOrigin);
        const videoRuntime = Boolean(
          generationConfig?.videoEnabled && assetConfig && computeConfig,
        );
        const onelink =
          (onelinkProviders =
          ownedProviders =
            createProviderService(store, providerConfig, undefined, videoRuntime));
        const custom = (customProviders = await createCustomProviderStore(providerConfig));
        const acquired = (providers = createProviderBridge(
          onelink,
          store,
          custom,
          Boolean(providerConfig.catalogWhitelist),
          videoRuntime,
        ));
        prompts = createPromptRuntime({
          async callModel(request) {
            await acquired.assertNewDispatch(request.snapshot);
            return callPromptModel(request);
          },
          recordVerification: (ownerId, snapshot, evidence) =>
            acquired.recordVerification({ userId: ownerId }, snapshot, evidence),
        });
        if (canvasStore) {
          canvasText = { runtime: prompts, provider: acquired };
          canvasTextExecutions = startCanvasTextExecutions(canvasStore, canvasText);
        }
        if (computeConfig && assetResources) {
          audio = createAudioJobService(
            onelink.audioStore,
            acquired,
            assetResources.objects,
            createAudioMediaClient(computeConfig),
            assetResources.store,
          );
        }
        if (assetResources) {
          const mediaAssets = assetResources.store;
          audioAssetDelivery = startAudioAssetDelivery(
            onelink.audioStore.assetOutbox,
            (eventId, event) => mediaAssets.applyAudioAssetEvent(eventId, event),
          );
        }
        const ownedAudio = audio;
        // Parent/child effects may unload concurrently: explicitly join admission and run teardown.
        ctx.effect(
          () => () =>
            closeWithVideo(
              [
                () => canvasTextExecutions?.close(),
                () => prompts!.close(),
                closeCreationLogs,
                () => notifications?.close(),
                () => admin?.close(),
                () => conversations?.close(),
              ],
              () => generations?.close(),
              () => materials?.close(),
              () => ownedAudio?.close(),
              closeProviders,
            ),
        );
        // Cordis waits for service dependents before running this fiber's effects.
        // Stop admission at retirement, while admitted observations still own their provider pool.
        const ownedPrompts = prompts;
        ctx.on('internal/status', (fiber, previous) => {
          // Cordis 4.1 ACTIVE is 2; its const enum has no JavaScript export.
          if (fiber === ctx.fiber && previous === 2) void ownedPrompts.close();
        });
        ctx.provide('mioPromptRuntime', prompts);
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/providers/onelink',
            handler: createProviderHandler(acquired, auth.identity, authConfig.origins),
          }),
        );
        const customHandler = createCustomProviderHandler(
          custom,
          auth.identity,
          authConfig.origins,
          { ...acquired, audioGenerationEnabled: Boolean(ownedAudio) },
        );
        for (const path of ['/api/v1/providers', '/api/v1/providers/models'])
          ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, handler: customHandler }));
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/providers/custom',
            handler: customHandler,
          }),
        );
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/audio',
            handler: createAudioHandler(
              acquired,
              auth.identity,
              authConfig.origins,
              ownedAudio,
              assetResources?.objects,
            ),
          }),
        );
      } catch (error) {
        try {
          await closeMioResources(
            () => canvasTextExecutions?.close(),
            () => prompts?.close(),
            () => audio?.close(),
            closeProviders,
          );
        } catch (failure) {
          throw new AggregateError([error, failure], 'Provider startup cleanup failed');
        }
        throw error;
      }
    }
    let examplesAdmin: HomeExamples['management'] | undefined;
    if (assetResources) {
      const { pool } = assetResources.store;
      await checkHomeExamplesSchema(pool);
      const examples = createHomeExamples({
        pool,
        objects: assetResources.objects,
        resolveModelNames: onelinkProviders?.resolveModelNames,
        privateVoiceLabels: onelinkProviders?.privateVoiceLabels,
        resolveVoiceNames: onelinkProviders?.resolveVoiceNames,
        voices:
          onelinkProviders?.exampleVoices ??
          (async () => {
            throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'VOICE_UNAVAILABLE');
          }),
        media,
      });
      examplesAdmin = examples.management;
      ctx.effect(() => () => examples.close());
      ctx.effect(() =>
        ctx.webServer.register({
          kind: 'prefix',
          path: '/api/v1/home-examples',
          handler: createHomeExamplesHandler(examples, auth.identity, authConfig.origins),
        }),
      );
    }
    if (adminConfig && onelinkProviders && providerConfig) {
      const store = await createAdminStore(adminConfig, oneLinkSsoConfig?.environment);
      let ownedAdmin: AdminService | undefined;
      try {
        const acquired =
          (admin =
          ownedAdmin =
            createAdminService(
              store,
              onelinkProviders,
              providerConfig,
              undefined,
              {
                probeRabbitmq: () => probeRabbitmqMetrics(rabbitmqMonitorConfig),
                probeRedis: () => probeRedisMetrics(redisMonitorConfig),
              },
              {
                emailPasswordEnabled: authConfig.emailPasswordEnabled,
                smsProviderConfigured: Boolean(authConfig.sms),
              },
              {
                ...(oneLinkSsoConfig ? { config: oneLinkSsoConfig } : {}),
                authBaseURL: authConfig.baseURL,
              },
              { read: readCustomProviderPolicy, write: writeCustomProviderPolicy },
              { available: Boolean(materialConfig), environmentOrigin },
              audio?.preparePreview,
              assetResources?.objects,
            ));
        ctx.effect(
          () => () =>
            closeMioResources(
              closeCreationLogs,
              () => notifications?.close(),
              () => acquired.close(),
            ),
        );
        const computeHandler = computeOps
          ? createComputeOpsHandler(
              computeOps.view,
              computeOps.control,
              async (headers) => {
                const principal = await acquired.authenticate(
                  readAdminSessionCookie(headers.get('cookie')),
                );
                return principal
                  ? {
                      id: principal.admin.id,
                      username: principal.admin.username,
                      sessionId: principal.sessionId,
                    }
                  : null;
              },
              adminConfig.allowedOrigins,
              computeOps.wake,
            )
          : undefined;
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/admin',
            handler: createAdminHandler(
              {
                ...acquired,
                async updateStorageSettings(...args) {
                  const saved = await acquired.updateStorageSettings(...args);
                  try {
                    await storage?.store.updatePolicy();
                  } catch {
                    // The admin transaction is already committed. Existing background work repairs
                    // the projection; usage reads reject a mismatched version until it catches up.
                    log.warn('STORAGE_POLICY_PROJECTION_UNAVAILABLE');
                  }
                  return saved;
                },
              },
              adminConfig.allowedOrigins,
              computeHandler,
              notifications,
              auth,
              examplesAdmin,
            ),
          }),
        );
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'exact',
            path: '/api/v1/site-display',
            handler: acquired.createPublicSiteDisplayHandler(authConfig.origins),
          }),
        );
      } catch (error) {
        await (ownedAdmin ? ownedAdmin.close() : store.close());
        throw error;
      }
    }
    if (materialConfig && onelinkProviders) {
      const readSettings = admin?.getMaterialAuthSettings ?? readMaterialSettings;
      const store = await createMaterialStore(
        materialConfig.databaseURL,
        Boolean(materialAuthConfig || readSettings),
      );
      let acquired: MaterialService | undefined;
      let authentication: ReturnType<typeof createMaterialAuthService> | undefined;
      try {
        if (materialAuthConfig || readSettings)
          authentication = createMaterialAuthService(
            store.authentication,
            onelinkProviders,
            createMaterialAuthUpstream(),
            environmentOrigin,
            readSettings,
          );
        materials = acquired = createMaterialService(
          store,
          onelinkProviders,
          createMaterialUpstream(),
          assets,
          () => authentication?.close() ?? Promise.resolve(),
        );
        const owned = acquired;
        ctx.effect(() => async () => {
          await closeMioResources(closeDeletion, () => owned.close());
        });
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/materials',
            handler: createMaterialHandler(
              owned,
              auth.identity,
              authConfig.origins,
              authentication,
            ),
          }),
        );
      } catch (error) {
        const failures: unknown[] = [error];
        if (!acquired) {
          try {
            await authentication?.close();
          } catch (failure) {
            failures.push(failure);
          }
        }
        try {
          await (acquired ? acquired.close() : store.close());
        } catch (failure) {
          failures.push(failure);
        }
        if (failures.length > 1)
          throw new AggregateError(failures, 'Material startup cleanup failed');
        throw error;
      }
    }
    if (generationConfig && assetConfig && assetResources) {
      const store = await createGenerationStore(
        assetConfig.databaseURL,
        (contextType) => {
          if (contextType === 'drama_subject' || contextType === 'drama_shot')
            drama?.wake('dispatch');
        },
        {
          image: async (id) => canvasExecutions?.wakeDownstream(id),
          video: wakeCanvasMedia,
        },
        derivativesEnabled,
        wakeDerivatives,
      );
      let ownedGenerations: GenerationService | undefined;
      let videoAdmission: ReturnType<typeof createVideoGenerationService> | undefined;
      let videoExecutor: Awaited<ReturnType<typeof createVideoExecutor>> | undefined;
      let videoInputs: ReturnType<typeof createVideoInputResolver> | undefined;
      let videoDownloader: ReturnType<typeof createPublicHttpsDownloader> | undefined;
      let videoClosing: Promise<void> | undefined;
      const closeVideo = () =>
        (videoClosing ??= closeMioResources(
          () => closeVideoResources(videoAdmission, videoExecutor),
          () => videoDownloader?.close(),
        ));
      try {
        const acquired =
          (generations =
          ownedGenerations =
            await createGenerationService(
              store,
              assetResources.objects,
              generationConfig,
              () => providers,
            ));
        if (canvasStore) canvasExecutions = startCanvasExecutions(canvasStore, acquired);
        const videoStore = store.videoStore();
        if (compute && generationConfig.videoEnabled) {
          const { store: assetStore, objects } = assetResources;
          const probe = compute.probeVideo;
          const inputs = (videoInputs = createVideoInputResolver(assetStore, objects));
          videoDownloader = createPublicHttpsDownloader();
          videoExecutor = await createVideoExecutor(
            videoStore,
            () => providers,
            await createVideoMaterializer(
              objects,
              generationConfig.dataDirectory,
              probe,
              videoDownloader.download,
            ),
            {
              protocol: createVideoProtocol,
              ...(media ? { media } : {}),
              cleanup: createVideoCleanup(objects, generationConfig.dataDirectory),
              references: async (row, signal) => {
                if (row.route_snapshot.route.driver === 'wanxiang-videos')
                  await checkWanMedia(media, row.owner_id, row.id, row.command, signal);
                return inputs.resolve(
                  row.owner_id,
                  row.command.inputSnapshot,
                  signal,
                  row.command.inputObjects,
                );
              },
            },
            generationConfig.dataDirectory,
          );
        }
        videoAccountDrain = videoExecutor?.drainAccount;
        const admission = (videoAdmission = createVideoGenerationService(
          videoStore,
          () => providers,
          videoExecutor,
          videoInputs?.inspect,
          materials,
        ));
        const ownedVideoGenerations = (videoGenerations = {
          ...admission,
          close: closeVideo,
        });
        ctx.effect(
          () => () =>
            closeWithVideo([() => conversations?.close(), () => canvasExecutions?.close()], () =>
              acquired.close(),
            ),
        );
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/compute/images',
            handler: createGenerationHandler(acquired, auth.identity, authConfig.origins),
          }),
        );
        const creation = await createCreationService(
          store.pool,
          acquired,
          ownedVideoGenerations,
          audio ?? {
            workbenchJobs: (owner, ids) =>
              readWorkbenchJobs(onelinkProviders!.audioStore, owner, ids),
          },
          assetLibrary!,
          assetResources.objects,
          media,
        );
        const creationHandler = createCreationHandler(creation, auth.identity, authConfig.origins);
        for (const path of ['/api/v1/creation/sessions', '/api/v1/creation/turns']) {
          ctx.effect(() =>
            ctx.webServer.register({ kind: 'prefix', path, handler: creationHandler }),
          );
        }
        const videoHandler = createVideoGenerationHandler(
          ownedVideoGenerations,
          auth.identity,
          authConfig.origins,
        );
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/compute/video-capabilities',
            handler: videoHandler,
          }),
        );
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/compute/videos',
            handler: videoHandler,
          }),
        );
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/generations/videos',
            handler: videoHandler,
          }),
        );
      } catch (error) {
        try {
          await closeMioResources(
            closeVideo,
            () => canvasExecutions?.close(),
            () => (ownedGenerations ? ownedGenerations.close() : store.close()),
          );
        } catch (failure) {
          throw new AggregateError([error, failure], 'Generation startup cleanup failed');
        }
        throw error;
      }
    }
    if (canvasStore) {
      canvasMedia = {
        video: generationConfig?.videoEnabled && compute ? videoGenerations : undefined,
        audio,
        media: canvasComputeMedia,
      };
      canvasMediaExecutions = startCanvasMediaExecutions(canvasStore, canvasMedia);
    }
    // Publish a single creation feed only when all three production paths and retention policy exist.
    if (
      admin &&
      onelinkProviders &&
      audio &&
      assetConfig &&
      assetResources &&
      generationConfig?.videoEnabled &&
      computeConfig
    ) {
      const policy = admin;
      const store = await createCreationLogStore(
        assetConfig.databaseURL,
        () => policy.getCreationLogRetentionDays(),
        { downloadName, signDownload: assetResources.objects.downloadUrl },
      );
      creationLogs = store;
      try {
        creationDelivery = startAudioCreationDelivery(
          onelinkProviders.audioStore.creationOutbox,
          store.receiveAudio,
        );
        ctx.effect(() => closeCreationLogs);
        ctx.effect(() =>
          ctx.webServer.register({
            kind: 'prefix',
            path: '/api/v1/notifications',
            handler: createCreationLogHandler(store, auth.identity, authConfig.origins),
          }),
        );
      } catch (error) {
        await closeCreationLogs();
        throw error;
      }
    }
    if (conversationConfig) {
      if (!ctx.get('mioKernel')) throw new Error('CONVERSATION_CONFIG: DSH kernel required');
      await ctx.plugin({
        name: 'mio-conversations',
        inject: [
          'mioKernel',
          'llm',
          'webServer',
          'agents',
          'sessions',
          'sessionProjections',
          'systemPrompt',
        ],
        async apply(conversationCtx: Context) {
          const audioTools =
            conversationConfig.byok && audio ? { ...audio, clone: audio.cloneFromTool } : undefined;
          let acquired: ConversationService | undefined;
          let http: ReturnType<typeof createConversationHandler> | undefined;
          // Keep the plugin on the parent's retained service scope. A child with its
          // own required injections may otherwise unload when those services begin
          // shutting down, before the parent has drained history and active turns.
          const policies = conversationCtx.plugin({
            name: 'mio-conversation-policies',
            async apply(policyCtx: Context) {
              applyConversationPolicies(policyCtx);
              imageOffload.apply(policyCtx);
              await Promise.all([
                policyCtx.plugin(ConversationTokenMeter),
                policyCtx.plugin(ToolResultPruner),
              ]);
            },
          });
          const titles = installConversationTitles(conversationCtx);
          // Cordis unloads sibling effects concurrently. Adopt both disposers so
          // the policies and title service outlive every conversation agent.
          conversationCtx.effect(function* () {
            yield titles.dispose;
            yield policies.dispose;
            yield async () => {
              const failures: unknown[] = [];
              await Promise.resolve(closeDeletion()).catch((error) => failures.push(error));
              try {
                http?.close();
              } catch (error) {
                failures.push(error);
              }
              try {
                await acquired?.close();
              } catch (error) {
                failures.push(error);
              }
              if (failures.length) {
                const retired = await Promise.allSettled([policies.dispose(), titles.dispose()]);
                for (const result of retired)
                  if (result.status === 'rejected') failures.push(result.reason);
                throw new AggregateError(failures, 'Conversation cleanup failed');
              }
            };
          });
          await Promise.all([policies, titles]);
          const store = await createConversationStore(conversationConfig.databaseURL, (id) =>
            conversationCtx.mioKernel.assertSessionSettled(id),
          );
          try {
            const imageTools: ConversationImageTools | undefined =
              imageEnabled && generations && providers
                ? {
                    listModels: (actor) => providers.listImageModels(actor),
                    createImage: (actor, requestId, modelRef, parameters, signal) =>
                      generations.createImage(actor, requestId, modelRef, parameters, { signal }),
                    getImage: (actor, jobId) => generations.getImage(actor, jobId),
                  }
                : undefined;
            const conversationVideoTools: ConversationVideoTools | undefined =
              videoGenerations && providers && generationConfig?.videoEnabled && computeConfig
                ? {
                    listModels: async (actor) => {
                      const catalog = await providers.models(actor, 'video');
                      return catalog.items.map((item) => ({
                        modelRef: item.modelRef,
                        modelId: item.modelId ?? item.modelKey,
                        name: item.name ?? item.modelId ?? item.modelKey,
                        vendor: item.video.adaptation?.vendor ?? 'OneLink',
                        available: item.video.runnable,
                        unavailableReason: item.video.unavailableReason,
                        supportedModes: item.video.modes,
                      }));
                    },
                    createVideo: (actor, request, signal) =>
                      videoGenerations
                        .createFromTool(actor, request, signal)
                        .then((result) => result.job),
                    getVideo: (actor, jobId) => videoGenerations.get(actor, jobId),
                    recoverVideo: (actor, jobId) => videoGenerations.recover(actor, jobId),
                  }
                : undefined;
            const ownedConversations =
              (conversations =
              acquired =
                createConversationService(
                  store,
                  createDshConversationEngine(
                    conversationCtx,
                    conversationConfig,
                    imageTools,
                    vision,
                    audioTools,
                    conversationVideoTools,
                  ),
                  providers,
                  vision,
                  async (lookup) => {
                    const resolve = conversationCtx.get('mioConversationProjectContext');
                    return resolve ? resolve(lookup) : null;
                  },
                  audioTools,
                  syncStorageHolders,
                  storage && {
                    strict: (owner, id, assetIds) =>
                      storage!.store.protectHolder(owner, {
                        type: 'conversation',
                        id,
                        assetIds,
                      }),
                    available: (owner, id, assetIds) =>
                      storage!.store.protectAvailableConversationAssets(owner, id, assetIds),
                  },
                ));
            const ownedHttp = (http = createConversationHandler(
              ownedConversations,
              auth.identity,
              authConfig.origins,
            ));
            conversationCtx.effect(() =>
              conversationCtx.webServer.register({
                kind: 'prefix',
                path: '/api/v1/conversations',
                handler: ownedHttp.handler,
              }),
            );
          } catch (error) {
            const failures: unknown[] = [error];
            try {
              http?.close();
            } catch (failure) {
              failures.push(failure);
            }
            try {
              await (acquired ? acquired.close() : store.close());
            } catch (failure) {
              failures.push(failure);
            }
            if (failures.length === 1) throw error;
            throw new AggregateError(failures, 'Conversation startup cleanup failed');
          }
        },
      });
    }
    if (assetConfig) {
      const store = await createDramaStore(
        assetConfig.databaseURL,
        async (ownerId, voiceRef, use) => {
          if (!providers)
            throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'VOICE_UNAVAILABLE');
          const voice = await providers.voices.get(ownerId, voiceRef);
          // Ownership checks still apply. An unavailable legacy, private or
          // custom voice must keep the existing validation behavior.
          if (use === 'retain-official' && 'modelRefs' in voice && Array.isArray(voice.modelRefs))
            return;
          if (!voice.available || !voice.generationAvailable)
            throw new DramaError(HTTP_STATUS.CONFLICT, 'VOICE_UNAVAILABLE');
        },
        async (ownerId, materialId) => {
          if (!materials)
            throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'MATERIAL_UNAVAILABLE');
          const material = await materials.material(
            { userId: ownerId, sessionId: 'drama-binding' },
            materialId,
          );
          if (material.state !== 'active' || material.assetType !== 'image')
            throw new DramaError(HTTP_STATUS.CONFLICT, 'MATERIAL_NOT_ACTIVE');
        },
      );
      if (store) {
        const runtime = prompts;
        const acquired = (drama = createDramaService(store, {
          ...(runtime === undefined ? {} : { runtime }),
          ...(providers === undefined ? {} : { providers }),
          conversations: () => conversations,
          images: () => generations,
          ...(admin ? { subjectImageConcurrency: admin.getSubjectImageConcurrency } : {}),
          audio: () => audio,
          speechRecords: () => onelinkProviders?.audioStore.speechRecords,
          voiceReferenceAssets: () =>
            audio?.voiceReferenceAssets ?? onelinkProviders?.audioStore.voiceReferenceAssets,
          videos: () =>
            videoGenerations && providers && generationConfig?.videoEnabled && computeConfig
              ? videoGenerations
              : undefined,
          media: () => media,
          objects: () => assetResources?.objects,
          library: () => assetLibrary,
        }));
        ctx.provide('mioConversationProjectContext', acquired.resolveContext);
        ctx.effect(() => () => closeMioResources(closeDeletion, closeDrama));
        const handler = createDramaHandler(acquired, auth.identity, authConfig.origins);
        for (const path of [
          '/api/v1/drama-projects',
          '/api/v1/drama-episodes',
          '/api/v1/drama-compositions',
          '/api/v1/drama-subjects',
          '/api/v1/drama-shots',
          '/api/v1/drama-operations',
          '/api/v1/visual-styles',
        ])
          ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path, handler }));
      }
    }
    if (storage) {
      const sources: StorageHolderSource[] = [
        {
          type: 'avatar',
          async read(owner) {
            const avatarAssetId = await auth.avatarAssetId(owner);
            return avatarAssetId ? [{ type: 'avatar', id: owner, assetIds: [avatarAssetId] }] : [];
          },
        },
      ];
      if (conversationConfig)
        sources.push({
          type: 'conversation',
          async read(owner, purpose) {
            if (!conversations) throw new Error('CONVERSATION_STORAGE_UNAVAILABLE');
            return conversations.storageHolders(owner, purpose);
          },
        });
      storageWorker = startStorageReconciliation(storage.store, sources);
      if (assetConfig && assetResources) {
        const primary = assetResources.objects;
        const gcObjects =
          mediaGcConfig === undefined
            ? primary
            : {
                ...createCosStorage(mediaGcConfig),
                hasPendingWrites: (key: string) => primary.hasPendingWrites?.(key) ?? false,
              };
        const providerAudio = onelinkProviders?.audioStore;
        const gcSources: StorageHolderSource[] = providerAudio
          ? [
              ...sources,
              {
                type: 'audio',
                async read(owner) {
                  return [
                    { type: 'audio', id: owner, assetIds: await providerAudio.gcAssetIds(owner) },
                  ];
                },
              },
            ]
          : sources;
        mediaGcWorker = assetResources.store.startMediaGc(
          gcObjects,
          gcSources,
          mediaGcConfig !== undefined,
        );
      }
    }
    deletionRef.current = await createAccountDeletionRuntime({
      auth,
      authDatabaseURL: authConfig.databaseURL,
      ...(providerConfig
        ? {
            providers: {
              databaseURL: providerConfig.databaseURL,
              customProviders: true,
              drain: (owner: string) => audio?.drainAccount(owner) ?? Promise.resolve(),
            },
          }
        : {}),
      ...(notificationsConfig ? { notificationsDatabaseURL: notificationsConfig.databaseURL } : {}),
      ...(materialConfig ? { materialsDatabaseURL: materialConfig.databaseURL } : {}),
      ...(conversationConfig ? { conversations: () => conversations } : {}),
      ...(assetConfig && assetResources && assets
        ? {
            media: {
              databaseURL: assetConfig.databaseURL,
              objects: assetResources.objects,
              deleteEnabled: process.env.MIO_ASSETS_GC_DELETE_ENABLED === 'true',
              ...(generationConfig ? { generationDirectory: generationConfig.dataDirectory } : {}),
              cleanStaging: () => assets!.cleanup(),
              drainAssets: async (owner: string) => {
                await Promise.all([
                  assets!.drainAccount(owner),
                  assetLibrary!.uploads.drainAccount(owner),
                ]);
              },
              async drainGenerations(owner: string, kinds: readonly ('image' | 'video')[]) {
                if (kinds.includes('image')) {
                  if (!generations) throw new Error('LOCAL_GENERATION_VOLUME_NOT_OWNED');
                  await generations.drainAccount(owner);
                }
                if (kinds.includes('video')) {
                  if (!videoAccountDrain) throw new Error('LOCAL_VIDEO_VOLUME_NOT_OWNED');
                  await videoAccountDrain(owner);
                }
              },
            },
          }
        : {}),
    });
    auth.setDeletionDomains(deletionRef.current.domains);
    ctx.effect(() => () => deletionRef.current!.close());
    const storageHandler = createStorageUsageHandler(
      () => storage?.store,
      auth.identity,
      authConfig.origins,
    );
    for (const path of ['/api/v1/me/storage-usage', '/api/v1/me/storage-usage/reminders/ack']) {
      ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, handler: storageHandler }));
    }
    ctx.effect(() =>
      ctx.webServer.register({
        kind: 'prefix',
        path: AUTH_BASE_PATH,
        handler: authHandler,
      }),
    );
    ctx.effect(() =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/api/v1/me',
        handler: authHandler,
      }),
    );
    ctx.effect(() =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/api/v1/me/profile',
        handler: authHandler,
      }),
    );
    ctx.effect(() =>
      ctx.webServer.register({
        kind: 'prefix',
        path: '/api/v1/me/avatar',
        handler: authHandler,
      }),
    );
    ctx.effect(() =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/api/v1/me/profile/avatar/normalize',
        handler: authHandler,
      }),
    );
    for (const path of [
      '/api/v1/me/wechat',
      '/api/v1/me/onelink',
      '/api/v1/me/trial',
      '/api/v1/me/trial/dismiss-reminder',
    ]) {
      ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, handler: authHandler }));
    }
  }

  // Registered on this fiber, so the guard and routes are removed together on disposal.
  for (const path of ['/healthz', '/readyz', '/api/health']) {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, handler }));
  }
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/api/v1', handler }));
}
