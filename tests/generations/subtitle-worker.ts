import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { vi } from 'vitest';
import { mediaObjectPrefix, parseMediaCommand } from '@mio/compute-contracts';
import type {
  MediaCommand,
  MediaControl,
  MediaManifest,
  MediaProbe,
  MediaResult,
} from '@mio/compute-contracts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { createMediaService } from '../../src/compute/media/service.ts';
import { MediaStore } from '../../src/compute/media/store.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { ComputeBroker } from '../../src/integrations/rabbitmq.ts';
import { measuredVideo } from './video-upscale-media.ts';

// Only emulate the B worker's wire reply and object bytes. The A media queue,
// input identities, ownership, result validation and persistence use the real service.
export async function subtitleWorker(
  fixture: {
    pool: Pool;
    databaseUrl: string;
    objects: AssetObjectStore;
    heads: Map<string, Awaited<ReturnType<AssetObjectStore['head']>>>;
    inputBytes: Map<string, Uint8Array>;
  },
  original: string,
  source: MediaProbe,
  final: MediaProbe,
  cuts: readonly number[] | 'reconcile' | 'missing',
) {
  await fixture.pool.query(computeSchemaSQL);
  const commands: MediaCommand[] = [];
  const put = (key: string, bytes: Buffer) => {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const etag = 'etag-' + sha256;
    fixture.inputBytes.set(key, bytes);
    fixture.heads.set(key, { size: bytes.length, etag, sha256 });
    return { key, sizeBytes: bytes.length, etag, sha256 };
  };
  let receive: (event: MediaResult) => Promise<void>;
  let missing: string | undefined;
  const publishMedia = async (payload: MediaCommand | MediaControl) => {
    if (payload.type === 'media.control') return;
    const command = parseMediaCommand(payload);
    commands.push(command);
    const { version, jobId, attemptId, operation, profile, attempt } = command;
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
    if (operation === 'scenes.detect') {
      if (cuts === 'reconcile') missing = prefix + 'manifest.json';
      if (cuts !== 'missing') manifest.data.scenes = cuts === 'reconcile' ? [12] : [...cuts];
    } else if (operation === 'media.probe') {
      const input = command.inputs[0]!;
      if (input.assetId === original) manifest.data.probe = source;
      else if (input.key.startsWith('mio/media/')) manifest.data.probe = final;
      else {
        const {
          rows: [child],
        } = await fixture.pool.query(
          `SELECT j.command#>>'{upscale,source,durationSeconds}' AS seconds FROM mio_video_jobs j
           JOIN mio_video_executions e ON e.job_id=j.id
           WHERE j.parent_job_id IS NOT NULL AND e.checkpoint#>>'{staged,assetId}'=$1`,
          [input.assetId],
        );
        manifest.data.probe = measuredVideo(Number(child.seconds), 1280, 720, false);
      }
    } else {
      const name = operation + '.mp4';
      manifest.files.push({
        ...put(prefix + name, Buffer.from('000000106674797069736f6d0000000000', 'hex')),
        name,
        role: 'primary',
        contentType: 'video/mp4',
      });
    }
    await receive({
      type: 'media.result',
      version,
      jobId,
      attemptId,
      attempt,
      commandId: command.messageId,
      messageId: randomUUID(),
      state: 'succeeded',
      manifest: put(prefix + 'manifest.json', Buffer.from(JSON.stringify(manifest))),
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
    {
      ...fixture.objects,
      readMedia: async (key) => {
        if (key === missing) {
          missing = undefined;
          throw new Error('transient object read failure');
        }
        return Buffer.from(fixture.inputBytes.get(key)!);
      },
    },
    { brokerURL: 'amqp://127.0.0.1/fixture', brokerUser: 'fixture', expectedResultUser: 'worker' },
  );
  return {
    media,
    commands,
    async close() {
      try {
        await media.close();
      } finally {
        broker.mockRestore();
      }
    },
  };
}
