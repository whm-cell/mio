import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { vi } from 'vitest';
import { mediaObjectPrefix, parseMediaCommand } from '@mio/compute-contracts';
import type { MediaCommand, MediaManifest, MediaProbe, MediaResult } from '@mio/compute-contracts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { createMediaService } from '../../src/compute/media/service.ts';
import { MediaStore } from '../../src/compute/media/store.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { ComputeBroker } from '../../src/integrations/rabbitmq.ts';

export function measuredVideo(
  seconds: number,
  width: number,
  height: number,
  hasAudio: boolean,
): MediaProbe {
  return {
    format: 'mp4',
    durationSeconds: seconds,
    hasVideo: true,
    hasAudio,
    width,
    height,
    rotation: 0,
    sampleAspectRatio: '1:1',
    videoCodec: 'h264',
    audioCodec: hasAudio ? 'aac' : null,
    sampleRate: hasAudio ? 48000 : null,
    channels: hasAudio ? 2 : null,
    fps: 25,
    sourceRanges: {
      video: { start: 0, end: seconds },
      audio: hasAudio ? { start: 0, end: seconds } : null,
    },
  };
}

// Stub only B's wire protocol. The media outbox, manifest verification, business
// output filtering and history registration all run against the video's test DB.
export async function upscaleMedia(
  fixture: {
    pool: Pool;
    databaseUrl: string;
    objects: AssetObjectStore;
    heads: Map<string, Awaited<ReturnType<AssetObjectStore['head']>>>;
  },
  sourceAssetId: string,
  source: MediaProbe,
  output: MediaProbe,
  remux: 'success' | 'failure',
) {
  await fixture.pool.query(computeSchemaSQL);
  const commands: MediaCommand[] = [];
  const data = new Map<string, Buffer>();
  const put = (key: string, value: string) => {
    const bytes = Buffer.from(value);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const etag = 'etag-' + sha256;
    data.set(key, bytes);
    fixture.heads.set(key, { size: bytes.length, etag, sha256 });
    return { key, sizeBytes: bytes.length, etag, sha256 };
  };
  let receive: (event: MediaResult) => Promise<void>;
  const publishMedia = async (payload: MediaCommand) => {
    const command = parseMediaCommand(payload);
    commands.push(command);
    const { version, jobId, attemptId, operation, profile, attempt } = command;
    const event = {
      type: 'media.result' as const,
      version,
      jobId,
      attemptId,
      attempt,
      commandId: command.messageId,
      messageId: randomUUID(),
    };
    if (operation === 'audio.remux' && remux === 'failure')
      return receive({ ...event, state: 'failed', errorCode: 'EXECUTION_FAILED' });
    const prefix = mediaObjectPrefix(jobId, attemptId);
    const manifest: MediaManifest = {
      version,
      jobId,
      attemptId,
      operation,
      profile,
      files: [],
      data: {},
    };
    if (operation === 'media.probe') {
      manifest.data.probe = command.inputs[0]!.assetId === sourceAssetId ? source : output;
    } else {
      manifest.files.push({
        ...put(prefix + 'result.mp4', 'processed MP4'),
        name: 'result.mp4',
        role: 'primary',
        contentType: 'video/mp4',
      });
    }
    await receive({
      ...event,
      state: 'succeeded',
      manifest: put(prefix + 'manifest.json', JSON.stringify(manifest)),
    });
  };
  const broker = vi.spyOn(ComputeBroker, 'connect').mockResolvedValue({
    onClose: () => {},
    consumeMedia: async (fn: typeof receive) => {
      receive = fn;
    },
    publishMedia,
    close: async () => {},
  } as unknown as ComputeBroker);
  const media = createMediaService(
    new MediaStore(new Pool({ connectionString: fixture.databaseUrl })),
    { ...fixture.objects, readMedia: async (key) => data.get(key)! },
    { brokerURL: 'amqp://127.0.0.1/fixture', brokerUser: 'fixture', expectedResultUser: 'worker' },
  );
  return {
    commands,
    media,
    async close() {
      try {
        await media.close();
      } finally {
        broker.mockRestore();
      }
    },
  };
}
