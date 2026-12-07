import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  AUDIO_INSPECT_PROFILE,
  AUDIO_MAX_SAMPLE_BYTES,
  audioVideoReferenceKey,
  parseAudioInspectCommandV1,
  parseAudioInspectResultV1,
  type AudioInspectCommandV1,
  type AudioInspectResultV1,
} from '@mio/compute-contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { drainInput, prepareAudioDirectory, voiceReferencePath } from '../src/adapters/media.ts';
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
  const downloadAudio = vi.fn<ConstructorParameters<typeof AudioWorker>[0]['downloadAudio']>(
    async (input, path, inspectionId, signal) => {
      await drainInput(Readable.from([body]), path, inspectionId, input.sizeBytes, signal);
      return objectDigest === undefined ? sha256 : objectDigest;
    },
  );
  const publishVoiceReference = vi.fn<
    ConstructorParameters<typeof AudioWorker>[0]['publishVoiceReference']
  >(async (_key, dir, attemptId, digest) => {
    const bytes = await readFile(voiceReferencePath(dir, attemptId));
    expect(bytes.length).toBe(digest.size);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(digest.sha256);
    expect(bytes.subarray(0, 3).toString()).toBe('ID3');
    return '"reference-etag"';
  });
  const publishAudio = vi.fn<(message: AudioInspectResultV1) => Promise<void>>(async () => {});
  const scratch = prepareAudioDirectory(directory);
  const stop = new AbortController();
  const worker = new AudioWorker(
    { downloadAudio, publishVoiceReference },
    { publishAudio },
    directory,
    scratch,
    stop.signal,
    slots,
  );
  const req = command(body.length);
  return { worker, req, downloadAudio, publishAudio, publishVoiceReference, sha256, scratch, stop };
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
    if (emitted.state !== 'succeeded') throw new Error('EXPECTED_MEDIA_FACTS');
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
  const { worker, req, downloadAudio, publishAudio, publishVoiceReference, scratch } = fixture(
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
  expect(publishVoiceReference).toHaveBeenCalledExactlyOnceWith(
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
  expect(f.publishVoiceReference).toHaveBeenCalledOnce();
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
      expect(f.publishVoiceReference).not.toHaveBeenCalled();
      expect(f.publishAudio.mock.calls[0]![0]).toMatchObject({
        state: 'failed',
        errorCode: 'AUDIO_INSPECTION_TIMEOUT',
      });
    } finally {
      clock.mockRestore();
    }
  },
);
