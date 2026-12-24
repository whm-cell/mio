import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, vi } from 'vitest';
import {
  paths,
  prepareAudioDirectory,
  privateAudioPath,
} from '../../compute/src/adapters/media.ts';
import { Broker } from '../../compute/src/adapters/rabbitmq.ts';
import { AudioWorker } from '../../compute/src/audio-worker.ts';
import { createAudioMediaClient } from '../../src/audio/media.ts';
import { withLocalTestBroker } from '../support/local-broker-fixture.ts';
import { deletionAuthFixture } from '../account-deletion/fixture.ts';
import { creationFixture } from './fixture.ts';

function tone(hz: number) {
  return execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=${hz}:sample_rate=32000:duration=1`,
    '-b:a',
    '128k',
    '-f',
    'mp3',
    'pipe:1',
  ]);
}

/** Only the gateway HTTP exchange and private object storage are local substitutes. */
export async function withAudioWorkbench(
  run: (
    fixture: Awaited<ReturnType<typeof creationFixture>>,
    gateway: ReturnType<typeof vi.fn<typeof fetch>>,
    session: { login: Awaited<ReturnType<typeof deletionAuthFixture>>; cookie: string },
  ) => Promise<void>,
) {
  await withLocalTestBroker(async ({ appBrokerUrl, workerBrokerUrl, userA, userB }) => {
    const base = tone(440),
      high = tone(880);
    const gateway = vi.fn<typeof fetch>(async (_url, init) =>
      Response.json({
        base_resp: { status_code: 0 },
        data: {
          audio: (JSON.parse(String(init?.body)).voice_setting.emotion === 'sad'
            ? high
            : base
          ).toString('hex'),
        },
      }),
    );
    const media = createAudioMediaClient({
      brokerURL: appBrokerUrl,
      brokerUser: userA,
      expectedResultUser: userB,
    });
    const login = await deletionAuthFixture();
    onTestFinished(() => login.close());
    const owner = await login.register();
    const f = await creationFixture({ media, gateway, identity: login.auth.identity, owner });
    const broker = await Broker.connect(workerBrokerUrl, userB, userA);
    const directory = await mkdtemp(join(tmpdir(), 'mio-audio-'));
    const stop = new AbortController();
    const worker = new AudioWorker(
      {
        async readAudioManifest(input, signal) {
          const bytes = await f.objects.readAudio!(input.key, input.etag, input.sizeBytes, signal);
          if (createHash('sha256').update(bytes).digest('hex') !== input.sha256)
            throw new Error('INPUT_CHANGED');
          return bytes;
        },
        async downloadAudio(input, root, id, signal) {
          signal.throwIfAborted();
          const data = await f.objects.readAudio!(input.key, input.etag, input.sizeBytes, signal);
          await writeFile(paths(root, id).input, data, { flag: 'wx' });
          return (await f.objects.head(input.key)).sha256 ?? null;
        },
        async publishPrivateAudio(key, root, id, digest, expiresAt, signal) {
          const bytes = await readFile(privateAudioPath(root, id));
          if (Date.now() >= expiresAt) throw new Error('EXECUTION_TIMEOUT');
          const result = await f.objects.putAudio!(key, bytes, 'mp3', digest.sha256, signal);
          return result.etag;
        },
      },
      broker,
      directory,
      prepareAudioDirectory(directory),
      stop.signal,
    );
    const failure = Promise.withResolvers<never>();
    try {
      await broker.consumeAudio(
        worker.handle.bind(worker),
        failure.reject,
        () => !stop.signal.aborted,
      );
      await Promise.race([run(f, gateway, { login, cookie: owner.cookie }), failure.promise]);
      for (const [url, request] of gateway.mock.calls) {
        expect(String(url)).toMatch(/\/minimax\/v1\/t2a_v2$/);
        expect(request?.method).toBe('POST');
      }
    } finally {
      stop.abort();
      await f.audio.close();
      await broker.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}
