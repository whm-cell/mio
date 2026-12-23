import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, type Writable } from 'node:stream';
import {
  AUDIO_COMMAND_QUEUE,
  AUDIO_RESULT_QUEUE,
  AUDIO_COMPOSE_WRITE_WINDOW_MS,
  AUDIO_MAX_MESSAGE_BYTES,
  parseAudioComposeCommandV1,
  parseAudioComposeManifestV1,
  parseAudioComposeResultV1,
  RESULT_QUEUE,
  type AudioComposeCommandV1,
  type AudioComposeResultV1,
  type AudioInspectCommandV1,
  type AudioInspectResultV1,
  type AudioInspectionInput,
} from '@mio/compute-contracts';
import { expect, it, vi } from 'vitest';
import { prepareAudioDirectory } from '../../compute/src/adapters/media.ts';
import { Broker } from '../../compute/src/adapters/rabbitmq.ts';
import { AudioWorker } from '../../compute/src/audio-worker.ts';
import { createAudioMediaClient } from '../../src/audio/media.ts';
import { ComputeBroker } from '../../src/integrations/rabbitmq.ts';
import { withLocalTestBroker } from '../support/local-broker-fixture.ts';

function input(): AudioInspectionInput {
  const assetId = randomUUID();
  return {
    jobId: randomUUID(),
    assetId,
    key: `mio/raw/${assetId}/${randomUUID()}`,
    sizeBytes: 12345,
    etag: '"audio"',
    purpose: 'sample',
  };
}

function result(command: AudioInspectCommandV1, durationMs: number): AudioInspectResultV1 {
  return {
    version: 1,
    type: 'audio.inspect.result',
    messageId: randomUUID(),
    commandId: command.messageId,
    inspectionId: command.inspectionId,
    jobId: command.jobId,
    state: 'succeeded',
    inspection: {
      durationMs,
      format: 'wav',
      mimeType: 'audio/wav',
      codec: 'pcm_s16le',
      sampleRate: 16000,
      channels: 1,
      sizeBytes: 12345,
      sha256: 'a'.repeat(64),
    },
  };
}

it('routes out-of-order results to independent stream cursors', async () => {
  await withLocalTestBroker(
    async ({ appBrokerUrl, workerBrokerUrl, userA, userB, queueDefinitions }) => {
      const queues = await queueDefinitions();
      const stream = queues.find(({ name }) => name === AUDIO_RESULT_QUEUE);
      expect(stream).toMatchObject({
        type: 'stream',
        operator_policy: 'mio-audio-result-retention',
        effective_policy_definition: { 'max-length-bytes': 64 * 1024 ** 2 },
        arguments: expect.arrayContaining([
          ['x-max-age', 'longstr', '1h'],
          ['x-stream-max-segment-size-bytes', 'long', 8 * 1024 ** 2],
        ]),
      });
      expect(stream?.effective_policy_definition).not.toHaveProperty('overflow');
      for (const name of [AUDIO_COMMAND_QUEUE, RESULT_QUEUE])
        expect(queues.find((queue) => queue.name === name)).toMatchObject({
          type: 'quorum',
          operator_policy: 'mio-capacity',
          effective_policy_definition: {
            'max-length-bytes': 1024 ** 3,
            overflow: 'reject-publish',
          },
        });

      const config = { brokerURL: appBrokerUrl, brokerUser: userA, expectedResultUser: userB };
      const firstClient = createAudioMediaClient(config);
      const secondClient = createAudioMediaClient(config);
      const firstWorker = await Broker.connect(workerBrokerUrl, userB, userA);
      const secondWorker = await Broker.connect(workerBrokerUrl, userB, userA);
      const bothArrived = Promise.withResolvers<void>();
      const published = Promise.withResolvers<void>();
      const referenceId = randomUUID();
      const reference = {
        assetId: referenceId,
        durationMs: 4000,
        sizeBytes: 64000,
        sha256: 'b'.repeat(64),
        etag: '"reference"',
      };
      const first = {
        ...input(),
        purpose: 'output' as const,
        videoReferenceAssetId: referenceId,
        videoReferenceExpiresAt: Date.now() + 120_000,
      };
      const second = input();
      const seen = new Set<string>();
      const workerFailure = Promise.withResolvers<never>();
      void workerFailure.promise.catch(() => {});
      const originalsAcked = Promise.withResolvers<void>();
      let acknowledgements = 0;
      const consume = async (worker: Broker) =>
        worker.consumeAudio(
          async (command, ack) => {
            if (command.type !== 'audio.inspect.request') throw new Error('EXPECTED_INSPECTION');
            seen.add(command.jobId);
            if (seen.size === 2) bothArrived.resolve();
            await bothArrived.promise;
            if (command.jobId === first.jobId) {
              await published.promise;
              expect(command.input.videoReferenceAssetId).toBe(referenceId);
              const completed = result(command, 11_000);
              if (completed.state !== 'succeeded') throw new Error('EXPECTED_AUDIO_INSPECTION');
              await worker.publishAudio({
                ...completed,
                inspection: { ...completed.inspection, videoReference: reference },
              });
            } else {
              // A different command ID with the same inspection/job must not settle the waiter.
              await worker.publishAudio({ ...result(command, 12_001), commandId: randomUUID() });
              await worker.publishAudio(result(command, 12_000));
              published.resolve();
            }
            ack();
            if (++acknowledgements === 2) originalsAcked.resolve();
          },
          workerFailure.reject,
          () => true,
        );
      try {
        await Promise.all([consume(firstWorker), consume(secondWorker)]);
        const deadline = AbortSignal.timeout(8_000);
        await expect(
          Promise.race([
            Promise.all([
              firstClient.inspect(first, deadline),
              secondClient.inspect(second, deadline),
            ]),
            workerFailure.promise,
          ]),
        ).resolves.toEqual([
          expect.objectContaining({ durationMs: 11_000, videoReference: reference }),
          expect.objectContaining({ durationMs: 12_000 }),
        ]);
        expect(seen).toEqual(new Set([first.jobId, second.jobId]));
        await Promise.race([originalsAcked.promise, workerFailure.promise]);
      } finally {
        bothArrived.resolve();
        published.resolve();
        await Promise.all([
          firstWorker.close(),
          secondWorker.close(),
          firstClient.close(),
          secondClient.close(),
        ]);
      }
    },
  );
}, 90_000);

it('redelivers the interrupted inspection command and cancels a pending inspection on close', async () => {
  // A fresh vhost keeps earlier deliveries with in-flight ACKs out of this scenario.
  await withLocalTestBroker(async ({ appBrokerUrl, workerBrokerUrl, userA, userB }) => {
    const client = createAudioMediaClient({
      brokerURL: appBrokerUrl,
      brokerUser: userA,
      expectedResultUser: userB,
    });
    const interruptedWorker = await Broker.connect(workerBrokerUrl, userB, userA);
    const replacement = await Broker.connect(workerBrokerUrl, userB, userA);
    const interrupted = Promise.withResolvers<AudioInspectCommandV1>();
    const publishFailed = Promise.withResolvers<unknown>();
    const workerFailure = Promise.withResolvers<never>();
    void workerFailure.promise.catch(() => {});
    const confirmationFailure = new Error('SIMULATED_RESULT_CONFIRMATION_FAILURE');
    const request = input();
    const { jobId, purpose, ...object } = request;
    try {
      await interruptedWorker.consumeAudio(
        async (command) => {
          if (command.type !== 'audio.inspect.request') throw new Error('EXPECTED_INSPECTION');
          expect(command).toMatchObject({ jobId, purpose, input: object });
          interrupted.resolve(command);
          throw confirmationFailure;
        },
        publishFailed.resolve,
        () => true,
      );
      const inspected = client.inspect(request, AbortSignal.timeout(8_000));
      void inspected.catch(() => {});
      const failure = await Promise.race([
        publishFailed.promise,
        inspected.then(() => {
          throw new Error('UNEXPECTED_INSPECTION_COMPLETION');
        }),
      ]);
      expect(failure).toBe(confirmationFailure);
      const command = await interrupted.promise;
      await replacement.consumeAudio(
        async (value, ack) => {
          if (value.type !== 'audio.inspect.request') throw new Error('EXPECTED_INSPECTION');
          expect(value).toEqual(command);
          await replacement.publishAudio(result(value, 13_000));
          ack();
        },
        workerFailure.reject,
        () => true,
      );
      await interruptedWorker.close();
      await expect(Promise.race([inspected, workerFailure.promise])).resolves.toMatchObject({
        durationMs: 13_000,
      });
      await replacement.pause();

      const cancelled = client.inspect(input(), AbortSignal.timeout(8_000));
      const assertion = expect(cancelled).rejects.toMatchObject({
        code: 'AUDIO_INSPECTION_UNAVAILABLE',
      });
      await client.close();
      await assertion;
    } finally {
      await Promise.allSettled([client.close(), interruptedWorker.close(), replacement.close()]);
    }
  });
}, 90_000);

async function privateAudioStore() {
  const objects = new Map<string, { body: Buffer; sha256: string; etag: string }>();
  const inputs = [
    [330, 16000, 1],
    [660, 44100, 2],
  ].map(([hz, rate, channels]) => {
    const body = execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${hz}:sample_rate=${rate}:duration=1`,
      '-ac',
      String(channels),
      '-b:a',
      '128k',
      '-f',
      'mp3',
      'pipe:1',
    ]);
    const key = input().key;
    const sha256 = createHash('sha256').update(body).digest('hex');
    const etag = `"tone-${hz}"`;
    objects.set(key, { body, sha256, etag });
    return { key, etag, sha256, sizeBytes: body.length };
  });
  const manifestKey = input().key;
  const putObject = vi.fn(async (request: Record<string, unknown>) => {
    const key = String(request.Key);
    if (objects.has(key)) throw Object.assign(new Error('CONFLICT'), { statusCode: 409 });
    const chunks: Buffer[] = [];
    for await (const chunk of request.Body as Readable) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const sha256 = createHash('sha256').update(body).digest('hex');
    const etag = '"composed"';
    expect(request).toMatchObject({
      ACL: 'private',
      ContentLength: body.length,
      ContentType: key === manifestKey ? 'application/json' : 'audio/mpeg',
      'x-cos-meta-sha256': sha256,
      Headers: {
        'x-cos-forbid-overwrite': 'true',
        'Content-MD5': createHash('md5').update(body).digest('base64'),
      },
    });
    objects.set(key, { body, sha256, etag });
    return { statusCode: 200, ETag: etag };
  });
  const reads: string[] = [];
  const responseHeaders: Record<string, string> = {};
  vi.resetModules();
  vi.doMock('cos-nodejs-sdk-v5', () => ({
    default: class {
      putObject = putObject;
      async headObject({ Key }: { Key: string }) {
        const item = objects.get(Key);
        if (!item) throw Object.assign(new Error('NOT_FOUND'), { statusCode: 404 });
        return {
          ETag: item.etag,
          headers: { 'content-length': String(item.body.length), 'x-cos-meta-sha256': item.sha256 },
        };
      }
      getObject(
        { Key, IfMatch, Output }: { Key: string; IfMatch: string; Output: Writable },
        done: (error: null, response: { statusCode: number }) => void,
      ) {
        const item = objects.get(Key)!;
        expect(IfMatch).toBe(item.etag);
        reads.push(Key);
        const sender = Readable.from([item.body]);
        sender.pipe(Output);
        sender.emit('response', {
          statusCode: 200,
          headers: {
            etag: item.etag,
            'content-length': String(item.body.length),
            'x-cos-meta-sha256': item.sha256,
            ...responseHeaders,
          },
        });
        done(null, { statusCode: 200 });
      }
    },
  }));
  try {
    const { ObjectStore } = await import('../../compute/src/adapters/cos.ts');
    const { createCosStorage } = await import('../../src/integrations/cos.ts');
    const config = {
      bucket: 'fixture',
      region: 'fixture',
      secretId: 'fixture',
      secretKey: 'fixture',
    };
    const store = new ObjectStore(config);
    const mio = createCosStorage({ ...config, databaseURL: 'fixture' });
    const jobId = randomUUID(),
      outputKey = input().key;
    const writeManifest = async (sources: typeof inputs) => {
      const body = Buffer.from(JSON.stringify({ version: 1, jobId, outputKey, inputs: sources }));
      const sha256 = createHash('sha256').update(body).digest('hex');
      const { etag } = await mio.putAudioManifest!(
        manifestKey,
        body,
        sha256,
        AbortSignal.timeout(5000),
      );
      return {
        jobId,
        outputKey,
        manifest: { key: manifestKey, etag, sha256, sizeBytes: body.length },
      };
    };
    return { store, mio, inputs, objects, reads, putObject, writeManifest, responseHeaders };
  } finally {
    vi.doUnmock('cos-nodejs-sdk-v5');
  }
}

it('keeps shared audio PUTs pending and tracked until the actual COS write settles', async () => {
  const { mio, putObject } = await privateAudioStore();
  const body = Buffer.from('private object');
  const digest = createHash('sha256').update(body).digest('hex');
  for (const manifest of [false, true]) {
    const key = input().key;
    const stop = new AbortController();
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<{ statusCode: number; ETag: string }>();
    putObject.mockImplementationOnce(() => {
      started.resolve();
      return late.promise;
    });
    const writing = manifest
      ? mio.putAudioManifest!(key, body, digest, stop.signal)
      : mio.putAudio!(key, body, 'mp3', digest, stop.signal);
    await started.promise;
    const timeout = new DOMException('deadline', 'TimeoutError');
    stop.abort(timeout);
    try {
      await expect(
        Promise.race([writing, new Promise((resolve) => setImmediate(resolve, 'pending'))]),
      ).resolves.toBe('pending');
      expect(mio.hasPendingWrites!(key)).toBe(true);
    } finally {
      late.resolve({ statusCode: 200, ETag: '"late"' });
      await expect(writing).rejects.toBe(timeout);
    }
    expect(mio.hasPendingWrites!(key)).toBe(false);
  }
  expect(putObject).toHaveBeenCalledTimes(2);
});

it('moves 34 sources out of the 8 KiB envelope and rejects changed private manifest bytes', async () => {
  const { store, objects, inputs, writeManifest, putObject, responseHeaders } =
    await privateAudioStore();
  const sources = Array.from({ length: 34 }, (_, index) => ({
    ...inputs[index % 2]!,
    key: input().key,
    etag: '"' + randomUUID() + '"',
  }));
  const { jobId, outputKey, manifest } = await writeManifest(sources);
  expect(putObject).toHaveBeenCalledOnce();
  const envelope = {
    version: 1,
    type: 'audio.compose.request',
    messageId: randomUUID(),
    jobId,
    outputKey,
    expiresAt: Date.now() + AUDIO_COMPOSE_WRITE_WINDOW_MS,
  };
  expect(Buffer.byteLength(JSON.stringify({ ...envelope, inputs: sources }))).toBeGreaterThan(
    AUDIO_MAX_MESSAGE_BYTES,
  );
  const command = parseAudioComposeCommandV1({ ...envelope, manifest });
  const result = parseAudioComposeResultV1({
    version: 1,
    type: 'audio.compose.result',
    jobId,
    outputKey,
    manifest,
    commandId: command.messageId,
    messageId: randomUUID(),
    state: 'failed',
    errorCode: 'AUDIO_INPUT_CHANGED',
  });
  for (const message of [command, result]) {
    expect(message).not.toHaveProperty('inputs');
    expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThanOrEqual(AUDIO_MAX_MESSAGE_BYTES);
  }
  const read = () => store.readAudioManifest(manifest, AbortSignal.timeout(5000));
  expect(parseAudioComposeManifestV1(await read(), command).inputs).toEqual(sources);
  const original = objects.get(manifest.key)!;
  responseHeaders.etag = '"different"';
  await expect(read()).rejects.toThrow('INPUT_CHANGED');
  delete responseHeaders.etag;
  const damaged = Buffer.from(original.body);
  damaged[5] = 0;
  for (const change of [
    { sha256: '0'.repeat(64) },
    { body: original.body.subarray(1) },
    { body: Buffer.concat([original.body, Buffer.of(1)]) },
    { body: damaged },
  ]) {
    objects.set(manifest.key, { ...original, ...change });
    await expect(read()).rejects.toThrow('INPUT_CHANGED');
  }
  responseHeaders['content-length'] = String(manifest.sizeBytes);
  objects.set(manifest.key, { ...original, body: Buffer.concat([original.body, Buffer.of(1)]) });
  await expect(read()).rejects.toThrow('INPUT_TOO_LARGE');
});

it('binds a composition to ordered inputs and one private MP3 across RabbitMQ redelivery', async () => {
  await withLocalTestBroker(async ({ appBrokerUrl, workerBrokerUrl, userA, userB }) => {
    const { store, inputs, objects, reads, putObject, writeManifest } = await privateAudioStore();
    const client = createAudioMediaClient({
      brokerURL: appBrokerUrl,
      brokerUser: userA,
      expectedResultUser: userB,
    });
    const first = await Broker.connect(workerBrokerUrl, userB, userA);
    const second = await Broker.connect(workerBrokerUrl, userB, userA);
    const observer = await ComputeBroker.connect(appBrokerUrl, userA, userB);
    const root = await mkdtemp(join(tmpdir(), 'mio-compose-'));
    const scratch = prepareAudioDirectory(root);
    const stop = new AbortController();
    const worker = new AudioWorker(store, first, root, scratch, stop.signal);
    const replacement = new AudioWorker(store, second, root, scratch, stop.signal);
    const request = await writeManifest(inputs);
    const droppedAck = Promise.withResolvers<AudioComposeCommandV1>();
    const redelivered = Promise.withResolvers<void>();
    const failure = Promise.withResolvers<never>();
    const sentAt = Date.now();
    try {
      await first.consumeBufferedAudio(async (command) => {
        if (command.type !== 'audio.compose.request') throw new Error('EXPECTED_COMPOSITION');
        expect(command).toMatchObject(request);
        expect(command.expiresAt).toBeGreaterThanOrEqual(sentAt + AUDIO_COMPOSE_WRITE_WINDOW_MS);
        expect(command.expiresAt).toBeLessThanOrEqual(Date.now() + AUDIO_COMPOSE_WRITE_WINDOW_MS);
        const rejected: AudioComposeResultV1 = {
          ...request,
          version: 1,
          type: 'audio.compose.result',
          state: 'failed',
          errorCode: 'AUDIO_INPUT_INVALID',
          messageId: randomUUID(),
          commandId: command.messageId,
        };
        await first.publishAudio({
          version: 1,
          type: 'audio.inspect.result',
          jobId: command.jobId,
          messageId: randomUUID(),
          commandId: command.messageId,
          inspectionId: randomUUID(),
          state: 'failed',
          errorCode: 'AUDIO_INPUT_INVALID',
        });
        // Any of these settling the waiter would reject the pending composition.
        for (const wrong of [
          { jobId: randomUUID() },
          { commandId: randomUUID() },
          { outputKey: input().key },
          ...[
            { key: input().key },
            { sha256: '1'.repeat(64) },
            { sizeBytes: 5 },
            { etag: '"wrong"' },
          ].map((difference) => ({ manifest: { ...request.manifest, ...difference } })),
        ])
          await first.publishAudio({ ...rejected, ...wrong, messageId: randomUUID() });
        // Drop the first delivery's ACK after the actual success publication.
        await worker.handle(command, () => droppedAck.resolve(command));
      }, failure.reject);
      const [result, original] = await Promise.race([
        Promise.all([client.compose(request, AbortSignal.timeout(15_000)), droppedAck.promise]),
        failure.promise,
      ]);
      const completed = objects.get(request.outputKey)!;
      expect(result).toEqual({
        key: request.outputKey,
        sha256: completed.sha256,
        etag: completed.etag,
        sizeBytes: completed.body.length,
      });
      // Subscribe after the first result, so this cursor can see only the replay.
      const replay = Promise.withResolvers<AudioComposeResultV1>();
      await observer.consumeAudio(
        async (message) => {
          if (message.type === 'audio.compose.result' && message.commandId === original.messageId)
            replay.resolve(message);
        },
        () => failure.reject(new Error('REPLAY_DISCONNECTED')),
        AbortSignal.timeout(5_000),
      );
      await second.consumeAudio(
        async (command, ack) => {
          expect(command).toEqual(original);
          await replacement.handle(command, ack);
          redelivered.resolve();
        },
        failure.reject,
        () => true,
      );
      await first.close();
      const [response] = await Promise.race([
        Promise.all([replay.promise, redelivered.promise]),
        failure.promise,
      ]);
      expect(response).toMatchObject({
        ...request,
        state: 'succeeded',
        output: { sha256: result.sha256, etag: result.etag, sizeBytes: result.sizeBytes },
      });
      const files = [request.manifest.key, ...inputs.map((item) => item.key)];
      expect(reads).toEqual([...files, ...files]);
      expect(putObject.mock.calls.map(([request]) => request.Key)).toEqual([
        request.manifest.key,
        request.outputKey,
      ]);
      expect(await readdir(scratch)).toEqual([]);
      const pcm = execFileSync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-xerror',
          '-f',
          'mp3',
          '-i',
          'pipe:0',
          '-ac',
          '1',
          '-ar',
          '8000',
          '-f',
          's16le',
          'pipe:1',
        ],
        { input: completed.body },
      );
      expect(pcm.length / 16_000).toBeGreaterThanOrEqual(2);
      expect(pcm.length / 16_000).toBeLessThan(2.25);
      for (const [start, hz] of [
        [0.25, 330],
        [1.35, 660],
      ] as const) {
        let upward = 0;
        for (let n = start * 8000; n < start * 8000 + 4000; n++)
          if (pcm.readInt16LE(n * 2 - 2) < 0 && pcm.readInt16LE(n * 2) >= 0) upward++;
        expect(Math.abs(2 * upward - hz)).toBeLessThan(5);
      }
    } finally {
      stop.abort();
      await Promise.all([client.close(), observer.close(), first.close(), second.close()]);
      await rm(root, { recursive: true, force: true });
    }
  });
}, 90_000);
