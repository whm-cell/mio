import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MEDIA_MAX_MESSAGE_BYTES,
  MEDIA_AVAILABLE_OPERATIONS,
  MEDIA_OPERATIONS,
  MEDIA_PROFILE,
  compositionDimensions,
  compositionVideoWindowFits,
  mediaWindowFits,
  parseMediaRequest,
  parseMediaCommand,
  parseMediaControl,
  parseMediaResult,
  parseMediaManifest,
  mediaObjectPrefix,
  mediaResourceClass,
} from '@mio/compute-contracts';
import type { MediaOperation } from '@mio/compute-contracts';
import {
  computePermissions,
  computeTopology,
} from '../../scripts/service/compute-broker-topology.ts';

const assetId = randomUUID(),
  jobId = randomUUID(),
  attemptId = randomUUID();
const examples: Record<MediaOperation, unknown> = {
  'media.probe': {},
  'video.reference_prepare': {},
  'video.derivatives': { profile: 'canvas' },
  'video.trim': { startSeconds: 1, endSeconds: 4 },
  'video.slice': { startSeconds: 3601, endSeconds: 3616.5, fps: 24, maxLongEdge: 2160 },
  'video.concat': { width: 640, height: 360, fps: 24, targetDurations: [4, 3.5] },
  'frames.extract': { mode: 'first_last' },
  'scenes.detect': {},
  'video.split': { boundaries: [1, 2] },
  'audio.trim': { startSeconds: 0.1, endSeconds: 600 },
  'audio.speed': { speed: 1.15, preservePitch: true },
  'audio.extract': { profile: 'asr' },
  'audio.waveform': { points: 1024 },
  'audio.remux': {},
  'audio.concat': {},
  'media.export': { format: 'webm' },
  'subtitle.burn': { cues: [{ startSeconds: 0, endSeconds: 1, text: '你好，世界' }] },
  'composition.render': {
    resolution: '1080p',
    durationSeconds: 5,
    tracks: [{ kind: 'video', index: 0, locked: true }],
    items: [{ kind: 'video', track: 0, inputIndex: 0, startSeconds: 0, durationSeconds: 5 }],
  },
  'video.mix': { clips: [{ inputIndex: 0, startSeconds: 0, durationSeconds: 1 }], seed: 7 },
  'video.narration_render': { videoInputIndex: 0, narrationInputIndex: 1 },
};
function request(operation: MediaOperation = 'media.probe') {
  return {
    requestId: randomUUID(),
    operation,
    inputs: [
      { assetId },
      ...(['audio.remux', 'video.narration_render', 'video.concat'].includes(operation)
        ? [{ assetId: randomUUID() }]
        : []),
    ],
    parameters: examples[operation],
  };
}
function command() {
  return {
    version: 1,
    type: 'media.request',
    messageId: randomUUID(),
    jobId,
    attemptId,
    attempt: 1,
    profile: MEDIA_PROFILE,
    operation: 'media.probe',
    inputs: [
      { assetId, key: `mio/raw/${assetId}/${randomUUID()}`, sizeBytes: 1024, etag: 'frozen-etag' },
    ],
    parameters: {},
  };
}
describe('media contract', () => {
  it('keeps the strict 2 µs window for audio and mixing, even on a longer container', () => {
    const video = { start: 0, end: 6 };
    expect(mediaWindowFits(0, 6.000002, video)).toBe(true);
    expect(mediaWindowFits(0, 6.000003, video)).toBe(false);
    expect(mediaWindowFits(0, 6.08, video)).toBe(false);
    expect(compositionVideoWindowFits(1, 5, video, null, 6)).toBe(true);
  });

  it.each([
    // Video end, source in-point, timeline duration, speed, audio/container end.
    [6.041667, 0, 6.08, 1, 6.08],
    [5.041667, 0, 5.088, 1, 5.088],
    [6, 0, 6.15, 1, 6.15],
    [6, 1, 5.08, 1, 6.08],
    [6, 5.99, 0.09, 1, 6.08],
    [6, 1, 2.54, 2, 6.08],
    [6, 1, 10.16, 0.5, 6.08],
    [6, 0, 6.05, 1, 6.08],
  ])(
    'accepts a covered video tail past %fs from %fs for %fs at %fx',
    (end, start, duration, speed, total) => {
      expect(
        compositionVideoWindowFits(
          start,
          duration * speed,
          { start: 0, end },
          { start: 0, end: total },
          total,
        ),
      ).toBe(true);
    },
  );

  it('rejects uncovered tails, missing video, and slices without real pictures', () => {
    const video = { start: 0.5, end: 6 };
    const audio = { start: 0, end: 6.2 };
    expect(compositionVideoWindowFits(0, 6.1501, video, audio, 6.2)).toBe(false);
    expect(compositionVideoWindowFits(0, 6.08, video, null, 6.08)).toBe(false);
    expect(compositionVideoWindowFits(0, 6.08, video, { start: 0, end: 6.07 }, 6.08)).toBe(false);
    expect(compositionVideoWindowFits(0, 6.08, video, audio, 6.07)).toBe(false);
    expect(compositionVideoWindowFits(0, 6.08, video, audio, 0)).toBe(false);
    expect(compositionVideoWindowFits(0, 6.08, null, audio, 6.08)).toBe(false);
    expect(compositionVideoWindowFits(0, 0.5, video, audio, 6.2)).toBe(false);
    expect(compositionVideoWindowFits(6, 0.08, video, audio, 6.2)).toBe(false);
    expect(compositionVideoWindowFits(6.01, 0.07, video, audio, 6.2)).toBe(false);
  });

  it('registers all twenty stable media operations in both runtimes', () => {
    expect(MEDIA_OPERATIONS).toHaveLength(20);
    expect([...MEDIA_AVAILABLE_OPERATIONS].sort()).toEqual([...MEDIA_OPERATIONS].sort());
  });

  it('accepts exactly the twenty application operations with typed bounded parameters', () => {
    expect(MEDIA_OPERATIONS).toHaveLength(20);
    for (const operation of MEDIA_OPERATIONS) {
      const example = request(operation);
      expect(parseMediaRequest(example).operation).toBe(operation);
      expect(() =>
        parseMediaRequest({
          ...example,
          parameters: { ...(example.parameters as object), arbitrary: true },
        }),
      ).toThrow('MEDIA_INPUT_INVALID');
    }
    expect(parseMediaCommand(command()).inputs[0]?.etag).toBe('frozen-etag');
  });
  it('bounds video slicing and concatenation while preserving the internal long-video gate', () => {
    for (const parameters of [
      { startSeconds: -1, endSeconds: 1 },
      { startSeconds: 10, endSeconds: 10 },
      { startSeconds: 10, endSeconds: 25.51 },
      { startSeconds: 0, endSeconds: 3, fps: 8 },
      { startSeconds: 0, endSeconds: 3, maxLongEdge: 319 },
    ]) {
      expect(() => parseMediaRequest({ ...request('video.slice'), parameters })).toThrow(
        'MEDIA_INPUT_INVALID',
      );
    }
    const concat = request('video.concat');
    const parameters = { width: 640, height: 360, fps: 24, streamCopy: true };
    const inputs = Array.from({ length: 64 }, () => ({ assetId: randomUUID() }));
    expect(
      parseMediaRequest({ ...concat, parameters, inputs: inputs.slice(1) }).inputs,
    ).toHaveLength(63);
    for (const count of [1, 64]) {
      expect(() =>
        parseMediaRequest({ ...concat, parameters, inputs: inputs.slice(0, count) }),
      ).toThrow('MEDIA_INPUT_INVALID');
    }
    for (const invalid of [
      { fps: 0 },
      { height: 361 },
      { streamCopy: 'true' },
      { streamCopy: false, targetDurations: [1] },
      { streamCopy: false, targetDurations: [3, 0] },
      { targetDurations: [3, 5] },
    ])
      expect(() =>
        parseMediaRequest({ ...concat, parameters: { ...parameters, ...invalid } }),
      ).toThrow('MEDIA_INPUT_INVALID');
    for (const operation of ['media.probe', 'scenes.detect', 'audio.remux'] as const) {
      const long = operation === 'audio.remux' ? { sourceDurationSeconds: 3700 } : {};
      const parameters = {
        ...long,
        subtitleRemoval: true,
        ...(operation === 'media.probe' ? { sourceRanges: true } : {}),
      };
      const base = command();
      const inputs =
        operation === 'audio.remux'
          ? [
              ...base.inputs,
              { ...base.inputs[0], assetId: randomUUID(), key: 'mio/media/source.mp4' },
            ]
          : base.inputs;
      expect(parseMediaCommand({ ...base, operation, inputs, parameters }).parameters).toEqual(
        parameters,
      );
      expect(() => parseMediaRequest({ ...request(operation), parameters })).toThrow(
        'MEDIA_INPUT_INVALID',
      );
    }
    expect(() =>
      parseMediaRequest({ ...request('audio.remux'), parameters: { sourceDurationSeconds: 3601 } }),
    ).toThrow('MEDIA_INPUT_INVALID');
  });

  it('accepts only closed single-frame and MP3 edits in worker commands', () => {
    for (const [operation, parameters] of [
      ['frames.extract', { mode: 'single', timestamp: 0 }],
      ['audio.trim', { startSeconds: 12.3, endSeconds: 12.4 }],
      ['audio.speed', { speed: 0.5 }],
      ['audio.speed', { speed: 1.15, preservePitch: true }],
      ['audio.speed', { speed: 3 }],
    ] as const) {
      expect(parseMediaCommand({ ...command(), operation, parameters })).toMatchObject({
        operation,
        parameters,
      });
    }
    for (const [operation, parameters] of [
      ['frames.extract', { mode: 'single', timestamp: -0.01 }],
      ['frames.extract', { mode: 'single', timestamp: 3600.01 }],
      ['frames.extract', { mode: 'single', timestamp: 0, width: 320 }],
      ['frames.extract', { mode: 'single', timestamps: [0] }],
      ['audio.trim', { startSeconds: 0.01, endSeconds: 1 }],
      ['audio.trim', { startSeconds: 0, endSeconds: 1.05 }],
      ['audio.trim', { startSeconds: 0.1, endSeconds: 0.1 }],
      ['audio.trim', { startSeconds: 0, endSeconds: 600.1 }],
      ['audio.trim', { startSeconds: 0, endSeconds: 1, format: 'wav' }],
      ['audio.speed', { speed: 0.49 }],
      ['audio.speed', { speed: 3.01 }],
      ['audio.speed', { speed: 1 }],
      ['audio.speed', { speed: 1.001 }],
      ['audio.speed', { speed: 1.2, preservePitch: false }],
      ['audio.speed', { speed: 1.2, preservePitch: null }],
    ] as const) {
      expect(() => parseMediaCommand({ ...command(), operation, parameters })).toThrow(
        'MEDIA_INPUT_INVALID',
      );
      expect(() => parseMediaRequest({ ...request(operation), parameters })).toThrow(
        'MEDIA_INPUT_INVALID',
      );
    }
  });
  it('accepts only the three derivative profiles in both requests and worker commands', () => {
    const operation = 'video.derivatives';
    for (const profile of ['poster', 'ordinary', 'canvas']) {
      const parameters = { profile };
      expect(parseMediaRequest({ ...request(operation), parameters }).parameters).toEqual(
        parameters,
      );
      expect(parseMediaCommand({ ...command(), operation, parameters }).parameters).toEqual(
        parameters,
      );
    }
    for (const parameters of [{ profile: 'fast' }, { profile: 'poster', width: 1080 }, {}]) {
      expect(() => parseMediaRequest({ ...request(operation), parameters })).toThrow(
        'MEDIA_INPUT_INVALID',
      );
      expect(() => parseMediaCommand({ ...command(), operation, parameters })).toThrow(
        'MEDIA_INPUT_INVALID',
      );
    }
  });

  it('rejects caller paths, URLs, commands, duplicate inputs and oversized envelopes', () => {
    for (const parameters of [
      { path: '/tmp/a' },
      { url: 'https://example.test' },
      { ffmpegArgs: ['-i'] },
      { filter: 'movie=/etc/passwd' },
    ])
      expect(() => parseMediaRequest({ ...request(), parameters })).toThrow();
    expect(() => parseMediaRequest({ ...request(), ownerId: 'other' })).toThrow();
    expect(() => parseMediaRequest({ ...request(), inputs: [{ assetId }, { assetId }] })).toThrow();
    expect(() =>
      parseMediaRequest({
        ...request(),
        inputs: Array.from({ length: 65 }, () => ({ assetId: randomUUID() })),
      }),
    ).toThrow();
    expect(() =>
      parseMediaRequest({ ...request(), blob: 'x'.repeat(MEDIA_MAX_MESSAGE_BYTES) }),
    ).toThrow();
    expect(() =>
      parseMediaCommand({
        ...command(),
        inputs: [{ ...command().inputs[0], key: 'mio/raw/../../secret' }],
      }),
    ).toThrow();
    expect(() => parseMediaCommand({ ...command(), attempt: 4 })).toThrow();
    expect(() => parseMediaCommand({ ...command(), profile: 'future' })).toThrow();
  });
  it('measures raw UTF-8 before parsing and rejects invalid encodings and old envelopes', () => {
    const payload = Buffer.from(JSON.stringify(command()));
    const padded = Buffer.concat([
      payload,
      Buffer.alloc(MEDIA_MAX_MESSAGE_BYTES - payload.length, 0x20),
    ]);
    expect(parseMediaCommand(padded).operation).toBe('media.probe');
    expect(() => parseMediaCommand(Buffer.concat([padded, Buffer.of(0x20)]))).toThrow(
      'MEDIA_INPUT_INVALID',
    );
    expect(() => parseMediaCommand(Buffer.concat([payload, Buffer.of(0xff)]))).toThrow(
      'MEDIA_INPUT_INVALID',
    );
    expect(() => parseMediaCommand({ ...command(), version: 2 })).toThrow('MEDIA_INPUT_INVALID');
    expect(() => parseMediaCommand({ ...command(), jobId: jobId + '\n' })).toThrow(
      'MEDIA_INPUT_INVALID',
    );
    const subtitles = Array.from({ length: 35 }, () => ({
      startSeconds: 0,
      endSeconds: 1,
      text: '界'.repeat(3000),
    }));
    const rawRequest = JSON.stringify({
      ...request('subtitle.burn'),
      parameters: { cues: subtitles },
    });
    expect(rawRequest.length).toBeLessThan(MEDIA_MAX_MESSAGE_BYTES);
    expect(Buffer.byteLength(rawRequest)).toBeGreaterThan(MEDIA_MAX_MESSAGE_BYTES);
    expect(() => parseMediaRequest(rawRequest)).toThrow('MEDIA_INPUT_INVALID');
  });
  it('enforces business limits and timeline ownership of referenced tracks/inputs', () => {
    const subtitle = { cues: [{ startSeconds: 0, endSeconds: 1, text: '定位字幕' }] };
    for (const [operation, parameters] of [
      ['video.trim', { startSeconds: 0, endSeconds: 600.01 }],
      ['video.trim', { startSeconds: 2, endSeconds: 1 }],
      ['video.split', { boundaries: [2, 1] }],
      ['audio.waveform', { points: 4097 }],
      ['frames.extract', { mode: 'interval', intervalSeconds: 0 }],
      ['audio.extract', { profile: 'asr', format: 'mp3' }],
      ['subtitle.burn', { cues: [{ startSeconds: 1, endSeconds: 1, text: 'a' }] }],
      ['subtitle.burn', { ...subtitle, style: { positionX: -1 } }],
      ['subtitle.burn', { ...subtitle, style: { positionY: 100.1 } }],
      ['subtitle.burn', { ...subtitle, style: { textAlign: 'justify' } }],
    ] as const)
      expect(() => parseMediaRequest({ ...request(operation), parameters })).toThrow();
    const positioned = { ...subtitle, style: { positionX: 0, positionY: 0, textAlign: 'left' } };
    expect(
      parseMediaRequest({ ...request('subtitle.burn'), parameters: positioned }),
    ).toMatchObject({
      parameters: positioned,
    });
    const p = examples['composition.render'] as { items: Record<string, unknown>[] };
    expect(() =>
      parseMediaRequest({
        ...request('composition.render'),
        parameters: { ...p, items: [{ ...p.items[0], track: 1 }] },
      }),
    ).toThrow();
    expect(() =>
      parseMediaRequest({
        ...request('composition.render'),
        parameters: { ...p, items: Array(257).fill(p.items[0]) },
      }),
    ).toThrow();
  });

  it('validates the optional composition canvas ratio in A and B', () => {
    const input = request('composition.render');
    function withRatio(aspectRatio: unknown) {
      return { ...(input.parameters as object), aspectRatio };
    }
    for (const aspectRatio of [
      '16:9',
      '9:16',
      '4:3',
      '3:4',
      '1:1',
      '3:2',
      '2:3',
      '21:9',
      '5:4',
      'auto',
      '16384:1080',
      '123456:234567',
    ]) {
      const parameters = withRatio(aspectRatio);
      expect(parseMediaRequest({ ...input, parameters }).parameters).toMatchObject({ aspectRatio });
      expect(
        parseMediaCommand({ ...command(), operation: 'composition.render', parameters }).parameters,
      ).toMatchObject({ aspectRatio });
    }
    for (const aspectRatio of [
      '0:1',
      '1:0',
      '-1:1',
      '04:3',
      '4:03',
      '4:3.5',
      ' 4:3',
      '4:3\n',
      '4:3:2',
      '1000000:999999',
      '16385:1080',
      '1080:16385',
      null,
      1,
    ]) {
      const parameters = withRatio(aspectRatio);
      expect(() => parseMediaRequest({ ...input, parameters })).toThrow('MEDIA_INPUT_INVALID');
      expect(() =>
        parseMediaCommand({ ...command(), operation: 'composition.render', parameters }),
      ).toThrow('MEDIA_INPUT_INVALID');
    }
  });
  it('rounds only the long edge to the nearest even pixel and bounds it per resolution', () => {
    expect(compositionDimensions('720p', '721:720')).toEqual({ width: 722, height: 720 });
    expect(compositionDimensions('720p', '720:7224')).toEqual({ width: 720, height: 7224 });
    expect(compositionDimensions('1080p', '5:4')).toEqual({ width: 1350, height: 1080 });
    expect(compositionDimensions('4k', '21:9')).toEqual({ width: 5040, height: 2160 });
    expect(() => compositionDimensions('4k', '720:7224')).toThrow('MEDIA_INPUT_INVALID');
  });
  it('supports the opt-in stream timing request and keeps earlier manifests readable', () => {
    const parameters = { sourceRanges: true };
    expect(parseMediaRequest({ ...request(), parameters }).parameters).toEqual(parameters);
    expect(parseMediaCommand({ ...command(), parameters }).parameters).toEqual(parameters);
    expect(() =>
      parseMediaCommand({
        ...command(),
        parameters: { sourceRanges: false },
      }),
    ).toThrow('MEDIA_INPUT_INVALID');

    const probe = {
      durationSeconds: 4,
      format: 'mov',
      width: 160,
      height: 90,
      hasVideo: true,
      hasAudio: true,
      rotation: 0,
      sampleAspectRatio: '1:1',
      videoCodec: 'h264',
      audioCodec: 'pcm_s16le',
      sampleRate: 48000,
      channels: 1,
      fps: 25,
    };
    const withProbe = (metadata: unknown) =>
      parseMediaManifest({
        version: 1,
        jobId,
        attemptId,
        profile: MEDIA_PROFILE,
        operation: 'media.probe',
        files: [],
        data: { probe: metadata },
      }).data.probe;
    expect(withProbe(probe)).toEqual(probe);
    expect(() => withProbe({ ...probe, durationSeconds: 3700 })).toThrow('MEDIA_INPUT_INVALID');
    const long = {
      ...probe,
      durationSeconds: 3700,
      sourceRanges: { video: { start: 0, end: 3700 }, audio: null },
    };
    expect(withProbe(long)).toEqual(long);
    expect(
      parseMediaManifest({
        version: 1,
        jobId,
        attemptId,
        profile: MEDIA_PROFILE,
        operation: 'scenes.detect',
        files: [],
        data: { scenes: [3601, 3610] },
      }).data.scenes,
    ).toEqual([3601, 3610]);
    const sourceRanges = { video: { start: 0, end: 4 }, audio: { start: 0.5, end: 2.5 } };
    expect(withProbe({ ...probe, sourceRanges })).toMatchObject({ sourceRanges });
    for (const audio of [
      { start: 1, end: 1 },
      { start: -0.5, end: 2 },
      { start: 0, end: 5 },
    ])
      expect(() => withProbe({ ...probe, sourceRanges: { ...sourceRanges, audio } })).toThrow(
        'MEDIA_INPUT_INVALID',
      );
    expect(() => withProbe({ ...probe, hasAudio: false, sourceRanges })).toThrow(
      'MEDIA_INPUT_INVALID',
    );
  });

  it('binds every manifest object to one attempt and rejects arbitrary metadata', () => {
    const prefix = mediaObjectPrefix(jobId, attemptId);
    const file = {
      name: 'result.mp4',
      role: 'primary',
      contentType: 'video/mp4',
      key: prefix + 'result.mp4',
      sizeBytes: 1,
      etag: 'x',
      sha256: 'a'.repeat(64),
    };
    const manifest = {
      version: 1,
      jobId,
      attemptId,
      profile: MEDIA_PROFILE,
      operation: 'media.probe',
      files: [file],
      data: {},
    };
    expect(parseMediaManifest(manifest).files).toHaveLength(1);
    expect(() => parseMediaManifest({ ...manifest, files: [file, file] })).toThrow();
    expect(() =>
      parseMediaManifest({
        ...manifest,
        files: [{ ...file, key: mediaObjectPrefix(jobId, randomUUID()) + 'result.mp4' }],
      }),
    ).toThrow();
    expect(() => parseMediaManifest({ ...manifest, data: { credential: 'secret' } })).toThrow();
    expect(() => parseMediaManifest({ ...manifest, data: { waveform: [Infinity] } })).toThrow();
    const envelope = {
      version: 1,
      type: 'media.result',
      messageId: randomUUID(),
      commandId: randomUUID(),
      jobId,
      attemptId,
      attempt: 1,
    };
    expect(
      parseMediaResult({ ...envelope, state: 'reconciling', errorCode: 'PROCESS_UNKNOWN' }).state,
    ).toBe('reconciling');
    expect(() =>
      parseMediaResult({
        ...envelope,
        state: 'succeeded',
        manifest: { key: prefix + 'other.json', sizeBytes: 1, etag: 'x', sha256: 'a'.repeat(64) },
      }),
    ).toThrow();
    expect(
      parseMediaControl({
        version: 1,
        type: 'media.control',
        messageId: randomUUID(),
        jobId,
        attemptId,
        action: 'cancel',
      }).action,
    ).toBe('cancel');
  });
  it('provisions separate durable control and resource queues without widening runtime privileges', () => {
    const topology = computeTopology('test-media');
    for (const name of ['encode', 'probe', 'control']) {
      const queue = `mio.compute.media.${name}`;
      expect(topology.find((r) => r.path === `queues/test-media/${queue}`)?.body).toMatchObject({
        durable: true,
        arguments: {
          'x-queue-type': 'quorum',
          'x-delivery-limit': -1,
          'x-dead-letter-strategy': 'at-least-once',
        },
      });
      expect(new RegExp(computePermissions('b').read).test(queue)).toBe(true);
      expect(new RegExp(computePermissions('a').read).test(queue)).toBe(false);
      expect(new RegExp(computePermissions('b').read).test(`${queue}.dlq`)).toBe(false);
    }
    expect(mediaResourceClass('media.probe')).toBe('probe');
    expect(mediaResourceClass('composition.render')).toBe('encode');
  });
});
