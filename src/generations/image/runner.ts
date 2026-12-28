import { epochMs, monotonicMs } from '@mio/foundation/time';
import { createLogger } from '@mio/foundation/logging';
import { HttpError } from '@mio/foundation/errors';
import type { PromptRuntime } from '../../prompts/runner.ts';
import { isProviderDispatchPolicyError } from '../../providers/contracts.ts';
import type {
  CustomProviderEndpoint,
  ImageTaskCredentialTarget,
} from '../../providers/contracts.ts';
import type { ProviderService } from '../../providers/service.ts';
import { isRetryableSceneFailure } from '../../providers/scene-routing.ts';
import { readGenerationReferences } from '../reference-reads.ts';
import {
  IMAGE_REFERENCE_UNSUPPORTED_MESSAGE,
  diagnoseImageReferenceBudget,
  isImageDriver,
} from './contracts.ts';
import type { ImageAssetRef, ImageProviderKind } from './contracts.ts';
import {
  createRoutedImageProtocol,
  defaultRouteAsyncTransport,
} from '../../integrations/onelink/router.ts';
import {
  createCustomProviderFetch,
  singleUseSubmissionFetch,
  withPublicHttps,
} from '../../integrations/outbound/http.ts';
import {
  matchesImageSignature,
  SYNC_JSON_BODY_LIMIT,
} from '../../integrations/onelink/shared/index.ts';
import type {
  AsyncImageTransport,
  ImageResult,
  ReadImage,
} from '../../integrations/onelink/shared/index.ts';
import type { createImageDecoder } from './decode.ts';
import type {
  GenerationExecution,
  GenerationObjects,
  ImageQueryDiagnostics,
  ImageQueryOutcome,
} from './execution.ts';
import type { GenerationStore } from './store.ts';
import type { GenerationFiles } from './files.ts';
import { compositeInpaint, inpaintWeights, prepareInpaint } from './mask.ts';
import type { InpaintContext } from './mask.ts';
import { ERASE_VISION_SCENE, identifyEraseTarget } from './erase-vision.ts';
import { materializeAsyncGeneration, materializeGeneration } from './materialize.ts';
import type { AsyncImageMetrics } from './materialize.ts';

const log = createLogger('app', 'generation-executor');
const MAX_IMAGE_BYTES = 128 * 1024 * 1024;

async function readInpaintResult(image: ImageResult): Promise<Buffer | null> {
  if ('base64' in image) {
    if (image.base64.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3)) return null;
    const bytes = Buffer.from(image.base64, 'base64');
    return bytes.length <= MAX_IMAGE_BYTES ? bytes : null;
  }
  let complete: Buffer | null = null;
  try {
    await image.download(async (response) => {
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error('IMAGE_DOWNLOAD_FAILED');
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_IMAGE_BYTES) return;
        chunks.push(chunk);
      }
      complete = Buffer.concat(chunks, size);
    });
  } catch {
    if (!complete) throw new Error('IMAGE_DOWNLOAD_FAILED');
  }
  return complete;
}

export interface GenerationTransports {
  transport?: typeof fetch;
  asyncTransport?: AsyncImageTransport;
  download?: typeof withPublicHttps;
  prompts?: Pick<PromptRuntime, 'executeStructuredPrompt'>;
}

export type ImageExecutionProvider = Pick<
  ProviderService,
  'openImageSnapshot' | 'recordVerification' | 'snapshotSceneChat'
> & {
  resolveImageTaskCredential(
    ownerId: string,
    providerConfigId: string | undefined,
    providerKind?: ImageProviderKind,
  ): Promise<string | ImageTaskCredentialTarget>;
  assertImageDispatch?(endpoint: CustomProviderEndpoint): Promise<void>;
};

export function createGenerationRunner(
  store: GenerationStore,
  files: GenerationFiles,
  objects: GenerationObjects,
  provider: () => ImageExecutionProvider | undefined,
  stop: AbortSignal,
  decode: ReturnType<typeof createImageDecoder>,
  transports: GenerationTransports,
) {
  const materialize = async (row: GenerationExecution) => {
    let stored;
    try {
      stored = await files.load(
        row.id,
        row.command.messageId,
        row.command.input.n ?? 1,
        row.checkpoint,
      );
    } catch {
      await store.terminal(
        row,
        row.checkpoint ? 'materialization_failed' : 'failed',
        'IMAGE_STORAGE_UNAVAILABLE',
        null,
      );
      return;
    }
    if (!stored) {
      await store.terminal(
        row,
        row.checkpoint ? 'materialization_failed' : 'failed',
        'IMAGE_STORAGE_UNAVAILABLE',
        null,
      );
      return;
    }
    await saveOutputs(row, stored);
  };
  const saveOutputs = async (
    row: GenerationExecution,
    stored: NonNullable<Awaited<ReturnType<GenerationFiles['load']>>>,
  ) => {
    if (!(await store.checkpoint(row, stored.ref))) return;
    try {
      if (
        (await materializeGeneration(
          row,
          stored.checkpoint,
          store,
          files,
          objects,
          decode,
          stop,
        )) === 'completed'
      )
        await verify(row);
    } catch (error) {
      // Filesystem failures can be retried from the durable receipt after repair.
      if (!Number.isInteger((error as NodeJS.ErrnoException | null)?.errno)) throw error;
      await store.terminal(row, 'materialization_failed', 'IMAGE_STORAGE_UNAVAILABLE', null);
    }
  };
  const returned = async (
    row: GenerationExecution,
    images: (ImageResult | null)[],
    inpaint?: InpaintContext,
  ) => {
    let stored;
    try {
      if (inpaint) {
        const expected = row.command.input.n ?? 1;
        const weight = await inpaintWeights(inpaint);
        const outputs: (ImageResult | null)[] = [];
        // Keep sparse receipt indices for ordinary batches. Extra gateway layers
        // do not consume a slot or force a download after we have enough results.
        const extra = images.length > expected;
        for (const image of images) {
          if (outputs.length === expected) break;
          if (!image) {
            if (!extra) outputs.push(null);
            continue;
          }
          let bytes;
          try {
            bytes = await readInpaintResult(image);
          } catch (error) {
            if (
              outputs.length === 0 ||
              !(error instanceof Error) ||
              error.message !== 'IMAGE_DOWNLOAD_FAILED'
            )
              throw error;
            // Let receive persist the composite prefix and stop at the same failure without another GET.
            outputs.push({ download: () => Promise.reject(error) });
            break;
          }
          // Re-encoding must not turn an unsupported upstream container into a valid PNG.
          const png =
            bytes &&
            (['image/png', 'image/jpeg', 'image/webp'] as const).some((type) =>
              matchesImageSignature(bytes, type),
            ) &&
            (await compositeInpaint(inpaint, weight, bytes).catch(() => null));
          if (png) outputs.push({ base64: png.toString('base64'), format: 'png' });
          else if (png !== undefined && !extra) outputs.push(null);
        }
        if (!outputs.some(Boolean)) {
          await store.terminal(row, 'failed', 'IMAGE_OUTPUT_INVALID', null);
          return;
        }
        images = outputs;
      }
      stored = await files.receive(
        row.id,
        row.command.messageId,
        row.command.input.n ?? 1,
        images,
        row.command.route.outputSpec.fixedOutputFormat ?? row.command.input.output_format ?? 'png',
      );
    } catch (error) {
      await store.terminal(
        row,
        'failed',
        error instanceof Error && error.message === 'IMAGE_DOWNLOAD_FAILED'
          ? error.message
          : 'IMAGE_STORAGE_UNAVAILABLE',
        null,
      );
      return;
    }
    await saveOutputs(row, stored);
  };
  const verify = async (row: GenerationExecution) => {
    const admitted = row.admitted;
    if (
      typeof admitted.providerConfigId !== 'string' ||
      typeof admitted.modelKey !== 'string' ||
      typeof admitted.credentialVersion !== 'number' ||
      (admitted.catalogVersion !== null && typeof admitted.catalogVersion !== 'number') ||
      typeof admitted.adaptationVersion !== 'number' ||
      typeof admitted.profile !== 'string'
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
          operation: 'image.generate',
          profile: admitted.profile,
        },
        'image:' + row.id,
      )
      .catch(() => log.error('PROVIDER_VERIFICATION_UNAVAILABLE'));
  };
  const protocol = (
    row: GenerationExecution,
    read: ReadImage | undefined,
    transport: typeof fetch,
  ) => {
    const route = row.command.route;
    const endpoint = row.admitted.endpoint;
    const download = transports.download ?? withPublicHttps;
    return createRoutedImageProtocol(
      route,
      row.command.input.operation ?? 'generate',
      transport,
      read,
      transports.asyncTransport ??
        defaultRouteAsyncTransport(route, transport, read, download, 'deferred', endpoint),
      download,
      'deferred',
      endpoint,
    );
  };
  const read = (): ReadImage => {
    const cached = new Map<string, Uint8Array>();
    return async (ref: ImageAssetRef, signal: AbortSignal) => {
      const bytes = cached.get(ref.assetId);
      if (bytes) return bytes;
      if (!objects.readImage) throw new Error('IMAGE_INPUT_UNAVAILABLE');
      const value = await objects.readImage(ref.key, ref.etag, ref.sizeBytes, signal);
      if (!matchesImageSignature(value, ref.contentType)) throw new Error('IMAGE_INPUT_INVALID');
      cached.set(ref.assetId, value);
      return value;
    };
  };
  const resolveErase = async (
    row: GenerationExecution,
    providers: ImageExecutionProvider,
    context: InpaintContext,
    signal: AbortSignal,
  ) => {
    // An interrupted dispatch without a frozen instruction cannot be replayed safely.
    if (row.admitted.eraseVisionObservations) {
      await store.terminal(
        row,
        'failed',
        'MODEL_STREAM_INTERRUPTED',
        '视觉理解意外中断，未提交生图',
      );
      return;
    }
    if (!transports.prompts) {
      await store.terminal(row, 'failed', 'PROMPT_RUNTIME_UNAVAILABLE', '视觉理解服务不可用');
      return;
    }
    let vision;
    try {
      const snapshots = await providers.snapshotSceneChat(
        { userId: row.owner_id },
        ERASE_VISION_SCENE,
      );
      vision = await identifyEraseTarget(context, snapshots, transports.prompts, {
        ownerId: row.owner_id,
        evidence: 'image-erase:' + row.id,
        signal,
        begin: () => store.beginEraseVision(row),
        observe: (modelId, observation) => store.observeEraseVision(row, modelId, observation),
      });
    } catch (error) {
      // Do not let the ready-job pump turn a failed dispatch into another VLM call.
      const code = error instanceof HttpError ? error.code : 'MODEL_STREAM_INTERRUPTED';
      log.error('IMAGE_ERASE_VISION_FAILED', { jobId: row.id, errorCode: code });
      await store.terminal(row, 'failed', code, '消除笔视觉理解失败，未提交生图');
      return;
    }
    if (vision.kind === 'ambiguous') {
      await store.terminal(
        row,
        'rejected',
        'IMAGE_INPUT_INVALID',
        '未能识别要消除的目标，请完整涂抹要消除的物体后重试',
      );
      return;
    }
    if (vision.kind === 'failed') {
      await store.terminal(row, 'failed', vision.code, '消除笔视觉理解失败，未提交生图');
      return;
    }
    if (await store.saveErasePrompt(row, vision.editInstruction)) return vision.editInstruction;
  };
  const submit = async (row: GenerationExecution, outbound: typeof fetch) => {
    const input = row.command.input;
    // A pre-upgrade frozen command still needs the actual COS read budget.
    const budgetError = diagnoseImageReferenceBudget(input);
    if (budgetError) {
      await store.terminal(row, 'rejected', 'IMAGE_REFERENCE_LIMIT', budgetError);
      return;
    }
    const providers = provider();
    if (!row.snapshot || !providers || row.command.expiresAt <= epochMs()) {
      await store.terminal(row, 'rejected', 'IMAGE_CREDENTIAL_UNAVAILABLE', null);
      return;
    }
    const reader = read();
    const bounded = AbortSignal.any([stop, AbortSignal.timeout(180_000)]);
    const refs = input.images ?? (input.image ? [input.image] : []);
    const sources = input.mask ? [...refs, input.mask] : refs;
    // Some historical commands included references that OpenAI Generate could never send.
    if (
      row.command.route.driver === 'openai-images' &&
      (input.operation ?? 'generate') === 'generate' &&
      sources.length
    ) {
      await store.terminal(
        row,
        'rejected',
        'IMAGE_INPUT_INVALID',
        IMAGE_REFERENCE_UNSUPPORTED_MESSAGE,
      );
      return;
    }
    try {
      const distinct = new Map<string, ImageAssetRef>();
      for (const ref of sources) if (!distinct.has(ref.assetId)) distinct.set(ref.assetId, ref);
      await readGenerationReferences([...distinct.values()], (ref) => reader(ref, bounded));
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'IMAGE_INPUT_INVALID') throw error;
      await store.terminal(
        row,
        'rejected',
        'IMAGE_INPUT_INVALID',
        '参考图片文件内容与格式不匹配或已损坏，请重新上传',
      );
      return;
    }
    let upstreamInput = input;
    let upstreamReader = reader;
    let inpaint: InpaintContext | undefined;
    const scene = row.command.sceneRouting;
    if (scene?.sceneKey === 'image.inpaint' && refs.length === 1 && input.mask) {
      const prepared = await prepareInpaint(
        await reader(refs[0]!, bounded),
        await reader(input.mask, bounded),
        input.prompt,
        row.command.source === 'workbench',
        scene.maskMode,
      ).catch(() => null);
      if (!prepared) {
        await store.terminal(
          row,
          'rejected',
          'IMAGE_INPUT_INVALID',
          '编辑蒙版或原图尺寸无效，请重新绘制蒙版后重试',
        );
        return;
      }
      inpaint = prepared.context;
      // A shared asset can play both roles. Only the mask reference gets the normalized bytes.
      const mask = { ...input.mask };
      if (inpaint.isErase) {
        const prompt =
          scene.resolvedErasePrompt ?? (await resolveErase(row, providers, inpaint, bounded));
        if (prompt === undefined) return;
        upstreamInput = { ...input, mask, prompt };
      } else upstreamInput = { ...input, mask, prompt: prepared.prompt, input_fidelity: 'high' };
      upstreamReader = async (ref, signal) =>
        ref === mask ? prepared.maskPng : reader(ref, signal);
    }
    if (row.command.expiresAt <= epochMs() || stop.aborted) {
      await store.terminal(row, 'rejected', 'IMAGE_CREDENTIAL_UNAVAILABLE', null);
      return;
    }
    const endpoint = row.admitted.endpoint;
    if (endpoint) {
      if (!providers.assertImageDispatch) {
        await store.terminal(row, 'rejected', 'IMAGE_CREDENTIAL_UNAVAILABLE', null);
        return;
      }
      try {
        await providers.assertImageDispatch(endpoint);
      } catch (error) {
        if (!isProviderDispatchPolicyError(error)) throw error;
        await store.terminal(row, 'rejected', error.code, null);
        return;
      }
    }
    let key: string;
    try {
      key = providers.openImageSnapshot(row.owner_id, row.snapshot);
    } catch {
      await store.terminal(row, 'rejected', 'IMAGE_CREDENTIAL_UNAVAILABLE', null);
      return;
    }
    if (!(await store.submitting(row))) return;
    const transport = transports.transport ? outbound : singleUseSubmissionFetch(outbound);
    let sent = false;
    let httpStatus: number | undefined;
    const driver = protocol(row, upstreamReader, async (url, options) => {
      if (row.command.expiresAt <= epochMs() || stop.aborted) throw new Error('IMAGE_DEADLINE');
      sent = true;
      const response = await transport(url, options);
      httpStatus = response.status;
      return response;
    });
    const result = input.async
      ? await driver.submitAsync(upstreamInput, key, bounded)
      : await driver.submit(upstreamInput, key, bounded, upstreamReader);
    if (result.state === 'returned') await returned(row, result.images, inpaint);
    else if (result.state === 'submitted') await store.submitted(row, result.upstreamTaskId);
    else {
      const expiredBeforeSend = !sent && (row.command.expiresAt <= epochMs() || stop.aborted);
      const errorCode = expiredBeforeSend ? 'IMAGE_CREDENTIAL_UNAVAILABLE' : result.code;
      if (!input.async) {
        const observed = result.observation;
        log.warn('IMAGE_SYNC_SUBMIT_FAILED', {
          jobId: row.id,
          driver: row.command.route.driver,
          ...(httpStatus === undefined ? {} : { httpStatus }),
          ...(observed && 'requestId' in observed ? { requestId: observed.requestId } : {}),
          errorCode,
        });
      }
      const observed = result.observation;
      const status =
        httpStatus ?? (observed && 'statusCode' in observed ? observed.statusCode : undefined);
      if (
        scene &&
        !expiredBeforeSend &&
        !bounded.aborted &&
        isRetryableSceneFailure({
          ...(status === undefined ? {} : { status }),
          code: errorCode,
          outcomeUnknown: result.state === 'unknown',
        })
      ) {
        const next = await store.advanceSceneCandidate(row);
        if (next) {
          log.warn('IMAGE_SCENE_FALLBACK', {
            jobId: row.id,
            sceneKey: scene.sceneKey,
            fromModelId: input.model,
            toModelId: next.modelId,
            ...(status === undefined ? {} : { httpStatus: status }),
            errorCode,
          });
          return;
        }
      }
      await store.terminal(
        row,
        expiredBeforeSend ? 'rejected' : result.state,
        errorCode,
        !expiredBeforeSend && result.state === 'rejected' ? (result.publicMessage ?? null) : null,
      );
    }
  };
  const expired = (row: GenerationExecution) => {
    const code = row.error_code;
    const outcome: ImageQueryOutcome =
      code === 'IMAGE_QUERY_UNKNOWN' ||
      code === 'IMAGE_DOWNLOAD_FAILED' ||
      code === 'IMAGE_STORAGE_UNAVAILABLE'
        ? { state: 'retry', code }
        : { state: 'failed', code: 'IMAGE_QUERY_LIMIT' };
    return store.acceptQueryOutputs(row, [], outcome);
  };
  const query = async (claimed: GenerationExecution, outbound: typeof fetch) => {
    const row = await store.beginQuery(claimed);
    if (!row) {
      await expired(claimed);
      return;
    }
    let key: string;
    try {
      const providers = provider();
      if (!providers) throw new Error('IMAGE_CREDENTIAL_UNAVAILABLE');
      const credential = await providers.resolveImageTaskCredential(
        row.owner_id,
        row.admitted.providerConfigId,
        row.admitted.endpoint ? 'custom' : 'onelink',
      );
      const endpoint = row.admitted.endpoint;
      // A key for a moved card must not reach the old task's frozen endpoint.
      if (typeof credential === 'string') {
        if (endpoint) throw new Error('IMAGE_CREDENTIAL_UNAVAILABLE');
        key = credential;
      } else {
        if (credential.baseUrl !== endpoint?.baseUrl || credential.authMode !== endpoint.authMode)
          throw new Error('IMAGE_CREDENTIAL_UNAVAILABLE');
        key = credential.apiKey;
      }
    } catch {
      await store.terminal(row, 'failed', 'IMAGE_CREDENTIAL_UNAVAILABLE', null);
      return;
    }
    if (stop.aborted) {
      await store.release(row);
      return;
    }
    if (!(await store.queryInTime(row))) {
      await expired(row);
      return;
    }
    const deadline = Math.min(row.command.expiresAt, row.async_deadline!.getTime());
    const remaining = deadline - epochMs();
    if (remaining <= 0) {
      await expired(row);
      return;
    }
    const bounded = AbortSignal.any([stop, AbortSignal.timeout(remaining)]);
    let dispatchExpired = false;
    const transport: typeof fetch = async (url, options) => {
      stop.throwIfAborted();
      if (epochMs() >= deadline) {
        dispatchExpired = true;
        throw new Error('IMAGE_QUERY_LIMIT');
      }
      return outbound(url, options);
    };
    const queryAt = monotonicMs();
    const result = await protocol(row, undefined, transport).queryAsync(
      row.command.input,
      key,
      row.upstream_task_id!,
      row.query_attempt,
      bounded,
    );
    const queryMs = Math.round(monotonicMs() - queryAt);
    const diagnostics: ImageQueryDiagnostics = {
      queryOutcome: result.queryOutcome ?? result.state,
    };
    if (result.httpStatus !== undefined) diagnostics.httpStatus = result.httpStatus;
    if (result.upstreamCode !== undefined) diagnostics.upstreamCode = result.upstreamCode;
    const metrics: AsyncImageMetrics = { downloadMs: 0, cosPutMs: 0, totalBytes: 0 };
    try {
      if (stop.aborted) await store.release(row);
      else if (dispatchExpired) await expired(row);
      else if (result.state === 'returned') {
        const { outputs, outcome } = await materializeAsyncGeneration(
          row,
          result.images,
          store,
          objects,
          decode,
          stop,
          metrics,
        );
        if (stop.aborted) await store.release(row);
        else if (
          (await store.acceptQueryOutputs(row, outputs, { ...outcome, ...diagnostics })) ===
          'completed'
        )
          await verify(row);
      } else await store.acceptQueryOutputs(row, [], result);
    } finally {
      log.info('IMAGE_ASYNC_STEP', {
        jobId: row.id,
        queryAttempt: row.query_attempt,
        ...diagnostics,
        queryMs,
        downloadMs: Math.round(metrics.downloadMs),
        ...(metrics.downloadTtfbMs === undefined
          ? {}
          : { downloadTtfbMs: Math.round(metrics.downloadTtfbMs) }),
        ...(metrics.downloadBodyMs === undefined
          ? {}
          : { downloadBodyMs: Math.round(metrics.downloadBodyMs) }),
        cosPutMs: Math.round(metrics.cosPutMs),
        totalBytes: metrics.totalBytes,
      });
    }
  };
  return async (row: GenerationExecution): Promise<void> => {
    stop.throwIfAborted();
    if (row.phase === 'materializing' || (row.phase === 'waiting' && row.checkpoint)) {
      await materialize(row);
      return;
    }
    if (row.phase === 'submitting') {
      const stored = row.command.input.async
        ? undefined
        : await files
            .load(row.id, row.command.messageId, row.command.input.n ?? 1)
            .catch(() => undefined);
      if (stored) await saveOutputs(row, stored);
      else await store.terminal(row, 'unknown', 'IMAGE_SUBMISSION_UNKNOWN', null);
      return;
    }
    const route = row.command.route;
    if (
      !isImageDriver(route?.driver) ||
      row.command.profile !== route.driver ||
      !route.paramSpec ||
      !route.requestDefaults ||
      !route.outputSpec
    ) {
      if (row.phase === 'ready') await store.terminal(row, 'rejected', 'IMAGE_INPUT_INVALID', null);
      else await store.terminal(row, 'failed', 'IMAGE_QUERY_FAILED', null);
      return;
    }
    const endpoint = row.admitted.endpoint;
    const outbound =
      transports.transport ??
      (endpoint
        ? createCustomProviderFetch({
            allowLoopback: endpoint.allowLoopback,
            timeoutMs: 180_000,
            ...(row.command.input.async ? {} : { maxResponseBytes: SYNC_JSON_BODY_LIMIT }),
          })
        : fetch);
    if (row.phase === 'ready') await submit(row, outbound);
    else if (row.phase === 'waiting') await query(row, outbound);
  };
}
