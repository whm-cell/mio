import { createId } from '@mio/foundation/identifiers';
import { epochMs } from '@mio/foundation/time';
import {
  AUDIO_INSPECT_PROFILE,
  AUDIO_INSPECTION_LIMITS,
  AUDIO_PRIVATE_WRITE_WINDOW_MS,
  parseAudioComposeCommandV1,
  parseAudioInspectCommandV1,
} from '@mio/compute-contracts';
import type {
  AudioCommandV1,
  AudioComposeInput,
  AudioComposeResultV1,
  AudioInspection,
  AudioInspectionInput,
  AudioInspectResultV1,
  AudioPrivateObject,
  AudioResultV1,
} from '@mio/compute-contracts';
import type { ComputeConfig } from '../compute/config.ts';
import { ComputeBroker, isBrokerUnavailable } from '../integrations/rabbitmq.ts';
import { AudioError } from './contracts.ts';

export type { AudioInspection, AudioInspectionInput } from '@mio/compute-contracts';

export class AudioMediaError extends AudioError {
  constructor(code: string) {
    super(503, code);
  }
}

type Pending = {
  receive: (result: AudioResultV1) => void;
  unavailable: () => void;
};

/** Each instance registers its own stream cursor before publishing audio commands. */
export function createAudioMediaClient(config: ComputeConfig) {
  const pending = new Map<string, Pending>();
  const lifetime = new AbortController();
  let broker: ComputeBroker | undefined;
  let connecting: Promise<ComputeBroker> | undefined;
  let closing: Promise<void> | undefined;

  async function receive(result: AudioResultV1): Promise<void> {
    pending.get(result.commandId)?.receive(result);
  }

  async function connect(): Promise<ComputeBroker> {
    lifetime.signal.throwIfAborted();
    if (broker) return broker;
    connecting ??= (async () => {
      const startup = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]);
      const instance = await ComputeBroker.connect(
        config.brokerURL,
        config.brokerUser,
        config.expectedResultUser,
        startup,
        config.workerUsers,
      );
      let connected = true;
      const disconnected = () => {
        connected = false;
        if (broker === instance) {
          broker = undefined;
          for (const item of pending.values()) item.unavailable();
        }
        void instance.close().catch(() => {});
      };
      instance.onClose(disconnected);
      try {
        await instance.consumeAudio(receive, disconnected, startup);
        startup.throwIfAborted();
        if (!connected) throw new Error('BROKER_CHANNEL_CLOSED');
        broker = instance;
        return instance;
      } catch (error) {
        await instance.close().catch(() => {});
        throw error;
      }
    })().finally(() => {
      connecting = undefined;
    });
    return connecting;
  }

  async function request<T extends AudioResultV1>(
    command: AudioCommandV1,
    matches: (result: AudioResultV1) => result is T,
    cancellation?: AbortSignal,
  ) {
    const inspecting = command.type === 'audio.inspect.request';
    const unavailable = inspecting
      ? 'AUDIO_INSPECTION_UNAVAILABLE'
      : 'AUDIO_COMPOSITION_UNAVAILABLE';
    const timeout = inspecting ? 'AUDIO_INSPECTION_TIMEOUT' : 'AUDIO_COMPOSITION_TIMEOUT';
    const signals = [lifetime.signal, AbortSignal.timeout(180_000)];
    if (cancellation) signals.push(cancellation);
    const signal = AbortSignal.any(signals);
    const cancellationError = () =>
      new AudioMediaError(lifetime.signal.aborted ? unavailable : timeout);
    if (signal.aborted) throw cancellationError();

    const response = Promise.withResolvers<T>();
    const interrupted = Promise.withResolvers<never>();
    const abort = () => interrupted.reject(cancellationError());
    signal.addEventListener('abort', abort, { once: true });
    try {
      const sending = (async () => {
        const instance = await connect();
        if (signal.aborted) throw cancellationError();
        if (broker !== instance) throw new AudioMediaError(unavailable);
        pending.set(command.messageId, {
          receive(result) {
            if (result.jobId === command.jobId && matches(result)) response.resolve(result);
          },
          unavailable: () => interrupted.reject(new AudioMediaError(unavailable)),
        });
        await instance.publishAudio(command);
      })().catch((error: unknown) => {
        if (signal.aborted) throw cancellationError();
        if (isBrokerUnavailable(error)) throw new AudioMediaError(unavailable);
        throw error;
      });
      await Promise.race([sending, interrupted.promise]);
      return await Promise.race([response.promise, interrupted.promise]);
    } finally {
      pending.delete(command.messageId);
      signal.removeEventListener('abort', abort);
    }
  }

  return {
    async compose(
      input: AudioComposeInput,
      cancellation?: AbortSignal,
    ): Promise<AudioPrivateObject> {
      const command = parseAudioComposeCommandV1({
        ...input,
        version: 1,
        type: 'audio.compose.request',
        messageId: createId(),
        expiresAt: epochMs() + AUDIO_PRIVATE_WRITE_WINDOW_MS,
      });
      const result = await request(
        command,
        (result): result is AudioComposeResultV1 =>
          result.type === 'audio.compose.result' &&
          result.outputKey === command.outputKey &&
          result.inputs.length === command.inputs.length &&
          result.inputs.every((source, i) => {
            const expected = command.inputs[i]!;
            return (
              source.key === expected.key &&
              source.etag === expected.etag &&
              source.sizeBytes === expected.sizeBytes &&
              source.sha256 === expected.sha256
            );
          }),
        cancellation,
      );
      if (result.state === 'failed') throw new AudioMediaError(result.errorCode);
      return { key: result.outputKey, ...result.output };
    },

    async inspect(
      input: AudioInspectionInput,
      cancellation?: AbortSignal,
    ): Promise<AudioInspection> {
      const { jobId, purpose, ...object } = input;
      const command = parseAudioInspectCommandV1({
        version: 1,
        type: 'audio.inspect.request',
        profile: AUDIO_INSPECT_PROFILE,
        messageId: createId(),
        inspectionId: createId(),
        jobId,
        purpose,
        input: object,
      });
      const result = await request(
        command,
        (result): result is AudioInspectResultV1 =>
          result.type === 'audio.inspect.result' && result.inspectionId === command.inspectionId,
        cancellation,
      );

      if (result.state === 'failed') throw new AudioMediaError(result.errorCode);
      const inspection = result.inspection;
      const limits = AUDIO_INSPECTION_LIMITS[purpose];
      if (
        inspection.sizeBytes !== object.sizeBytes ||
        (object.sha256 !== undefined && inspection.sha256 !== object.sha256)
      )
        throw new AudioMediaError('AUDIO_INPUT_CHANGED');
      if (
        inspection.durationMs < limits.minDurationMs ||
        inspection.durationMs > limits.maxDurationMs
      )
        throw new AudioMediaError('AUDIO_DURATION_INVALID');
      if (
        (purpose === 'sample' && inspection.format === 'flac') ||
        (purpose === 'output' && inspection.format === 'm4a')
      )
        throw new AudioMediaError('AUDIO_INPUT_INVALID');
      return inspection;
    },

    close(): Promise<void> {
      lifetime.abort();
      closing ??= (async () => {
        await connecting?.catch(() => {});
        const instance = broker;
        broker = undefined;
        await instance?.close();
      })();
      return closing;
    },
  };
}
