import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TimelineItem, TimelineTrack } from '@mio/compute-contracts';
import { Journal } from '../src/adapters/journal.ts';
import { MEDIA_FILE_LIMIT } from '../src/adapters/media-files.ts';
import { executeMedia } from '../src/media-executor.ts';
import { executeBasic } from '../src/plans/basic.ts';
import { renderComposition } from '../src/plans/composition.ts';
import { renderMix } from '../src/plans/mix.ts';
import { renderNarration } from '../src/plans/narration.ts';
import { probeFile } from '../src/plans/probe.ts';
import { renderSubtitleCommand } from '../src/plans/subtitles.ts';
import {
  audioSamples,
  dominantColors,
  ffmpeg,
  pixel,
  pixels,
  renderFixture,
  tone,
  videoPacketTimes,
} from './media-render-fixture.ts';

const root = mkdtempSync(join(tmpdir(), 'mio-media-render-'));
const journal = new Journal(root, 'm4-synthetic', true);
const red = join(root, 'red.mp4');
const shortOriginalAudio = join(root, 'short-audio.mov');
const audioTail = join(root, 'audio-tail.mp4');
const secondTail = join(root, 'second-tail.mp4');
const longTail = join(root, 'long-tail.mp4');
const portrait = join(root, 'portrait.mp4');
const fiveByFour = join(root, 'five-by-four.mp4');
const blue = join(root, 'blue.mp4');
const image = join(root, 'image.png');
const cut = join(root, 'cut.mp4');
const voice = join(root, 'voice.mp4');
const corrupt = join(root, 'invalid');
const loud3db = join(root, 'loud-3db.wav');
const frequencies = [513, 637, 781, 907, 1123, 1291];
const voices = frequencies.map((frequency) => join(root, `sine-${frequency}.wav`));

beforeAll(() => {
  // A single blue final picture distinguishes a held frame from both black and earlier red frames.
  for (const [path, length, last, sound] of [
    [audioTail, 6.04, 144, 6.08],
    [secondTail, 5.04, 120, 5.088],
    [longTail, 6.04, 144, 6.24],
  ] as const) {
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      `color=c=red:s=160x90:r=24:d=${length}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=32000:duration=${sound}`,
      '-vf',
      `drawbox=c=blue:t=fill:enable='eq(n,${last})'`,
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      path,
    );
  }
  ffmpeg(
    '-f',
    'lavfi',
    '-i',
    'color=c=red:s=160x90:r=25:d=2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=2',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    red,
  );
  ffmpeg('-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=25:d=0.4', '-c:v', 'libx264', blue);
  ffmpeg(
    '-f',
    'lavfi',
    '-i',
    'color=c=red:s=160x90:r=25:d=4',
    '-itsoffset',
    '0.5',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=2',
    '-c:v',
    'libx264',
    '-c:a',
    'pcm_s16le',
    shortOriginalAudio,
  );
  ffmpeg('-f', 'lavfi', '-i', 'color=c=red:s=90x160:r=25:d=0.2', '-c:v', 'libx264', portrait);
  ffmpeg('-f', 'lavfi', '-i', 'color=c=red:s=200x160:r=25:d=0.2', '-c:v', 'libx264', fiveByFour);
  ffmpeg('-f', 'lavfi', '-i', 'color=c=yellow:s=160x90', '-frames:v', '1', '-c:v', 'png', image);
  ffmpeg(
    '-f',
    'lavfi',
    '-i',
    'color=c=red:s=160x90:r=25:d=1',
    '-f',
    'lavfi',
    '-i',
    'color=c=blue:s=160x90:r=25:d=1',
    '-filter_complex',
    '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    cut,
  );
  ffmpeg(
    '-i',
    red,
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=721:sample_rate=44100:duration=0.73',
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    voice,
  );
  for (const [index, frequency] of frequencies.entries())
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${frequency}:duration=2`,
      '-ac',
      '2',
      voices[index]!,
    );
  ffmpeg(
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=1000:sample_rate=44100:duration=1',
    '-af',
    'volume=8',
    '-ac',
    '2',
    '-c:a',
    'pcm_s16le',
    loud3db,
  );
  writeFileSync(corrupt, 'invalid fixture');
}, 30000);

afterAll(() => {
  journal.close();
  rmSync(root, { recursive: true, force: true });
});

function visual(
  inputIndex: number,
  track: number,
  startSeconds: number,
  durationSeconds: number,
): TimelineItem {
  return { kind: 'video', inputIndex, track, startSeconds, durationSeconds };
}

function tracks(kind: TimelineTrack['kind']): TimelineTrack[] {
  return Array.from({ length: 6 }, (_, index) => ({ kind, index, locked: index === 5 }));
}

function decodedAudio(file: string, startSeconds: number, durationSeconds: number): Float32Array {
  const bytes = ffmpeg(
    ...(startSeconds > 0 ? ['-ss', String(startSeconds)] : []),
    '-i',
    file,
    '-t',
    String(durationSeconds),
    '-map',
    '0:a:0',
    '-ac',
    '2',
    '-ar',
    '44100',
    '-f',
    'f32le',
    '-',
  );
  const samples = new Float32Array(Math.floor(bytes.length / Float32Array.BYTES_PER_ELEMENT));
  for (let index = 0; index < samples.length; index++)
    samples[index] = bytes.readFloatLE(index * 4);
  return samples;
}

function audioRms(file: string, startSeconds: number, durationSeconds: number): number {
  const samples = decodedAudio(file, startSeconds, durationSeconds);
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}

function audioPeak(file: string, startSeconds: number, durationSeconds: number): number {
  const samples = decodedAudio(file, startSeconds, durationSeconds);
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  return peak;
}

function decibels(value: number): number {
  return 20 * Math.log10(Math.max(value, Number.EPSILON));
}

function firstAudioSample(file: string, durationSeconds: number, threshold = 0.01): number {
  const samples = decodedAudio(file, 0, durationSeconds);
  const sampleIndex = samples.findIndex((sample) => Math.abs(sample) > threshold);
  return Math.floor(sampleIndex / 2) / 44100;
}

describe('M4 real media through the process, journal, and file adapters', () => {
  it('keeps a single audio track RMS within 0.5 dB of its source', async () => {
    const setup = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        durationSeconds: 1,
        tracks: [{ kind: 'audio', index: 0 }],
        items: [{ kind: 'audio', track: 0, inputIndex: 0, startSeconds: 0, durationSeconds: 1 }],
      },
      [voices[0]!],
    );
    const result = await renderComposition(setup.command, setup.context());
    const output = setup.files.path(result.files[0]!.name);
    expect(
      Math.abs(decibels(audioRms(output, 0.25, 0.5)) - decibels(audioRms(voices[0]!, 0.25, 0.5))),
    ).toBeLessThan(0.5);
  }, 45000);

  it('keeps the first and last RMS equal across five sequential non-overlapping tracks', async () => {
    const durationSeconds = 5;
    const setup = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        durationSeconds,
        tracks: [{ kind: 'audio', index: 0 }],
        items: voices.slice(0, 5).map((_, inputIndex) => ({
          kind: 'audio' as const,
          track: 0,
          inputIndex,
          startSeconds: inputIndex,
          durationSeconds: 1,
        })),
      },
      voices.slice(0, 5),
    );
    const result = await renderComposition(setup.command, setup.context());
    const output = setup.files.path(result.files[0]!.name);
    const sourceLevels = [
      decibels(audioRms(voices[0]!, 0.25, 0.5)),
      decibels(audioRms(voices[4]!, 0.25, 0.5)),
    ];
    const outputLevels = [
      decibels(audioRms(output, 0.25, 0.5)),
      decibels(audioRms(output, 4.25, 0.5)),
    ];
    for (const [actual, expected] of outputLevels.map(
      (level, index) => [level, sourceLevels[index]!] as const,
    ))
      expect(Math.abs(actual - expected)).toBeLessThan(0.5);
    expect(Math.abs(outputLevels[0]! - outputLevels[1]!)).toBeLessThan(0.5);
  }, 60000);

  it('limits simultaneous -3 dBFS tracks and a single volume-2 track without hard clipping', async () => {
    const compose = (tracks: TimelineTrack[], items: TimelineItem[]) =>
      renderFixture(
        root,
        journal,
        'composition.render',
        { resolution: '720p', durationSeconds: 1, tracks, items },
        tracks.map(() => loud3db),
      );
    const simultaneous = compose(
      [
        { kind: 'audio', index: 0 },
        { kind: 'audio', index: 1 },
      ],
      [
        { kind: 'audio', track: 0, inputIndex: 0, startSeconds: 0, durationSeconds: 1 },
        { kind: 'audio', track: 1, inputIndex: 1, startSeconds: 0, durationSeconds: 1 },
      ],
    );
    const single = compose(
      [{ kind: 'audio', index: 0 }],
      [{ kind: 'audio', track: 0, inputIndex: 0, startSeconds: 0, durationSeconds: 1, volume: 2 }],
    );
    expect(decibels(audioPeak(loud3db, 0, 1))).toBeCloseTo(-3, 1);
    const [simultaneousResult, singleResult] = await Promise.all([
      renderComposition(simultaneous.command, simultaneous.context()),
      renderComposition(single.command, single.context()),
    ]);
    for (const [fixture, result] of [
      [simultaneous, simultaneousResult],
      [single, singleResult],
    ] as const) {
      const output = fixture.files.path(result.files[0]!.name);
      expect(audioPeak(output, 0, 1)).toBeLessThanOrEqual(1);
      expect(decibels(audioRms(output, 0.2, 0.5))).toBeGreaterThan(-7);
    }
  }, 60000);

  it('exports a legal-duration silent track for pure pictures and preserves delayed audio timing', async () => {
    const silent = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        durationSeconds: 0.4,
        tracks: [{ kind: 'video', index: 0 }],
        items: [{ kind: 'image', track: 0, inputIndex: 0, startSeconds: 0, durationSeconds: 0.4 }],
      },
      [image],
    );
    const silentResult = await renderComposition(silent.command, silent.context());
    const silentOutput = silent.files.path(silentResult.files[0]!.name);
    expect(
      (await probeFile(silentResult.files[0]!.name, 'measure-silent', silent.context()))
        .durationSeconds,
    ).toBeCloseTo(0.4, 2);
    expect(audioRms(silentOutput, 0.05, 0.25)).toBeLessThan(0.001);

    const delayed = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        durationSeconds: 0.8,
        tracks: [{ kind: 'audio', index: 0 }],
        items: [
          { kind: 'audio', track: 0, inputIndex: 0, startSeconds: 0.2, durationSeconds: 0.5 },
        ],
      },
      [voices[0]!],
    );
    const delayedResult = await renderComposition(delayed.command, delayed.context());
    const delayedOutput = delayed.files.path(delayedResult.files[0]!.name);
    const expectedFrame = Math.round(0.2 * 44100);
    const actualFrame = Math.round(firstAudioSample(delayedOutput, 0.8) * 44100);
    expect(Math.abs(actualFrame - expectedFrame)).toBeLessThanOrEqual(88);
  }, 60000);

  it('extracts silent, square-pixel H.264 slices at a non-keyframe display timestamp', async () => {
    const task = renderFixture(
      root,
      journal,
      'video.slice',
      { startSeconds: 0.76, endSeconds: 1.76, fps: 25 },
      [cut],
    );
    const context = task.context();
    const result = await executeMedia(task.command, context);
    const output = result.files[0]!;
    expect(result.files).toHaveLength(1);
    expect(await probeFile(output.name, 'probe-slice', context)).toMatchObject({
      width: 568,
      height: 320,
      hasAudio: false,
      videoCodec: 'h264',
      sampleAspectRatio: '1:1',
      rotation: 0,
      fps: 25,
      durationSeconds: 1,
    });
    const path = task.files.path(output.name);
    expect(dominantColors(pixels(path, 0.16, 'crop=4:4:0:0')).red).toBe(16);
    expect(dominantColors(pixels(path, 0.28, 'crop=4:4:0:0')).blue).toBe(16);
    const rotated = join(root, 'slice-rotated.mp4');
    ffmpeg('-display_rotation', '90', '-i', red, '-c', 'copy', rotated);
    const portrait = renderFixture(
      root,
      journal,
      'video.slice',
      { startSeconds: 0.1, endSeconds: 1 },
      [rotated],
    );
    const stripped = await executeMedia(portrait.command, portrait.context());
    expect(
      await probeFile(stripped.files[0]!.name, 'probe-portrait', portrait.context()),
    ).toMatchObject({
      width: 320,
      height: 568,
      hasAudio: false,
      rotation: 0,
    });
  });

  it('rejects overrun or oversized slices before publishing the media manifest', async () => {
    const overrun = renderFixture(
      root,
      journal,
      'video.slice',
      { startSeconds: 1.2, endSeconds: 2.4 },
      [red],
    );
    await expect(executeMedia(overrun.command, overrun.context())).rejects.toMatchObject({
      code: 'OUTPUT_INVALID',
    });
    const large = renderFixture(
      root,
      journal,
      'video.slice',
      { startSeconds: 0, endSeconds: 0.5 },
      [red],
    );
    const context = large.context();
    await expect(
      executeMedia(large.command, {
        ...context,
        async run(step) {
          const result = await context.run(step);
          if (step.tool === 'ffmpeg')
            truncateSync(large.files.path(step.outputs![0]!.name), 100 * 1024 ** 2 + 1);
          return result;
        },
      }),
    ).rejects.toMatchObject({ code: 'OUTPUT_INVALID' });
  });

  it('normalizes leaf clips on a cumulative frame clock then joins 65 groups by packet copy', async () => {
    const format = { width: 160, height: 90, fps: 25 };
    const leaf = renderFixture(
      root,
      journal,
      'video.concat',
      { ...format, targetDurations: [0.21, 0.19], streamCopy: false },
      [red, portrait],
    );
    const encoded = await executeMedia(leaf.command, leaf.context());
    const first = leaf.files.path(encoded.files[0]!.name);
    expect(videoPacketTimes(first)).toHaveLength(10);
    const short = renderFixture(
      root,
      journal,
      'video.concat',
      { ...format, targetDurations: [0.21, 0.19] },
      [portrait, blue],
    );
    const other = await executeMedia(short.command, short.context());
    const second = short.files.path(other.files[0]!.name);
    expect(dominantColors(pixels(second, 0.24, 'crop=4:4:0:0')).blue).toBe(16);
    expect(videoPacketTimes(second)).toHaveLength(10);
    const combine = async (files: string[]) => {
      const tree = renderFixture(
        root,
        journal,
        'video.concat',
        { ...format, streamCopy: true },
        files,
      );
      const result = await executeMedia(tree.command, tree.context());
      const ffmpegSteps = tree.steps.filter((step) => step.tool === 'ffmpeg');
      expect(ffmpegSteps).toHaveLength(1);
      expect(ffmpegSteps[0]!.args).toContain('copy');
      return tree.files.path(result.files[0]!.name);
    };
    const batch = await combine(Array.from({ length: 63 }, () => first));
    const tail = await combine([first, second]);
    const full = await combine([batch, tail]);
    const packets = videoPacketTimes(full);
    expect(packets).toHaveLength(650);
    expect(
      packets.every(
        ({ presentation, decode }, index) =>
          presentation === decode && Math.abs(presentation - index / 25) < 0.00001,
      ),
    ).toBe(true);
    expect(dominantColors(pixels(full, 25.96, 'crop=4:4:0:0')).blue).toBe(16);
  }, 30000);

  it('rejects a short video stream even with a long audio tail or an unnormalized upper batch', async () => {
    const format = { width: 160, height: 90, fps: 25 };
    const bad = renderFixture(
      root,
      journal,
      'video.concat',
      { ...format, targetDurations: [6.4, 0.4] },
      [longTail, blue],
    );
    await expect(executeMedia(bad.command, bad.context())).rejects.toMatchObject({
      code: 'OUTPUT_INVALID',
    });
    const copied = renderFixture(root, journal, 'video.concat', { ...format, streamCopy: true }, [
      red,
      blue,
    ]);
    await expect(executeMedia(copied.command, copied.context())).rejects.toMatchObject({
      code: 'OUTPUT_INVALID',
    });
  });

  it('renders six video, audio, and subtitle tracks with lock, hide, crop, and a black gap', async () => {
    const visuals = tracks('video').map(({ index }): TimelineItem =>
      index === 0
        ? visual(0, 0, 0, 0.6)
        : {
            ...visual(1, index, 0, 0.3),
            kind: 'image',
            transform: {
              x: -720 + (index - 1) * 235,
              y: -100,
              width: 240,
              height: 100,
              scale: 1,
              rotation: index === 5 ? 90 : 0,
              fit: 'manual',
            },
          },
    );
    const sounds = tracks('audio').map(({ index }): TimelineItem => ({
      kind: 'audio',
      track: index,
      inputIndex: 2 + index,
      startSeconds: 0.3,
      durationSeconds: 0.45,
      sourceStartSeconds: 0.1,
      volume: 1,
    }));
    const subtitles = tracks('subtitle').map(({ index }): TimelineItem => ({
      kind: 'subtitle',
      track: index,
      startSeconds: 0.3,
      durationSeconds: 0.25,
      text: '中国',
      style: { fontSize: 55, alignment: 'top', margin: 30 + index * 88 },
    }));
    const setup = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        durationSeconds: 1.05,
        tracks: [...tracks('video'), ...tracks('audio'), ...tracks('subtitle')],
        items: [
          ...visuals,
          ...sounds,
          ...subtitles,
          { ...visual(8, 5, 0, 1), hidden: true },
          {
            kind: 'subtitle',
            track: 5,
            startSeconds: 0.75,
            durationSeconds: 0.2,
            text: '隐藏',
            hidden: true,
          },
        ],
      },
      [red, image, ...voices, corrupt],
    );
    const context = setup.context();
    const result = await renderComposition(setup.command, context);
    const output = setup.files.path(result.files[0]!.name);
    expect(await probeFile(result.files[0]!.name, 'measure-composition', context)).toMatchObject({
      width: 1280,
      height: 720,
      hasAudio: true,
      videoCodec: 'h264',
      audioCodec: 'aac',
    });
    const layers = pixels(output, 0.15, 'crop=1280:720:0:0');
    for (const x of [5, 160, 420, 630, 860]) {
      const [r, g, b] = pixel(layers, 1280, x, 260);
      expect(r).toBeGreaterThan(210);
      expect(g).toBeGreaterThan(210);
      expect(b).toBeLessThan(80);
    }
    expect(pixel(layers, 1280, 80, 180)).toEqual(pixel(layers, 1280, 50, 50));
    const speech = audioSamples(output, 0.36, 0.12);
    for (const frequency of [...frequencies, 440])
      expect(tone(speech, frequency)).toBeGreaterThan(120);
    for (let index = 0; index < 6; index++) {
      const frame = pixels(
        output,
        0.4,
        `crop=176:54:552:${Math.round(((30 + index * 88) * 2) / 3)}`,
      );
      expect(dominantColors(frame).white).toBeGreaterThan(50);
    }
    expect(Math.max(...pixels(output, 0.95, 'crop=8:8:620:370'))).toBeLessThan(8);
    expect(setup.steps.some(({ id }) => id === 'probe-input-8')).toBe(false);
  }, 60000);

  it.each([0, 0.125])(
    'renders an MP3 through its probed end from source offset %s',
    async (sourceStartSeconds) => {
      const source = join(root, `fractional-${sourceStartSeconds}.mp3`);
      ffmpeg(
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=731:sample_rate=44100:duration=0.74',
        '-c:a',
        'libmp3lame',
        '-write_xing',
        '0',
        source,
      );
      const exact = Number(
        execFileSync(
          'ffprobe',
          [
            '-v',
            'error',
            '-select_streams',
            'a:0',
            '-show_entries',
            'stream=duration',
            '-of',
            'csv=p=0',
            source,
          ],
          { encoding: 'utf8' },
        ).trim(),
      );
      const rounded = Math.round(exact * 1000) / 1000;
      expect(rounded).toBeGreaterThan(exact + 0.000002);
      const startSeconds = 0.2;
      const item: TimelineItem = {
        kind: 'audio',
        track: 0,
        inputIndex: 0,
        startSeconds,
        durationSeconds: (rounded - sourceStartSeconds) / 2,
        sourceStartSeconds,
        speed: 2,
      };
      const parameters = {
        resolution: '720p' as const,
        durationSeconds: startSeconds + item.durationSeconds,
        tracks: tracks('audio').slice(0, 1),
      };
      for (const invalid of [
        item,
        { ...item, sourceStartSeconds: rounded, useSourceEnd: true as const },
      ]) {
        const rejected = renderFixture(
          root,
          journal,
          'composition.render',
          { ...parameters, items: [invalid] },
          [source],
        );
        await expect(renderComposition(rejected.command, rejected.context())).rejects.toMatchObject(
          {
            code: 'INPUT_INVALID',
          },
        );
      }

      const full = renderFixture(
        root,
        journal,
        'composition.render',
        {
          ...parameters,
          items: [{ ...item, useSourceEnd: true }],
        },
        [source],
      );
      const result = await renderComposition(full.command, full.context());
      const args = full.steps.find(({ id }) => id === 'composition-mux')!.args;
      const audio = args.indexOf('@file:input-0');
      expect(args.slice(audio - 5, audio)).toEqual([
        '-ss',
        sourceStartSeconds.toFixed(6),
        '-t',
        (exact - sourceStartSeconds).toFixed(6),
        '-i',
      ]);
      expect(args).toContainEqual(expect.stringContaining('adelay=8820S:all=1'));
      const output = full.files.path(result.files[0]!.name);
      expect(tone(audioSamples(output, 0.04, 0.07), 731)).toBeLessThan(10);
      expect(tone(audioSamples(output, 0.32, 0.09), 731)).toBeGreaterThan(100);
    },
    30000,
  );

  it.each([
    ['9:16', '720p', red, 720, 1280],
    ['1:1', '1080p', red, 1080, 1080],
    ['16:9', '4k', portrait, 3840, 2160],
    ['4:3', '720p', red, 960, 720],
    ['3:4', '720p', red, 720, 960],
    ['3:2', '1080p', red, 1620, 1080],
    ['2:3', '1080p', red, 1080, 1620],
    ['21:9', '720p', red, 1680, 720],
    ['5:4', '720p', red, 900, 720],
    ['13:17', '720p', red, 720, 942],
    ['auto', '720p', portrait, 720, 1280],
    ['auto', '1080p', fiveByFour, 1350, 1080],
    [undefined, '720p', portrait, 720, 1280],
  ] as const)(
    'renders %s at %s using the expected output dimensions',
    async (ratio, resolution, source, width, height) => {
      const fixture = renderFixture(
        root,
        journal,
        'composition.render',
        {
          resolution,
          ...(ratio === undefined ? {} : { aspectRatio: ratio }),
          durationSeconds: 0.07,
          tracks: [{ kind: 'video', index: 0 }],
          items: [visual(0, 0, 0, 0.07)],
        },
        [source],
      );
      const context = fixture.context();
      const output = await renderComposition(fixture.command, context);
      expect(output.files).toEqual([
        { name: 'composition.mp4', role: 'primary', contentType: 'video/mp4' },
        { name: 'poster.jpg', role: 'poster', contentType: 'image/jpeg' },
      ]);
      expect(fixture.steps.slice(-3).map((step) => step.id)).toEqual([
        'probe-render-output',
        'derivatives-poster',
        'verify-poster',
      ]);
      expect(fixture.steps.at(-2)?.args).toContain('@file:composition.mp4');
      const poster = await probeFile('poster.jpg', 'measure-poster', context);
      expect(poster.videoCodec).toBe('mjpeg');
      expect(Math.max(poster.width!, poster.height!)).toBe(720);
      const slice = fixture.steps.find((step) => step.id === 'composition-slice-0')!.args.join(' ');
      const path = fixture.files.path(output.files[0]!.name);
      expect(slice).not.toMatch(/lavfi|format=rgba|overlay/);
      expect(slice).toContain('-c:v libx264 -preset fast -pix_fmt yuv420p -bf 0');
      expect(videoPacketTimes(path)).toHaveLength(3);
      if (ratio === 'auto' || ratio === undefined) {
        expect(slice).toContain(
          `scale=${width}:${height},setsar=1,tpad=stop_mode=clone:stop=-1,fps=30:start_time=0:round=up`,
        );
        expect(slice).not.toMatch(/,pad=|,crop=|color=/);
      } else {
        expect(slice).toContain(`,pad=${width}:${height}:`);
        if (ratio === '16:9') {
          expect(slice).toContain('scale=1216:2160,setsar=1,pad=3840:2160:1312:0:color=black');
          const row = pixels(path, 0.03, 'crop=3840:2:0:1080');
          for (const x of [1304, 2536])
            expect(Math.max(...pixel(row, width, x, 0))).toBeLessThan(10);
          for (const x of [1320, 2520]) expect(pixel(row, width, x, 0)[0]).toBeGreaterThan(220);
        }
      }
      const measured = await probeFile(output.files[0]!.name, 'measure-canvas', context);
      expect(measured).toMatchObject({ width, height });
      expect(measured.durationSeconds).toBeCloseTo(3 / 30, 2);
    },
    30000,
  );

  it('rejects an oversized auto canvas after probing and before encoding', async () => {
    const source = join(root, 'panorama.png');
    ffmpeg('-f', 'lavfi', '-i', 'color=c=blue:s=320x10', '-frames:v', '1', source);
    const fixture = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        aspectRatio: 'auto',
        durationSeconds: 0.1,
        tracks: [{ kind: 'video', index: 0 }],
        items: [{ ...visual(0, 0, 0, 0.1), kind: 'image' }],
      },
      [source],
    );
    await expect(renderComposition(fixture.command, fixture.context())).rejects.toMatchObject({
      code: 'INPUT_INVALID',
    });
    expect(fixture.steps.map((step) => step.id)).toEqual(['probe-input-0']);
  });

  it('crops the centre of a portrait cover in YUV, removing both outer red bands', async () => {
    const source = join(root, 'cover-bands.mp4');
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=90x160:r=25:d=0.2',
      '-vf',
      'drawbox=y=52:w=iw:h=28:c=blue:t=fill,drawbox=y=80:w=iw:h=28:c=lime:t=fill',
      '-c:v',
      'libx264',
      source,
    );
    const fixture = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        aspectRatio: '16:9',
        durationSeconds: 0.2,
        tracks: [{ kind: 'video', index: 0 }],
        items: [
          {
            ...visual(0, 0, 0, 0.2),
            transform: { fit: 'cover', x: 0, y: 0, scale: 1, rotation: 0 },
          },
        ],
      },
      [source],
    );
    const context = fixture.context();
    const output = await renderComposition(fixture.command, context);
    const slice = fixture.steps.find((step) => step.id === 'composition-slice-0')!.args.join(' ');
    expect(slice).toContain('scale=1280:2276,setsar=1,crop=1280:720:0:778');
    expect(slice).not.toMatch(/lavfi|format=rgba|overlay|,pad=/);
    const path = fixture.files.path(output.files[0]!.name);
    const column = pixels(path, 0.1, 'crop=2:720:640:0');
    for (const y of [8, 320]) expect(pixel(column, 2, 0, y)[2]).toBeGreaterThan(220);
    for (const y of [400, 712]) expect(pixel(column, 2, 0, y)[1]).toBeGreaterThan(220);
    expect(videoPacketTimes(path)).toHaveLength(6);
    const measured = await probeFile(output.files[0]!.name, 'measure-cover', context);
    expect(measured).toMatchObject({ width: 1280, height: 720 });
    expect(measured.durationSeconds).toBeCloseTo(0.2, 2);
  });

  it.each([
    { x: 160, rotation: 0 },
    { x: 0, rotation: 90 },
  ])('retains the overlay for a shifted or rotated single video %j', async ({ x, rotation }) => {
    const fixture = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        durationSeconds: 0.1,
        tracks: [{ kind: 'video', index: 0 }],
        items: [
          { ...visual(0, 0, 0, 0.1), transform: { fit: 'contain', x, y: 0, scale: 1, rotation } },
        ],
      },
      [red],
    );
    const output = await renderComposition(fixture.command, fixture.context());
    const slice = fixture.steps.find((step) => step.id === 'composition-slice-0')!.args.join(' ');
    expect(slice).toContain('lavfi -i color=c=black');
    expect(slice).toContain('format=rgba');
    expect(slice).toContain('overlay=');
    const row = pixels(fixture.files.path(output.files[0]!.name), 0.03, 'crop=1280:2:0:360');
    expect(Math.max(...pixel(row, 1280, 80, 0))).toBeLessThan(10);
    expect(pixel(row, 1280, 640, 0)[0]).toBeGreaterThan(220);
  });

  it.each([
    [audioTail, 6.041667, 6.08],
    [secondTail, 5.041667, 5.088],
  ] as const)('measures real H.264 and AAC stream ends in %s', async (file, end, total) => {
    const timed = renderFixture(root, journal, 'media.probe', { sourceRanges: true }, [file]);
    const { data } = await executeBasic(timed.command, timed.context());
    expect(timed.steps.map((step) => step.id)).toEqual(['probe-input-0']);
    expect(data.probe).toMatchObject({
      videoCodec: 'h264',
      audioCodec: 'aac',
      fps: 24,
      sampleRate: 32000,
      durationSeconds: total,
      sourceRanges: { video: { start: 0, end }, audio: { start: 0, end: total } },
    });
  });

  it.each([
    { source: audioTail, start: 0, speed: 1, duration: 6.08, muted: false },
    { source: secondTail, start: 4, speed: 1, duration: 1.088, muted: true },
    { source: audioTail, start: 5, speed: 2, duration: 0.54, muted: false },
    { source: audioTail, start: 5.5, speed: 0.5, duration: 1.16, muted: false },
  ])(
    'renders through the audio tail from $start at $speed x, muted=$muted',
    async ({ source, start, speed, duration, muted }) => {
      const setup = renderFixture(
        root,
        journal,
        'composition.render',
        {
          resolution: '720p',
          durationSeconds: duration,
          tracks: [{ kind: 'video', index: 0 }],
          items: [{ ...visual(0, 0, 0, duration), sourceStartSeconds: start, speed, muted }],
        },
        [source],
      );
      const rendered = await renderComposition(setup.command, setup.context());
      const output = setup.files.path(rendered.files[0]!.name);
      const frames = Math.ceil(duration * 30);
      expect(videoPacketTimes(output)).toHaveLength(frames);
      const last = pixels(output, (frames - 1.5) / 30, 'crop=2:2:640:360');
      expect(dominantColors(last).blue).toBe(4);
      const level = tone(audioSamples(output, 0.1, 0.2), 440);
      if (muted) expect(level).toBe(0);
      else expect(level).toBeGreaterThan(100);
      expect(setup.steps.filter(({ id }) => id === 'probe-input-0')).toHaveLength(1);
      expect(setup.steps.filter(({ id }) => /-timing|-packet-end/.test(id))).toEqual([]);
    },
    30000,
  );

  it('holds the last picture when an overlay ends inside the audio tail and reuses the detached audio probe', async () => {
    const setup = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        durationSeconds: 6.08,
        tracks: [
          { kind: 'video', index: 0 },
          { kind: 'video', index: 1 },
          { kind: 'audio', index: 0 },
        ],
        items: [
          { ...visual(0, 0, 0, 6.08), muted: true },
          { ...visual(1, 1, 0, 6.06), kind: 'image' },
          { kind: 'audio', inputIndex: 0, track: 0, startSeconds: 0, durationSeconds: 6.08 },
        ],
      },
      [audioTail, image],
    );
    const rendered = await renderComposition(setup.command, setup.context());
    const output = setup.files.path(rendered.files[0]!.name);
    expect(setup.steps.filter(({ id }) => id === 'probe-input-0')).toHaveLength(1);
    expect(setup.steps.filter(({ id }) => /-timing|-packet-end/.test(id))).toEqual([]);
    expect(setup.steps.find(({ id }) => id === 'composition-slice-1')?.durationSeconds).toBe(
      1 / 30,
    );
    expect(videoPacketTimes(output)).toHaveLength(183);
    expect(pixel(pixels(output, 6.03, 'crop=2:2:640:360'), 2, 0, 0)[1]).toBeGreaterThan(200);
    expect(dominantColors(pixels(output, 6.06, 'crop=2:2:640:360')).blue).toBe(4);
    expect(tone(audioSamples(output, 5.86, 0.2), 440)).toBeGreaterThan(100);
  }, 30000);

  it('does not probe audio on a strict video hit and rejects unsupported tails before encoding', async () => {
    const compose = (file: string, start: number, duration: number) =>
      renderFixture(
        root,
        journal,
        'composition.render',
        {
          resolution: '720p',
          durationSeconds: duration,
          tracks: [{ kind: 'video', index: 0 }],
          items: [{ ...visual(0, 0, 0, duration), sourceStartSeconds: start }],
        },
        [file],
      );
    const strict = compose(audioTail, 0, 0.2);
    await renderComposition(strict.command, strict.context());
    expect(strict.steps.some(({ id }) => id.startsWith('probe-audio-'))).toBe(false);
    for (const setup of [
      compose(blue, 0, 0.42),
      compose(longTail, 0, 6.24),
      compose(audioTail, 6.06, 0.02),
    ]) {
      await expect(renderComposition(setup.command, setup.context())).rejects.toMatchObject({
        code: 'INPUT_INVALID',
      });
      expect(setup.steps.every(({ tool }) => tool === 'ffprobe')).toBe(true);
    }
    const mix = renderFixture(
      root,
      journal,
      'video.mix',
      {
        seed: 1,
        clips: [{ inputIndex: 0, startSeconds: 0, durationSeconds: 6.08 }],
      },
      [audioTail],
    );
    await expect(renderMix(mix.command, mix.context())).rejects.toMatchObject({
      code: 'INPUT_INVALID',
    });
  });

  it('falls back to the selected packet stream when a Matroska stream omits its duration', async () => {
    const source = join(root, 'no-stream-duration.mkv');
    ffmpeg('-i', red, '-an', '-c:v', 'copy', source);
    const task = renderFixture(root, journal, 'media.probe', { sourceRanges: true }, [source]);
    const { data } = await executeBasic(task.command, task.context());
    expect(task.steps.map((step) => step.id)).toEqual(['probe-input-0', 'probe-video-packet-end']);
    expect(data.probe?.sourceRanges?.video?.end).toBeCloseTo(2, 2);
  });

  it('reports and enforces the independently timed original video and audio windows', async () => {
    const sources = [shortOriginalAudio];
    const ordinary = renderFixture(root, journal, 'media.probe', {}, sources);
    const base = await executeBasic(ordinary.command, ordinary.context());
    expect(base.data.probe?.sourceRanges).toBeUndefined();
    expect(ordinary.steps.map(({ id }) => id)).toEqual(['probe-input-0']);

    const timed = renderFixture(root, journal, 'media.probe', { sourceRanges: true }, sources);
    const probe = (await executeBasic(timed.command, timed.context())).data.probe;
    expect(probe).toMatchObject({
      durationSeconds: 4,
      sourceRanges: { video: { start: 0, end: 4 }, audio: { start: 0.5, end: 2.5 } },
    });

    const picture = { ...visual(0, 0, 0, 4), muted: true };
    const audio = { kind: 'audio' as const, track: 0, inputIndex: 0, startSeconds: 0 };
    const compose = (sound: TimelineItem) =>
      renderFixture(
        root,
        journal,
        'composition.render',
        {
          fps: 10,
          resolution: '720p',
          durationSeconds: 4,
          tracks: [
            { kind: 'video', index: 0 },
            { kind: 'audio', index: 0 },
          ],
          items: [picture, sound],
        },
        sources,
      );

    const overrun = compose({ ...audio, durationSeconds: 4 });
    await expect(renderComposition(overrun.command, overrun.context())).rejects.toMatchObject({
      code: 'INPUT_INVALID',
    });
    expect(overrun.steps.every(({ tool }) => tool === 'ffprobe')).toBe(true);

    const fitted = compose({
      ...audio,
      sourceStartSeconds: 0.25,
      durationSeconds: 1.125,
      speed: 2,
    });
    const output = await renderComposition(fitted.command, fitted.context());
    expect(output.files[0]?.name).toBe('composition.mp4');
    const sound = audioSamples(fitted.files.path(output.files[0]!.name), 0.35, 0.2);
    expect(tone(sound, 440)).toBeGreaterThan(100);
  }, 30000);

  it('joins two- and five-frame slices on the presentation clock', async () => {
    // A two-frame black gap has no decode preroll. Longer x264 slices used
    // to begin decoding before it ended, failing the copy mux on decreasing DTS.
    const composition = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        fps: 10,
        durationSeconds: 0.7,
        tracks: [{ kind: 'video', index: 0 }],
        items: [visual(0, 0, 0.2, 0.5)],
      },
      [red],
    );
    const mixed = renderFixture(
      root,
      journal,
      'video.mix',
      {
        seed: 1,
        clips: [
          { inputIndex: 0, startSeconds: 0.1, durationSeconds: 2 / 30 },
          { inputIndex: 1, startSeconds: 0.1, durationSeconds: 5 / 30 },
        ],
      },
      [red, blue],
    );
    const composed = await renderComposition(composition.command, composition.context());
    const mixedResult = await renderMix(mixed.command, mixed.context());
    for (const [path, fps] of [
      [composition.files.path(composed.files[0]!.name), 10],
      [mixed.files.path(mixedResult.files[0]!.name), 30],
    ] as const) {
      const packets = videoPacketTimes(path);
      expect(packets).toHaveLength(7);
      for (const [index, { presentation, decode }] of packets.entries()) {
        expect(presentation).toBeCloseTo(index / fps, 5);
        expect(decode).toBeCloseTo(index / fps, 5);
      }
    }
  }, 45000);

  it('uses source offsets and both speed boundaries on one output clock', async () => {
    const setup = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        fps: 25,
        durationSeconds: 0.82,
        tracks: [{ kind: 'video', index: 0 }],
        items: [
          { ...visual(0, 0, 0, 0.2), speed: 4, sourceStartSeconds: 0.6 },
          { ...visual(0, 0, 0.2, 0.6), speed: 0.5, sourceStartSeconds: 0.9 },
        ],
      },
      [cut],
    );
    const result = await renderComposition(setup.command, setup.context());
    const path = setup.files.path(result.files[0]!.name);
    for (const [time, channel] of [
      [0.04, 0],
      [0.16, 2],
      [0.24, 0],
      [0.6, 2],
    ] as const)
      expect(pixels(path, time, 'crop=2:2:610:350')[channel]).toBeGreaterThan(210);
    expect(Math.max(...pixels(path, 0.81, 'crop=2:2:610:350'))).toBeLessThan(10);
  }, 45000);

  it('omits hidden tracks and sorts a same-track overlap by start time with stable ties', async () => {
    const fixture = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        durationSeconds: 0.35,
        tracks: [
          { kind: 'video', index: 0 },
          { kind: 'video', index: 5, hidden: true },
        ],
        items: [
          visual(1, 0, 0.1, 0.15),
          visual(0, 0, 0, 0.35),
          { ...visual(2, 0, 0.1, 0.15), kind: 'image' },
          visual(3, 5, 0, 0.35),
        ],
      },
      [red, blue, image, corrupt],
    );
    const result = await renderComposition(fixture.command, fixture.context());
    const output = fixture.files.path(result.files[0]!.name);
    expect(pixels(output, 0.02, 'crop=2:2:610:350')[1]).toBeLessThan(20);
    expect(pixels(output, 0.12, 'crop=2:2:610:350')[1]).toBeGreaterThan(220);
    expect(fixture.steps.some(({ id }) => id === 'probe-input-3')).toBe(false);
  }, 45000);

  it('orders same-track subtitles by start time and keeps submission order for equal times', async () => {
    const subtitles = [
      { startSeconds: 0.25, durationSeconds: 0.3, background: '#0000ff' },
      { startSeconds: 0, durationSeconds: 0.5, background: '#ff0000' },
      { startSeconds: 0.25, durationSeconds: 0.12, background: '#00ff00' },
    ].map(({ startSeconds, durationSeconds, background }): TimelineItem => ({
      kind: 'subtitle',
      track: 0,
      text: '中国',
      startSeconds,
      durationSeconds,
      style: { fontSize: 100, alignment: 'middle', background },
    }));
    const fixture = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        durationSeconds: 0.6,
        tracks: [{ kind: 'subtitle', index: 0 }],
        items: subtitles,
      },
      [red],
    );
    const result = await renderComposition(fixture.command, fixture.context());
    const path = fixture.files.path(result.files[0]!.name);
    for (const [time, expected] of [
      [0.12, 'red'],
      [0.3, 'green'],
      [0.44, 'blue'],
    ] as const) {
      const colors = dominantColors(pixels(path, time, 'crop=160:120:560:300'));
      expect(colors[expected]).toBeGreaterThan(1000);
    }
  }, 45000);

  it('keeps the picture spanning a VFR source window without moving forward to the next frame', async () => {
    const source = join(root, 'vfr.mp4');
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=160x90:r=10:d=1',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=160x90:r=10:d=0.3',
      '-filter_complex',
      "[0:v][1:v]concat=n=2:v=1:a=0,select='eq(n,0)+eq(n,1)+eq(n,2)+gte(n,10)'",
      '-fps_mode',
      'vfr',
      '-c:v',
      'libx264',
      '-bf',
      '0',
      source,
    );
    // The red frame at 0.2s persists until the blue frame at 1s.
    const window = { startSeconds: 0.7, durationSeconds: 0.15 };
    const mix = renderFixture(
      root,
      journal,
      'video.mix',
      { seed: 1, clips: [{ inputIndex: 0, ...window }] },
      [source],
    );
    const composition = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        durationSeconds: window.durationSeconds,
        tracks: [{ kind: 'video', index: 0 }],
        items: [
          { ...visual(0, 0, 0, window.durationSeconds), sourceStartSeconds: window.startSeconds },
        ],
      },
      [source],
    );
    const mixed = await renderMix(mix.command, mix.context());
    const composed = await renderComposition(composition.command, composition.context());
    for (const time of [0, 0.033, 0.066, 0.099, 0.132]) {
      expect(
        pixels(mix.files.path(mixed.files[0]!.name), time, 'crop=2:2:960:540')[0],
      ).toBeGreaterThan(220);
      expect(
        pixels(composition.files.path(composed.files[0]!.name), time, 'crop=2:2:640:360')[0],
      ).toBeGreaterThan(220);
    }
  }, 45000);

  it('rejects windows wholly before the first picture and renders only the in-window picture', async () => {
    const source = join(root, 'late-picture.mp4');
    ffmpeg(
      '-itsoffset',
      '0.6',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=160x90:r=25:d=0.4',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=617:sample_rate=44100:duration=1',
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      source,
    );
    const mixed = (startSeconds: number, durationSeconds: number) =>
      renderFixture(
        root,
        journal,
        'video.mix',
        { seed: 1, clips: [{ inputIndex: 0, startSeconds, durationSeconds }] },
        [source],
      );
    const composed = (startSeconds: number, durationSeconds: number) =>
      renderFixture(
        root,
        journal,
        'composition.render',
        {
          resolution: '720p',
          durationSeconds,
          tracks: [{ kind: 'video', index: 0 }],
          items: [{ ...visual(0, 0, 0, durationSeconds), sourceStartSeconds: startSeconds }],
        },
        [source],
      );
    const invalidMix = mixed(0.1, 0.16);
    const invalidComposition = composed(0.1, 0.16);
    await expect(renderMix(invalidMix.command, invalidMix.context())).rejects.toMatchObject({
      code: 'INPUT_INVALID',
    });
    await expect(
      renderComposition(invalidComposition.command, invalidComposition.context()),
    ).rejects.toMatchObject({ code: 'INPUT_INVALID' });
    expect(invalidMix.steps.some(({ id }) => id.startsWith('mix-slice'))).toBe(false);
    expect(invalidComposition.steps.some(({ id }) => id.startsWith('composition-slice'))).toBe(
      false,
    );
    const mix = mixed(0.4, 0.4);
    const composition = composed(0.4, 0.4);
    const mixResult = await renderMix(mix.command, mix.context());
    const compositionResult = await renderComposition(composition.command, composition.context());
    const slice = composition.steps
      .find((step) => step.id === 'composition-slice-0')!
      .args.join(' ');
    expect(slice).toContain(
      "fps=30:start_time=0:round=up,drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='lt(t,0.200000)'",
    );
    expect(slice).not.toMatch(/lavfi|format=rgba|overlay/);
    const video = compositionResult.files[0]!.name;
    const output = composition.files.path(video);
    expect(videoPacketTimes(output)).toHaveLength(12);
    expect(
      (await probeFile(video, 'measure-gap', composition.context())).durationSeconds,
    ).toBeCloseTo(0.4, 2);
    // The sixth frame is still black. The seventh is at the exact source boundary.
    expect(Math.max(...pixels(output, 0.16, 'crop=2:2:640:360'))).toBeLessThan(10);
    expect(pixels(output, 0.2, 'crop=2:2:640:360')[2]).toBeGreaterThan(220);
    for (const [path, crop] of [
      [mix.files.path(mixResult.files[0]!.name), 'crop=2:2:960:540'],
      [composition.files.path(compositionResult.files[0]!.name), 'crop=2:2:640:360'],
    ] as const) {
      expect(Math.max(...pixels(path, 0.08, crop))).toBeLessThan(10);
      expect(pixels(path, 0.28, crop)[2]).toBeGreaterThan(220);
    }
  }, 45000);

  it('preserves the video timeline before late original audio starts', async () => {
    const source = join(root, 'late-audio.mp4');
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=160x90:r=25:d=1.2',
      '-itsoffset',
      '0.6',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=725:sample_rate=48000:duration=0.38',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      source,
    );
    const fixture = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        durationSeconds: 1.2,
        tracks: [{ kind: 'video', index: 0 }],
        items: [visual(0, 0, 0, 1.2)],
      },
      [source],
    );
    const result = await renderComposition(fixture.command, fixture.context());
    const path = fixture.files.path(result.files[0]!.name);
    expect(tone(audioSamples(path, 0.12, 0.12), 725)).toBeLessThan(50);
    expect(tone(audioSamples(path, 0.68, 0.12), 725)).toBeGreaterThan(1000);
  }, 45000);

  it('uses the effective rotation and SAR once and preserves portrait display axes', async () => {
    const sar = join(root, 'sar.mp4');
    const rotated = join(root, 'rotated.mp4');
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=80x90:r=25:d=0.4',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=80x90:r=25:d=0.4',
      '-filter_complex',
      '[0:v][1:v]hstack,setsar=2/1',
      '-c:v',
      'libx264',
      sar,
    );
    ffmpeg('-display_rotation', '90', '-i', sar, '-c', 'copy', rotated);
    const setup = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '720p',
        durationSeconds: 0.2,
        tracks: [{ kind: 'video', index: 0 }],
        items: [visual(0, 0, 0, 0.2)],
      },
      [rotated],
    );
    const ctx = setup.context();
    const result = await renderComposition(setup.command, ctx);
    expect(await probeFile('input-0', 'source-display', ctx)).toMatchObject({
      width: 90,
      height: 320,
      sampleAspectRatio: '2:1',
      rotation: 90,
    });
    expect(await probeFile(result.files[0]!.name, 'output-display', ctx)).toMatchObject({
      width: 720,
      height: 2560,
      sampleAspectRatio: '1:1',
      rotation: 0,
    });
    const path = setup.files.path(result.files[0]!.name);
    expect(pixels(path, 0.1, 'crop=2:2:360:500')[2]).toBeGreaterThan(220);
    expect(pixels(path, 0.1, 'crop=2:2:360:2000')[0]).toBeGreaterThan(220);
  }, 45000);

  it('uses fixed seed order and the clip clock despite a longer BGM', async () => {
    const p = {
      seed: 17,
      clips: [
        { inputIndex: 0, startSeconds: 0.1, durationSeconds: 0.14 },
        { inputIndex: 1, startSeconds: 0.1, durationSeconds: 0.22 },
        { inputIndex: 0, startSeconds: 0.3, durationSeconds: 0.01 },
      ],
      bgmInputIndex: 2,
      bgmVolume: 0.8,
    };
    const a = renderFixture(root, journal, 'video.mix', p, [red, blue, voices[0]!]);
    const b = renderFixture(root, journal, 'video.mix', p, [red, blue, voices[0]!]);
    const first = await renderMix(a.command, a.context());
    const second = await renderMix(b.command, b.context());
    const getOrder = (setup: typeof a) =>
      setup.steps
        .filter(({ id }) => id.startsWith('mix-slice'))
        .map(({ args }) => args[args.indexOf('-i') + 1]);
    expect(getOrder(a)).toEqual(getOrder(b));
    expect(getOrder(a)).toEqual(['@file:input-1', '@file:input-0', '@file:input-0']);
    const output = a.files.path(first.files[0]!.name);
    const replay = b.files.path(second.files[0]!.name);
    expect(await a.files.digest(first.files[0]!.name, new AbortController().signal)).toEqual(
      await b.files.digest(second.files[0]!.name, new AbortController().signal),
    );
    const probe = await probeFile(first.files[0]!.name, 'mix-measured', a.context());
    expect(probe).toMatchObject({ width: 1920, height: 1080, hasAudio: true });
    expect(Math.abs(probe.durationSeconds - 0.37)).toBeLessThan(0.035);
    expect(pixels(output, 0.02, 'crop=2:2:900:500')[2]).toBeGreaterThan(220);
    expect(pixels(replay, 0.3, 'crop=2:2:900:500')[0]).toBeGreaterThan(220);
    const samples = audioSamples(output, 0.02, 0.15);
    expect(tone(samples, frequencies[0]!)).toBeGreaterThan(300);
    expect(tone(samples, 440)).toBeLessThan(80);
  }, 45000);

  it('uses the decoded voice track, freezes the last picture, and trims excessive source windows', async () => {
    const fixture = renderFixture(
      root,
      journal,
      'video.narration_render',
      {
        videoInputIndex: 0,
        narrationInputIndex: 1,
        bgmInputIndex: 2,
        bgmVolume: 0.2,
      },
      [blue, voice, voices[1]!],
    );
    const ctx = fixture.context();
    const result = await renderNarration(fixture.command, ctx);
    const meta = await probeFile(result.files[0]!.name, 'actual-narration', ctx);
    const path = fixture.files.path(result.files[0]!.name);
    expect(Math.abs(meta.durationSeconds - 0.73)).toBeLessThan(0.055);
    expect(meta).toMatchObject({ width: 1920, height: 1080, channels: 2, sampleRate: 44100 });
    expect(pixels(path, 0.62, 'crop=2:2:900:500')[2]).toBeGreaterThan(220);
    expect(tone(audioSamples(path, 0.2, 0.2), 721)).toBeGreaterThan(500);

    const invalid = renderFixture(
      root,
      journal,
      'video.mix',
      {
        clips: [{ inputIndex: 0, startSeconds: 0.3, durationSeconds: 0.2 }],
        seed: 1,
      },
      [blue],
    );
    await expect(renderMix(invalid.command, invalid.context())).rejects.toMatchObject({
      code: 'INPUT_INVALID',
    });
    expect(invalid.steps.some(({ id }) => id.startsWith('mix-slice'))).toBe(false);
  }, 45000);

  it('draws different Chinese glyphs with independent background and outline colors', async () => {
    const source = join(root, 'subtitle-base.mp4');
    ffmpeg('-i', red, '-vf', 'scale=640:360', '-c:v', 'libx264', '-c:a', 'copy', source);
    const fixture = renderFixture(
      root,
      journal,
      'subtitle.burn',
      {
        cues: [
          { startSeconds: 0.1, endSeconds: 1, text: '中国' },
          { startSeconds: 1, endSeconds: 1.8, text: '山水' },
        ],
        style: {
          font: 'serif',
          fontSize: 240,
          color: '#ffffff',
          background: '#00ff00',
          outlineColor: '#0000ff',
          outline: 12,
          alignment: 'middle',
        },
      },
      [source],
    );
    const result = await renderSubtitleCommand(fixture.command, fixture.context());
    const output = fixture.files.path(result.files[0]!.name);
    const frame1 = pixels(output, 0.3, 'crop=224:112:208:124');
    const frame2 = pixels(output, 1.3, 'crop=224:112:208:124');
    expect(frame1.equals(frame2)).toBe(false);
    const counts = dominantColors(frame1);
    expect(counts.white).toBeGreaterThan(20);
    expect(counts.green).toBeGreaterThan(120);
    expect(counts.blue).toBeGreaterThan(5);
    expect(dominantColors(pixels(output, 1.9, 'crop=224:112:208:124')).white).toBe(0);
  }, 45000);

  it.each([
    { aspectRatio: '16:9', width: 1280, height: 720, positionX: 25, textAlign: 'left', anchor: 4 },
    { aspectRatio: '9:16', width: 720, height: 1280, positionX: 75, textAlign: 'right', anchor: 6 },
  ] as const)(
    'burns positioned, aligned captions onto a $aspectRatio composition',
    async ({ aspectRatio, width, height, positionX, textAlign, anchor }) => {
      const fixture = renderFixture(
        root,
        journal,
        'composition.render',
        {
          resolution: '720p',
          aspectRatio,
          durationSeconds: 1,
          tracks: [
            { kind: 'video', index: 0 },
            { kind: 'subtitle', index: 0 },
          ],
          items: [
            visual(0, 0, 0, 1),
            {
              kind: 'subtitle',
              track: 0,
              startSeconds: 0,
              durationSeconds: 0.5,
              text: '明暗分明\n夜',
              style: {
                fontSize: 96,
                background: '#00ff00',
                positionX,
                positionY: 25,
                textAlign,
                alignment: 'bottom',
                margin: 0,
              },
            },
            {
              kind: 'subtitle',
              track: 0,
              startSeconds: 0.5,
              durationSeconds: 0.5,
              text: '边界',
              style: { fontSize: 120, background: '#00ff00', positionX: 0, positionY: 0 },
            },
          ],
        },
        [red],
      );
      const result = await renderComposition(fixture.command, fixture.context());
      const output = fixture.files.path(result.files[0]!.name);
      expect(
        await probeFile(result.files[0]!.name, 'positioned-caption', fixture.context()),
      ).toMatchObject({ width, height });
      const expectedRegion = (width * positionX) / 100 - width / 8;
      const farEdge = positionX === 25 ? (3 * width) / 4 : 0;
      const crop = (x: number) => `crop=${width / 4}:${height / 2}:${x}:0`;
      expect(dominantColors(pixels(output, 0.2, crop(expectedRegion))).white).toBeGreaterThan(60);
      expect(dominantColors(pixels(output, 0.2, crop(farEdge))).white).toBe(0);
      expect(dominantColors(pixels(output, 0.75, 'crop=40:40:0:0')).green).toBeGreaterThan(60);
      expect(
        dominantColors(pixels(output, 0.75, `crop=40:40:${width / 2}:${height / 2}`)).green,
      ).toBe(0);
      expect(readFileSync(fixture.files.path('subtitles.ass'), 'utf8')).toContain(
        `\\an${anchor}\\pos(`,
      );
    },
    45000,
  );

  it('renders a 4K still, reuses verified steps after restart, and rejects changed or oversize files', async () => {
    const setup = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '4k',
        durationSeconds: 0.08,
        tracks: [{ kind: 'video', index: 0 }],
        items: [{ ...visual(0, 0, 0, 0.08), kind: 'image' }],
      },
      [image],
    );
    const result = await renderComposition(setup.command, setup.context());
    const output = result.files[0]!.name;
    const slice = setup.steps.find((step) => step.id === 'composition-slice-0')!.args.join(' ');
    expect(slice).toContain('format=rgba');
    expect(slice).toContain('overlay=');
    expect(await probeFile(output, 'verify-4k', setup.context())).toMatchObject({
      width: 3840,
      height: 2160,
      hasAudio: true,
    });
    const before = statSync(setup.files.path(output)).mtimeMs;
    expect(await renderComposition(setup.command, setup.context())).toEqual(result);
    expect(statSync(setup.files.path(output)).mtimeMs).toBe(before);
    writeFileSync(setup.files.path('composition-slice-0.mp4'), 'changed after checkpoint');
    await expect(renderComposition(setup.command, setup.context())).rejects.toThrow(
      'OUTPUT_MISMATCH',
    );

    const rejected = renderFixture(root, journal, 'composition.render', setup.command.parameters, [
      image,
    ]);
    const large = rejected.files.path('oversize-render.mp4');
    try {
      writeFileSync(large, '');
      truncateSync(large, MEDIA_FILE_LIMIT + 1);
      await expect(renderComposition(rejected.command, rejected.context())).rejects.toThrow(
        'OUTPUT_INVALID',
      );
    } finally {
      rmSync(large, { force: true });
    }
  }, 45000);

  it('kills and reaps a real in-progress 4K composition child on cancel', async () => {
    const cancellation = new AbortController();
    const fixture = renderFixture(
      root,
      journal,
      'composition.render',
      {
        resolution: '4k',
        durationSeconds: 8,
        tracks: [{ kind: 'video', index: 0 }],
        items: [{ ...visual(0, 0, 0, 8), kind: 'image' }],
      },
      [image],
      cancellation.signal,
    );
    const context = fixture.context();
    const run = context.run;
    context.run = async (step) => {
      if (step.id !== 'composition-slice-0') return run(step);
      const running = run(step);
      const cancel = async () => {
        for (let i = 0; i < 200; i++) {
          const active = journal.media.get(fixture.command.attemptId)?.steps[step.id];
          if (active?.state === 'running' && active.pid) {
            cancellation.abort(new Error('CANCELLED'));
            return;
          }
          await delay(5);
        }
        throw new Error('render child did not start');
      };
      const [closed] = await Promise.allSettled([running, cancel()]);
      if (closed.status === 'fulfilled') return closed.value;
      throw closed.reason;
    };
    await expect(renderComposition(fixture.command, context)).rejects.toThrow('CANCELLED');
    const attempt = journal.media.get(fixture.command.attemptId)!;
    const slice = attempt.steps['composition-slice-0']!;
    expect(attempt.steps['probe-input-0']!.state).toBe('complete');
    expect(slice).toMatchObject({ state: 'exited', signal: 'SIGKILL' });
    expect(slice.pid).toBeGreaterThan(0);
    expect(() => process.kill(slice.pid!, 0)).toThrow(/ESRCH/);
  }, 45000);
});
