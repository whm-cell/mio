import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  AUDIO_COMPOSE_WRITE_WINDOW_MS,
  AUDIO_INSPECT_PROFILE,
  AUDIO_MAX_MANIFEST_BYTES,
  AUDIO_MAX_MESSAGE_BYTES,
  AUDIO_MAX_OUTPUT_BYTES,
  AUDIO_MAX_SAMPLE_BYTES,
  AUDIO_PRIVATE_WRITE_WINDOW_MS,
  audioVideoReferenceKey,
  parseAudioCommandV1,
  parseAudioComposeManifestV1,
  parseAudioInspectCommandV1,
  parseAudioInspectResultV1,
  parseAudioResultV1,
  type AudioComposeCommandV1,
  type AudioComposeManifestV1,
  type AudioInspectCommandV1,
  type AudioResultV1,
} from '@mio/compute-contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { drainInput, prepareAudioDirectory, privateAudioPath } from '../src/adapters/media.ts';
import { AudioWorker } from '../src/audio-worker.ts';
import { ResourceSlots } from '../src/resource-slots.ts';

const sampleRate = 16000;
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mio-audio-test-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function wave(seconds: number): Buffer {
  const dataSize = sampleRate * seconds * 2;
  const body = Buffer.alloc(44 + dataSize);
  body.write('RIFF', 0);
  body.writeUInt32LE(body.length - 8, 4);
  body.write('WAVEfmt ', 8);
  body.writeUInt32LE(16, 16);
  body.writeUInt16LE(1, 20);
  body.writeUInt16LE(1, 22);
  body.writeUInt32LE(sampleRate, 24);
  body.writeUInt32LE(sampleRate * 2, 28);
  body.writeUInt16LE(2, 32);
  body.writeUInt16LE(16, 34);
  body.write('data', 36);
  body.writeUInt32LE(dataSize, 40);
  return body;
}

function command(sizeBytes = 100): AudioInspectCommandV1 {
  const jobId = randomUUID();
  const assetId = randomUUID();
  return {
    version: 1,
    type: 'audio.inspect.request',
    profile: AUDIO_INSPECT_PROFILE,
    messageId: randomUUID(),
    inspectionId: randomUUID(),
    jobId,
    purpose: 'sample',
    input: { assetId, key: `mio/raw/${assetId}/${randomUUID()}`, sizeBytes, etag: '"etag"' },
  };
}

function fixture(body: Buffer, objectDigest?: string | null, slots?: ResourceSlots) {
  const sha256 = createHash('sha256').update(body).digest('hex');
  const readAudioManifest =
    vi.fn<ConstructorParameters<typeof AudioWorker>[0]['readAudioManifest']>();
  const downloadAudio = vi.fn<ConstructorParameters<typeof AudioWorker>[0]['downloadAudio']>(
    async (input, path, inspectionId, signal) => {
      await drainInput(Readable.from([body]), path, inspectionId, input.sizeBytes, signal);
      return objectDigest === undefined ? sha256 : objectDigest;
    },
  );
  const publishPrivateAudio = vi.fn<
    ConstructorParameters<typeof AudioWorker>[0]['publishPrivateAudio']
  >(async (_key, dir, attemptId, digest) => {
    const bytes = await readFile(privateAudioPath(dir, attemptId));
    expect(bytes.length).toBe(digest.size);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(digest.sha256);
    expect(bytes.subarray(0, 3).toString()).toBe('ID3');
    return '"reference-etag"';
  });
  const publishAudio = vi.fn<(message: AudioResultV1) => Promise<void>>(async () => {});
  const scratch = prepareAudioDirectory(directory);
  const stop = new AbortController();
  const worker = new AudioWorker(
    { readAudioManifest, downloadAudio, publishPrivateAudio },
    { publishAudio },
    directory,
    scratch,
    stop.signal,
    slots,
  );
  const req = command(body.length);
  function compose(manifest = composition(body.length, sha256)) {
    const { request, bytes } = manifestRequest(manifest);
    readAudioManifest.mockResolvedValue(bytes);
    return request;
  }
  return {
    worker,
    req,
    compose,
    readAudioManifest,
    downloadAudio,
    publishAudio,
    publishPrivateAudio,
    sha256,
    scratch,
    stop,
  };
}

it('parses exact resource identities and applies purpose-specific bounds before I/O', () => {
  const request = command();
  expect(parseAudioInspectCommandV1(request)).toEqual(request);
  for (const invalid of [
    { ...request, input: { ...request.input, key: `mio/raw/${randomUUID()}/${randomUUID()}` } },
    { ...request, input: { ...request.input, key: 'https://invalid.example/voice.wav' } },
    { ...request, input: { ...request.input, sizeBytes: AUDIO_MAX_SAMPLE_BYTES + 1 } },
    { ...request, input: { ...request.input, sha256: 'not a digest' } },
    { ...request, input: { ...request.input, sha256: '1'.repeat(64), secret: 'hidden' } },
  ])
    expect(() => parseAudioInspectCommandV1(invalid)).toThrow('AUDIO_MESSAGE_INVALID');
  const output = { ...request, purpose: 'output' };
  const derivedInput = {
    ...request.input,
    videoReferenceAssetId: randomUUID(),
    videoReferenceExpiresAt: Date.now() + 120_000,
  };
  expect(parseAudioInspectCommandV1({ ...output, input: derivedInput }).input).toEqual(
    derivedInput,
  );
  expect(() => parseAudioInspectCommandV1({ ...request, input: derivedInput })).toThrow(
    'AUDIO_MESSAGE_INVALID',
  );
  expect(() =>
    parseAudioInspectCommandV1({
      ...output,
      input: { ...derivedInput, videoReferenceAssetId: request.input.assetId },
    }),
  ).toThrow('AUDIO_MESSAGE_INVALID');
  expect(parseAudioInspectCommandV1(output)).toEqual(output);
  expect(() =>
    parseAudioInspectCommandV1({
      ...output,
      input: { ...output.input, key: `mio/raw/${randomUUID()}/${randomUUID()}` },
    }),
  ).toThrow('AUDIO_MESSAGE_INVALID');
});

it('decodes the complete object and only ACKs after a confirmed result', async () => {
  const body = wave(11);
  const { worker, req, publishAudio, sha256, scratch, downloadAudio } = fixture(body);
  req.input.sha256 = sha256;
  const confirm = Promise.withResolvers<void>();
  publishAudio.mockReturnValueOnce(confirm.promise);
  const ack = vi.fn();
  const work = worker.handle(req, ack);
  try {
    await vi.waitFor(() => expect(publishAudio).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(publishAudio).toHaveBeenCalledWith({
      version: 1,
      type: 'audio.inspect.result',
      messageId: expect.any(String),
      commandId: req.messageId,
      inspectionId: req.inspectionId,
      jobId: req.jobId,
      state: 'succeeded',
      inspection: {
        durationMs: 11_000,
        format: 'wav',
        mimeType: 'audio/wav',
        codec: 'pcm_s16le',
        sampleRate,
        channels: 1,
        sizeBytes: body.length,
        sha256,
      },
    });
    const emitted = publishAudio.mock.calls[0]![0];
    expect(parseAudioInspectResultV1(emitted)).toEqual(emitted);
    if (emitted.type !== 'audio.inspect.result' || emitted.state !== 'succeeded')
      throw new Error('EXPECTED_MEDIA_FACTS');
    expect(() =>
      parseAudioInspectResultV1({
        ...emitted,
        inspection: { ...emitted.inspection, mimeType: 'audio/mpeg' },
      }),
    ).toThrow('AUDIO_MESSAGE_INVALID');
    expect(downloadAudio).toHaveBeenCalledExactlyOnceWith(
      req.input,
      scratch,
      expect.any(String),
      expect.any(AbortSignal),
    );
    expect(await readdir(scratch)).toEqual([]);
    expect(ack).not.toHaveBeenCalled();
  } finally {
    confirm.resolve();
    await work;
  }
  expect(ack).toHaveBeenCalledOnce();
});

it('derives and fully decodes a four-second MP3 from the existing downloaded audition', async () => {
  const { worker, req, downloadAudio, publishAudio, publishPrivateAudio, scratch } = fixture(
    wave(11),
  );
  const assetId = randomUUID();
  const command = {
    ...req,
    purpose: 'output' as const,
    input: {
      ...req.input,
      videoReferenceAssetId: assetId,
      videoReferenceExpiresAt: Date.now() + 120_000,
    },
  };
  const ack = vi.fn();
  await worker.handle(command, ack);
  expect(downloadAudio).toHaveBeenCalledOnce();
  expect(publishPrivateAudio).toHaveBeenCalledExactlyOnceWith(
    audioVideoReferenceKey(assetId),
    scratch,
    expect.any(String),
    expect.objectContaining({
      size: expect.any(Number),
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    }),
    expect.any(Number),
    expect.any(AbortSignal),
  );
  const result = parseAudioInspectResultV1(publishAudio.mock.calls[0]![0]);
  expect(result).toMatchObject({
    state: 'succeeded',
    inspection: {
      durationMs: 11_000,
      format: 'wav',
      videoReference: { assetId, durationMs: 4000, etag: '"reference-etag"' },
    },
  });
  expect(await readdir(scratch)).toEqual([]);
  expect(ack).toHaveBeenCalledOnce();
});

it.each([
  { name: 'sample is less than ten seconds', seconds: 9, code: 'AUDIO_DURATION_INVALID' },
  { name: 'sample decodes past five minutes', seconds: 302, code: 'AUDIO_DURATION_INVALID' },
  {
    name: 'matching metadata with a corrupt last frame',
    seconds: 11,
    trim: 1,
    code: 'AUDIO_INPUT_INVALID',
  },
  {
    name: 'metadata digest differs from bytes',
    seconds: 11,
    digest: '5'.repeat(64),
    code: 'AUDIO_INPUT_CHANGED',
  },
])('publishes failure when $name', async ({ seconds, trim, digest, code }) => {
  const bytes = wave(seconds);
  const { worker, req, publishAudio, scratch } = fixture(
    trim ? bytes.subarray(0, bytes.length - trim) : bytes,
    digest,
  );
  const ack = vi.fn();
  await worker.handle(req, ack);
  expect(publishAudio).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      state: 'failed',
      errorCode: code,
    }),
  );
  expect(ack).toHaveBeenCalledOnce();
  expect(await readdir(scratch)).toEqual([]);
});

it('reports a changed conditional read and leaves a failed publication unacked', async () => {
  const { worker, req, downloadAudio, publishAudio, scratch } = fixture(wave(11));
  downloadAudio.mockRejectedValueOnce(new Error('INPUT_CHANGED'));
  publishAudio.mockRejectedValueOnce(new Error('CONFIRM_TIMEOUT'));
  const ack = vi.fn();
  await expect(worker.handle(req, ack)).rejects.toThrow('CONFIRM_TIMEOUT');
  expect(await readdir(scratch)).toEqual([]);
  expect(ack).not.toHaveBeenCalled();
  expect(publishAudio).toHaveBeenCalledWith(
    expect.objectContaining({ state: 'failed', errorCode: 'AUDIO_INPUT_CHANGED' }),
  );
});

it('checks the frozen audio digest from bytes when the object has no SHA metadata', async () => {
  const { worker, req, publishAudio, scratch } = fixture(wave(11), null);
  req.input.sha256 = 'f'.repeat(64);
  const ack = vi.fn();
  await worker.handle(req, ack);
  expect(publishAudio).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ state: 'failed', errorCode: 'AUDIO_INPUT_CHANGED' }),
  );
  expect(ack).toHaveBeenCalledOnce();
  expect(await readdir(scratch)).toEqual([]);
});

it('uses the process-wide probe slot through confirmation and keeps encode admission independent', async () => {
  const slots = new ResourceSlots();
  const releaseReserved = slots.acquire('probe');
  expect(releaseReserved).not.toBeNull();
  const { worker, req, downloadAudio, publishAudio } = fixture(wave(11), undefined, slots);
  const confirmed = Promise.withResolvers<void>();
  publishAudio.mockReturnValueOnce(confirmed.promise);
  const ack = vi.fn();
  const work = worker.handle(req, ack);
  try {
    await Promise.resolve();
    expect(downloadAudio).not.toHaveBeenCalled();
    releaseReserved!();
    await vi.waitFor(() => expect(publishAudio).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(slots.available('probe')).toBe(false);
    expect(slots.available('encode')).toBe(true);
    expect(ack).not.toHaveBeenCalled();
  } finally {
    releaseReserved!();
    confirmed.resolve();
    await work;
  }
  expect(slots.available('probe')).toBe(true);
  expect(ack).toHaveBeenCalledOnce();
});

it('converts short Layer II audio detected in the MP3 demuxer into a real Layer III reference', async () => {
  const path = join(directory, 'layer-ii.mp3');
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=32000',
      '-t',
      '3',
      '-c:a',
      'mp2',
      '-f',
      'mp2',
      path,
    ],
    { timeout: 10_000, stdio: 'ignore' },
  );
  const f = fixture(await readFile(path));
  const assetId = randomUUID();
  await f.worker.handle(
    {
      ...f.req,
      purpose: 'output',
      input: {
        ...f.req.input,
        videoReferenceAssetId: assetId,
        videoReferenceExpiresAt: Date.now() + 120_000,
      },
    },
    vi.fn(),
  );
  expect(f.publishAudio.mock.calls[0]![0]).toMatchObject({
    state: 'succeeded',
    inspection: {
      format: 'mp3',
      codec: 'mp2',
      videoReference: { assetId, durationMs: expect.any(Number) },
    },
  });
  expect(f.publishPrivateAudio).toHaveBeenCalledOnce();
});

it.each(['queued', 'in-flight'] as const)(
  'closes a %s reference write after its original dispatch deadline',
  async (phase) => {
    const f = fixture(wave(11));
    const now = Date.now();
    const expiresAt = now + (phase === 'queued' ? -1 : 120_000);
    const clock = vi.spyOn(Date, 'now');
    try {
      if (phase === 'in-flight') {
        const download = f.downloadAudio.getMockImplementation()!;
        f.downloadAudio.mockImplementationOnce(async (...args) => {
          const result = await download(...args);
          clock.mockReturnValue(expiresAt + 1);
          return result;
        });
      }
      await f.worker.handle(
        {
          ...f.req,
          purpose: 'output',
          input: {
            ...f.req.input,
            videoReferenceAssetId: randomUUID(),
            videoReferenceExpiresAt: expiresAt,
          },
        },
        vi.fn(),
      );
      expect(f.downloadAudio).toHaveBeenCalledTimes(phase === 'queued' ? 0 : 1);
      expect(f.publishPrivateAudio).not.toHaveBeenCalled();
      expect(f.publishAudio.mock.calls[0]![0]).toMatchObject({
        state: 'failed',
        errorCode: 'AUDIO_INSPECTION_TIMEOUT',
      });
    } finally {
      clock.mockRestore();
    }
  },
);

function composition(sizeBytes: number, sha256: string, count = 2): AudioComposeManifestV1 {
  return {
    version: 1,
    jobId: randomUUID(),
    outputKey: command().input.key,
    inputs: Array.from({ length: count }, () => ({
      key: command().input.key,
      etag: '"segment"',
      sizeBytes,
      sha256,
    })),
  };
}

function manifestRequest(manifest: AudioComposeManifestV1) {
  const bytes = Buffer.from(JSON.stringify(manifest));
  const request: AudioComposeCommandV1 = {
    version: 1,
    type: 'audio.compose.request',
    jobId: manifest.jobId,
    outputKey: manifest.outputKey,
    messageId: randomUUID(),
    manifest: {
      key: command().input.key,
      sizeBytes: bytes.length,
      etag: '"manifest"',
      sha256: createHash('sha256').update(bytes).digest('hex'),
    },
    expiresAt: Date.now() + AUDIO_COMPOSE_WRITE_WINDOW_MS,
  };
  return { bytes, request };
}

it('bounds private source and destination identities, including the largest escaped audio envelopes', () => {
  expect(AUDIO_MAX_MESSAGE_BYTES).toBe(8192);
  expect(AUDIO_MAX_OUTPUT_BYTES).toBe(100 * 1024 ** 2);
  expect(AUDIO_PRIVATE_WRITE_WINDOW_MS).toBe(120_000);
  expect(AUDIO_COMPOSE_WRITE_WINDOW_MS).toBe(600_000);
  expect(AUDIO_MAX_MANIFEST_BYTES).toBe(2 * 1024 ** 2);
  const manifest = composition(AUDIO_MAX_OUTPUT_BYTES, 'f'.repeat(64), 34);
  const etag = '"'.repeat(256);
  for (const source of manifest.inputs) source.etag = etag;
  const { request, bytes } = manifestRequest(manifest);
  request.expiresAt = Number.MAX_SAFE_INTEGER;
  request.manifest.etag = etag;
  const first = manifest.inputs[0]!;
  expect(bytes.length).toBeGreaterThan(AUDIO_MAX_MESSAGE_BYTES);
  expect(parseAudioComposeManifestV1(bytes, request)).toEqual(manifest);
  const result = {
    version: 1,
    type: 'audio.compose.result',
    messageId: randomUUID(),
    commandId: request.messageId,
    jobId: request.jobId,
    manifest: request.manifest,
    outputKey: request.outputKey,
    state: 'succeeded',
    output: { sizeBytes: AUDIO_MAX_OUTPUT_BYTES, sha256: first.sha256, etag },
  };
  expect(Buffer.byteLength(JSON.stringify(request))).toBeLessThanOrEqual(AUDIO_MAX_MESSAGE_BYTES);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(AUDIO_MAX_MESSAGE_BYTES);
  expect(parseAudioCommandV1(request)).toEqual(request);
  expect(parseAudioResultV1(result)).toEqual(result);
  expect(() => parseAudioInspectCommandV1(request)).toThrow('AUDIO_MESSAGE_INVALID');
  expect(() => parseAudioInspectResultV1(result)).toThrow('AUDIO_MESSAGE_INVALID');
  const invalidFields = [
    { sizeBytes: 0 },
    { sizeBytes: AUDIO_MAX_OUTPUT_BYTES + 1 },
    { sizeBytes: 1.1 },
    { etag: 'bad\n' },
    { etag: 'x'.repeat(257) },
    { sha256: undefined },
    { sha256: 'x'.repeat(64) },
    { key: 'https://external.test' },
    { key: first.key + '/more' },
    { url: 'https://external.test' },
    { data: 'base64' },
  ];
  for (const change of [
    { version: 2 },
    { jobId: randomUUID() },
    { outputKey: command().input.key },
    { secret: 'hidden' },
    { inputs: [] },
    { inputs: [first] },
    { inputs: [first, first] },
    { inputs: [...manifest.inputs, first] },
    ...[...invalidFields, { key: request.outputKey }, { key: request.manifest.key }].map(
      (field) => ({ inputs: [{ ...first, ...field }, manifest.inputs[1]] }),
    ),
  ])
    expect(() =>
      parseAudioComposeManifestV1(Buffer.from(JSON.stringify({ ...manifest, ...change })), request),
    ).toThrow('AUDIO_MESSAGE_INVALID');
  for (const change of [
    { outputKey: request.manifest.key },
    { outputKey: 'https://external.test/path' },
    { outputKey: 'mio/raw/../audio' },
    { outputKey: 'mio/raw/' + randomUUID() + '/voice-reference.mp3' },
    { inputs: manifest.inputs },
    ...[...invalidFields, { sizeBytes: AUDIO_MAX_MANIFEST_BYTES + 1 }].map((field) => ({
      manifest: { ...request.manifest, ...field },
    })),
    { inspectionId: randomUUID() },
    { secret: 'hidden' },
    { input: command().input },
  ]) {
    expect(() => parseAudioCommandV1({ ...request, ...change })).toThrow('AUDIO_MESSAGE_INVALID');
    expect(() => parseAudioResultV1({ ...result, ...change })).toThrow('AUDIO_MESSAGE_INVALID');
  }
  for (const expiresAt of [undefined, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1])
    expect(() => parseAudioCommandV1({ ...request, expiresAt })).toThrow('AUDIO_MESSAGE_INVALID');
  for (const change of [
    { type: 'audio.inspect.result' },
    { commandId: 'bad' },
    { inspection: {} },
    { errorCode: 'AUDIO_INPUT_INVALID' },
    { output: { ...result.output, sizeBytes: AUDIO_MAX_OUTPUT_BYTES + 1 } },
    { output: { ...result.output, key: first.key } },
    { output: { ...result.output, sha256: 'bad' } },
  ])
    expect(() => parseAudioResultV1({ ...result, ...change })).toThrow('AUDIO_MESSAGE_INVALID');
});

it('reserves the MP3 and one download at a time, including other pending encodes', async () => {
  const slots = new ResourceSlots({ total: 3, encode: 2, probe: 1 });
  const f = fixture(wave(1), null, slots);
  const request = () => f.compose(composition(AUDIO_MAX_OUTPUT_BYTES, f.sha256, 3));
  const sparse = join(directory, 'occupied');
  await writeFile(sparse, '');
  const floor = 10 * 1024 ** 3 - 2 * AUDIO_MAX_OUTPUT_BYTES;
  await truncate(sparse, floor + 1);
  await f.worker.handle(request(), vi.fn());
  expect(f.downloadAudio).not.toHaveBeenCalled();
  expect(f.publishAudio.mock.calls[0]![0]).toMatchObject({
    state: 'failed',
    errorCode: 'AUDIO_STORAGE_UNAVAILABLE',
  });

  await truncate(sparse, floor);
  const admitted = Promise.withResolvers<void>();
  const finishRead = Promise.withResolvers<string | null>();
  f.downloadAudio.mockImplementationOnce(() => {
    admitted.resolve();
    return finishRead.promise;
  });
  const first = f.worker.handle(request(), vi.fn());
  try {
    await Promise.race([admitted.promise, first]);
    expect(f.downloadAudio).toHaveBeenCalledOnce();
    await f.worker.handle(request(), vi.fn());
    expect(f.downloadAudio).toHaveBeenCalledOnce();
    expect(f.publishAudio.mock.calls[1]![0]).toMatchObject({
      state: 'failed',
      errorCode: 'AUDIO_STORAGE_UNAVAILABLE',
    });
  } finally {
    finishRead.reject(new Error('INPUT_CHANGED'));
    await first;
  }
  expect(f.publishAudio.mock.calls[2]![0]).toMatchObject({
    state: 'failed',
    errorCode: 'AUDIO_INPUT_CHANGED',
  });
  await f.worker.handle(request(), vi.fn());
  expect(f.downloadAudio).toHaveBeenCalledTimes(2);
  expect(f.publishPrivateAudio).not.toHaveBeenCalled();
  expect(await readdir(f.scratch)).toEqual([]);
});

it('rejects changed or invalid manifests before downloading any segment', async () => {
  const f = fixture(wave(1));
  const manifest = composition(f.req.input.sizeBytes, f.sha256, 4);
  const request = f.compose(manifest);
  const ack = vi.fn();
  f.readAudioManifest
    .mockRejectedValueOnce(new Error('INPUT_CHANGED'))
    .mockResolvedValueOnce(Buffer.from('{'))
    .mockResolvedValueOnce(Buffer.from(JSON.stringify({ ...manifest, jobId: randomUUID() })));
  for (const errorCode of ['AUDIO_INPUT_CHANGED', 'AUDIO_INPUT_INVALID', 'AUDIO_INPUT_INVALID']) {
    await f.worker.handle(request, ack);
    expect(parseAudioResultV1(f.publishAudio.mock.lastCall![0])).toMatchObject({
      state: 'failed',
      jobId: request.jobId,
      manifest: request.manifest,
      outputKey: request.outputKey,
      errorCode,
    });
  }
  expect(ack).toHaveBeenCalledTimes(3);
  expect(f.downloadAudio).not.toHaveBeenCalled();
  expect(f.publishPrivateAudio).not.toHaveBeenCalled();
  expect(await readdir(f.scratch)).toEqual([]);
});

function mp3(seconds: number) {
  return execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=320:sample_rate=8000:duration=${seconds}`,
      '-b:a',
      '8k',
      '-f',
      'mp3',
      'pipe:1',
    ],
    { maxBuffer: 4 * 1024 ** 2, timeout: 20_000 },
  );
}

// A seekable output lets FFmpeg record gapless delay and padding in the MP3 header.
function gaplessMp3(samples: number) {
  const path = join(directory, 'source.mp3');
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=320:sample_rate=48000',
      '-af',
      `atrim=end_sample=${samples}`,
      '-c:a',
      'libmp3lame',
      '-n',
      path,
    ],
    { timeout: 10_000 },
  );
  return readFile(path);
}

it('streams 51 MP3s in order through a single gapless output and releases each source before the next read', async () => {
  // The last frame begins at sample 3,140,399, where floating-point N/SR/TB loses a sample.
  const samples = 61_591;
  const body = await gaplessMp3(samples);
  const f = fixture(body);
  const manifest = composition(body.length, f.sha256, 51);
  const request = f.compose(manifest);
  const download = f.downloadAudio.getMockImplementation()!;
  const publish = f.publishPrivateAudio.getMockImplementation()!;
  f.downloadAudio.mockImplementation(async (...args) => {
    const result = await download(...args);
    const files = await readdir(f.scratch);
    expect(files.filter((file) => !file.endsWith('.private.mp3'))).toEqual([`${args[2]}.input`]);
    expect(files.length).toBeLessThanOrEqual(2);
    return result;
  });
  f.publishPrivateAudio.mockImplementation(async (...args) => {
    expect(await readdir(f.scratch)).toEqual([`${args[2]}.private.mp3`]);
    const pcm = execFileSync(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-xerror',
        '-i',
        privateAudioPath(f.scratch, args[2]),
        '-f',
        's16le',
        'pipe:1',
      ],
      { maxBuffer: 16 * 1024 ** 2, timeout: 10_000 },
    );
    expect(pcm.length).toBe(samples * manifest.inputs.length * 2 * 2);
    return publish(...args);
  });
  const ack = vi.fn();
  await f.worker.handle(request, ack);
  expect(f.readAudioManifest).toHaveBeenCalledExactlyOnceWith(
    request.manifest,
    expect.any(AbortSignal),
  );
  expect(f.downloadAudio.mock.calls.map(([input]) => input)).toEqual(manifest.inputs);
  expect(f.publishPrivateAudio).toHaveBeenCalledOnce();
  const result = parseAudioResultV1(f.publishAudio.mock.calls[0]![0]);
  expect(result).toMatchObject({
    state: 'succeeded',
    manifest: request.manifest,
    outputKey: request.outputKey,
  });
  expect(result).not.toHaveProperty('inputs');
  expect(ack).toHaveBeenCalledOnce();
  expect(await readdir(f.scratch)).toEqual([]);
}, 45_000);

it('accepts sub-millisecond LAME padding when composing two 48 kHz MP3s', async () => {
  // 2 × 7,500 samples leave 24 samples in the last 1,152-sample frame.
  const f = fixture(await gaplessMp3(7_500));
  await f.worker.handle(f.compose(), vi.fn());
  expect(f.downloadAudio).toHaveBeenCalledTimes(2);
  expect(f.publishAudio.mock.calls[0]![0]).toMatchObject({
    type: 'audio.compose.result',
    state: 'succeeded',
  });
  expect(f.publishPrivateAudio).toHaveBeenCalledOnce();
});

it('rejects over one hour of decoded MP3 instead of trimming or publishing the first part', async () => {
  const body = mp3(1801);
  const f = fixture(body);
  await f.worker.handle(f.compose(composition(body.length, f.sha256, 3)), vi.fn());
  expect(f.downloadAudio).toHaveBeenCalledTimes(2);
  expect(f.publishPrivateAudio).not.toHaveBeenCalled();
  expect(f.publishAudio.mock.calls[0]![0]).toMatchObject({
    type: 'audio.compose.result',
    state: 'failed',
    errorCode: 'AUDIO_DURATION_INVALID',
  });
  expect(await readdir(f.scratch)).toEqual([]);
}, 45_000);

it('never skips damaged, substituted or non-MP3 private audio', async () => {
  for (const [body, code] of [
    [wave(1), 'AUDIO_INPUT_INVALID'],
    [Buffer.from('invalid mp3'), 'AUDIO_INPUT_INVALID'],
    [mp3(1).fill(0xff, 500, 650), 'AUDIO_INPUT_INVALID'],
    [await gaplessMp3(24), 'AUDIO_DURATION_INVALID'],
    [mp3(1), 'AUDIO_INPUT_CHANGED'],
  ] as const) {
    const f = fixture(body, null);
    const manifest = composition(body.length, f.sha256);
    if (code === 'AUDIO_INPUT_CHANGED') manifest.inputs[1]!.sha256 = '0'.repeat(64);
    const request = f.compose(manifest);
    const ack = vi.fn();
    await f.worker.handle(request, ack);
    expect(f.downloadAudio).toHaveBeenCalledTimes(code === 'AUDIO_INPUT_CHANGED' ? 2 : 1);
    expect(f.publishPrivateAudio).not.toHaveBeenCalled();
    const reply = parseAudioResultV1(f.publishAudio.mock.calls[0]![0]);
    expect(reply).toMatchObject({
      state: 'failed',
      errorCode: code,
      manifest: request.manifest,
      outputKey: request.outputKey,
    });
    expect(ack).toHaveBeenCalledOnce();
    expect(await readdir(f.scratch)).toEqual([]);
  }
});

it('stops a live encoder and decoder, releases scratch and leaves interrupted work unacked', async () => {
  const slots = new ResourceSlots();
  const f = fixture(mp3(300), undefined, slots);
  const ack = vi.fn();
  const work = f.worker.handle(f.compose(), ack);
  try {
    await vi.waitFor(
      async () => {
        const [active] = slots.snapshot().active;
        const output = privateAudioPath(f.scratch, active!.executionId);
        expect((await stat(output)).size).toBeGreaterThan(0);
      },
      { timeout: 5000 },
    );
  } finally {
    f.stop.abort();
    await expect(work).rejects.toBe(f.stop.signal.reason);
  }
  expect(f.downloadAudio).toHaveBeenCalledOnce();
  expect(f.publishPrivateAudio).not.toHaveBeenCalled();
  expect(f.publishAudio).not.toHaveBeenCalled();
  expect(ack).not.toHaveBeenCalled();
  expect(slots.available('encode')).toBe(true);
  expect(await readdir(f.scratch)).toEqual([]);
});

it('fails the composition when the non-overwriting encoder exits while receiving PCM', async () => {
  const slots = new ResourceSlots();
  const f = fixture(mp3(8), undefined, slots);
  const request = f.compose();
  const read = f.readAudioManifest.getMockImplementation()!;
  f.readAudioManifest.mockImplementationOnce(async (...args) => {
    const [active] = slots.snapshot().active;
    await writeFile(privateAudioPath(f.scratch, active!.executionId), 'occupied');
    return read(...args);
  });
  await f.worker.handle(request, vi.fn());
  expect(f.publishAudio.mock.calls[0]![0]).toMatchObject({
    state: 'failed',
    errorCode: 'AUDIO_COMPOSITION_UNAVAILABLE',
  });
  expect(f.publishPrivateAudio).not.toHaveBeenCalled();
  expect(f.downloadAudio).toHaveBeenCalledOnce();
  expect(slots.available('encode')).toBe(true);
  expect(await readdir(f.scratch)).toEqual([]);
});

it('expires queued and in-flight work against the original private write deadline', async () => {
  const slots = new ResourceSlots();
  const held = slots.acquire('encode')!;
  const body = mp3(0.4);
  const f = fixture(body, null, slots);
  const request = f.compose();
  try {
    await f.worker.handle({ ...request, expiresAt: Date.now() + 30 }, vi.fn());
    await f.worker.handle({ ...request, expiresAt: Date.now() - 1 }, vi.fn());
    await f.worker.handle({ ...request, expiresAt: Number.MAX_SAFE_INTEGER }, vi.fn());
    expect(slots.snapshot().waiting.encode).toBe(0);
    expect(f.readAudioManifest).not.toHaveBeenCalled();
    expect(f.downloadAudio).not.toHaveBeenCalled();
  } finally {
    held();
  }
  const now = vi.spyOn(Date, 'now');
  try {
    const download = f.downloadAudio.getMockImplementation()!;
    f.downloadAudio.mockImplementationOnce(async (...args) => {
      const result = await download(...args);
      now.mockReturnValue(request.expiresAt);
      return result;
    });
    await f.worker.handle(request, vi.fn());
  } finally {
    now.mockRestore();
  }
  expect(f.publishPrivateAudio).not.toHaveBeenCalled();
  expect(f.publishAudio).toHaveBeenCalledTimes(4);
  for (const [message] of f.publishAudio.mock.calls)
    expect(message).toMatchObject({
      type: 'audio.compose.result',
      state: 'failed',
      errorCode: 'AUDIO_COMPOSITION_TIMEOUT',
    });
  expect(await readdir(f.scratch)).toEqual([]);
});

it('holds the encode slot through result confirmation and leaves an interrupted command unacked', async () => {
  const slots = new ResourceSlots();
  const body = mp3(0.6);
  const f = fixture(body, undefined, slots);
  const request = f.compose(composition(body.length, f.sha256, 3));
  const ack = vi.fn();
  const confirm = Promise.withResolvers<void>();
  f.publishAudio.mockReturnValueOnce(confirm.promise);
  const work = f.worker.handle(request, ack);
  try {
    await vi.waitFor(() => expect(f.publishAudio).toHaveBeenCalledOnce(), { timeout: 8000 });
    expect(f.publishAudio.mock.calls[0]![0]).toMatchObject({
      type: 'audio.compose.result',
      state: 'succeeded',
    });
    expect(f.publishPrivateAudio).toHaveBeenCalledExactlyOnceWith(
      request.outputKey,
      f.scratch,
      expect.any(String),
      expect.objectContaining({ size: expect.any(Number) }),
      request.expiresAt,
      expect.any(AbortSignal),
    );
    expect(slots.snapshot().active).toEqual([
      expect.objectContaining({
        protocol: 'audio.compose.v1',
        resource: 'encode',
        attemptId: request.messageId,
        inspectionId: null,
      }),
    ]);
    expect(slots.available('probe')).toBe(true);
    expect(ack).not.toHaveBeenCalled();
    expect(await readdir(f.scratch)).toEqual([]);
  } finally {
    confirm.reject(new Error('CONFIRM_TIMEOUT'));
    await expect(work).rejects.toThrow('CONFIRM_TIMEOUT');
  }
  expect(slots.available('encode')).toBe(true);
  expect(ack).not.toHaveBeenCalled();
});

it('propagates an unexpected worker error without acknowledging a result or retaining disk space', async () => {
  const f = fixture(mp3(0.3));
  const unexpected = Object.assign(new Error('unexpected read failure'), {
    code: 'ERR_UNEXPECTED',
  });
  f.downloadAudio.mockRejectedValueOnce(unexpected);
  const ack = vi.fn();
  await expect(f.worker.handle(f.compose(), ack)).rejects.toBe(unexpected);
  expect(ack).not.toHaveBeenCalled();
  expect(f.publishAudio).not.toHaveBeenCalled();
  expect(f.publishPrivateAudio).not.toHaveBeenCalled();
  expect(await readdir(f.scratch)).toEqual([]);
});

it('rechecks the write deadline after COS HEAD and never overwrites a different object', async () => {
  const expiresAt = Date.now() + AUDIO_PRIVATE_WRITE_WINDOW_MS;
  const now = vi.spyOn(Date, 'now');
  const headObject = vi
    .fn()
    .mockResolvedValueOnce({
      ETag: '"other"',
      headers: { 'content-length': '1', 'x-cos-meta-sha256': '0'.repeat(64) },
    })
    .mockImplementationOnce(async () => {
      now.mockReturnValue(expiresAt);
      throw Object.assign(new Error('NOT_FOUND'), { statusCode: 404 });
    });
  const putObject = vi.fn();
  vi.doMock('cos-nodejs-sdk-v5', () => ({
    default: class {
      headObject = headObject;
      putObject = putObject;
    },
  }));
  try {
    const { ObjectStore } = await import('../src/adapters/cos.ts');
    const store = new ObjectStore({
      bucket: 'fixture',
      region: 'fixture',
      secretId: 'fixture',
      secretKey: 'fixture',
    });
    const id = randomUUID();
    const body = mp3(0.3);
    await writeFile(privateAudioPath(directory, id), body);
    const digest = {
      size: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
      md5: createHash('md5').update(body).digest('base64'),
    };
    const publish = () =>
      store.publishPrivateAudio(
        command().input.key,
        directory,
        id,
        digest,
        expiresAt,
        AbortSignal.timeout(5000),
      );
    await expect(publish()).rejects.toThrow('OUTPUT_MISMATCH');
    await expect(publish()).rejects.toThrow('EXECUTION_TIMEOUT');
    expect(putObject).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
    vi.doUnmock('cos-nodejs-sdk-v5');
  }
});
