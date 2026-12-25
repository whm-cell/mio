import { AUDIO_INSPECTION_LIMITS } from '@mio/compute-contracts';
import type {
  MediaCommand,
  MediaParameters,
  MediaProbe,
  SubtitleCue,
} from '@mio/compute-contracts';
import {
  decodePrivateMp3,
  encodePrivateMp3,
  MediaError,
  PCM_BYTES_PER_MS,
  type PrivateAudioSegment,
} from '../adapters/media.ts';
import type {
  LocalMediaFile,
  MediaExecutionContext,
  MediaExecutionResult,
} from '../media-execution.ts';
import { mediaError, primaryStreamRange, primaryVideoEnd, probeFile, probeInput } from './probe.ts';
import { audioTempo } from './render-video.ts';

export async function editAudio(
  parameters: MediaParameters['audio.trim' | 'audio.speed'],
  probe: MediaProbe,
  context: MediaExecutionContext,
): Promise<MediaExecutionResult> {
  if (!probe.hasAudio || probe.hasVideo) throw mediaError('INPUT_INVALID');
  if (probe.durationSeconds > 600) throw mediaError('INPUT_TOO_LONG');
  const file: LocalMediaFile = { name: 'audio.mp3', role: 'audio', contentType: 'audio/mpeg' };
  const args = ['-v', 'error', '-xerror', '-i', '@file:input-0', '-map', '0:a:0', '-vn'];
  let duration: number;
  if ('speed' in parameters) {
    duration = probe.durationSeconds / parameters.speed;
    args.push('-af', audioTempo(parameters.speed));
  } else {
    if (parameters.endSeconds > probe.durationSeconds) throw mediaError('INPUT_INVALID');
    duration = parameters.endSeconds - parameters.startSeconds;
    args.push('-ss', String(parameters.startSeconds));
  }
  args.push(
    '-t',
    String(duration),
    '-map_metadata',
    '-1',
    '-c:a',
    'libmp3lame',
    '-b:a',
    '192k',
    '@file:audio.mp3',
  );
  await context.run({
    id: 'edit-audio',
    tool: 'ffmpeg',
    durationSeconds: duration,
    args,
    outputs: [file],
  });
  const actual = await probeFile(file.name, 'verify-audio', context);
  if (
    actual.audioCodec !== 'mp3' ||
    actual.hasVideo ||
    Math.abs(actual.durationSeconds - duration) > 0.35
  )
    throw mediaError('OUTPUT_INVALID');
  return { files: [file], data: {} };
}

export async function extractAudio(
  parameters: MediaParameters['audio.extract'],
  probe: MediaProbe,
  context: MediaExecutionContext,
): Promise<MediaExecutionResult> {
  if (!probe.hasAudio) throw mediaError('INPUT_INVALID');
  const format = parameters.profile === 'asr' ? 'wav' : (parameters.format ?? 'wav');
  const file: LocalMediaFile = {
    name: `audio.${format}`,
    role: 'audio',
    contentType: { wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4' }[format],
  };
  const args = ['-v', 'error', '-i', '@file:input-0', '-map', '0:a:0', '-vn'];
  if (parameters.profile === 'asr') args.push('-ac', '1', '-ar', '16000');
  args.push(
    '-c:a',
    { wav: 'pcm_s16le', mp3: 'libmp3lame', m4a: 'aac' }[format],
    `@file:${file.name}`,
  );
  await context.run({
    id: 'extract-audio',
    tool: 'ffmpeg',
    ...(probe.durationSeconds > 0 ? { durationSeconds: probe.durationSeconds } : {}),
    args,
    outputs: [file],
  });
  return { files: [file], data: {} };
}

export async function waveform(
  parameters: MediaParameters['audio.waveform'],
  probe: MediaProbe,
  context: MediaExecutionContext,
): Promise<MediaExecutionResult> {
  if (!probe.hasAudio || probe.durationSeconds <= 0) throw mediaError('INPUT_INVALID');
  const points = parameters.points ?? 1024;
  if (!Number.isInteger(points) || points < 1 || points > 4096) throw mediaError('INPUT_INVALID');
  const rate = probe.sampleRate;
  if (!rate || !Number.isSafeInteger(rate) || rate < 1 || rate > 384_000)
    throw mediaError('INPUT_INVALID');
  const samples = Math.ceil(probe.durationSeconds * rate);
  const frameSamples = Math.min(1024, Math.max(1, Math.floor(samples / points)));
  // FFmpeg reduces original-rate audio into <=1024-sample RMS measurements.
  // The process adapter merges frames into the requested buckets as metadata arrives.
  const result = await context.run({
    id: 'waveform-pcm',
    tool: 'ffmpeg',
    durationSeconds: probe.durationSeconds,
    waveform: { points, samples, frameSamples },
    args: [
      '-v',
      'error',
      '-i',
      '@file:input-0',
      '-map',
      '0:a:0',
      '-vn',
      '-af',
      `atrim=end_sample=${samples},asetnsamples=n=${frameSamples}:p=0,ametadata=mode=delete,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level+Number_of_samples,ametadata=mode=print:file=-:direct=1`,
      '-f',
      'null',
      '-',
    ],
  });
  if (!result.waveform) throw mediaError('OUTPUT_INVALID');
  return { files: [], data: { waveform: result.waveform, probe } };
}

export async function remuxAudio(
  parameters: MediaParameters['audio.remux'],
  video: MediaProbe,
  context: MediaExecutionContext,
): Promise<MediaExecutionResult> {
  const audio = await probeInput(1, context);
  if (!video.hasVideo || !audio.hasAudio || video.durationSeconds <= 0)
    throw mediaError('INPUT_INVALID');
  const videoEnd = await primaryVideoEnd(video, context);
  if (!videoEnd) throw mediaError('INPUT_INVALID');
  // Subtitle slices start at the first picture. Keep the original soundtrack
  // on that same timeline when the container has an audio lead-in.
  const seekAudio: string[] = [];
  if (parameters.subtitleRemoval) {
    const picture = await primaryStreamRange(audio, context, 1, 'V');
    if (!picture) throw mediaError('INPUT_INVALID');
    if (picture.start > 0) seekAudio.push('-ss', String(picture.start));
  }
  const duration = parameters.sourceDurationSeconds ?? videoEnd;
  if (duration > videoEnd + 0.000001) throw mediaError('INPUT_INVALID');
  const file: LocalMediaFile = { name: 'remux.mp4', role: 'primary', contentType: 'video/mp4' };
  // A shorter window must cut the decoded frames: stream copy can retain reordered frames past -t.
  const videoCodec =
    videoEnd - duration > 0.000001
      ? ['libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p']
      : ['copy'];
  await context.run({
    id: 'remux-audio',
    tool: 'ffmpeg',
    durationSeconds: duration,
    outputs: [file],
    args: [
      '-v',
      'error',
      '-i',
      '@file:input-0',
      ...seekAudio,
      '-i',
      '@file:input-1',
      '-map',
      '0:V:0',
      '-map',
      '1:a:0',
      '-c:v',
      ...videoCodec,
      '-c:a',
      'aac',
      '-t',
      String(duration),
      '-movflags',
      '+faststart',
      `@file:${file.name}`,
    ],
  });
  return { files: [file], data: {} };
}

function concatFilter(count: number, preparation: string) {
  const labels = Array.from({ length: count }, (_, i) => `[a${i}]`);
  return (
    labels.map((label, i) => `[${i}:a:0]${preparation}${label}`).join(';') +
    `;${labels.join('')}concat=n=${count}:v=0:a=1[out]`
  );
}

/** Keep fractional milliseconds until the final gapless MP3 has been decoded for verification. */
export async function composePrivateAudio(
  sources: (signal: AbortSignal) => AsyncIterable<PrivateAudioSegment>,
  output: string,
  signal: AbortSignal,
) {
  const { minDurationMs, maxDurationMs } = AUDIO_INSPECTION_LIMITS.output;
  let totalBytes = 0;
  async function* pcm(active: AbortSignal) {
    for await (const source of sources(active)) {
      const start = totalBytes;
      for await (const chunk of decodePrivateMp3(source, active)) {
        totalBytes += chunk.length;
        if (totalBytes > maxDurationMs * PCM_BYTES_PER_MS) throw new MediaError('INPUT_TOO_LONG');
        yield chunk;
      }
      if (totalBytes - start < minDurationMs * PCM_BYTES_PER_MS)
        throw new MediaError('INPUT_TOO_LONG');
    }
  }
  const encoded = await encodePrivateMp3(pcm, output, signal);
  const expectedMs = totalBytes / PCM_BYTES_PER_MS;
  if (encoded.durationMs < expectedMs - 1 || encoded.durationMs > expectedMs + 2)
    throw new MediaError('OUTPUT_INVALID');
  return encoded;
}

export async function concatAudio(
  command: Extract<MediaCommand, { operation: 'audio.concat' }>,
  context: MediaExecutionContext,
): Promise<MediaExecutionResult> {
  const normalized: LocalMediaFile[] = [],
    durations: number[] = [];
  let total = 0;
  const probes: MediaProbe[] = [];
  for (let i = 0; i < command.inputs.length; i++) {
    const probe = await probeInput(i, context);
    if (!probe.hasAudio || probe.durationSeconds <= 0) throw mediaError('INPUT_INVALID');
    probes.push(probe);
  }
  if (probes.reduce((sum, p) => sum + p.durationSeconds, 0) > 3600)
    throw mediaError('INPUT_TOO_LONG');
  for (let i = 0; i < probes.length; i++) {
    const file: LocalMediaFile = {
      name: `concat-${i}.wav`,
      role: 'data',
      contentType: 'audio/wav',
    };
    await context.run({
      id: `normalize-audio-${i}`,
      tool: 'ffmpeg',
      durationSeconds: probes[i]!.durationSeconds,
      outputs: [file],
      args: [
        '-v',
        'error',
        '-i',
        `@file:input-${i}`,
        '-map',
        '0:a:0',
        '-vn',
        '-ac',
        '2',
        '-ar',
        '48000',
        '-c:a',
        'pcm_s16le',
        `@file:${file.name}`,
      ],
    });
    const actual = await probeFile(file.name, `probe-concat-${i}`, context);
    durations.push(actual.durationSeconds);
    total += actual.durationSeconds;
    if (total > 3600) throw mediaError('INPUT_TOO_LONG');
    normalized.push(file);
  }
  const subtitles: SubtitleCue[] = [];
  let offset = 0;
  for (let i = 0; i < durations.length; i++) {
    for (const cue of command.parameters.subtitles?.find((s) => s.inputIndex === i)?.cues ?? []) {
      if (
        cue.startSeconds < 0 ||
        cue.endSeconds > durations[i]! + 0.000001 ||
        cue.endSeconds <= cue.startSeconds
      )
        throw mediaError('INPUT_INVALID');
      subtitles.push({
        ...cue,
        startSeconds: cue.startSeconds + offset,
        endSeconds: cue.endSeconds + offset,
      });
    }
    offset += durations[i]!;
  }
  if (subtitles.length > 4096) throw mediaError('INPUT_INVALID');
  const file: LocalMediaFile = { name: 'concat.wav', role: 'audio', contentType: 'audio/wav' };
  const args = [
    '-v',
    'error',
    ...normalized.flatMap((f) => ['-i', `@file:${f.name}`]),
    '-filter_complex',
    concatFilter(normalized.length, 'asetpts=PTS-STARTPTS'),
    '-map',
    '[out]',
    '-c:a',
    'pcm_s16le',
    `@file:${file.name}`,
  ];
  await context.run({
    id: 'concat-audio',
    tool: 'ffmpeg',
    durationSeconds: total,
    outputs: [file],
    args,
  });
  return { files: [file], data: { subtitles } };
}
