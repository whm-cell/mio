import type { MediaCommand, MediaParameters } from '@mio/compute-contracts';
import type { MediaFileExecutionContext, MediaExecutionResult } from '../media-execution.ts';
import { probeRatio, videoDisplayGeometry, type VideoDisplayStream } from '../video-display.ts';
import { mediaError, primaryStreamRange, probeInput } from './probe.ts';
import {
  displaySize,
  evenDimension,
  frameNumber,
  h264SliceVideo,
  joinVideoSlices,
  mp4Output,
  videoOutput,
  type VideoSlice,
} from './render-video.ts';

const MAX_SLICE_BYTES = 100 * 1024 ** 2;
const pureVideo = ['-map', '0:V:0', '-an'];
const outputOptions = [...h264SliceVideo, ...mp4Output, '-metadata:s:v:0', 'rotate=0'];

interface SegmentStream extends VideoDisplayStream {
  codec_name?: string;
  has_b_frames?: number;
  duration?: string;
  avg_frame_rate?: string;
  nb_frames?: string;
}

// MP4 headers give an exact sample count and file size without decoding a whole
// subtree or reading the MP4 into memory. Only our normalized files can be copied.
async function inspectSegment(
  name: string,
  expected: MediaParameters['video.concat'],
  context: MediaFileExecutionContext,
) {
  const { stdout } = await context.run({
    id: `inspect-${name}`,
    tool: 'ffprobe',
    capture: 'json',
    args: [
      '-v',
      'error',
      '-show_entries',
      'format=size:stream=codec_type,codec_name,width,height,sample_aspect_ratio,has_b_frames,avg_frame_rate,nb_frames,duration:stream_tags=rotate:stream_side_data=rotation',
      '-of',
      'json',
      `@file:${name}`,
    ],
  });
  let info: { streams?: SegmentStream[]; format?: { size?: string } };
  try {
    info = JSON.parse(stdout) as typeof info;
  } catch (error) {
    if (error instanceof SyntaxError) throw mediaError('OUTPUT_INVALID');
    throw error;
  }
  const stream = info?.streams?.[0];
  if (
    info?.streams?.length !== 1 ||
    stream?.codec_type !== 'video' ||
    stream.codec_name !== 'h264' ||
    stream.has_b_frames !== 0
  )
    throw mediaError('OUTPUT_INVALID');
  const display = videoDisplayGeometry(stream);
  const fps = probeRatio(stream.avg_frame_rate, '/');
  const frames = Number(stream.nb_frames);
  const duration = Number(stream.duration);
  const size = Number(info.format?.size);
  if (
    !display ||
    display.width !== expected.width ||
    display.height !== expected.height ||
    display.rotation !== 0 ||
    stream.sample_aspect_ratio !== '1:1' ||
    fps === null ||
    Math.abs(fps - expected.fps) > 0.001 ||
    !Number.isSafeInteger(frames) ||
    frames < 1 ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    Math.abs(duration - frames / expected.fps) > 0.35 ||
    !Number.isSafeInteger(size) ||
    size < 1
  )
    throw mediaError('OUTPUT_INVALID');
  return { frames, duration, size, fps };
}

export async function sliceVideo(
  { startSeconds, endSeconds, fps, maxLongEdge = 2160 }: MediaParameters['video.slice'],
  context: MediaFileExecutionContext,
): Promise<MediaExecutionResult> {
  const source = await probeInput(0, context, true);
  const size = displaySize(source);
  const short = Math.min(size.width, size.height);
  const long = Math.max(size.width, size.height);
  const limit = Math.floor(maxLongEdge / 2) * 2;
  const ratio = Math.min(limit / long, Math.max(1, 320 / short));
  const width = evenDimension(size.width * ratio);
  const height = evenDimension(size.height * ratio);
  if (Math.min(width, height) < 320 || startSeconds >= source.durationSeconds)
    throw mediaError('INPUT_INVALID');
  const rate = fps ?? (source.fps && source.fps > 8 ? source.fps : 24);
  const duration = endSeconds - startSeconds;
  const file = videoOutput('slice.mp4');
  await context.run({
    id: 'slice-video',
    tool: 'ffmpeg',
    durationSeconds: duration,
    outputs: [file],
    args: [
      '-v',
      'error',
      '-xerror',
      '-i',
      '@file:input-0',
      '-ss',
      String(startSeconds),
      '-t',
      String(duration),
      ...pureVideo,
      '-vf',
      `fps=${rate},scale=${width}:${height},setsar=1`,
      ...outputOptions,
      `@file:${file.name}`,
    ],
  });
  const actual = await inspectSegment(file.name, { width, height, fps: rate }, context);
  if (
    actual.fps <= 8 ||
    actual.size > MAX_SLICE_BYTES ||
    Math.abs(actual.duration - duration) > 0.35
  )
    throw mediaError('OUTPUT_INVALID');
  return { files: [file], data: {} };
}

async function normalizeSegments(
  count: number,
  { width, height, fps, targetDurations }: MediaParameters['video.concat'],
  context: MediaFileExecutionContext,
) {
  const slices: VideoSlice[] = [];
  let elapsed = 0;
  for (let index = 0; index < count; index++) {
    const probe = await probeInput(index, context, true);
    if (!probe.hasVideo) throw mediaError('OUTPUT_INVALID');
    const range = await primaryStreamRange(probe, context, index, 'V');
    if (!range) throw mediaError('OUTPUT_INVALID');
    const length = range.end - range.start;
    const target = targetDurations ? targetDurations[index]! : length;
    if (Number((target - length).toFixed(6)) > 0.3) throw mediaError('OUTPUT_INVALID');
    // Round the absolute cut once. Hold only the small, accepted shortfall
    // through the last frame so remux can always recover the original sound.
    const first = frameNumber(elapsed, fps);
    elapsed += target;
    const frames = frameNumber(elapsed, fps) - first;
    if (frames < 1) throw mediaError('OUTPUT_INVALID');
    const file = videoOutput(`normalized-${index}.mp4`);
    await context.run({
      id: `normalize-${index}`,
      tool: 'ffmpeg',
      durationSeconds: target,
      outputs: [file],
      args: [
        '-v',
        'error',
        '-xerror',
        '-i',
        `@file:input-${index}`,
        ...pureVideo,
        '-vf',
        `setpts=PTS-STARTPTS,fps=${fps},scale=${width}:${height},setsar=1,tpad=stop_mode=clone:stop=${Math.ceil(fps * 0.3) + 1}`,
        '-frames:v',
        String(frames),
        ...outputOptions,
        `@file:${file.name}`,
      ],
    });
    slices.push({ file, frames });
  }
  return slices;
}

export async function concatVideo(
  command: Extract<MediaCommand, { operation: 'video.concat' }>,
  context: MediaFileExecutionContext,
): Promise<MediaExecutionResult> {
  const { inputs, parameters } = command;
  const slices: VideoSlice[] = [];
  if (parameters.streamCopy) {
    for (let index = 0; index < inputs.length; index++) {
      const file = videoOutput(`input-${index}`);
      const { frames } = await inspectSegment(file.name, parameters, context);
      slices.push({ file, frames });
    }
  } else {
    slices.push(...(await normalizeSegments(inputs.length, parameters, context)));
  }
  // The process adapter permits only the two existing fixed ffconcat lists.
  const file = videoOutput(await joinVideoSlices('mix', slices, parameters.fps, context));
  const actual = await inspectSegment(file.name, parameters, context);
  if (actual.frames !== slices.reduce((frames, slice) => frames + slice.frames, 0))
    throw mediaError('OUTPUT_INVALID');
  return { files: [file], data: {} };
}
