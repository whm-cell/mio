import { MEDIA_VERSION } from '@mio/compute-contracts';
import { createId } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import type { LogContext } from '@mio/foundation/logging';
import { epochMs } from '@mio/foundation/time';
import {
  MEDIA_AVAILABLE_OPERATIONS,
  mediaObjectPrefix,
  mediaResourceClass,
  parseMediaCommand,
  parseMediaControl,
  parseMediaManifest,
  parseMediaResult,
} from '@mio/compute-contracts';
import type {
  MediaCommand,
  MediaControl,
  MediaFile,
  MediaResult,
  MediaFailureCode,
  WorkerExecutionIdentity,
  WorkerExecutionPhase,
} from '@mio/compute-contracts';
import type { ObjectStore } from './adapters/cos.ts';
import type { Journal } from './adapters/journal.ts';
import { isJournalFailure } from './adapters/journal.ts';
import { mediaIdentity, mediaPlanRevision } from './adapters/media-journal.ts';
import type {
  MediaAttempt,
  MediaDigest,
  MediaJournal,
  MediaOutputDigest,
  MediaPhase,
} from './adapters/media-journal.ts';
import { MediaFiles } from './adapters/media-files.ts';
import { MediaProcessAdapter, mediaProcessGone } from './adapters/media-process.ts';
import type { MediaExecutor, LocalMediaFile } from './media-execution.ts';
import type { ResourceSlots } from './resource-slots.ts';

export type MediaStore = Pick<
  ObjectStore,
  'downloadMedia' | 'uploadMedia' | 'headMedia' | 'verifyMedia'
>;
export type MediaUploadRetries = Map<string, { attempts: number; nextAt: number }>;
export interface MediaPublisher {
  publishMedia(result: MediaResult): Promise<void>;
}
const log = createLogger('worker', 'media');
const MEDIA_DOWNLOAD_CONCURRENCY = 4;
const MEDIA_UPLOAD_CONCURRENCY = 4;
const MEDIA_EXECUTION_BUDGET_MS = 60 * 60 * 1000;
const UPLOAD_RECOVERY_BACKOFF_MS = [60_000, 120_000, 300_000, 900_000, 1_800_000] as const;
const MAX_UPLOAD_RECOVERIES = UPLOAD_RECOVERY_BACKOFF_MS.length;
const terminal = (phase: MediaPhase) => ['succeeded', 'failed', 'cancelled'].includes(phase);
const failures: MediaFailureCode[] = [
  'INPUT_INVALID',
  'INPUT_CHANGED',
  'INPUT_TOO_LARGE',
  'INPUT_TOO_LONG',
  'OUTPUT_INVALID',
  'CAPABILITY_UNAVAILABLE',
  'EXECUTION_FAILED',
  'EXECUTION_TIMEOUT',
  'STORAGE_FAILURE',
  'WORKER_INTERRUPTED',
  'DISK_FULL',
];
type Outcome = MediaResult extends infer R
  ? R extends MediaResult
    ? Omit<R, 'version' | 'type' | 'messageId' | 'commandId' | 'jobId' | 'attemptId' | 'attempt'>
    : never
  : never;

function hasUnknownProcess(attempt: MediaAttempt): boolean {
  return Object.values(attempt.steps).some(
    (step) =>
      ['intent', 'running'].includes(step.state) &&
      !mediaProcessGone(step.pid, step.processIdentity),
  );
}

function retryableUpload(attempt: MediaAttempt): boolean {
  return (
    attempt.phase === 'reconciling' &&
    attempt.unknownCode === 'UPLOAD_UNKNOWN' &&
    !Object.values(attempt.uploads).some((upload) => upload.state === 'rejected') &&
    !hasUnknownProcess(attempt)
  );
}

function sameDigest(actual: MediaDigest, expected: MediaDigest): boolean {
  return actual.size === expected.size && actual.sha256 === expected.sha256;
}

function outputDigest(
  files: MediaFiles,
  name: string,
  signal: AbortSignal,
): Promise<MediaOutputDigest> {
  return files.digest(name, signal).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error('OUTPUT_MISMATCH');
    throw error;
  });
}

function uploadErrorContext(error: unknown): LogContext {
  type Detail = {
    code?: string;
    name?: string;
    statusCode?: number;
    headers?: Record<string, string>;
    RequestId?: string;
  };
  const failure = error as (Detail & { cause?: Detail }) | null;
  // Unclassified storage failures leave the durable intent in UPLOAD_UNKNOWN.
  const fields: LogContext = { errorCode: 'UPLOAD_UNKNOWN' };
  if (
    error instanceof Error &&
    [
      'STORAGE_FAILURE',
      'STORAGE_WRITE_REJECTED',
      'EXECUTION_TIMEOUT',
      'OBJECT_HEAD_INVALID',
      'MEDIA_OBJECT_RESPONSE',
      'OUTPUT_MISMATCH',
    ].includes(error.message)
  )
    fields.errorCode = error.message;
  for (const detail of [failure, failure?.cause]) {
    if (!detail) continue;
    if (typeof detail.code === 'string') fields.errorCode = detail.code;
    if (typeof detail.name === 'string') fields.errorName = detail.name;
    if (typeof detail.statusCode === 'number') fields.httpStatus = detail.statusCode;
    const requestId = detail.headers?.['x-cos-request-id'] ?? detail.RequestId;
    if (typeof requestId === 'string') fields.requestId = requestId;
  }
  return fields;
}

// Drain siblings after the first failure so none can write checkpoints after settlement.
async function transferBatch<T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal,
  transfer: (item: T, index: number, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  const failed = new AbortController();
  const batch = AbortSignal.any([signal, failed.signal]);
  const results: R[] = [];
  let journalError: unknown;
  let next = 0;
  async function run() {
    try {
      while (!batch.aborted && next < items.length) {
        const index = next++;
        results[index] = await transfer(items[index]!, index, batch);
      }
    } catch (error) {
      // A later SQLite failure must still stop consumption and prevent ACK.
      if (isJournalFailure(error)) journalError = error;
      failed.abort(error);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  if (journalError) throw journalError;
  batch.throwIfAborted();
  return results;
}

/** An orphan can still consume CPU after a restart; reserve its slot before other runtimes start. */
export function reserveMediaProcesses(journal: MediaJournal, slots: ResourceSlots): void {
  for (const attempt of journal.unfinished()) {
    const resource = mediaResourceClass(attempt.command.operation),
      id = attempt.command.attemptId;
    slots.setHold(resource, id, hasUnknownProcess(attempt));
  }
}

/** Lifecycle and durable side effects only; operation plans enter through MediaExecutor. */
function executionIdentity(command: MediaCommand): WorkerExecutionIdentity {
  return {
    executionId: createId(),
    protocol: 'media',
    jobId: command.jobId,
    attemptId: command.attemptId,
    inspectionId: null,
    resource: mediaResourceClass(command.operation),
    slots: 1,
  };
}

export class MediaWorker {
  readonly #store: MediaStore;
  readonly #publisher: MediaPublisher;
  readonly #journal: MediaJournal;
  readonly #directory: string;
  readonly #executor: MediaExecutor;
  readonly #stop: AbortSignal;
  readonly #slots: ResourceSlots;
  readonly #active = new Map<string, AbortController>();
  readonly #deliveries = new Map<string, { command: MediaCommand; task: Promise<void> }>();
  readonly #executionIds = new Map<string, string>();
  readonly #publishing = new Map<string, Promise<void>>();
  readonly #background = new Map<string, Promise<void>>();
  readonly #uploadRetries: MediaUploadRetries;
  readonly #ffmpegThreads: number | undefined;
  readonly #failed: (error: unknown) => void;
  #backgroundError: unknown;
  #closing = false;
  #healthy = true;
  constructor(
    store: MediaStore,
    publisher: MediaPublisher,
    journal: Pick<Journal, 'media'>,
    directory: string,
    executor: MediaExecutor,
    stop: AbortSignal,
    slots: ResourceSlots,
    failed: (error: unknown) => void = () => {},
    ffmpegThreads?: number,
    uploadRetries: MediaUploadRetries = new Map(),
  ) {
    this.#store = store;
    this.#publisher = publisher;
    this.#journal = journal.media;
    this.#directory = directory;
    this.#executor = executor;
    this.#stop = stop;
    this.#slots = slots;
    this.#failed = failed;
    this.#ffmpegThreads = ffmpegThreads;
    this.#uploadRetries = uploadRetries;
  }
  #event(attempt: MediaAttempt, outcome: Outcome): MediaResult {
    const command = attempt.command;
    return parseMediaResult({
      version: MEDIA_VERSION,
      type: 'media.result',
      messageId: createId(),
      commandId: command.messageId,
      jobId: command.jobId,
      attemptId: command.attemptId,
      attempt: command.attempt,
      ...outcome,
    });
  }
  #transition(attempt: MediaAttempt, phase: MediaPhase, outcome: Outcome): void {
    const id = attempt.command.attemptId;
    if (outcome.state === 'reconciling' && outcome.errorCode === 'UPLOAD_UNKNOWN')
      this.#trackUpload(id);
    else this.#uploadRetries.delete(id);
    if (
      phase === 'reconciling' &&
      outcome.state === 'reconciling' &&
      attempt.phase === phase &&
      attempt.unknownCode === outcome.errorCode
    )
      return;
    this.#journal.transition(attempt, phase, this.#event(attempt, outcome));
    const resource = mediaResourceClass(attempt.command.operation);
    this.#slots.setHold(
      resource,
      id,
      phase === 'reconciling' &&
        outcome.state === 'reconciling' &&
        outcome.errorCode === 'PROCESS_UNKNOWN',
    );
  }
  #flush(id: string): Promise<void> {
    const pending = this.#publishing.get(id);
    if (pending) return pending.then(() => this.#flush(id));
    const operation = (async () => {
      for (let event = this.#journal.pending(id); event; event = this.#journal.pending(id)) {
        await this.#publisher.publishMedia(event);
        this.#journal.confirm(event.messageId);
      }
    })().finally(() => {
      if (this.#publishing.get(id) === operation) this.#publishing.delete(id);
    });
    this.#publishing.set(id, operation);
    return operation;
  }
  async handle(command: MediaCommand, ack: () => void): Promise<void> {
    command = parseMediaCommand(command);
    if (!this.#healthy || this.#closing || this.#stop.aborted) throw new Error('WORKER_NOT_READY');
    const id = command.attemptId;
    const existing = this.#deliveries.get(id);
    if (existing) {
      if (mediaIdentity(existing.command) !== mediaIdentity(command))
        throw new Error('ATTEMPT_CONFLICT');
      await existing.task;
      ack();
      return;
    }
    const task = this.#handleDelivery(command, ack);
    this.#deliveries.set(id, { command, task });
    try {
      await task;
    } finally {
      this.#deliveries.delete(id);
    }
  }

  #phase(attemptId: string, phase: WorkerExecutionPhase): void {
    const id = this.#executionIds.get(attemptId);
    if (id) this.#slots.phase(id, phase);
  }

  async #handleDelivery(command: MediaCommand, ack: () => void): Promise<void> {
    await this.#background.get(command.attemptId);
    if (this.#active.has(command.attemptId)) throw new Error('WORKER_NOT_READY');
    const controller = new AbortController();
    this.#active.set(command.attemptId, controller);
    let release: (() => void) | undefined;
    try {
      const existing = this.#journal.get(command.attemptId);
      const attempt = this.#journal.accept(command);
      if (!terminal(attempt.phase) && existing && attempt.phase !== 'received') {
        if (!this.#hasUploadSchedule(attempt)) await this.#recover(attempt);
      } else if (!terminal(attempt.phase) && this.#journal.cancelled(command.attemptId)) {
        this.#transition(attempt, 'cancelled', { state: 'cancelled' });
      } else if (
        !terminal(attempt.phase) &&
        !MEDIA_AVAILABLE_OPERATIONS.includes(command.operation)
      ) {
        this.#transition(attempt, 'failed', {
          state: 'failed',
          errorCode: 'CAPABILITY_UNAVAILABLE',
        });
      } else if (!terminal(attempt.phase)) {
        const execution = executionIdentity(command);
        try {
          release = await this.#slots.wait(
            mediaResourceClass(command.operation),
            AbortSignal.any([this.#stop, controller.signal]),
            execution,
          );
          this.#executionIds.set(command.attemptId, execution.executionId);
        } catch (error) {
          if (!controller.signal.aborted) throw error;
          this.#settleError(attempt, error);
        }
        if (!terminal(attempt.phase)) {
          attempt.startedAt = epochMs();
          await this.#execute(attempt, controller);
        }
      }
      await this.#flush(command.attemptId);
      this.#phase(command.attemptId, 'finalizing');
      ack();
      attempt.ackDispatched = true;
      this.#journal.save(attempt);
      await this.#cleanup(attempt);
    } catch (error) {
      if (isJournalFailure(error)) this.#healthy = false;
      throw error;
    } finally {
      this.#active.delete(command.attemptId);
      this.#executionIds.delete(command.attemptId);
      release?.();
    }
  }
  async control(value: MediaControl, ack: () => void): Promise<void> {
    const control = parseMediaControl(value);
    try {
      if (!this.#healthy) throw new Error('WORKER_NOT_READY');
      const attempt = this.#journal.get(control.attemptId);
      if (attempt && attempt.command.jobId !== control.jobId) throw new Error('ATTEMPT_CONFLICT');
      if (control.action === 'cancel') {
        this.#journal.cancel(control);
        this.#active.get(control.attemptId)?.abort(new Error('MEDIA_CANCELLED'));
      } else this.#uploadRetries.delete(control.attemptId);
      // The startup scan can resume this same attempt even after the control ACK.
      ack();
      if (attempt) this.#scheduleRecovery(control.attemptId);
    } catch (error) {
      if (isJournalFailure(error)) this.#healthy = false;
      throw error;
    }
  }
  #scheduleRecovery(id: string): void {
    if (this.#closing || this.#active.has(id) || this.#background.has(id)) return;
    const pending = this.#recoverOwned(id)
      .catch((error: unknown) => {
        this.#backgroundError ??= error;
        if (isJournalFailure(error)) this.#healthy = false;
        this.#failed(error);
      })
      .finally(() => this.#background.delete(id));
    this.#background.set(id, pending);
  }
  /** End admission and drain every ACKed recovery before releasing journal/broker ownership. */
  async close(): Promise<void> {
    this.#closing = true;
    for (const controller of this.#active.values()) controller.abort(new Error('WORKER_STOPPED'));
    await Promise.all(this.#background.values());
    if (this.#backgroundError) throw this.#backgroundError;
  }
  async recover(trigger: 'connection' | 'explicit' = 'explicit'): Promise<void> {
    await Promise.all(this.#background.values());
    if (this.#backgroundError) throw this.#backgroundError;
    // Snapshot only pre-existing attempts. Concurrent live attempts must never be recovered.
    const attempts = this.#journal.recoverable();
    try {
      for (const attempt of attempts) {
        const id = attempt.command.attemptId;
        // Reconnecting must drain the outbox without bypassing a live or exhausted schedule.
        if (trigger === 'connection' && this.#hasUploadSchedule(attempt)) {
          if (!this.#active.has(id)) await this.#flush(id);
        } else await this.#recoverOwned(id);
      }
    } catch (error) {
      if (isJournalFailure(error)) this.#healthy = false;
      throw error;
    }
  }
  /** Only known terminal copies are eligible; unknown attempts are never swept. */
  async cleanupExpired(): Promise<void> {
    try {
      for (const attempt of this.#journal.cleanupCandidates())
        await this.#recoverOwned(attempt.command.attemptId);
    } catch (error) {
      if (isJournalFailure(error)) this.#healthy = false;
      throw error;
    }
  }
  #hasUploadSchedule(attempt: MediaAttempt): boolean {
    const id = attempt.command.attemptId;
    return this.#uploadRetries.has(id) && retryableUpload(attempt) && !this.#journal.cancelled(id);
  }
  #trackUpload(id: string): void {
    if (!this.#uploadRetries.has(id))
      this.#uploadRetries.set(id, {
        attempts: 0,
        nextAt: epochMs() + UPLOAD_RECOVERY_BACKOFF_MS[0],
      });
  }
  async reconcilePendingUploads(): Promise<void> {
    try {
      // Retain only IDs while waiting for storage, not every attempt's output inventory.
      const ids = new Set<string>();
      for (const attempt of this.#journal.unfinished())
        if (retryableUpload(attempt)) ids.add(attempt.command.attemptId);
      for (const id of this.#uploadRetries.keys()) if (!ids.has(id)) this.#uploadRetries.delete(id);
      for (const id of ids) {
        if (this.#closing || this.#stop.aborted) return;
        if (this.#active.has(id) || this.#background.has(id)) continue;
        if (this.#journal.cancelled(id)) {
          this.#uploadRetries.delete(id);
          continue;
        }
        const retry = this.#uploadRetries.get(id);
        if (!retry) {
          this.#trackUpload(id);
          continue;
        }
        if (retry.attempts >= MAX_UPLOAD_RECOVERIES || epochMs() < retry.nextAt) continue;
        // A redelivery must wait for the same owner, just like an ACKed control recovery.
        const recovery = this.#recoverOwned(id).finally(() => {
          this.#background.delete(id);
          // Count started rounds even when the broker disconnects mid-recovery.
          if (this.#uploadRetries.get(id) !== retry) return;
          retry.attempts++;
          const delay = UPLOAD_RECOVERY_BACKOFF_MS[retry.attempts];
          if (delay !== undefined) retry.nextAt = epochMs() + delay;
        });
        this.#background.set(id, recovery);
        await recovery;
      }
    } catch (error) {
      if (isJournalFailure(error)) this.#healthy = false;
      throw error;
    }
  }
  async #recoverOwned(id: string): Promise<void> {
    if (this.#active.has(id)) return;
    const attempt = this.#journal.get(id);
    if (!attempt) return;
    this.#active.set(id, new AbortController());
    try {
      await this.#recover(attempt);
    } finally {
      this.#active.delete(id);
    }
  }
  async #recover(attempt: MediaAttempt): Promise<void> {
    const id = attempt.command.attemptId;
    if (terminal(attempt.phase)) {
      this.#slots.setHold(mediaResourceClass(attempt.command.operation), id, false);
      await this.#flush(id);
      await this.#cleanup(attempt);
      return;
    }
    // A disconnected delivery may be durable while still waiting for a slot.
    if (attempt.phase === 'received' && !this.#journal.cancelled(id)) return;
    const resource = mediaResourceClass(attempt.command.operation);
    const processUnknown = hasUnknownProcess(attempt);
    this.#slots.setHold(resource, id, processUnknown);
    if (processUnknown) {
      this.#transition(attempt, 'reconciling', {
        state: 'reconciling',
        errorCode: 'PROCESS_UNKNOWN',
      });
    } else if (Object.values(attempt.uploads).some((upload) => upload.state === 'intent')) {
      await this.#recoverOutputs(attempt);
    } else if (this.#journal.cancelled(id))
      this.#transition(attempt, 'cancelled', { state: 'cancelled' });
    else if (
      attempt.result &&
      (['output_ready', 'uploading'].includes(attempt.phase) ||
        attempt.unknownCode === 'UPLOAD_UNKNOWN')
    ) {
      await this.#recoverOutputs(attempt);
    } else if (
      attempt.phase !== 'reconciling' ||
      Object.values(attempt.steps).some((step) => ['intent', 'running'].includes(step.state))
    )
      this.#transition(attempt, 'failed', { state: 'failed', errorCode: 'WORKER_INTERRUPTED' });
    await this.#flush(id);
    await this.#cleanup(attempt);
  }
  async #recoverOutputs(attempt: MediaAttempt): Promise<void> {
    const id = attempt.command.attemptId;
    // A lost connection during the first HEAD must not restart the same scan indefinitely.
    if (attempt.unknownCode === 'UPLOAD_UNKNOWN') this.#trackUpload(id);
    const budget = AbortSignal.any([this.#stop, AbortSignal.timeout(MEDIA_EXECUTION_BUDGET_MS)]);
    const signal = AbortSignal.any([budget, this.#active.get(id)!.signal]);
    let release: (() => void) | undefined;
    const execution = executionIdentity(attempt.command);
    try {
      release = await this.#slots.waitForOutputRecovery(execution.resource, signal, execution);
      this.#executionIds.set(id, execution.executionId);
      const uploads = Object.entries(attempt.uploads);
      let hasRejected = uploads.some(([, upload]) => upload.state === 'rejected');
      const absentIntents: string[] = [];
      const rehashed = new Map<string, MediaOutputDigest>();
      const files = new MediaFiles(this.#directory, id);
      for (const [name, upload] of uploads) {
        if (upload.state !== 'intent') continue;
        const cancelled = this.#journal.cancelled(id);
        if (await this.#confirmUpload(attempt, name, cancelled ? budget : signal)) continue;
        // A 404 is authoritative only after the adapter has drained the same-key PUT.
        if (cancelled || hasRejected || this.#journal.cancelled(id)) {
          absentIntents.push(name);
          continue;
        }
        // Finish the local read on cancellation: the 404 is known and no PUT has started.
        const actual = await outputDigest(files, name, budget);
        if (!sameDigest(actual, upload.digest)) throw new Error('OUTPUT_MISMATCH');
        if (this.#journal.cancelled(id)) {
          absentIntents.push(name);
          continue;
        }
        signal.throwIfAborted();
        try {
          await this.#confirmUpload(attempt, name, signal, { files, actual });
          rehashed.set(name, actual);
        } catch (error) {
          // A definitive refusal disables writes for the remainder of this same scan.
          if (
            !(error instanceof Error && error.message === 'EXECUTION_FAILED') ||
            attempt.uploads[name]!.state !== 'rejected'
          )
            throw error;
          hasRejected = true;
        }
      }
      const cancelled = this.#journal.cancelled(id);
      if (cancelled || hasRejected) {
        // Commit absent intents only with the outcome, never on a partial HEAD scan.
        for (const name of absentIntents) delete attempt.uploads[name];
        if (cancelled) this.#transition(attempt, 'cancelled', { state: 'cancelled' });
        else
          this.#transition(attempt, 'failed', { state: 'failed', errorCode: 'EXECUTION_FAILED' });
        return;
      }
      await this.#finish(attempt, signal, true, rehashed);
    } catch (error) {
      if (this.#stop.aborted) throw error;
      this.#settleError(attempt, error);
    } finally {
      this.#executionIds.delete(id);
      release?.();
    }
  }
  async #cleanup(attempt: MediaAttempt, superseded = false): Promise<void> {
    if (!terminal(attempt.phase) || this.#journal.pending(attempt.command.attemptId)) return;
    if (attempt.phase === 'failed' && attempt.failedAt === undefined) {
      // Older journal entries have no failure timestamp: start a conservative retention window.
      attempt.failedAt = epochMs();
      this.#journal.save(attempt);
    }
    if (
      attempt.phase === 'failed' &&
      !superseded &&
      !Object.values(attempt.uploads).some((upload) => upload.state === 'rejected') &&
      attempt.command.attempt < 3 &&
      epochMs() - attempt.failedAt! < 24 * 60 * 60 * 1000
    )
      return;
    if (hasUnknownProcess(attempt)) return;
    if (!attempt.cleaned) {
      const { jobId, attemptId } = attempt.command;
      const files = new MediaFiles(this.#directory, attemptId);
      try {
        await files.clean();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== 'EBUSY' && code !== 'ENOTEMPTY' && code !== 'EPERM' && code !== 'EACCES')
          throw error;
        // Leave cleaned unset so the next terminal sweep can retry without a broker reconnect.
        log.warn('MEDIA_CLEANUP_DEFERRED', { jobId, attemptId });
        return;
      }
      attempt.cleaned = true;
      this.#journal.save(attempt);
    }
    if (
      attempt.phase === 'succeeded' ||
      attempt.phase === 'cancelled' ||
      attempt.command.attempt === 3
    )
      for (const prior of this.#journal.predecessors(attempt.command))
        await this.#cleanup(prior, true);
  }
  async #execute(attempt: MediaAttempt, controller: AbortController): Promise<void> {
    const signal = AbortSignal.any([
      controller.signal,
      this.#stop,
      AbortSignal.timeout(Math.max(1, MEDIA_EXECUTION_BUDGET_MS - (epochMs() - attempt.startedAt))),
    ]);
    try {
      if (this.#journal.cancelled(attempt.command.attemptId)) {
        this.#transition(attempt, 'cancelled', { state: 'cancelled' });
        return;
      }
      const revision = mediaPlanRevision(attempt.command);
      if (attempt.phase === 'received' && attempt.planRevision !== revision) {
        // A restart can interrupt copying old checkpoints before any process starts.
        // Discard only this unstarted attempt's copies, including partially copied slices.
        await new MediaFiles(this.#directory, attempt.command.attemptId).clean();
        attempt.inputs = {};
        attempt.steps = {};
        attempt.planRevision = revision;
      }
      const files = new MediaFiles(this.#directory, attempt.command.attemptId);
      if (attempt.phase === 'received') await this.#reuseCheckpoints(attempt, files, signal);
      attempt.phase = 'downloading';
      this.#journal.save(attempt);
      this.#phase(attempt.command.attemptId, 'downloading');
      await transferBatch(
        attempt.command.inputs,
        MEDIA_DOWNLOAD_CONCURRENCY,
        signal,
        async (input, index, batch) => {
          const name = `input-${index}`;
          const prior = attempt.inputs[name];
          const digest = prior
            ? await files.digest(name, batch)
            : await this.#store.downloadMedia(input, files, name, batch);
          batch.throwIfAborted();
          if (digest.size !== input.sizeBytes) throw new Error('INPUT_CHANGED');
          if (prior && (prior.size !== digest.size || prior.sha256 !== digest.sha256))
            throw new Error('OUTPUT_MISMATCH');
          attempt.inputs[name] = digest;
          this.#journal.save(attempt);
        },
      );
      this.#transition(attempt, 'executing', { state: 'running', stage: 'execute', progress: 0 });
      this.#phase(attempt.command.attemptId, 'processing');
      let lastProgress = 0,
        lastStage = '';
      const progress = (stage: string, fraction: number) => {
        if (epochMs() - lastProgress < 2000 && stage === lastStage && fraction !== 1) return;
        lastProgress = epochMs();
        lastStage = stage;
        this.#transition(attempt, 'executing', { state: 'running', stage, progress: fraction });
        void this.#flush(attempt.command.attemptId).catch((error) => {
          if (isJournalFailure(error)) {
            this.#healthy = false;
            controller.abort(error);
          }
        });
      };
      const process = new MediaProcessAdapter(
        files,
        this.#journal,
        attempt,
        signal,
        progress,
        this.#ffmpegThreads,
      );
      attempt.result = await this.#executor(attempt.command, {
        run: (step, discoverOutputs) => process.run(step, discoverOutputs),
        read: (name, maxBytes) => files.read(name, maxBytes),
        write: (name, value) => files.write(name, value),
      });
      signal.throwIfAborted();
      attempt.phase = 'output_ready';
      this.#journal.save(attempt);
      await this.#finish(attempt, signal);
    } catch (error) {
      if (isJournalFailure(error)) throw error;
      if (this.#stop.aborted && !this.#journal.cancelled(attempt.command.attemptId)) throw error;
      this.#settleError(
        attempt,
        controller.signal.aborted
          ? controller.signal.reason
          : signal.aborted
            ? new Error('EXECUTION_TIMEOUT')
            : error,
      );
    }
  }
  async #reuseCheckpoints(
    attempt: MediaAttempt,
    files: MediaFiles,
    signal: AbortSignal,
  ): Promise<void> {
    const prior = this.#journal.checkpointSource(attempt.command);
    if (!prior) return;
    if (hasUnknownProcess(prior)) throw new Error('PROCESS_UNKNOWN');
    const source = new MediaFiles(this.#directory, prior.command.attemptId);
    for (const [name, digest] of Object.entries(prior.inputs)) {
      await files.reuse(source, name, digest, signal);
      attempt.inputs[name] = digest;
      this.#journal.save(attempt);
    }
    if (prior.planRevision !== attempt.planRevision) return;
    for (const [id, checkpoint] of Object.entries(prior.steps)) {
      if (checkpoint.state !== 'complete' || !checkpoint.result) continue;
      for (const [name, digest] of Object.entries(checkpoint.outputs))
        await files.reuse(source, name, digest, signal);
      attempt.steps[id] = {
        ...structuredClone(checkpoint),
        reusedFromAttemptId: prior.command.attemptId,
      };
      this.#journal.save(attempt);
    }
  }
  #settleError(attempt: MediaAttempt, error: unknown): void {
    if (isJournalFailure(error)) {
      this.#healthy = false;
      throw error;
    }
    const code =
      (error as NodeJS.ErrnoException | undefined)?.code === 'ENOSPC'
        ? 'DISK_FULL'
        : error instanceof Error
          ? error.message
          : '';
    const processUnknown = hasUnknownProcess(attempt);
    if (
      processUnknown ||
      code === 'PROCESS_UNKNOWN' ||
      code === 'OUTPUT_MISMATCH' ||
      code === 'UPLOAD_UNKNOWN' ||
      Object.values(attempt.uploads).some((upload) => upload.state === 'intent')
    ) {
      this.#transition(attempt, 'reconciling', {
        state: 'reconciling',
        errorCode:
          code === 'OUTPUT_MISMATCH'
            ? 'OUTPUT_MISMATCH'
            : code === 'PROCESS_UNKNOWN' || processUnknown
              ? 'PROCESS_UNKNOWN'
              : 'UPLOAD_UNKNOWN',
      });
    } else if (this.#journal.cancelled(attempt.command.attemptId))
      this.#transition(attempt, 'cancelled', { state: 'cancelled' });
    else
      this.#transition(attempt, 'failed', {
        state: 'failed',
        errorCode: failures.includes(code as MediaFailureCode)
          ? (code as MediaFailureCode)
          : 'EXECUTION_FAILED',
      });
  }
  /** Only the recovery HEAD (no PUT source) can report absence to the caller. */
  async #confirmUpload(
    attempt: MediaAttempt,
    name: string,
    signal: AbortSignal,
    source?: { files: MediaFiles; actual: MediaOutputDigest },
  ): Promise<MediaFile | null> {
    const upload = attempt.uploads[name]!;
    const { key, file, digest } = upload;
    const timings: { putMs?: number; headMs?: number; verifyGetMs?: number } = {};
    async function measure<T>(key: keyof typeof timings, operation: () => Promise<T>) {
      const start = epochMs();
      try {
        return await operation();
      } finally {
        timings[key] = epochMs() - start;
      }
    }
    let putEtag: string | undefined;
    let stage: 'put' | 'head' | 'verify' = 'put';
    let confirmed: MediaFile;
    try {
      if (source) {
        try {
          const receipt = await measure('putMs', () =>
            this.#store.uploadMedia(
              key,
              source.files,
              name,
              source.actual,
              file.contentType,
              signal,
            ),
          );
          putEtag = receipt.etag;
        } catch (error) {
          // A forbidden overwrite leaves an existing object, never a receipt for this PUT.
          if (!(error instanceof Error && error.message === 'STORAGE_OBJECT_EXISTS')) throw error;
        }
      }
      stage = 'head';
      const object = await measure('headMs', () => this.#store.headMedia(key, signal));
      if (!object && !source) return null;
      if (!object) throw new Error('UPLOAD_UNKNOWN');
      if (object.sizeBytes !== digest.size || object.sha256 !== digest.sha256)
        throw new Error('OUTPUT_MISMATCH');
      if (putEtag !== undefined) {
        if (object.etag !== putEtag) throw new Error('OUTPUT_MISMATCH');
      } else {
        stage = 'verify';
        const matches = await measure('verifyGetMs', () =>
          this.#store.verifyMedia(key, object.etag, digest.size, digest.sha256, signal),
        );
        if (!matches) throw new Error('OUTPUT_MISMATCH');
      }
      confirmed = {
        ...file,
        key,
        sizeBytes: digest.size,
        sha256: digest.sha256,
        etag: object.etag,
      };
    } catch (error) {
      if (!signal.aborted || signal.reason?.name === 'TimeoutError') {
        const { jobId, attemptId } = attempt.command;
        log.warn('MEDIA_UPLOAD_FAILED', {
          jobId,
          attemptId,
          stage,
          artifact: name,
          ...uploadErrorContext(error),
        });
      }
      if (stage === 'put' && error instanceof Error && error.message === 'STORAGE_WRITE_REJECTED') {
        upload.state = 'rejected';
        this.#journal.saveUpload(attempt, name);
        throw new Error('EXECUTION_FAILED', { cause: error });
      }
      if (error instanceof Error && error.message === 'OUTPUT_MISMATCH') throw error;
      // Never pass an arbitrary SDK error into the journal failure classifier.
      throw new Error('UPLOAD_UNKNOWN', { cause: error });
    } finally {
      log.info('MEDIA_UPLOAD_TIMING', timings);
    }
    signal.throwIfAborted();
    upload.object = confirmed;
    upload.state = 'confirmed';
    this.#journal.saveUpload(attempt, name);
    return confirmed;
  }
  async #upload(
    attempt: MediaAttempt,
    files: MediaFiles,
    file: LocalMediaFile,
    signal: AbortSignal,
    digest?: MediaOutputDigest,
  ): Promise<MediaFile> {
    signal.throwIfAborted();
    const key = mediaObjectPrefix(attempt.command.jobId, attempt.command.attemptId) + file.name;
    const actual = digest ?? (await outputDigest(files, file.name, signal));
    const prior = attempt.uploads[file.name];
    if (prior) {
      // Recovery reconciles pending writes and retains durable receipts for confirmed ones.
      if (!prior.object || prior.key !== key || !sameDigest(actual, prior.digest))
        throw new Error('OUTPUT_MISMATCH');
      return prior.object;
    }
    signal.throwIfAborted();
    if (this.#journal.cancelled(attempt.command.attemptId)) throw new Error('MEDIA_CANCELLED');
    attempt.uploads[file.name] = { file, key, digest: actual, state: 'intent', object: null };
    this.#journal.saveUpload(attempt, file.name);
    return (await this.#confirmUpload(attempt, file.name, signal, { files, actual }))!;
  }
  async #finish(
    attempt: MediaAttempt,
    signal: AbortSignal,
    recovering = false,
    outputs = new Map<string, MediaOutputDigest>(),
  ): Promise<void> {
    if (!attempt.result) throw new Error('OUTPUT_MISMATCH');
    const files = new MediaFiles(this.#directory, attempt.command.attemptId);
    const command = attempt.command,
      prefix = mediaObjectPrefix(command.jobId, command.attemptId);
    // Validate the entire output inventory before the first external side effect.
    parseMediaManifest({
      version: MEDIA_VERSION,
      jobId: command.jobId,
      attemptId: command.attemptId,
      profile: command.profile,
      operation: command.operation,
      data: attempt.result.data,
      files: attempt.result.files.map((file) => ({
        ...file,
        key: prefix + file.name,
        sizeBytes: 1,
        etag: 'pending',
        sha256: '0'.repeat(64),
      })),
    });
    // Fresh immutable outputs were hashed and synced when the step completed.
    // Only reuse disk reads from this recovery, never a pre-interruption MD5.
    for (const step of Object.values(attempt.steps))
      for (const [name, digest] of Object.entries(step.outputs)) {
        if (!recovering && 'md5' in digest) {
          outputs.set(name, digest);
          continue;
        }
        const actual = outputs.get(name) ?? (await outputDigest(files, name, signal));
        if (!sameDigest(actual, digest)) throw new Error('OUTPUT_MISMATCH');
        outputs.set(name, actual);
      }
    // Keep an existing recovery eligible for its schedule across a disconnect, even
    // during the manifest PUT. Each new intent and receipt is persisted by saveUpload.
    if (attempt.unknownCode !== 'UPLOAD_UNKNOWN') {
      attempt.phase = 'uploading';
      this.#journal.save(attempt);
    }
    this.#phase(command.attemptId, 'uploading');
    const uploaded = await transferBatch(
      attempt.result.files,
      MEDIA_UPLOAD_CONCURRENCY,
      signal,
      (file, _index, batch) => this.#upload(attempt, files, file, batch, outputs.get(file.name)),
    );
    const manifest = parseMediaManifest({
      version: MEDIA_VERSION,
      jobId: command.jobId,
      attemptId: command.attemptId,
      profile: command.profile,
      operation: command.operation,
      files: uploaded,
      data: attempt.result.data,
    });
    await files.write('manifest.json', JSON.stringify(manifest));
    const object = await this.#upload(
      attempt,
      files,
      { name: 'manifest.json', role: 'data', contentType: 'application/json' },
      signal,
      outputs.get('manifest.json'),
    );
    const { key, sizeBytes, sha256, etag } = object;
    if (this.#journal.cancelled(command.attemptId))
      this.#transition(attempt, 'cancelled', { state: 'cancelled' });
    else
      this.#transition(attempt, 'succeeded', {
        state: 'succeeded',
        manifest: { key, sizeBytes, sha256, etag },
      });
  }
}
