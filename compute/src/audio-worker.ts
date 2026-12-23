import { epochMs } from '@mio/foundation/time';
import type {
  AudioCommandV1,
  AudioComposeCommandV1,
  AudioInspectCommandV1,
  AudioInspectFailure,
  AudioInspectResultV1,
  AudioInspection,
  AudioResultV1,
  WorkerExecutionIdentity,
} from '@mio/compute-contracts';
import {
  AUDIO_INSPECTION_LIMITS,
  AUDIO_MAX_OUTPUT_BYTES,
  AUDIO_PRIVATE_WRITE_WINDOW_MS,
  AUDIO_VIDEO_REFERENCE,
  audioVideoReferenceKey,
} from '@mio/compute-contracts';
import { createId } from '@mio/foundation/identifiers';
import type { ObjectStore } from './adapters/cos.ts';
import {
  inspectAudio,
  makeVoiceReference,
  MediaError,
  paths,
  removeAudioFiles,
  requireProbeSpace,
  privateAudioPath,
} from './adapters/media.ts';
import type { Broker } from './adapters/rabbitmq.ts';
import { composePrivateAudio } from './plans/audio.ts';
import { ResourceSlots } from './resource-slots.ts';

function failureCode<T extends 'AUDIO_INSPECTION_TIMEOUT' | 'AUDIO_COMPOSITION_TIMEOUT'>(
  error: unknown,
  signal: AbortSignal,
  timeout: T,
): Exclude<AudioInspectFailure, 'AUDIO_INSPECTION_TIMEOUT'> | T {
  if (signal.aborted) return timeout;
  if (error instanceof MediaError) {
    switch (error.code) {
      case 'EXECUTION_TIMEOUT':
        return timeout;
      case 'INPUT_CHANGED':
        return 'AUDIO_INPUT_CHANGED';
      case 'INPUT_TOO_LONG':
        return 'AUDIO_DURATION_INVALID';
      case 'INPUT_INVALID':
        return 'AUDIO_INPUT_INVALID';
      case 'DISK_FULL':
      case 'OUTPUT_INVALID':
        return 'AUDIO_STORAGE_UNAVAILABLE';
      default:
        throw error;
    }
  }
  const failure = error as { statusCode?: number; message?: string } | null;
  if (
    failure?.statusCode === 412 ||
    failure?.statusCode === 404 ||
    failure?.message === 'INPUT_CHANGED' ||
    failure?.message === 'INPUT_SIZE_MISMATCH' ||
    failure?.message === 'INPUT_TOO_LARGE'
  )
    return 'AUDIO_INPUT_CHANGED';
  if (failure?.message === 'EXECUTION_TIMEOUT') return timeout;
  if (
    (failure?.statusCode !== undefined && failure.statusCode >= 400 && failure.statusCode <= 599) ||
    (error instanceof Error &&
      [
        'UPLOAD_UNKNOWN',
        'OUTPUT_MISMATCH',
        'OBJECT_HEAD_INVALID',
        'STORAGE_FAILURE',
        'MEDIA_OBJECT_RESPONSE',
      ].includes(error.message)) ||
    (error instanceof Error && 'errno' in error && 'syscall' in error)
  )
    return 'AUDIO_STORAGE_UNAVAILABLE';
  throw error;
}

export class AudioWorker {
  private readonly store: Pick<ObjectStore, 'downloadAudio' | 'publishPrivateAudio'>;
  private readonly broker: Pick<Broker, 'publishAudio'>;
  private readonly directory: string;
  private readonly scratch: string;
  private readonly stop: AbortSignal;
  private readonly slots: ResourceSlots;
  private readonly reservations = new Map<string, number>();

  constructor(
    store: Pick<ObjectStore, 'downloadAudio' | 'publishPrivateAudio'>,
    broker: Pick<Broker, 'publishAudio'>,
    directory: string,
    scratch: string,
    stop: AbortSignal,
    slots = new ResourceSlots(),
  ) {
    this.store = store;
    this.broker = broker;
    this.directory = directory;
    this.scratch = scratch;
    this.stop = stop;
    this.slots = slots;
  }

  private async inspect(
    command: AudioInspectCommandV1,
    signal: AbortSignal,
    executionId: string,
  ): Promise<AudioInspection> {
    const { input } = command;
    const expiresAt = input.videoReferenceExpiresAt;
    if (expiresAt !== undefined && epochMs() >= expiresAt)
      throw new MediaError('EXECUTION_TIMEOUT');
    const inspectionId = executionId;
    const path = paths(this.scratch, inspectionId).input;
    try {
      removeAudioFiles(this.scratch, inspectionId);
      requireProbeSpace(this.directory, input.sizeBytes, this.reservations);
      this.reservations.set(path, input.sizeBytes);
      this.slots.phase(executionId, 'downloading');
      const objectSha256 = await this.store.downloadAudio(
        input,
        this.scratch,
        inspectionId,
        signal,
      );
      this.slots.phase(executionId, 'processing');
      const inspection = await inspectAudio(
        this.scratch,
        { input, purpose: command.purpose, inspectionId },
        objectSha256,
        signal,
      );
      const assetId = input.videoReferenceAssetId;
      if (
        !assetId ||
        inspection.durationMs < AUDIO_VIDEO_REFERENCE.minDurationMs ||
        (inspection.format === 'mp3' &&
          inspection.codec === 'mp3' &&
          inspection.durationMs <= AUDIO_VIDEO_REFERENCE.maxDurationMs)
      ) {
        return inspection;
      }
      const { durationMs, ...digest } = await makeVoiceReference(
        path,
        privateAudioPath(this.scratch, inspectionId),
        inspection.durationMs,
        signal,
      );
      if (expiresAt === undefined || epochMs() >= expiresAt)
        throw new MediaError('EXECUTION_TIMEOUT');
      this.slots.phase(executionId, 'finalizing');
      const etag = await this.store.publishPrivateAudio(
        audioVideoReferenceKey(assetId),
        this.scratch,
        inspectionId,
        digest,
        expiresAt,
        signal,
      );
      return {
        ...inspection,
        videoReference: {
          assetId,
          durationMs,
          sizeBytes: digest.size,
          sha256: digest.sha256,
          etag,
        },
      };
    } finally {
      this.reservations.delete(path);
      removeAudioFiles(this.scratch, inspectionId);
    }
  }

  private async compose(command: AudioComposeCommandV1, executionId: string, signal: AbortSignal) {
    const sources = command.inputs.map((input) => {
      const id = createId();
      return { input, id, path: paths(this.scratch, id).input };
    });
    const output = privateAudioPath(this.scratch, executionId);
    const totalBytes = command.inputs.reduce(
      (sum, source) => sum + source.sizeBytes,
      AUDIO_MAX_OUTPUT_BYTES,
    );
    requireProbeSpace(this.directory, totalBytes, this.reservations);
    for (const source of sources) this.reservations.set(source.path, source.input.sizeBytes);
    this.reservations.set(output, AUDIO_MAX_OUTPUT_BYTES);
    try {
      let durationMs = 0;
      for (const { input, id } of sources) {
        this.slots.phase(executionId, 'downloading');
        const objectSha256 = await this.store.downloadAudio(input, this.scratch, id, signal);
        this.slots.phase(executionId, 'processing');
        const facts = await inspectAudio(
          this.scratch,
          { input, inspectionId: id, purpose: 'output' },
          objectSha256,
          signal,
        );
        if (facts.format !== 'mp3' || facts.codec !== 'mp3') throw new MediaError('INPUT_INVALID');
        durationMs += facts.durationMs;
        if (durationMs > AUDIO_INSPECTION_LIMITS.output.maxDurationMs)
          throw new MediaError('INPUT_TOO_LONG');
      }
      const digest = await composePrivateAudio(
        sources.map((file) => file.path),
        output,
        durationMs,
        signal,
      );
      if (epochMs() >= command.expiresAt) throw new MediaError('EXECUTION_TIMEOUT');
      signal.throwIfAborted();
      this.slots.phase(executionId, 'uploading');
      const etag = await this.store.publishPrivateAudio(
        command.outputKey,
        this.scratch,
        executionId,
        digest,
        command.expiresAt,
        AbortSignal.any([this.stop, AbortSignal.timeout(60_000)]),
      );
      return { etag, sha256: digest.sha256, sizeBytes: digest.size };
    } finally {
      this.reservations.delete(output);
      for (const source of sources) this.reservations.delete(source.path);
      for (const source of sources) removeAudioFiles(this.scratch, source.id);
      removeAudioFiles(this.scratch, executionId);
    }
  }

  async handle(command: AudioCommandV1, ack: () => void): Promise<void> {
    const inspecting = command.type === 'audio.inspect.request';
    const execution: WorkerExecutionIdentity = {
      executionId: createId(),
      protocol: inspecting ? 'audio.inspect.v1' : 'audio.compose.v1',
      jobId: command.jobId,
      attemptId: inspecting ? null : command.messageId,
      inspectionId: inspecting ? command.inspectionId : null,
      resource: inspecting ? 'probe' : 'encode',
      slots: 1,
    };
    let release: (() => void) | undefined;
    try {
      let result: AudioResultV1;
      if (inspecting) {
        release = await this.slots.wait('probe', this.stop, execution);
        this.stop.throwIfAborted();
        result = await this.executeInspection(command, execution.executionId);
      } else {
        const base = {
          version: 1 as const,
          type: 'audio.compose.result' as const,
          messageId: createId(),
          commandId: command.messageId,
          jobId: command.jobId,
          inputs: command.inputs,
          outputKey: command.outputKey,
        };
        const remaining = command.expiresAt - epochMs();
        const signal = AbortSignal.any([
          this.stop,
          AbortSignal.timeout(Math.max(0, Math.min(AUDIO_PRIVATE_WRITE_WINDOW_MS, remaining))),
        ]);
        try {
          if (remaining <= 0 || remaining > AUDIO_PRIVATE_WRITE_WINDOW_MS)
            throw new MediaError('EXECUTION_TIMEOUT');
          release = await this.slots.wait('encode', signal, execution);
          signal.throwIfAborted();
          const output = await this.compose(command, execution.executionId, signal);
          result = { ...base, state: 'succeeded', output };
        } catch (error) {
          const errorCode =
            error instanceof MediaError && error.code === 'OUTPUT_INVALID'
              ? 'AUDIO_COMPOSITION_UNAVAILABLE'
              : failureCode(error, signal, 'AUDIO_COMPOSITION_TIMEOUT');
          result = { ...base, state: 'failed', errorCode };
        }
      }
      // A redelivery reconciles the same immutable destination before acknowledging.
      this.stop.throwIfAborted();
      this.slots.phase(execution.executionId, 'finalizing');
      await this.broker.publishAudio(result);
      ack();
    } finally {
      release?.();
    }
  }

  private async executeInspection(
    command: AudioInspectCommandV1,
    executionId: string,
  ): Promise<AudioInspectResultV1> {
    const deadline = command.input.videoReferenceExpiresAt;
    const durationMs =
      deadline === undefined ? 150_000 : Math.max(0, Math.min(150_000, deadline - epochMs()));
    const signal = AbortSignal.any([this.stop, AbortSignal.timeout(durationMs)]);
    const base = {
      version: 1 as const,
      type: 'audio.inspect.result' as const,
      messageId: createId(),
      commandId: command.messageId,
      inspectionId: command.inspectionId,
      jobId: command.jobId,
    };
    try {
      const inspection = await this.inspect(command, signal, executionId);
      return { ...base, state: 'succeeded', inspection };
    } catch (error) {
      return {
        ...base,
        state: 'failed',
        errorCode: failureCode(error, signal, 'AUDIO_INSPECTION_TIMEOUT'),
      };
    }
  }
}
