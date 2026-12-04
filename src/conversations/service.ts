import { createOwnerWork } from '../account-deletion/owner-work.ts';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import { createId } from '@mio/foundation/identifiers';
import { sha256Utf8 } from '@mio/foundation/hash';
import { isDeepStrictEqual } from 'node:util';
import {
  ConversationError,
  emptyAudioSelection,
  isInFlightRequest,
  outputTruncation,
} from './contracts.ts';
import { audioAction, canonicalAudioContext, freezeConversationAudio } from './audio-context.ts';
import type {
  CaptureContextUsage,
  CompletedTurnText,
  ScriptContinuation,
  ScriptDraftProgress,
  ScriptResumeError,
  ContextUsage,
  Conversation,
  ConversationAudioTools,
  ConversationAudioTurn,
  ConversationEngine,
  ConversationEvent,
  ConversationImageReference,
  ConversationPurpose,
  ConversationRun,
  ConversationRunResult,
  ConversationVision,
  Principal,
  Receipt,
} from './contracts.ts';
import type { ConversationCursor } from './cursor.ts';
import { loadConversationProjectContext } from './project-context.ts';
import type { ConversationProjectContextResolver } from './project-context.ts';
import { scriptContinuationPrompt, scriptDraftStream } from './script-draft.ts';
import { projectConversation, requestModelBinding } from './store.ts';
import type { ConversationStore } from './store.ts';
import { ProviderError, supportsChatReasoning } from '../providers/contracts.ts';
import type { ProviderService } from '../providers/service.ts';
import type { ChatReasoningEffort, ChatRuntimeSnapshot } from '../providers/contracts.ts';
import { AssetError } from '../assets/contracts.ts';
import type { StorageHolderSnapshot } from '../assets/storage.ts';

const log = createLogger('app', 'conversations');
const IMAGE_PREPARATION_CONCURRENCY = 2;
// A separate operation in the same requestId namespace as text and vision sends.
const COMPACTION_DIGEST = 'compact:v1';
type RequestRunResult =
  | ConversationRunResult
  | { status: 'failed'; error: 'SCRIPT_DRAFT_INCOMPLETE' }
  | { status: typeof outputTruncation.reason; scriptProgress: ScriptDraftProgress }
  | { status: typeof outputTruncation.reason; scriptResumeError: ScriptResumeError };
type TurnInput = Awaited<ReturnType<ConversationStore['turnInput']>>;
type DraftContext = NonNullable<Awaited<ReturnType<typeof loadConversationProjectContext>>>;
const publicContextUsage = ({ estimatedTokens, contextWindow, compacted }: ContextUsage) => ({
  estimatedTokens,
  contextWindow,
  compacted,
});

function requireReasoning(
  snapshot: ChatRuntimeSnapshot | undefined,
  effort: ChatReasoningEffort | undefined,
): void {
  if (effort !== undefined && !supportsChatReasoning(snapshot?.reasoning, effort))
    throw new ConversationError(HTTP_STATUS.CONFLICT, 'MODEL_REASONING_UNSUPPORTED');
}

/** Authorization and request ownership remain above the DSH adapter and below HTTP. */
export function createConversationService(
  store: ConversationStore,
  engine: ConversationEngine,
  providers?: Pick<ProviderService, 'selectChat' | 'resolveChat' | 'recordVerification'> &
    Partial<Pick<ProviderService, 'chatContextWindow' | 'selectChatRoute'>>,
  vision?: ConversationVision,
  resolveProjectContext?: ConversationProjectContextResolver,
  audio?: ConversationAudioTools,
  syncStorageHolders?: (owner: string, id: string, read: () => Promise<string[]>) => Promise<void>,
  protectStorageHolders?: {
    strict(owner: string, id: string, assetIds: readonly string[]): Promise<void>;
    available(owner: string, id: string, assetIds: readonly string[]): Promise<readonly string[]>;
  },
) {
  const protectAssetHolds = async (actor: Principal, id: string, assetIds: readonly string[]) => {
    if (!assetIds.length) return;
    try {
      await protectStorageHolders?.strict(actor.userId, id, assetIds);
    } catch (error) {
      if (error instanceof HttpError) throw new ConversationError(error.status, error.code);
      throw error;
    }
  };
  const readAssetIds = async (owner: string, id: string, nativeId: string) => {
    if (!engine.retainedAssetIds) throw new Error('CONVERSATION_STORAGE_UNAVAILABLE');
    const [nativeIds, sampleIds] = await Promise.all([
      engine.retainedAssetIds(nativeId),
      store.storageAudioSampleIds(owner, id),
    ]);
    if (nativeIds === null) return null;
    return [...new Set([...nativeIds, ...sampleIds])];
  };
  const syncAssetHolds = async (actor: Principal, id: string, nativeId: string) => {
    if (!syncStorageHolders || !engine.retainedAssetIds) return;
    await syncStorageHolders(actor.userId, id, async () => {
      const row = await store.storageConversation(actor, id);
      if (row.archived_at) return [];
      // A native append can still land after a read while the request is running.
      if (protectStorageHolders && row.active_request)
        throw new Error('CONVERSATION_STORAGE_UNAVAILABLE');
      const assetIds = await readAssetIds(actor.userId, id, nativeId);
      if (assetIds === null) throw new Error('CONVERSATION_STORAGE_UNAVAILABLE');
      return assetIds;
    });
  };
  const pending = new Map<string, Promise<void>>();
  const receiving = new Map<string, Promise<Receipt>>();
  const admissionStop = new AbortController();
  const admissions = new Set<Promise<unknown>>();
  const cancellations = new Set<string>();
  const listeners = new Map<string, Set<(event: ConversationEvent) => void>>();
  let closing: Promise<void> | undefined;
  let preparingImages = 0;
  const publish = (id: string, event: ConversationEvent) => {
    for (const listener of listeners.get(id) ?? []) {
      try {
        listener(event);
      } catch {
        /* A disconnected subscriber cannot affect accepted execution. */
      }
    }
  };
  const check = () => {
    if (closing)
      throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CONVERSATION_UNAVAILABLE');
  };
  const ownerWork = createOwnerWork((owner) => store.accountClosed(owner));
  const admit = <T>(actor: Principal, work: () => Promise<T>): Promise<T> => {
    check();
    const job = ownerWork.run(actor.userId, () => work());
    admissions.add(job);
    void job.then(
      () => admissions.delete(job),
      () => admissions.delete(job),
    );
    return job;
  };
  const providerAction = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ProviderError) throw new ConversationError(error.status, error.code);
      throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'MODEL_UNAVAILABLE');
    }
  };
  const receiveInOrder = (
    actor: Principal,
    id: string,
    requestId: string,
    work: () => Promise<Receipt>,
  ) => {
    const ownerKey = `${actor.userId}:${id}:${requestId}`;
    const earlier = receiving.get(ownerKey);
    const job = admit(actor, async () => {
      if (earlier) await earlier.catch(() => {});
      return work();
    });
    receiving.set(ownerKey, job);
    const forget = () => {
      if (receiving.get(ownerKey) === job) receiving.delete(ownerKey);
    };
    void job.then(forget, forget);
    return job;
  };
  const receive = async (
    actor: Principal,
    id: string,
    requestId: string,
    digest: string,
    resolveFresh: Parameters<ConversationStore['receive']>[4],
    resolveAudio?: Parameters<ConversationStore['receive']>[5],
    protectAssets?: Parameters<ConversationStore['receive']>[6],
  ) => {
    try {
      return await store.receive(
        actor,
        id,
        requestId,
        digest,
        resolveFresh,
        resolveAudio,
        protectAssets,
      );
    } catch (error) {
      if (!(error instanceof ConversationError) && !pending.has(`${id}:${requestId}`)) {
        try {
          await store.reconcileReception(actor, id, requestId, digest);
        } catch {
          store.markUnavailable();
        }
      }
      throw error;
    }
  };
  const bindRun = (
    actor: Principal,
    id: string,
    dshSessionId: string,
    requestId: string,
    snapshot: ChatRuntimeSnapshot,
    reasoningEffort?: ChatReasoningEffort,
  ): ConversationRun => ({
    userId: actor.userId,
    conversationId: id,
    dshSessionId,
    requestId,
    snapshot,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(protectStorageHolders && {
      assertStorageWriter: () => store.assertRequestWriter(actor, id, requestId),
      assetProtection: {
        async strict(assetIds) {
          await store.assertRequestWriter(actor, id, requestId);
          await protectAssetHolds(actor, id, assetIds);
        },
        async available(assetIds) {
          await store.assertRequestWriter(actor, id, requestId);
          return protectStorageHolders.available(actor.userId, id, assetIds);
        },
      },
    }),
    async observe(observation) {
      await store.observe(id, requestId, observation);
      if (
        observation.purpose !== 'compaction' &&
        observation.status === 200 &&
        ['stop', 'max-tokens'].includes(observation.finish)
      ) {
        // A provider verification failure cannot invalidate a durable model observation.
        await providers!
          .recordVerification(actor, snapshot, `${id}:${requestId}`)
          .catch(() => log.error('PROVIDER_VERIFICATION_UNAVAILABLE'));
      }
    },
  });
  const startRequest = (
    actor: Principal,
    accepted: Receipt,
    dshSessionId: string,
    run: (captureContextUsage: CaptureContextUsage) => Promise<RequestRunResult>,
    settleActivity?: () => Promise<void>,
  ) => {
    const { conversationId: id, requestId } = accepted;
    const key = `${id}:${requestId}`;
    const cancelledBeforeStart = cancellations.delete(key);
    let contextUsage: ContextUsage | undefined;
    const capture: CaptureContextUsage = (read) => {
      if (!listeners.get(id)?.size) return;
      try {
        contextUsage = publicContextUsage(read());
      } catch {
        // An estimate is optional and cannot change the request's outcome.
      }
    };
    const publishTerminal = (receipt: Receipt) =>
      publish(id, {
        type: 'state',
        receipt,
        ...(contextUsage ? { contextUsage } : {}),
      });
    publish(id, { type: 'state', receipt: accepted });
    const running = (async () => {
      let executionEnded = false;
      try {
        const result = cancelledBeforeStart ? 'cancelled' : await run(capture);
        executionEnded = true;
        await settleActivity?.();
        const status = typeof result === 'string' ? result : result.status;
        const truncated = status === outputTruncation.reason;
        const error =
          typeof result !== 'string'
            ? 'error' in result
              ? result.error
              : undefined
            : status === 'failed'
              ? 'MODEL_FAILED'
              : status === 'unknown'
                ? 'PROCESS_INTERRUPTED'
                : undefined;
        publishTerminal(
          await store.finish(
            id,
            requestId,
            truncated ? 'completed' : status,
            error,
            truncated ? outputTruncation.reason : undefined,
            typeof result === 'object' && 'scriptProgress' in result
              ? result.scriptProgress
              : undefined,
            typeof result === 'object' && 'scriptResumeError' in result
              ? result.scriptResumeError
              : undefined,
          ),
        );
      } catch {
        // Account closure is an expected terminal outcome, not a loss of the whole metadata store.
        if (await store.accountClosed(actor.userId).catch(() => false)) return;
        if (!executionEnded) await engine.cancel(dshSessionId, requestId).catch(() => {});
        await settleActivity?.();
        try {
          publishTerminal(await store.reconcileExecution(actor, id, requestId));
        } catch {
          store.markUnavailable();
          publish(id, { type: 'error', code: 'CONVERSATION_UNAVAILABLE' });
        }
      } finally {
        await syncAssetHolds(actor, id, dshSessionId).catch(() =>
          log.warn('CONVERSATION_STORAGE_HOLDERS_UNAVAILABLE'),
        );
      }
    })();
    pending.set(key, running);
    const release = () => {
      if (pending.get(key) !== running) return;
      cancellations.delete(key);
      pending.delete(key);
    };
    void running.then(release, release);
    return accepted;
  };
  const nativeDraft = async (input: TurnInput, signal?: AbortSignal) => {
    if (!input.inputMessageId || !engine.readCompletedTurnText)
      throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_TURN_CORRELATION_MISSING');
    return engine.readCompletedTurnText(input.row.dsh_session_id, input.inputMessageId, signal);
  };

  const currentDraftContext = async (input: TurnInput, body: CompletedTurnText) => {
    if (!resolveProjectContext || !input.scriptDraft) return;
    const { revision, episodeCount, maxBodyBytes } = input.scriptDraft;
    const context = await loadConversationProjectContext(resolveProjectContext, {
      ownerId: input.row.owner_id,
      conversationId: input.row.id,
      userText: body.userText,
      signal: admissionStop.signal,
    });
    if (
      context?.scriptDraft &&
      isDeepStrictEqual(context.scriptDraft, { revision, episodeCount, maxBodyBytes })
    )
      return context;
  };

  const draftResult = (
    input: TurnInput,
    body: CompletedTurnText,
    result: ConversationRunResult,
  ): RequestRunResult => {
    const manuscript = body.scriptDraft;
    const plan = input.scriptDraft!;
    const matched =
      manuscript &&
      manuscript.segment === plan.segment &&
      (plan.episodeCount === null || manuscript.episodeCount === plan.episodeCount);
    if (
      result === 'completed' &&
      ((manuscript && !matched) ||
        (matched && !manuscript.complete) ||
        (plan.segment > 0 && !manuscript))
    )
      return { status: 'failed', error: 'SCRIPT_DRAFT_INCOMPLETE' };
    if (result === outputTruncation.reason) {
      if (!manuscript && !body.hasTools) {
        return { status: result, scriptResumeError: 'SCRIPT_DRAFT_PLAN_MISSING' };
      }
      if (
        body.truncation?.reason === result &&
        matched &&
        manuscript.progress &&
        !body.hasTools &&
        Buffer.byteLength(body.text) <= plan.maxBodyBytes
      )
        return { status: result, scriptProgress: manuscript.progress };
      return { status: result, scriptResumeError: 'SCRIPT_DRAFT_PROGRESS_UNAVAILABLE' };
    }
    return result;
  };

  const readDraftOutcome = async (
    actor: Principal,
    id: string,
    requestId: string,
    result: ConversationRunResult,
  ) => {
    if (result !== 'completed' && result !== outputTruncation.reason) return;
    const input = await store.turnInput(actor, id, requestId);
    if (!input.scriptDraft || !input.inputMessageId || !engine.readCompletedTurnText) return;
    try {
      const body = await nativeDraft(input, admissionStop.signal);
      return { input, body, result: draftResult(input, body, result) };
    } catch (error) {
      // A provider can reach its limit without producing any visible text.
      if (!(error instanceof ConversationError) || error.code !== 'CONVERSATION_TURN_UNAVAILABLE')
        throw error;
      const unavailable: RequestRunResult =
        result === 'completed'
          ? { status: 'failed', error: 'SCRIPT_DRAFT_INCOMPLETE' }
          : { status: result, scriptResumeError: 'SCRIPT_DRAFT_PROGRESS_UNAVAILABLE' };
      return { input, result: unavailable };
    }
  };

  const runContinuation = async (
    actor: Principal,
    binding: ConversationRun,
    continuation: ScriptContinuation,
    context: DraftContext,
    capture: CaptureContextUsage,
  ): Promise<RequestRunResult> => {
    const { conversationId: id, requestId, dshSessionId } = binding;
    if (cancellations.has(`${id}:${requestId}`)) return 'cancelled';
    const result = await engine.run(
      dshSessionId,
      requestId,
      scriptContinuationPrompt(continuation.progress),
      async () => {},
      (event) => {
        // A segment may replace a visibly truncated scene. History supplies the
        // consolidated body after settlement instead of appending mixed text.
        if (event.type !== 'text') publish(id, event);
      },
      binding,
      [],
      undefined,
      capture,
      { purpose: 'drama-script', ...context, scriptContinuation: continuation },
    );
    return (await readDraftOutcome(actor, id, requestId, result))?.result ?? result;
  };

  const finishScriptDraft = async (
    actor: Principal,
    binding: ConversationRun,
    result: ConversationRunResult,
    capture: CaptureContextUsage,
  ): Promise<RequestRunResult> => {
    const { conversationId: id, requestId } = binding;
    const outcome = await readDraftOutcome(actor, id, requestId, result);
    const progress =
      outcome && typeof outcome.result === 'object' && 'scriptProgress' in outcome.result
        ? outcome.result.scriptProgress
        : undefined;
    if (!outcome?.body || !progress) return outcome?.result ?? result;
    if (cancellations.has(`${id}:${requestId}`)) return 'cancelled';
    const context = await currentDraftContext(outcome.input, outcome.body);
    if (!context)
      return { status: outputTruncation.reason, scriptResumeError: 'SCRIPT_DRAFT_SOURCE_CHANGED' };
    await store.claimDraftContinuation(actor, id, requestId, progress, outcome.input.row, true);
    return runContinuation(
      actor,
      binding,
      {
        originMessageId: outcome.input.inputMessageId!,
        progress,
      },
      context,
      capture,
    );
  };
  const selectAudioVoice = (
    actor: Principal,
    id: string,
    voiceRef: string,
    revision: number,
    requestId?: string,
  ) =>
    admit(actor, async () => {
      const selection = await store.selectAudioVoice(
        actor,
        id,
        voiceRef,
        revision,
        (ref) => {
          if (!providers || !audio)
            throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'AUDIO_UNAVAILABLE');
          return audioAction(() => audio.resolveVoice(actor, ref));
        },
        requestId,
      );
      publish(id, { type: 'audio-selection', conversationId: id, selection });
      return selection;
    });
  return {
    selectAudioVoice,
    create(
      actor: Principal,
      modelRef?: string,
      purpose: ConversationPurpose = 'general',
      reasoningEffort?: ChatReasoningEffort,
    ): Promise<Conversation> {
      return admit(actor, async () => {
        if (purpose === 'audio' && (!providers || !audio))
          throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'AUDIO_UNAVAILABLE');
        if (!providers) {
          requireReasoning(undefined, reasoningEffort);
          if (modelRef)
            throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'MODEL_UNAVAILABLE');
        }
        const selection = providers
          ? await providerAction(() => providers.selectChat(actor, modelRef, reasoningEffort))
          : undefined;
        const row = await store.create(actor, createId(), selection, purpose, reasoningEffort);
        try {
          await engine.create(row.dsh_session_id, selection);
          await store.setReady(row.id, true);
        } catch {
          await store.setReady(row.id, false).catch(() => {});
          throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CONVERSATION_UNKNOWN');
        }
        return projectConversation({ ...row, state: 'ready' });
      });
    },
    fork(actor: Principal, id: string, requestId: string, turnEndSeq?: number) {
      return admit(actor, async () => {
        const reservation = await store.reserveFork(
          actor,
          id,
          requestId,
          turnEndSeq,
          (nativeId) => {
            if (!engine.resolveForkBoundary || !engine.fork)
              throw new ConversationError(
                HTTP_STATUS.SERVICE_UNAVAILABLE,
                'CONVERSATION_UNAVAILABLE',
              );
            return engine.resolveForkBoundary(nativeId, turnEndSeq);
          },
        );
        try {
          return await store.completeFork(
            actor,
            reservation.targetId,
            async (nativeId, cutoff, selection) => {
              if (!engine.fork)
                throw new ConversationError(
                  HTTP_STATUS.SERVICE_UNAVAILABLE,
                  'CONVERSATION_UNAVAILABLE',
                );
              const targetId = reservation.targetId;
              await engine.fork(
                reservation.sourceSessionId,
                nativeId,
                cutoff,
                selection,
                protectStorageHolders && ((ids) => protectAssetHolds(actor, targetId, ids)),
                protectStorageHolders && store.ownerSignal,
              );
              if (!protectStorageHolders) await syncAssetHolds(actor, targetId, nativeId);
            },
            Boolean(protectStorageHolders),
          );
        } catch (error) {
          if (error instanceof ConversationError) throw error;
          throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CONVERSATION_UNKNOWN');
        }
      });
    },
    selectModel(actor: Principal, id: string, modelRef: string) {
      return admit(actor, async () => {
        if (!providers) {
          const row = await store.owned(actor, id);
          if (row.archived_at)
            throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_ARCHIVED');
          throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'MODEL_UNAVAILABLE');
        }
        return store.selectModel(actor, id, modelRef, async (row) => {
          if (!providers.selectChatRoute)
            throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'MODEL_UNAVAILABLE');
          const { selection, inputModalities } = await providerAction(() =>
            providers.selectChatRoute!(actor, modelRef, row.reasoning_effort ?? undefined),
          );
          if (!inputModalities.includes('image')) {
            if (!engine.hasRetainedImages)
              throw new ConversationError(
                HTTP_STATUS.SERVICE_UNAVAILABLE,
                'CONVERSATION_UNAVAILABLE',
              );
            if (await engine.hasRetainedImages(row.dsh_session_id))
              throw new ConversationError(HTTP_STATUS.CONFLICT, 'MODEL_MODALITY_UNSUPPORTED');
          }
          return selection;
        });
      });
    },
    list: (
      actor: Principal,
      after: ConversationCursor | undefined,
      limit: number,
      purpose?: 'audio',
    ) => {
      check();
      return purpose === 'audio'
        ? store.list(actor, after, limit, purpose)
        : store.list(actor, after, limit);
    },
    rename: (actor: Principal, id: string, title: string) =>
      admit(actor, () =>
        store.rename(actor, id, (row) => engine.rename(row.dsh_session_id, title)),
      ),
    async cancelDeletedAccount(owner: string, finalizedAt: Date) {
      await store.closeDeletedAccount(owner, finalizedAt);
      const rows = await store.deletionRows(owner, true);
      for (const row of rows)
        if (row.active_request) {
          cancellations.add(row.id + ':' + row.active_request);
          await engine.cancel(row.dsh_session_id, row.active_request);
        }
      await ownerWork.drain(owner);
      await Promise.all(
        rows.flatMap((row) => {
          const run = row.active_request
            ? pending.get(row.id + ':' + row.active_request)
            : undefined;
          return run ? [run] : [];
        }),
      );
      await store.settleDeletedTurns(
        owner,
        rows.map((row) => row.id),
      );
      const remaining = (await store.deletionRows(owner, true)).length;
      return { done: remaining === 0, remaining };
    },
    async deleteAccountBatch(owner: string, signal: AbortSignal) {
      const rows = await store.deletionRows(owner);
      if (rows.length && !engine.purgeSession) throw new Error('LOCAL_SESSION_VOLUME_NOT_OWNED');
      for (const row of rows) {
        signal.throwIfAborted();
        await engine.purgeSession!(row.dsh_session_id, signal);
      }
      signal.throwIfAborted();
      return store.deleteAccountRows(
        owner,
        rows.map((row) => row.id),
      );
    },
    storageHolders(owner: string, purpose?: 'gc') {
      return ownerWork.run(owner, async () => {
        if (!engine.retainedAssetIds) throw new Error('CONVERSATION_STORAGE_UNAVAILABLE');
        const rows = await store.storageConversations(owner);
        const holders: StorageHolderSnapshot[] = [];
        for (const row of rows) {
          // GC holds the media owner lock and also checks committed prospective holds.
          // Reconciliation replaces holds, so it must wait for the active writer to finish.
          if (protectStorageHolders && row.active_request && purpose !== 'gc') {
            holders.push({ type: 'conversation', id: row.id, assetIds: null });
            continue;
          }
          const assetIds = await readAssetIds(owner, row.id, row.dsh_session_id);
          if (assetIds === null && row.state !== 'creating')
            throw new Error('CONVERSATION_STORAGE_UNAVAILABLE');
          holders.push({
            type: 'conversation',
            id: row.id,
            assetIds: protectStorageHolders ? (assetIds ?? []) : assetIds,
          });
        }
        return holders;
      });
    },
    archive: (actor: Principal, id: string) =>
      admit(actor, async () => {
        const archived = await store.archive(actor, id);
        await syncStorageHolders?.(actor.userId, id, async () => []);
        return archived;
      }),
    request: (actor: Principal, id: string, requestId: string) => {
      check();
      return store.request(actor, id, requestId);
    },
    history(actor: Principal, id: string, after: number, limit: number, signal?: AbortSignal) {
      return admit(actor, async () => {
        const stopped = AbortSignal.any([admissionStop.signal, ...(signal ? [signal] : [])]);
        stopped.throwIfAborted();
        const row = await store.owned(actor, id);
        stopped.throwIfAborted();
        return engine.history(
          row.dsh_session_id,
          after,
          limit,
          stopped,
          row.purpose === 'drama-script' ? true : undefined,
        );
      });
    },
    readCompletedTurnText(actor: Principal, id: string, requestId: string, signal?: AbortSignal) {
      return admit(actor, async () => {
        const stopped = AbortSignal.any([admissionStop.signal, ...(signal ? [signal] : [])]);
        stopped.throwIfAborted();
        const input = await store.turnInput(actor, id, requestId);
        stopped.throwIfAborted();
        if (input.row.purpose !== 'drama-script')
          throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_PURPOSE_INVALID');
        if (input.receipt.status !== 'completed')
          throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_TURN_NOT_COMPLETED');
        if (!input.inputMessageId)
          throw new ConversationError(
            HTTP_STATUS.CONFLICT,
            'CONVERSATION_TURN_CORRELATION_MISSING',
          );
        if (!engine.readCompletedTurnText)
          throw new ConversationError(
            HTTP_STATUS.SERVICE_UNAVAILABLE,
            'CONVERSATION_TURN_UNAVAILABLE',
          );
        if (input.scriptDraft?.segment && !input.latest)
          throw new ConversationError(HTTP_STATUS.CONFLICT, 'SCRIPT_DRAFT_RESUME_UNAVAILABLE');
        const body = await nativeDraft(input, stopped);
        return {
          ...body,
          ...(input.scriptDraft && { workspaceRevision: input.scriptDraft.revision }),
        };
      });
    },
    resumeScriptDraft(actor: Principal, id: string, requestId: string, segment: number) {
      return receiveInOrder(actor, id, requestId, async () => {
        const input = await store.turnInput(actor, id, requestId);
        if (input.row.purpose !== 'drama-script' || !input.scriptDraft)
          throw new ConversationError(HTTP_STATUS.CONFLICT, 'SCRIPT_DRAFT_RESUME_UNAVAILABLE');
        if (segment < input.scriptDraft.segment) return input.receipt;
        const progress = input.receipt.scriptProgress;
        if (
          !input.latest ||
          !progress ||
          segment !== progress.segment ||
          !providers ||
          !input.row.model_binding ||
          !input.modelBinding ||
          !input.inputMessageId
        )
          throw new ConversationError(HTTP_STATUS.CONFLICT, 'SCRIPT_DRAFT_RESUME_UNAVAILABLE');
        await pending.get(`${id}:${requestId}`);
        const body = await nativeDraft(input, admissionStop.signal);
        if (
          !body.truncation ||
          body.hasTools ||
          !isDeepStrictEqual(body.scriptDraft?.progress, progress)
        )
          throw new ConversationError(HTTP_STATUS.CONFLICT, 'SCRIPT_DRAFT_RESUME_UNAVAILABLE');
        const context = await currentDraftContext(input, body);
        if (!context)
          throw new ConversationError(HTTP_STATUS.CONFLICT, 'SCRIPT_DRAFT_SOURCE_CHANGED');
        const snapshot = await providerAction(() =>
          providers.resolveChat(actor, input.row.model_binding!),
        );
        const effort = input.modelBinding.reasoningEffort;
        requireReasoning(snapshot, effort);
        const bound =
          effort === undefined ? snapshot : Object.freeze({ ...snapshot, reasoningEffort: effort });
        if (!isDeepStrictEqual(requestModelBinding(bound), input.modelBinding))
          throw new ConversationError(HTTP_STATUS.CONFLICT, 'SCRIPT_DRAFT_MODEL_CHANGED');
        const claimed = await store.claimDraftContinuation(
          actor,
          id,
          requestId,
          progress,
          input.row,
          false,
        );
        if (!claimed.fresh) return claimed.receipt;
        const binding = bindRun(actor, id, input.row.dsh_session_id, requestId, bound, effort);
        return startRequest(actor, claimed.receipt, input.row.dsh_session_id, (capture) =>
          runContinuation(
            actor,
            binding,
            {
              originMessageId: input.inputMessageId!,
              progress,
            },
            context,
            capture,
          ),
        );
      });
    },
    compact(actor: Principal, id: string, requestId: string) {
      return receiveInOrder(actor, id, requestId, async () => {
        const received = await receive(actor, id, requestId, COMPACTION_DIGEST, async (row) => {
          if (!engine.compact || !providers || !row.model_binding)
            throw new ConversationError(
              HTTP_STATUS.CONFLICT,
              'CONVERSATION_COMPACTION_UNSUPPORTED',
            );
          const snapshot = await providerAction(() =>
            providers.resolveChat(actor, row.model_binding!),
          );
          const window = snapshot.contextWindow;
          if (window === undefined || !Number.isSafeInteger(window) || window < 1)
            throw new ConversationError(
              HTTP_STATUS.CONFLICT,
              'CONVERSATION_COMPACTION_UNSUPPORTED',
            );
          return snapshot;
        });
        if (!received.fresh) return received.receipt;
        const nativeId = received.row.dsh_session_id;
        const binding = bindRun(actor, id, nativeId, requestId, received.snapshot!);
        return startRequest(actor, received.receipt, nativeId, (capture) =>
          engine.compact!(nativeId, binding, admissionStop.signal, capture),
        );
      });
    },
    send(
      actor: Principal,
      id: string,
      requestId: string,
      text: string,
      imageAssetIds: string[] = [],
      reasoningEffort?: ChatReasoningEffort,
      audioContext?: unknown,
    ) {
      const ids = [...imageAssetIds];
      const rawAudio = audioContext === undefined ? undefined : canonicalAudioContext(audioContext);
      const digest =
        rawAudio !== undefined
          ? `audio:v1:${sha256Utf8(JSON.stringify([text, ids, reasoningEffort ?? null, rawAudio]))}`
          : reasoningEffort !== undefined
            ? `reasoning:v1:${sha256Utf8(JSON.stringify([text, ids, reasoningEffort]))}`
            : ids.length
              ? `vision:v1:${sha256Utf8(JSON.stringify([text, ids]))}`
              : sha256Utf8(text);
      return receiveInOrder(actor, id, requestId, async () => {
        const images: ConversationImageReference[] = [];
        let preflight: ChatRuntimeSnapshot | undefined;
        if (ids.length) {
          const { row, replay } = await store.existing(actor, id, requestId, digest);
          if (replay) return replay;
          if (row.purpose === 'audio')
            throw new ConversationError(HTTP_STATUS.BAD_REQUEST, 'IMAGE_INPUT_NOT_ALLOWED');
          if (rawAudio !== undefined)
            throw new ConversationError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_CONTEXT_NOT_ALLOWED');
          if (preparingImages >= IMAGE_PREPARATION_CONCURRENCY)
            throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
          preparingImages++;
          try {
            const effort = reasoningEffort ?? row.reasoning_effort ?? undefined;
            if (row.state !== 'ready')
              throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_UNKNOWN');
            if (row.active_request)
              throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_BUSY');
            if (!providers) {
              requireReasoning(undefined, effort);
              throw new ConversationError(HTTP_STATUS.CONFLICT, 'MODEL_MODALITY_UNSUPPORTED');
            }
            if (!row.model_binding)
              throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_MODEL_REQUIRED');
            preflight = await providerAction(() =>
              providers.resolveChat(actor, row.model_binding!),
            );
            requireReasoning(preflight, effort);
            if (!preflight.inputModalities?.includes('image') || !preflight.imageBudget)
              throw new ConversationError(HTTP_STATUS.CONFLICT, 'MODEL_MODALITY_UNSUPPORTED');
            if (ids.length > preflight.imageBudget.maxRequestImages)
              throw new ConversationError(HTTP_STATUS.BAD_REQUEST, 'IMAGE_INPUT_INVALID');
            if (!vision)
              throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
            let representedBytes = 0;
            for (const assetId of ids) {
              const prepared = await vision.prepareRequest(
                actor.userId,
                assetId,
                {
                  maxPixels: preflight.imageBudget.requestImagePixelBudget,
                  maxBytes: preflight.imageBudget.requestImageMaxBytes,
                },
                admissionStop.signal,
              );
              representedBytes += Math.ceil(prepared.previewBytes / 3) * 4;
              if (representedBytes > preflight.imageBudget.maxRequestImageBytes)
                throw new ConversationError(HTTP_STATUS.BAD_REQUEST, 'IMAGE_INPUT_INVALID');
              images.push(prepared.reference);
            }
          } catch (error) {
            if (error instanceof ConversationError) throw error;
            if (error instanceof AssetError) throw new ConversationError(error.status, error.code);
            throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
          } finally {
            preparingImages--;
          }
        }
        let projectContext: Awaited<ReturnType<typeof loadConversationProjectContext>>;
        const received = await receive(
          actor,
          id,
          requestId,
          digest,
          async (row) => {
            if (row.purpose !== 'audio' && rawAudio !== undefined)
              throw new ConversationError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_CONTEXT_NOT_ALLOWED');
            if (row.purpose === 'audio' && (!providers || !audio))
              throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'AUDIO_UNAVAILABLE');
            const effort = reasoningEffort ?? row.reasoning_effort ?? undefined;
            let snapshot: ChatRuntimeSnapshot | undefined;
            if (providers) {
              if (!row.model_binding)
                throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_MODEL_REQUIRED');
              snapshot = await providerAction(() =>
                providers.resolveChat(actor, row.model_binding!),
              );
              requireReasoning(snapshot, effort);
              if (images.length && !snapshot.inputModalities?.includes('image'))
                throw new ConversationError(HTTP_STATUS.CONFLICT, 'MODEL_MODALITY_UNSUPPORTED');
              if (
                preflight &&
                (snapshot.providerConfigId !== preflight.providerConfigId ||
                  snapshot.modelId !== preflight.modelId ||
                  snapshot.adaptationVersion !== preflight.adaptationVersion ||
                  JSON.stringify(snapshot.imageBudget) !== JSON.stringify(preflight.imageBudget))
              )
                throw new ConversationError(HTTP_STATUS.CONFLICT, 'MODEL_VISION_CHANGED');
            } else {
              requireReasoning(undefined, effort);
              if (images.length)
                throw new ConversationError(HTTP_STATUS.CONFLICT, 'MODEL_MODALITY_UNSUPPORTED');
              if (row.model_binding || !engine.available)
                throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'MODEL_UNAVAILABLE');
            }
            if (row.purpose === 'drama-script' && resolveProjectContext)
              projectContext = await loadConversationProjectContext(resolveProjectContext, {
                ownerId: row.owner_id,
                conversationId: row.id,
                userText: text,
                signal: admissionStop.signal,
              });
            return snapshot && effort !== undefined
              ? Object.freeze({ ...snapshot, reasoningEffort: effort })
              : snapshot;
          },
          async (row) => {
            if (row.purpose === 'audio')
              return freezeConversationAudio(
                audio!,
                actor,
                text,
                row.audio_selection,
                rawAudio ?? {},
              );
          },
          protectStorageHolders &&
            ((context) =>
              protectAssetHolds(
                actor,
                id,
                context?.sample ? [...ids, context.sample.assetId] : ids,
              )),
        );
        if (!received.fresh) return received.receipt;
        const nativeId = received.row.dsh_session_id;
        const snapshot = received.snapshot;
        const binding =
          snapshot && bindRun(actor, id, nativeId, requestId, snapshot, snapshot.reasoningEffort);
        let audioSelection = received.row.audio_selection ?? emptyAudioSelection;
        const audioTurn: ConversationAudioTurn | undefined =
          received.audioContext === undefined
            ? undefined
            : {
                userId: actor.userId,
                conversationId: id,
                requestId,
                audioContext: received.audioContext,
                audioSelection,
                async selectAudioVoice(voiceRef) {
                  audioSelection = await selectAudioVoice(
                    actor,
                    id,
                    voiceRef,
                    audioSelection.revision,
                    requestId,
                  );
                  return audioSelection;
                },
              };
        let retryActivity: (() => Promise<void>) | undefined;
        return startRequest(
          actor,
          received.receipt,
          nativeId,
          async (capture) => {
            const scriptDraft =
              binding && images.length === 0 ? projectContext?.scriptDraft : undefined;
            const emit = (event: ConversationEvent) => publish(id, event);
            const draftStream = scriptDraft && scriptDraftStream(emit, requestId);
            const result = await engine.run(
              nativeId,
              requestId,
              text,
              async (inputMessageId) => {
                await store.inputPersisted(id, requestId, inputMessageId, scriptDraft);
                if (!protectStorageHolders)
                  await syncAssetHolds(actor, id, nativeId).catch(() =>
                    log.warn('CONVERSATION_STORAGE_HOLDERS_UNAVAILABLE'),
                  );
                publish(id, {
                  type: 'state',
                  receipt: { conversationId: id, requestId, status: 'input-persisted' },
                });
              },
              draftStream ? draftStream.emit : emit,
              binding,
              images,
              (eventTimeMs, autoTitle) => {
                const project = () => store.inputAdmitted(id, requestId, eventTimeMs, autoTitle);
                return project().catch(() => {
                  // Retain the persisted event for one retry before releasing the active request.
                  retryActivity = project;
                });
              },
              capture,
              {
                purpose: received.row.purpose,
                ...(audioTurn ? { audio: audioTurn } : {}),
                ...(projectContext && {
                  projectContext: projectContext.projectContext,
                  ...(projectContext.scriptWriting && { scriptWriting: true as const }),
                }),
                ...(scriptDraft && { scriptDraft }),
              },
            );
            draftStream?.finish();
            return scriptDraft && binding
              ? finishScriptDraft(actor, binding, result, capture)
              : result;
          },
          async () => {
            const retry = retryActivity;
            retryActivity = undefined;
            await retry?.().catch(() => log.error('CONVERSATION_ACTIVITY_UNAVAILABLE'));
          },
        );
      });
    },
    async cancel(actor: Principal, id: string) {
      check();
      const row = await store.owned(actor, id);
      if (row.archived_at)
        throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_ARCHIVED');
      if (row.active_request) {
        const key = `${id}:${row.active_request}`;
        cancellations.add(key);
        await engine.cancel(row.dsh_session_id, row.active_request);
        const receipt = await store.request(actor, id, row.active_request);
        if (!isInFlightRequest(receipt.status)) cancellations.delete(key);
      }
      return { requested: row.active_request !== null, requestId: row.active_request };
    },
    async subscribe(
      actor: Principal,
      id: string,
      listener: (event: ConversationEvent) => void,
      signal?: AbortSignal,
    ) {
      check();
      signal?.throwIfAborted();
      const row = await store.owned(actor, id);
      signal?.throwIfAborted();
      check();
      let group = listeners.get(id);
      if (!group) listeners.set(id, (group = new Set()));
      group.add(listener);
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        group.delete(listener);
        if (!group.size) listeners.delete(id);
        signal?.removeEventListener('abort', close);
      };
      signal?.addEventListener('abort', close, { once: true });
      try {
        const snapshot = await store.snapshot(actor, id);
        signal?.throwIfAborted();
        check();
        if (engine.contextUsage && row.state === 'ready') {
          const usage = await engine
            .contextUsage(row.dsh_session_id, signal)
            .catch(() => undefined);
          signal?.throwIfAborted();
          check();
          if (usage) {
            const window = row.model_binding
              ? await providers?.chatContextWindow?.(actor, row.model_binding).catch(() => null)
              : usage.contextWindow;
            signal?.throwIfAborted();
            check();
            snapshot.contextUsage = {
              ...publicContextUsage(usage),
              contextWindow: window ?? null,
            };
          }
        }
        return { snapshot, close };
      } catch (error) {
        close();
        throw error;
      }
    },
    close(): Promise<void> {
      return (closing ??= (async () => {
        try {
          admissionStop.abort();
          await Promise.allSettled(admissions);
          let failure: unknown;
          try {
            await engine.close();
          } catch (error) {
            failure = error;
          }
          await Promise.all(pending.values());
          if (failure) throw failure;
        } finally {
          cancellations.clear();
          listeners.clear();
          await store.close();
        }
      })());
    },
  };
}
export type ConversationService = ReturnType<typeof createConversationService>;
