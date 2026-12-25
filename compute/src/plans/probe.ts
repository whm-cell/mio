import { MEDIA_STREAM_RANGE_DRIFT_SECONDS } from '@mio/compute-contracts';
import type { MediaFailureCode, MediaProbe, MediaStreamRange } from '@mio/compute-contracts';
import type { MediaExecutionContext } from '../media-execution.ts';
import { isVideoTrack, probeRatio, videoDisplayGeometry } from '../video-display.ts';
import type { VideoDisplayStream } from '../video-display.ts';

export function mediaError(code: MediaFailureCode): Error {
  return Object.assign(new Error(code), { code });
}

interface ProbeStream extends VideoDisplayStream {
  codec_name?: string;
  duration?: string;
  start_time?: string;
  avg_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
}

// Timing belongs to this probe only. Keep it off the public manifest object.
const timings = new WeakMap<
  MediaProbe,
  { formatStart: number; V: ProbeStream | undefined; a: ProbeStream | undefined }
>();

/** Shared by output verification; only the adapter can resolve the local name. */
export async function probeFile(
  name: string,
  id: string,
  context: MediaExecutionContext,
  subtitleRemoval = false,
): Promise<MediaProbe> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) throw mediaError('INPUT_INVALID');
  let stdout: string;
  try {
    ({ stdout } = await context.run({
      id,
      tool: 'ffprobe',
      capture: 'json',
      args: [
        '-v',
        'error',
        '-show_entries',
        'format=duration,format_name,start_time:stream=codec_type,codec_name,start_time,duration,width,height,sample_aspect_ratio,avg_frame_rate,sample_rate,channels:stream_tags=rotate:stream_side_data=rotation:stream_disposition=attached_pic',
        '-of',
        'json',
        `@file:${name}`,
      ],
    }));
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === 'EXECUTION_FAILED' ||
        ('code' in error && error.code === 'EXECUTION_FAILED'))
    )
      throw mediaError('INPUT_INVALID');
    throw error;
  }
  let parsed: {
    streams?: ProbeStream[];
    format?: { duration?: string; format_name?: string; start_time?: string };
  };
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    throw mediaError('INPUT_INVALID');
  }
  if (!parsed || !Array.isArray(parsed.streams)) throw mediaError('INPUT_INVALID');
  const video = parsed.streams.find(isVideoTrack);
  const audio = parsed.streams.find((s) => s.codec_type === 'audio');
  if (!video && !audio) throw mediaError('INPUT_INVALID');
  const durations = [parsed.format?.duration, video?.duration, audio?.duration]
    .filter((v) => v !== undefined && v !== 'N/A')
    .map(Number);
  if (durations.some((v) => !Number.isFinite(v) || v < 0)) throw mediaError('INPUT_INVALID');
  const durationSeconds = Math.max(0, ...durations);
  if (durationSeconds > 3600 && !(subtitleRemoval && video)) throw mediaError('INPUT_TOO_LONG');
  if (!durationSeconds && !video) throw mediaError('INPUT_INVALID');
  const display = video ? videoDisplayGeometry(video) : null;
  if (video && !display) throw mediaError('INPUT_INVALID');
  const probe: MediaProbe = {
    durationSeconds,
    format: parsed.format?.format_name ?? 'unknown',
    hasVideo: !!video,
    hasAudio: !!audio,
    width: display?.width ?? null,
    height: display?.height ?? null,
    rotation: display?.rotation ?? 0,
    sampleAspectRatio: display?.sampleAspectRatio ?? '1:1',
    videoCodec: video?.codec_name ?? null,
    audioCodec: audio?.codec_name ?? null,
    sampleRate: audio && Number(audio.sample_rate) > 0 ? Number(audio.sample_rate) : null,
    channels: audio?.channels ?? null,
    fps: probeRatio(video?.avg_frame_rate, '/'),
  };
  const start = Number(parsed.format?.start_time);
  timings.set(probe, { formatStart: Number.isFinite(start) ? start : 0, V: video, a: audio });
  return probe;
}

export async function probeInput(
  index: number,
  context: MediaExecutionContext & { subtitleRemoval?: true },
  subtitleRemoval = context.subtitleRemoval === true,
): Promise<MediaProbe> {
  if (!Number.isInteger(index) || index < 0 || index > 63) throw mediaError('INPUT_INVALID');
  return probeFile(`input-${index}`, `probe-input-${index}`, context, subtitleRemoval);
}

export type { MediaStreamRange } from '@mio/compute-contracts';

/** Report the selected stream bounds relative to the container timeline. */
export async function primaryStreamRange(
  probe: MediaProbe,
  context: MediaExecutionContext,
  inputIndex: number,
  stream: 'V' | 'a',
): Promise<MediaStreamRange | null> {
  const kind = stream === 'V' ? 'video' : 'audio';
  const suffix = inputIndex === 0 ? '' : `-${inputIndex}`;
  const input = `@file:input-${inputIndex}`;
  const selection = `${stream}:0`;
  const timing = timings.get(probe);
  const formatStart = timing?.formatStart ?? 0;
  const selected = timing?.[stream];
  const duration = Number(selected?.duration);
  const start = Number(selected?.start_time) - formatStart;
  const limit = probe.durationSeconds + MEDIA_STREAM_RANGE_DRIFT_SECONDS;
  if (Number.isFinite(start) && Number.isFinite(duration) && duration > 0) {
    const end = start + duration;
    if (end > 0 && end <= limit) return { start: Math.max(0, start), end };
  }
  // Some containers omit stream duration. Scan only the selected stream's timestamps.
  const { packetStartSeconds, packetEndSeconds } = await context.run({
    id: `probe-${kind}-packet-end${suffix}`,
    tool: 'ffprobe',
    packetEnd: { frameSeconds: stream === 'V' && probe.fps ? 1 / probe.fps : 0 },
    args: [
      '-v',
      'error',
      '-select_streams',
      selection,
      '-show_entries',
      'packet=pts_time,duration_time',
      '-of',
      'csv=p=0',
      input,
    ],
  });
  const end = packetEndSeconds === undefined ? 0 : packetEndSeconds - formatStart;
  // Pre-existing M2 checkpoints recorded the packet end only.
  const first = packetStartSeconds === undefined ? start : packetStartSeconds - formatStart;
  const relativeStart = Number.isFinite(first) ? Math.max(0, first) : 0;
  if (end > relativeStart && end <= limit) return { start: relativeStart, end };
  return null;
}

export async function primaryVideoEnd(probe: MediaProbe, context: MediaExecutionContext) {
  return (await primaryStreamRange(probe, context, 0, 'V'))?.end ?? null;
}
