import { createId } from '@mio/foundation/identifiers';
import { advanceSubtitlePipeline } from './subtitle-pipeline.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { createLogger, type LogContext } from '@mio/foundation/logging';
import { epochMs, monotonicMs } from '@mio/foundation/time';
import { isRetryableSceneFailure } from '../../providers/scene-routing.ts';
import { finishUpscale, prepareVideoScene, type UpscaleMedia } from './upscale.ts';
import { requireVideoParameters } from './business.ts';
import { GenerationError } from '../errors.ts';
import { MaterialError } from '../../materials/contracts.ts';
import type { MaterialSourceIdentity } from '../../assets/contracts.ts';
import { MaterialUpstreamError } from '../../integrations/onelink/materials.ts';
import { isProviderDispatchPolicyError } from '../../providers/contracts.ts';
import type {
  AccountCredentialSnapshot,
  CustomProviderEndpoint,
  ImageTaskCredentialTarget,
  VideoAdmissionSnapshot,
} from '../../providers/contracts.ts';
import {
  createCustomProviderFetch,
  singleUseSubmissionFetch,
} from '../../integrations/outbound/http.ts';
import type { ProviderService } from '../../providers/service.ts';
import type { VideoExecutionStore } from './execution-store.ts';
import type {
  VideoExecution,
  VideoMaterializer,
  VideoProtocolFactory,
  VideoQueryResult,
  VideoRecoveryQuery,
  VideoResultSource,
  VideoSubmissionReceipt,
} from './execution.ts';
import {
  hasVideoQueryBudget,
  hasVideoResultUrl,
  isVideoUpstreamTaskId,
  VIDEO_INVALID_OUTPUT_ERRORS,
  VIDEO_MATERIALIZATION_MAX_ATTEMPTS,
  VideoInputRejected,
  VideoProtocolRouteInvalid,
  VideoResultUrlExpired,
} from './execution.ts';
import type { VideoSubmissionReceipts } from './submission-receipts.ts';

const log = createLogger('app', 'video-runner');
const MATERIAL_MODEL_SUPPLIER_NOT_CONFIGURED_MESSAGE =
  '当前账户未给该模型配置只用的供应商，请在 OneLink 为该模型指定与素材库一致的供应商线路';
const MATERIAL_MODEL_SUPPLIER_MISMATCH_MESSAGE =
  '当前模型配置的只用供应商与素材库线路不一致，请在 OneLink 统一为同一供应商线路';
const MATERIAL_SUPPLIER_CHANGED_MESSAGE = '生成准备期间账户供应商线路已切换，请重新提交生成';
const MATERIAL_PREP_TIMEOUT_MESSAGE = '跨线路同步认证素材超时，请稍后重试';
const MATERIALIZATION_ERRORS = new Set([
  ...VIDEO_INVALID_OUTPUT_ERRORS,
  'VIDEO_CHECKPOINT_INVALID',
  'VIDEO_DIRECTORY_INVALID',
  'VIDEO_DISK_FULL',
  'VIDEO_DOWNLOAD_FAILED',
  'VIDEO_DOWNLOAD_INCOMPLETE',
  'VIDEO_EXECUTION_TIMEOUT',
  'VIDEO_FILE_INVALID',
  'VIDEO_OBJECT_MISMATCH',
  'VIDEO_PROBE_BUSY',
  'VIDEO_PROBE_FAILED',
  'VIDEO_PROBE_PUBLISH_FAILED',
  'VIDEO_PROBE_TIMEOUT',
  'VIDEO_RESULT_INVALID',
  'VIDEO_SOURCE_CHANGED',
  'VIDEO_SOURCE_TOO_LARGE',
  'VIDEO_STORAGE_FAILED',
  'VIDEO_STORAGE_FAILURE',
  'VIDEO_STORAGE_UNAVAILABLE',
  'VIDEO_TOO_LARGE',
  'VIDEO_WORKER_INTERRUPTED',
]);

export type VideoExecutorProvider = Pick<ProviderService, 'recordVerification' | 'snapshotVideo'> &
  Partial<Pick<ProviderService, 'snapshotSceneVideo'>> & {
    openImageSnapshot(ownerId: string, snapshot: AccountCredentialSnapshot): string;
    resolveImageTaskCredential(
      ownerId: string,
      providerConfigId?: string,
      providerKind?: 'custom' | 'onelink',
    ): Promise<string | ImageTaskCredentialTarget>;
    assertImageDispatch?(endpoint: CustomProviderEndpoint): Promise<void>;
  };

export interface VideoTransports {
  protocol: VideoProtocolFactory;
  media?: UpscaleMedia;
  transport?: typeof fetch;
  cleanup?: (
    row: VideoExecution,
    signal: AbortSignal,
    isOutputDeleted: (key: string) => Promise<boolean>,
  ) => Promise<void>;
  references?: (row: VideoExecution, signal: AbortSignal) => Promise<Record<string, string>>;
  materials?: {
    keySuppliers(
      key: string,
      signal: AbortSignal,
    ): Promise<{
      assetSupplierId: string | null;
      onlySuppliers: Record<string, string[]>;
    }>;
    prepareVideoMaterials(
      owner: string,
      modelId: string,
      slots: readonly { materialId: string; mediaType?: 'image' | 'video' }[],
      prep: { supplierId: string | null; deadlineAt: string; healedMaterialIds: string[] },
      key: string,
      materialUrl: (
        ownerId: string,
        source: MaterialSourceIdentity,
        signal: AbortSignal,
      ) => Promise<string>,
      signal: AbortSignal,
      persistPrep?: (prep: {
        supplierId: string | null;
        deadlineAt: string;
        healedMaterialIds: string[];
      }) => Promise<boolean>,
    ): Promise<{
      ready: boolean;
      prep: { supplierId: string | null; deadlineAt: string; healedMaterialIds: string[] };
    }>;
  };
  materialUrl?: (
    ownerId: string,
    source: MaterialSourceIdentity,
    signal: AbortSignal,
  ) => Promise<string>;
}

export function createVideoRunner(
  store: VideoExecutionStore,
  provider: () => VideoExecutorProvider | undefined,
  materialize: VideoMaterializer,
  stop: AbortSignal,
  transports: VideoTransports,
  receipts: VideoSubmissionReceipts,
) {
  const receive = (receipt: VideoSubmissionReceipt, canReplay: boolean) =>
    store.receive(receipt, canReplay);
  const outboundFor = (endpoint: CustomProviderEndpoint | undefined) =>
    transports.transport ??
    (endpoint
      ? createCustomProviderFetch({ allowLoopback: endpoint.allowLoopback, timeoutMs: 180_000 })
      : fetch);
  const queryKey = async (row: VideoExecution) => {
    const endpoint = row.admitted.endpoint;
    const credential = await provider()
      ?.resolveImageTaskCredential(
        row.owner_id,
        row.admitted.providerConfigId,
        endpoint ? 'custom' : 'onelink',
      )
      .catch(() => undefined);
    if (typeof credential === 'string') return endpoint ? undefined : credential;
    if (
      !credential ||
      !endpoint ||
      credential.baseUrl !== endpoint.baseUrl ||
      credential.authMode !== endpoint.authMode
    )
      return;
    return credential.apiKey;
  };
  const verify = async (row: VideoExecution) => {
    const admitted = row.admitted;
    if (
      typeof admitted.providerConfigId !== 'string' ||
      typeof admitted.modelKey !== 'string' ||
      typeof admitted.credentialVersion !== 'number' ||
      (admitted.catalogVersion !== null && typeof admitted.catalogVersion !== 'number') ||
      typeof admitted.adaptationVersion !== 'number' ||
      typeof admitted.driver !== 'string'
    )
      return;
    await provider()
      ?.recordVerification(
        { userId: row.owner_id },
        {
          providerConfigId: admitted.providerConfigId,
          modelKey: admitted.modelKey,
          credentialVersion: admitted.credentialVersion,
          catalogVersion: admitted.catalogVersion,
          adaptationVersion: admitted.adaptationVersion,
          operation: 'video.generate',
          profile: admitted.driver,
        },
        'video:' + row.id,
      )
      .catch(() => log.error('VIDEO_VERIFICATION_UNAVAILABLE'));
  };

  const materializeOutput = async (
    row: VideoExecution,
    video: { url: string },
    index: number,
    freshResult: boolean,
  ) => {
    let errorCode = 'VIDEO_MATERIALIZATION_FAILED';
    try {
      const output = await materialize(row, video, index, stop, freshResult);
      const phase = await store.writeOutput(row, index, output, stop);
      return { phase, errorCode: null };
    } catch (error) {
      stop.throwIfAborted();
      if (error instanceof VideoResultUrlExpired) errorCode = 'VIDEO_RESULT_URL_EXPIRED';
      else if (error instanceof Error && MATERIALIZATION_ERRORS.has(error.message))
        errorCode = error.message;
    }
    if (
      row.command.request.sceneKey === 'video.subtitle_remove' &&
      VIDEO_INVALID_OUTPUT_ERRORS.has(errorCode)
    ) {
      await store.terminal(row, 'failed', 'VIDEO_UPSCALE_OUTPUT_INVALID', null, stop);
      return { phase: undefined, errorCode };
    }
    const phase = await store.writeOutput(row, index, errorCode, stop);
    return { phase, errorCode };
  };

  const recoveryQuery = async (
    row: VideoExecution,
    taskId: string,
    key: string,
    dispatchBefore: Date,
  ) => {
    const bounded = AbortSignal.any([stop, AbortSignal.timeout(60_000)]);
    const { route, modelId } = row.route_snapshot;
    const endpoint = row.admitted.endpoint;
    const outbound = outboundFor(endpoint);
    let sent = false;
    let dispatchExpired = false;
    try {
      const protocol = transports.protocol(
        route,
        modelId,
        async (url, options) => {
          if (sent || options?.method !== 'GET' || epochMs() >= dispatchBefore.getTime()) {
            dispatchExpired = true;
            throw new Error('VIDEO_RECOVERY_QUERY_DISPATCH_EXPIRED');
          }
          bounded.throwIfAborted();
          sent = true;
          return outbound(url, options);
        },
        endpoint,
      );
      const result = await protocol.query(taskId, key, bounded);
      stop.throwIfAborted();
      if (bounded.aborted) return { state: 'retry', code: 'VIDEO_QUERY_TIMEOUT' } as const;
      if (!dispatchExpired) return result;
    } catch (error) {
      stop.throwIfAborted();
      if (error instanceof VideoProtocolRouteInvalid)
        return { state: 'failed', code: 'VIDEO_TASK_INVALID' } as const;
      if (!dispatchExpired) return { state: 'retry', code: 'VIDEO_QUERY_NETWORK_ERROR' } as const;
    }
    return { state: 'failed', code: 'VIDEO_RECOVERY_QUERY_DISPATCH_EXPIRED' } as const;
  };

  const refreshExpired = async (
    row: VideoExecution,
    videos: VideoResultSource[],
    expired: Set<number>,
  ) => {
    const taskId = row.upstream_task_id;
    if (
      !expired.size ||
      row.checkpoint?.recoveryQuery?.state !== 'available' ||
      !isVideoUpstreamTaskId(taskId)
    )
      return false;
    const refreshAt = row.checkpoint.refreshAt;
    const wait = refreshAt ? Date.parse(refreshAt) - epochMs() + 1 : 0;
    if (wait > 0) await delay(wait, undefined, { signal: stop });
    stop.throwIfAborted();
    const key = await queryKey(row);
    stop.throwIfAborted();
    if (!key) return false;
    const dispatchBefore = await store.reserveRecoveryQuery(row, taskId);
    if (!dispatchBefore) return false;
    stop.throwIfAborted();
    const result: VideoQueryResult = await recoveryQuery(row, taskId, key, dispatchBefore);
    const nextVideos = [...videos];
    const recovery: VideoRecoveryQuery = { state: 'reserved' };
    if (result.state === 'processing') recovery.errorCode = 'VIDEO_RECOVERY_NOT_READY';
    else if (result.state !== 'returned') recovery.errorCode = result.code;
    else if (result.videos.length !== videos.length)
      recovery.errorCode = 'VIDEO_RECOVERY_RESULT_MISMATCH';
    else {
      for (const index of expired) {
        const previous = videos[index];
        const replacement = result.videos[index];
        if (
          hasVideoResultUrl(previous) &&
          hasVideoResultUrl(replacement) &&
          previous.url !== replacement.url
        ) {
          nextVideos[index] = replacement;
          (recovery.refreshed ??= {})[index] = 'pending';
        }
      }
      if (!recovery.refreshed) recovery.errorCode = 'VIDEO_RECOVERY_RESULT_UNCHANGED';
    }
    const saved = await store.finishRecoveryQuery(row, nextVideos, recovery);
    return saved && recovery.refreshed !== undefined;
  };

  const materializePass = async (
    row: VideoExecution,
    videos: VideoResultSource[],
    freshResult: boolean,
  ) => {
    const progress = await store.outputProgress(row.id);
    const refreshed = row.checkpoint?.recoveryQuery?.refreshed;
    const expired = new Set(Object.keys(row.checkpoint?.expired ?? {}).map(Number));
    const invalid = { ...row.checkpoint?.invalidOutputs };
    const needsPass = (video: VideoResultSource, index: number) =>
      hasVideoResultUrl(video) &&
      progress.get(index) !== 'registered' &&
      !refreshed?.[index] &&
      !expired.has(index) &&
      !invalid[index];
    const attempt = await store.beginMaterialization(row, videos.some(needsPass));
    if (!attempt) return;
    const freshPass = freshResult && attempt.reserved && attempt.attempts === 1;
    for (const [index, video] of videos.entries()) {
      stop.throwIfAborted();
      if (progress.get(index) === 'registered' || refreshed?.[index] === 'finished') continue;
      const hasUrl = hasVideoResultUrl(video);
      if (
        hasUrl &&
        (refreshed?.[index] === 'pending' || (attempt.reserved && needsPass(video, index)))
      ) {
        const output = await materializeOutput(row, video, index, freshPass);
        if (!output.phase) return;
        progress.set(index, output.phase);
        if (output.phase === 'failed' && output.errorCode !== null) {
          if (output.errorCode === 'VIDEO_RESULT_URL_EXPIRED') expired.add(index);
          else if (VIDEO_INVALID_OUTPUT_ERRORS.has(output.errorCode)) invalid[index] = true;
        }
      } else if (!progress.has(index)) {
        const code = hasUrl ? 'VIDEO_MATERIALIZATION_LIMIT' : 'VIDEO_RESULT_INVALID';
        const phase = await store.writeOutput(row, index, code, stop);
        if (!phase) return;
        progress.set(index, phase);
      }
    }
    if (
      (await refreshExpired(row, videos, expired)) ||
      (attempt.attempts < VIDEO_MATERIALIZATION_MAX_ATTEMPTS && videos.some(needsPass))
    ) {
      await store.release(row);
      return;
    }
    const registered = videos.filter(
      (_video, index) => progress.get(index) === 'registered',
    ).length;
    if (registered === videos.length) {
      if (await store.terminal(row, 'completed', null, null, stop)) await verify(row);
    } else if (registered > 0) await store.terminal(row, 'partial', null, null, stop);
    else
      await store.terminal(
        row,
        'materialization_failed',
        'VIDEO_MATERIALIZATION_FAILED',
        null,
        stop,
      );
  };

  // A private media job is invisible to the public recover route. Use its
  // durable control receipt to reconcile the original attempt at most once.
  const sceneMedia = (row: VideoExecution, media: UpscaleMedia): UpscaleMedia => {
    if (row.command.request.sceneKey !== 'video.subtitle_remove') return media;
    return {
      ...media,
      async findForBusiness(actor, requestId) {
        const job = await media.findForBusiness(actor, requestId);
        if (
          media.recoverForBusiness &&
          job?.status === 'reconciling' &&
          !job.cancelRequested &&
          !(await store.hasMediaRecovery(job.jobId))
        )
          return media.recoverForBusiness(actor, job.jobId);
        return job;
      },
    };
  };

  const materializeResult = async (row: VideoExecution, freshResult = false) => {
    try {
      stop.throwIfAborted();
      if (row.checkpoint?.staged) {
        if (!transports.media) {
          await store.terminal(row, 'failed', 'VIDEO_UPSCALE_POSTPROCESS_FAILED', null);
          return;
        }
        const final = await finishUpscale(
          sceneMedia(row, transports.media),
          row,
          row.checkpoint.staged,
        );
        if (final === null) await store.release(row);
        else if (typeof final === 'string') await store.terminal(row, 'failed', final, null);
        else if (row.parent_job_id) await store.terminal(row, 'completed', null, null, stop);
        else if (await store.writeOutput(row, final.index, final, stop)) {
          if (await store.terminal(row, 'completed', null, null, stop)) await verify(row);
        }
        return;
      }
      const videos = row.checkpoint?.videos;
      if (Array.isArray(videos) && videos.length > 0 && videos.length <= 16)
        await materializePass(row, videos, freshResult);
      else
        await store.terminal(
          row,
          'materialization_failed',
          'VIDEO_MATERIALIZATION_FAILED',
          null,
          stop,
        );
    } catch {
      // Committed indices survive claim release. The next claim uses the existing checkpoints.
      await store.release(row);
      if (!stop.aborted) log.error('VIDEO_MATERIALIZATION_PENDING');
    }
  };

  const returned = async (row: VideoExecution, videos: VideoResultSource[]) => {
    if (
      !videos.length ||
      videos.length > 16 ||
      (row.command.upscale && videos.length !== 1) ||
      !videos.some(hasVideoResultUrl)
    ) {
      await store.terminal(row, 'failed', 'VIDEO_RESULT_INVALID', null);
      return;
    }
    if (!(await store.returned(row, videos))) return;
    await materializeResult(
      {
        ...row,
        phase: 'materializing',
        checkpoint: { videos, materializationAttempts: 0 },
      },
      true,
    );
  };

  const submit = async (row: VideoExecution) => {
    const providers = provider();
    if (!providers || (!row.parent_job_id && !row.snapshot.credential)) {
      await store.terminal(row, 'rejected', 'VIDEO_CREDENTIAL_UNAVAILABLE', null);
      return;
    }
    const bounded = AbortSignal.any([stop, AbortSignal.timeout(180_000)]);
    const route = row.route_snapshot;
    const endpoint = row.admitted.endpoint;
    const outbound = outboundFor(endpoint);
    const post = endpoint ? singleUseSubmissionFetch(outbound) : outbound;
    let status: number | undefined;
    let candidates: readonly VideoAdmissionSnapshot[] | undefined;
    const protocol = transports.protocol(
      route.route,
      route.modelId,
      async (url, options) => {
        bounded.throwIfAborted();
        const response = await post(url, options);
        status = response.status;
        return response;
      },
      endpoint,
    );
    let refs: Record<string, string>;
    let key: string;
    try {
      if (row.command.upscale) {
        if (!transports.media) throw new Error('VIDEO_INPUT_UNAVAILABLE');
        if (!row.parent_job_id) {
          const prepared = await prepareVideoScene(sceneMedia(row, transports.media), row);
          if (!prepared) return store.release(row);
          if (prepared !== true)
            return store.saveSubtitle(row, {
              stage: 'detecting_scenes',
              source: prepared,
              chunks: [],
              requestId: createId(),
            });
        }
        requireVideoParameters(
          { ...row.command.request.parameters, prompt: row.command.providerPrompt! },
          route.route,
          route.modelId,
        );
      }
      await receipts.prepare();
      bounded.throwIfAborted();
      refs = transports.references ? await transports.references(row, bounded) : {};
      bounded.throwIfAborted();
      if (row.command.inputSnapshot.some((input) => !refs[input.assetId]))
        throw new Error('VIDEO_INPUT_UNAVAILABLE');
      // Signing may wait on COS. Check the owner's current admission after it finishes.
      const { sceneKey, modelRef } = row.command.request;
      let current: VideoAdmissionSnapshot | undefined;
      if (sceneKey && !row.command.upscale?.explicitModel) {
        candidates = await providers.snapshotSceneVideo?.({ userId: row.owner_id }, sceneKey);
        current = candidates?.find((candidate) => candidate.modelRef === modelRef);
      } else current = await providers.snapshotVideo({ userId: row.owner_id }, modelRef);
      bounded.throwIfAborted();
      if (
        !current ||
        current.capabilitiesVersion !== row.command.request.expectedCapabilitiesVersion ||
        current.credentialVersion !==
          (row.parent_job_id ? row.admitted.credentialVersion : row.snapshot.credentialVersion) ||
        (row.parent_job_id && current.providerConfigId !== row.admitted.providerConfigId)
      )
        throw new Error('VIDEO_ADMISSION_CHANGED');
      if (endpoint) {
        if (!providers.assertImageDispatch) throw new Error('VIDEO_CREDENTIAL_UNAVAILABLE');
        await providers.assertImageDispatch(endpoint);
      }
      key = providers.openImageSnapshot(row.owner_id, row.parent_job_id ? current : row.snapshot);
    } catch (error) {
      if (stop.aborted) await store.release(row);
      else if (error instanceof VideoInputRejected)
        await store.terminal(row, 'rejected', error.message, error.publicMessage);
      else if (isProviderDispatchPolicyError(error))
        await store.terminal(row, 'rejected', error.code, null);
      else {
        let publicMessage: string | null = null;
        if (error instanceof GenerationError && error.code === 'VIDEO_INPUT_INVALID')
          publicMessage = error.publicMessage ?? null;
        else if (
          (error instanceof Error && error.message === 'VIDEO_INPUT_UNAVAILABLE') ||
          (error instanceof GenerationError &&
            (error.code === 'VIDEO_INPUT_CHANGED' || error.code === 'ASSET_NOT_FOUND'))
        )
          publicMessage = '参考素材不可用，请重新选择或上传素材后重试';
        await store.terminal(
          row,
          'rejected',
          'VIDEO_INPUT_OR_CREDENTIAL_UNAVAILABLE',
          publicMessage,
        );
      }
      return;
    }
    if (stop.aborted) {
      await store.release(row);
      return;
    }
    const certified = row.command.certifiedImages;
    if (certified?.length) {
      const prepWindowMs = certified.some(({ mediaType }) => mediaType === 'video')
        ? 120_000
        : 60_000;
      const prepWindowDeadline = epochMs() + prepWindowMs;
      if (!transports.materials) {
        await store.terminal(row, 'failed', 'MATERIAL_UNAVAILABLE', null);
        return;
      }
      try {
        let prep = row.material_prep;
        const reusedPinnedPrep = Boolean(prep && prep.supplierId !== null);
        if (!prep || prep.supplierId === null) {
          const suppliers = await transports.materials.keySuppliers(key, bounded);
          const modelId = row.route_snapshot.modelId;
          if (suppliers.assetSupplierId === null) {
            const allowed = suppliers.onlySuppliers[modelId];
            if (!allowed || !allowed.length)
              throw new MaterialError(409, 'MATERIAL_SUPPLIER_NOT_PINNED', undefined, {
                publicMessage: '当前账户未配置只用的素材供应商，请配置线路或关闭全局路由策略',
              });
            if (allowed.includes('-1'))
              throw new MaterialError(409, 'MATERIAL_SELF_OPERATED_UNSUPPORTED', undefined, {
                publicMessage: '当前模型不支持自营素材供应商',
              });
            throw new MaterialError(409, 'MATERIAL_SUPPLIER_ASSET_UNSUPPORTED', undefined, {
              publicMessage: '当前素材供应商不支持该模型',
            });
          }
          if (!Object.hasOwn(suppliers.onlySuppliers, modelId))
            throw new MaterialError(409, 'MATERIAL_MODEL_SUPPLIER_NOT_CONFIGURED', undefined, {
              publicMessage: MATERIAL_MODEL_SUPPLIER_NOT_CONFIGURED_MESSAGE,
            });
          const allowed = suppliers.onlySuppliers[modelId]!;
          if (allowed.length !== 1 || allowed[0] !== suppliers.assetSupplierId)
            throw new MaterialError(409, 'MATERIAL_MODEL_SUPPLIER_MISMATCH', undefined, {
              publicMessage: MATERIAL_MODEL_SUPPLIER_MISMATCH_MESSAGE,
            });
          prep = {
            supplierId: suppliers.assetSupplierId,
            deadlineAt: row.material_prep?.deadlineAt ?? new Date(prepWindowDeadline).toISOString(),
            healedMaterialIds: row.material_prep?.healedMaterialIds ?? [],
          };
          if (!(await store.saveMaterialPrep(row, prep))) return;
        }
        if (!transports.materialUrl) throw new MaterialError(503, 'MATERIAL_UNAVAILABLE');
        const prepared = await transports.materials.prepareVideoMaterials(
          row.owner_id,
          row.route_snapshot.modelId,
          certified.map(({ materialId, mediaType }) =>
            mediaType === undefined ? { materialId } : { materialId, mediaType },
          ),
          prep,
          key,
          transports.materialUrl,
          bounded,
          async (next) => {
            const saved = await store.saveMaterialPrep(row, next);
            if (saved) prep = next;
            return saved;
          },
        );
        if (
          prepared.prep.healedMaterialIds.length !== prep.healedMaterialIds.length ||
          prepared.prep.healedMaterialIds.some((id, index) => id !== prep!.healedMaterialIds[index])
        ) {
          await store.saveMaterialPrep(row, prepared.prep);
          prep = prepared.prep;
        }
        if (!prepared.ready) {
          if (Date.parse(prep.deadlineAt) <= epochMs()) {
            await store.terminal(
              row,
              'failed',
              'MATERIAL_PREP_TIMEOUT',
              MATERIAL_PREP_TIMEOUT_MESSAGE,
            );
          } else await store.release(row, 3000);
          return;
        }
        if (reusedPinnedPrep) {
          const currentSuppliers = await transports.materials.keySuppliers(key, bounded);
          if (currentSuppliers.assetSupplierId !== prep.supplierId)
            throw new MaterialError(409, 'MATERIAL_SUPPLIER_CHANGED', undefined, {
              publicMessage: MATERIAL_SUPPLIER_CHANGED_MESSAGE,
            });
        }
      } catch (error) {
        const retryAfter = error instanceof MaterialUpstreamError ? error.retryAfterMs : undefined;
        let prep = row.material_prep;
        const deadlineAt = prep ? Date.parse(prep.deadlineAt) : prepWindowDeadline;
        if (
          error instanceof MaterialUpstreamError &&
          error.uncertain &&
          deadlineAt > epochMs() + (retryAfter ?? 3000)
        ) {
          if (!prep) {
            prep = {
              supplierId: null,
              deadlineAt: new Date(prepWindowDeadline).toISOString(),
              healedMaterialIds: [],
            };
            if (!(await store.saveMaterialPrep(row, prep))) return;
          }
          await store.release(row, retryAfter ?? 3000);
        } else if (error instanceof MaterialError) {
          await store.terminal(row, 'failed', error.code, error.publicMessage ?? null);
        } else throw error;
        return;
      }
    }
    // This transition commits before protocol.submit. A resumed intent only reconciles receipts.
    try {
      if (!(await store.submitting(row))) return;
    } catch (error) {
      if (error instanceof MaterialError)
        await store.terminal(row, 'failed', error.code, error.publicMessage ?? null);
      else throw error;
      return;
    }
    let result;
    try {
      bounded.throwIfAborted();
      const { providerPrompt, certifiedImages, request } = row.command;
      const parameters =
        providerPrompt === undefined
          ? request.parameters
          : { ...request.parameters, prompt: providerPrompt };
      result = certifiedImages?.length
        ? await protocol.submit(parameters, refs, key, bounded, certifiedImages)
        : await protocol.submit(parameters, refs, key, bounded);
    } catch {
      await store.terminal(row, 'unknown', 'VIDEO_SUBMISSION_UNKNOWN', null);
      return;
    }
    if (result.state === 'submitted') {
      if (
        !isVideoUpstreamTaskId(result.upstreamTaskId) ||
        !(await receipts.record(
          {
            version: 1,
            jobId: row.id,
            ownerId: row.owner_id,
            requestId: row.command.request.requestId,
            upstreamTaskId: result.upstreamTaskId,
          },
          receive,
        ))
      )
        await store.terminal(row, 'unknown', 'VIDEO_SUBMISSION_UNKNOWN', null);
      return;
    }
    if (
      candidates &&
      !row.parent_job_id &&
      row.command.request.sceneKey !== 'video.subtitle_remove' &&
      row.command.upscale!.fallbacks.length &&
      status !== undefined &&
      !bounded.aborted &&
      isRetryableSceneFailure({ status })
    ) {
      // The protocol conservatively marks 5xx as unknown for ordinary jobs. Here
      // only an actual HTTP response can advance a scene, never a lost response.
      if (await store.advanceScene(row, candidates)) return;
    }
    if (result.state === 'rejected')
      await store.terminal(row, result.state, result.code, result.publicMessage ?? null);
    else await store.terminal(row, 'unknown', result.code, null);
  };

  const query = async (claimed: VideoExecution) => {
    const taskId = claimed.upstream_task_id;
    if (taskId === null || !hasVideoQueryBudget(claimed)) {
      await store.queryLimit(claimed);
      return;
    }
    const key = await queryKey(claimed);
    if (stop.aborted) {
      await store.release(claimed);
      return;
    }
    if (!key) {
      await store.continueQuery(claimed, 'VIDEO_QUERY_CREDENTIAL_UNAVAILABLE');
      return;
    }
    const row = hasVideoQueryBudget(claimed) ? await store.beginQuery(claimed) : undefined;
    if (!row) {
      await store.queryLimit(claimed);
      return;
    }
    if (stop.aborted) {
      await store.release(row);
      return;
    }
    const deadline = row.async_deadline!.getTime();
    const remaining = deadline - epochMs();
    if (remaining <= 0) {
      await store.queryLimit(row);
      return;
    }
    const bounded = AbortSignal.any([stop, AbortSignal.timeout(Math.min(60_000, remaining))]);
    const route = row.route_snapshot;
    const endpoint = row.admitted.endpoint;
    const outbound = outboundFor(endpoint);
    const dispatchBefore = row.next_query_at.getTime();
    const dispatch: { state: 'pending' | 'sent' | 'deadline' | 'reservation' } = {
      state: 'pending',
    };
    const protocol = transports.protocol(
      route.route,
      route.modelId,
      async (url, options) => {
        // Timers and lease loss notifications can be delayed. Guard the actual send
        // with both the absolute budget and the durable reservation's dispatch window.
        const now = epochMs();
        if (now >= deadline || now >= dispatchBefore) {
          dispatch.state = now >= deadline ? 'deadline' : 'reservation';
          throw new Error('VIDEO_QUERY_DISPATCH_EXPIRED');
        }
        bounded.throwIfAborted();
        dispatch.state = 'sent';
        return outbound(url, options);
      },
      endpoint,
    );
    const queryStarted = monotonicMs();
    const result = await protocol.query(taskId, key, bounded).catch((error: unknown) => {
      if (!stop.aborted && dispatch.state !== 'deadline' && dispatch.state !== 'reservation')
        throw error;
      return undefined;
    });
    const settledAt = epochMs();
    if (result) {
      const step: LogContext = {
        jobId: row.id,
        queryAttempt: row.query_attempt,
        queryOutcome: result.state,
        queryMs: Math.round(monotonicMs() - queryStarted),
      };
      if ('code' in result) {
        step.errorCode = result.code;
        if (result.httpStatus !== undefined) step.httpStatus = result.httpStatus;
        if (result.upstreamStatus !== undefined) step.upstreamStatus = result.upstreamStatus;
        if (result.upstreamErrorCode !== undefined)
          step.upstreamErrorCode = result.upstreamErrorCode;
      }
      log.info('VIDEO_STEP', step);
    }
    if (dispatch.state === 'deadline' || (dispatch.state !== 'sent' && settledAt >= deadline))
      await store.queryLimit(row);
    else if (
      !result ||
      dispatch.state === 'reservation' ||
      (dispatch.state === 'pending' && settledAt >= dispatchBefore)
    )
      await store.release(row);
    // An already classified reply may be the last permitted attempt even during shutdown.
    else if (result.state === 'returned') await returned(row, result.videos);
    else if (result.state === 'unknown') await store.terminal(row, 'unknown', result.code, null);
    else if (result.state === 'processing' || result.state === 'retry')
      await store.continueQuery(row, result.state === 'retry' ? result.code : null);
    else await store.terminal(row, 'failed', result.code, result.publicMessage ?? null);
  };

  return async (row: VideoExecution): Promise<void> => {
    if (stop.aborted) {
      await store.release(row);
      return;
    }
    if (row.checkpoint?.subtitlePipeline) {
      if (!transports.media) return store.release(row);
      if (
        await advanceSubtitlePipeline(
          store,
          sceneMedia(row, transports.media),
          row,
          row.checkpoint.subtitlePipeline,
          stop,
        )
      )
        await verify(row);
    } else if (row.phase === 'ready') await submit(row);
    else if (row.phase === 'waiting') await query(row);
    else if (row.phase === 'materializing') await materializeResult(row);
    else if (row.phase === 'submitting' && !(await receipts.recover(row.id, receive)))
      await store.terminal(row, 'unknown', 'VIDEO_SUBMISSION_UNKNOWN', null);
  };
}
