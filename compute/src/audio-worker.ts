import { epochMs } from '@mio/foundation/time';
import type {
  AudioInspectCommandV1,
  AudioInspectFailure,
  AudioInspectResultV1,
  AudioInspection,
  WorkerExecutionIdentity,
} from '@mio/compute-contracts';
import { AUDIO_VIDEO_REFERENCE, audioVideoReferenceKey } from '@mio/compute-contracts';
import { createId } from '@mio/foundation/identifiers';
import type { ObjectStore } from './adapters/cos.ts';
import {
  inspectAudio,
  makeVoiceReference,
  MediaError,
  paths,
  removeAudioFiles,
  requireSpace,
  voiceReferencePath,
} from './adapters/media.ts';
import type { Broker } from './adapters/rabbitmq.ts';
import { ResourceSlots } from './resource-slots.ts';

function failureCode(error: unknown, signal: AbortSignal): AudioInspectFailure {
  if (signal.aborted) return 'AUDIO_INSPECTION_TIMEOUT';
  if (error instanceof MediaError) {
    switch (error.code) {
      case 'EXECUTION_TIMEOUT':
        return 'AUDIO_INSPECTION_TIMEOUT';
      case 'INPUT_CHANGED':
        return 'AUDIO_INPUT_CHANGED';
      case 'INPUT_TOO_LONG':
        return 'AUDIO_DURATION_INVALID';
      case 'INPUT_INVALID':
        return 'AUDIO_INPUT_INVALID';
      default:
        return 'AUDIO_STORAGE_UNAVAILABLE';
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
  return 'AUDIO_STORAGE_UNAVAILABLE';
}

export class AudioWorker {
  private readonly store: Pick<ObjectStore, 'downloadAudio' | 'publishVoiceReference'>;
  private readonly broker: Pick<Broker, 'publishAudio'>;
  private readonly directory: string;
  private readonly scratch: string;
  private readonly stop: AbortSignal;
  private readonly slots: ResourceSlots;

  constructor(
    store: Pick<ObjectStore, 'downloadAudio' | 'publishVoiceReference'>,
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
    const local = { ...command, inspectionId: executionId };
    const inspectionId = local.inspectionId;
    try {
      removeAudioFiles(this.scratch, inspectionId);
      requireSpace(this.directory, input.sizeBytes);
      this.slots.phase(executionId, 'downloading');
      const objectSha256 = await this.store.downloadAudio(
        input,
        this.scratch,
        inspectionId,
        signal,
      );
      this.slots.phase(executionId, 'processing');
      const inspection = await inspectAudio(this.scratch, local, objectSha256, signal);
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
        paths(this.scratch, inspectionId).input,
        voiceReferencePath(this.scratch, inspectionId),
        inspection.durationMs,
        signal,
      );
      if (expiresAt === undefined || epochMs() >= expiresAt)
        throw new MediaError('EXECUTION_TIMEOUT');
      this.slots.phase(executionId, 'finalizing');
      const etag = await this.store.publishVoiceReference(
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
      removeAudioFiles(this.scratch, inspectionId);
    }
  }

  async handle(command: AudioInspectCommandV1, ack: () => void): Promise<void> {
    const execution: WorkerExecutionIdentity = {
      executionId: createId(),
      protocol: 'audio.inspect.v1',
      jobId: command.jobId,
      attemptId: null,
      inspectionId: command.inspectionId,
      resource: 'probe',
      slots: 1,
    };
    const release = await this.slots.wait('probe', this.stop, execution);
    try {
      this.stop.throwIfAborted();
      await this.execute(command, ack, execution.executionId);
    } finally {
      release();
    }
  }

  private async execute(
    command: AudioInspectCommandV1,
    ack: () => void,
    executionId: string,
  ): Promise<void> {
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
    let result: AudioInspectResultV1;
    try {
      const inspection = await this.inspect(command, signal, executionId);
      result = { ...base, state: 'succeeded', inspection };
    } catch (error) {
      result = { ...base, state: 'failed', errorCode: failureCode(error, signal) };
    }
    // Redelivery reconciles the same immutable output key.
    this.stop.throwIfAborted();
    this.slots.phase(executionId, 'finalizing');
    await this.broker.publishAudio(result);
    ack();
  }
}
