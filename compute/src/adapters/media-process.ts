import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { logMediaDiagnostic, processIdentity } from './media.ts';
import type { DiscoverMediaOutputs, MediaProcessResult, MediaStep } from '../media-execution.ts';
import type { MediaAttempt, MediaJournal, MediaStepCheckpoint } from './media-journal.ts';
import { mediaIdentity } from './media-journal.ts';
import type { MediaFiles } from './media-files.ts';
import { mediaName, MEDIA_TEXT_LIMIT } from './media-files.ts';
import { waveformCapture } from './waveform.ts';
import { bundledFontsDirectory, checkBundledFonts } from './fonts.ts';
import { videoPacketEndCapture } from './video-packet-end.ts';

// Standalone media demuxers. Playlist/concat demuxers can open a second local
// file even when network protocols are disabled.
const renderConcatRestriction = ['-protocol_whitelist', 'file', '-format_whitelist', 'concat,mov'];

const inputRestriction = [
  '-protocol_whitelist',
  'file',
  '-format_whitelist',
  'mov,matroska,webm,avi,mpegts,mpeg,mpegvideo,h264,hevc,m4v,flv,asf,ivf,ogg,aac,ac3,eac3,mp3,wav,flac,aiff,amr,ape,au,caf,wv,tta,mpc,mpc8,adts,gif,image2,jpeg_pipe,png_pipe,webp_pipe,bmp_pipe,tiff_pipe',
];

/** Recovery never signals a PID read from disk; only an owned ChildProcess can be killed. */
function mediaProcessIdentity(pid: number): string | null {
  try {
    const boot = processIdentity();
    if (!boot) return null;
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return `${boot}:pid:${pid}:${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`;
    }
    if (process.platform === 'darwin') {
      const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'command='], {
        encoding: 'utf8',
        timeout: 5000,
        shell: false,
      });
      return result.status === 0 && result.stdout.trim()
        ? `${boot}:pid:${pid}:${result.stdout.trim()}`
        : null;
    }
  } catch {
    /* Exited before identity capture is still reaped by the owner. */
  }
  return null;
}
export function mediaProcessGone(pid: number | null, identity: string | null): boolean {
  if (!pid || !identity) return false;
  const boot = processIdentity();
  if (!boot || !identity.startsWith(`${boot}:pid:${pid}:`)) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export function resolveMediaArgs(args: string[], files: MediaFiles): string[] {
  return args.map((arg) => {
    if (arg.includes('\0') || arg.length > 128 * 1024) throw new Error('MEDIA_ARGUMENT_INVALID');
    const replaced = arg.replace(/@file:([^\s'",;:\[\]()=]+)/g, (_token, name: string) => {
      mediaName(name);
      files.path(name, true);
      return name;
    });
    if (replaced.includes('@file:') || /(?:https?|tcp|udp|concat|subfile|crypto):/i.test(replaced))
      throw new Error('MEDIA_PATH_INVALID');
    // Raw absolute paths and file-valued filters must originate from a token.
    if (
      (/(?:^|[='",;])\//.test(arg) ||
        /(?:textfile|filename|fontfile|(?:^|[,;])(?:a?movie|subtitles|ass))\s*=?/.test(arg)) &&
      !arg.includes('@file:')
    )
      throw new Error('MEDIA_PATH_INVALID');
    if (!/(?:@font:|fontsdir\s*=)/.test(replaced)) return replaced;
    const subtitle = /(^|,)ass=subtitles\.ass:fontsdir=@font:bundled(?=$|[,[;])/;
    if (!subtitle.test(replaced) || /(?:@font:|fontsdir\s*=)/.test(replaced.replace(subtitle, '')))
      throw new Error('MEDIA_PATH_INVALID');
    // ASS option values and the enclosing filter graph are parsed separately.
    const directory = bundledFontsDirectory()
      .replace(/[\\':]/g, '\\$&')
      .replace(/[\\'\[\],;]/g, '\\$&');
    return replaced.replace(
      subtitle,
      (_match, prefix: string) => prefix + 'ass=subtitles.ass:fontsdir=' + directory,
    );
  });
}

export class MediaProcessAdapter {
  readonly #files: MediaFiles;
  readonly #journal: MediaJournal;
  readonly #attempt: MediaAttempt;
  readonly #signal: AbortSignal;
  readonly #progress: (stage: string, fraction: number) => void;
  readonly #ffmpegThreads: number | undefined;
  #running = false;
  constructor(
    files: MediaFiles,
    journal: MediaJournal,
    attempt: MediaAttempt,
    signal: AbortSignal,
    progress: (stage: string, fraction: number) => void,
    ffmpegThreads?: number,
  ) {
    this.#files = files;
    this.#journal = journal;
    this.#attempt = attempt;
    this.#signal = signal;
    this.#progress = progress;
    this.#ffmpegThreads = ffmpegThreads;
  }
  async run(step: MediaStep, discoverOutputs?: DiscoverMediaOutputs): Promise<MediaProcessResult> {
    if (this.#running) throw new Error('MEDIA_STEP_CONCURRENT');
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(step.id) ||
      !['ffmpeg', 'ffprobe'].includes(step.tool) ||
      step.args.length > 8192 ||
      (step.durationSeconds !== undefined &&
        (!Number.isFinite(step.durationSeconds) || step.durationSeconds <= 0))
    )
      throw new Error('MEDIA_STEP_INVALID');
    this.#signal.throwIfAborted();
    this.#running = true;
    try {
      this.#progress(step.id, 0);
      return await this.#run(step, discoverOutputs);
    } finally {
      this.#running = false;
    }
  }
  async #run(
    step: MediaStep,
    discoverOutputs: DiscoverMediaOutputs | undefined,
  ): Promise<MediaProcessResult> {
    const identity = mediaIdentity(step);
    const previous = this.#attempt.steps[step.id];
    if (previous) {
      if (previous.identity !== identity) throw new Error('OUTPUT_MISMATCH');
      if (previous.state !== 'complete' || !previous.result) throw new Error('PROCESS_UNKNOWN');
      for (const [name, digest] of Object.entries(previous.outputs)) {
        const actual = await this.#files.digest(name, this.#signal);
        if (actual.size !== digest.size || actual.sha256 !== digest.sha256)
          throw new Error('OUTPUT_MISMATCH');
      }
      this.#progress(step.id, 1);
      return previous.result;
    }
    this.#files.checkLimits();
    const args = resolveMediaArgs(step.args, this.#files);
    for (const output of step.outputs ?? []) this.#files.path(output.name, true);
    const checkpoint: MediaStepCheckpoint = {
      identity,
      step,
      state: 'intent',
      pid: null,
      processIdentity: null,
      exitCode: null,
      signal: null,
      outputs: {},
      result: null,
    };
    this.#attempt.steps[step.id] = checkpoint;
    this.#journal.save(this.#attempt);
    const result = await this.#spawn(step, args, checkpoint);
    const outputs = [...(step.outputs ?? []), ...((await discoverOutputs?.()) ?? [])];
    for (const { name } of outputs) {
      const digest = await this.#files.digest(name, this.#signal);
      if (digest.size < 1) throw new Error('OUTPUT_INVALID');
      checkpoint.outputs[name] = digest;
    }
    checkpoint.state = 'complete';
    checkpoint.result = result;
    this.#journal.save(this.#attempt);
    return result;
  }
  async #spawn(
    step: MediaStep,
    args: string[],
    checkpoint: MediaStepCheckpoint,
  ): Promise<MediaProcessResult> {
    const result = await managedProcess(
      step.tool,
      args,
      this.#signal,
      (pid) => {
        checkpoint.pid = pid;
        checkpoint.processIdentity = mediaProcessIdentity(pid);
        checkpoint.state = 'running';
        this.#journal.save(this.#attempt);
      },
      {
        cwd: this.#files.directory,
        threads: this.#ffmpegThreads,
        capture: Boolean(step.capture),
        ...(step.waveform ? { waveform: step.waveform } : {}),
        ...(step.packetEnd ? { packetEnd: step.packetEnd } : {}),
        ...(step.durationSeconds === undefined ? {} : { durationSeconds: step.durationSeconds }),
        progress: (fraction) => this.#progress(step.id, fraction),
        checkLimits: () => this.#files.checkLimits(),
        exited: (result) => {
          checkpoint.exitCode = result.exitCode;
          checkpoint.signal = result.signal;
          checkpoint.state = 'exited';
          this.#journal.save(this.#attempt);
        },
      },
    );
    if (result.aborted) throw this.#signal.reason ?? new Error('EXECUTION_TIMEOUT');
    if (result.signal) throw new Error('WORKER_INTERRUPTED');
    if (result.exitCode !== 0) throw new Error('EXECUTION_FAILED');
    return {
      stdout: result.stdout,
      diagnostic: result.diagnostic,
      ...(result.waveform ? { waveform: result.waveform } : {}),
      ...(result.packetStartSeconds === undefined
        ? {}
        : { packetStartSeconds: result.packetStartSeconds }),
      ...(result.packetEndSeconds === undefined
        ? {}
        : { packetEndSeconds: result.packetEndSeconds }),
    };
  }
}

export interface ManagedProcessResult {
  stdout: string;
  diagnostic: string;
  exitCode: number | null;
  signal: string | null;
  aborted: boolean;
  waveform?: number[];
  packetStartSeconds?: number;
  packetEndSeconds?: number;
}
interface ManagedProcessOptions {
  threads?: number | undefined;
  cwd?: string;
  capture?: boolean;
  waveform?: NonNullable<MediaStep['waveform']>;
  packetEnd?: NonNullable<MediaStep['packetEnd']>;
  progress?: (fraction: number) => void;
  durationSeconds?: number;
  checkLimits?: () => void;
  exited?: (result: ManagedProcessResult) => void;
}

/** Owns a media subprocess and reaps it before exposing the outcome. */
export async function managedProcess(
  binary: string,
  args: string[],
  signal: AbortSignal,
  onSpawn?: (pid: number) => void,
  options: ManagedProcessOptions = {},
): Promise<ManagedProcessResult> {
  signal.throwIfAborted();
  if (binary !== 'ffmpeg' && binary !== 'ffprobe') throw new Error('CAPABILITY_UNAVAILABLE');
  const { threads = 4 } = options;
  const threadCount = String(threads);
  const normalized: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (
      ['-threads', '-filter_threads', '-filter_complex_threads'].includes(arg) &&
      args[index + 1] !== threadCount
    )
      throw new Error('MEDIA_THREADS_INVALID');
    if (arg === '-y' || arg === '-n') continue;
    if (arg === '-i') {
      normalized.push('-threads', threadCount);
      if (args[index - 2] !== '-f' || args[index - 1] !== 'lavfi') {
        // Only the fixed lists written by joinVideoSlices opt into concat.
        const renderConcat =
          args[index - 4] === '-f' &&
          args[index - 3] === 'concat' &&
          args[index - 2] === '-safe' &&
          args[index - 1] === '1' &&
          /^(composition|mix)\.ffconcat$/.test(args[index + 1] ?? '');
        normalized.push(...(renderConcat ? renderConcatRestriction : inputRestriction));
      }
    }
    normalized.push(arg);
  }
  const prefix =
    binary === 'ffmpeg'
      ? [
          '-nostdin',
          '-hide_banner',
          '-n',
          '-threads',
          threadCount,
          '-filter_threads',
          threadCount,
          '-filter_complex_threads',
          threadCount,
        ]
      : ['-threads', threadCount];
  if (binary === 'ffmpeg' && options.progress)
    prefix.push('-progress', 'pipe:3', '-stats_period', '1');
  const informational = normalized.some((arg) =>
    [
      '-version',
      '-encoders',
      '-filters',
      '-formats',
      '-muxers',
      '-demuxers',
      '-bsfs',
      '-sections',
      '-h',
    ].includes(arg),
  );
  if (binary === 'ffprobe' && !informational) prefix.push(...inputRestriction);
  if (binary === 'ffmpeg' && normalized.length && !informational)
    normalized.splice(normalized.length - 1, 0, '-threads', threadCount);
  const waveform = options.waveform ? waveformCapture(options.waveform) : undefined;
  const packets = options.packetEnd
    ? videoPacketEndCapture(options.packetEnd.frameSeconds)
    : undefined;
  const streamCapture = waveform ?? packets;
  const child = spawn(binary, [...prefix, ...normalized], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  });
  const chunks: Buffer[] = [];
  let stdoutBytes = 0,
    stderr = Buffer.alloc(0),
    progress = '',
    failure: unknown;
  let outputSeconds = 0;
  const result: ManagedProcessResult = {
    stdout: '',
    diagnostic: '',
    exitCode: null,
    signal: null,
    aborted: false,
  };
  const fail = (error: unknown) => {
    failure ??= error;
    child.kill('SIGKILL');
  };
  const closed = new Promise<void>((resolve) => {
    child.once('error', (error) => {
      failure ??= error;
    });
    child.once('close', (code, exitSignal) => {
      result.exitCode = code;
      result.signal = exitSignal;
      resolve();
    });
  });
  child.stdout!.on('data', (chunk: Buffer) => {
    if (streamCapture) {
      try {
        streamCapture.write(chunk);
      } catch (error) {
        fail(error);
      }
      return;
    }
    if (options.capture === false) return;
    stdoutBytes += chunk.length;
    if (stdoutBytes > MEDIA_TEXT_LIMIT) {
      fail(new Error('OUTPUT_INVALID'));
      return;
    }
    chunks.push(chunk);
  });
  child.stderr!.on('data', (chunk: Buffer) => {
    stderr = Buffer.concat([stderr, chunk]).subarray(-64 * 1024);
  });
  child.stdio[3]?.on('data', (chunk: Buffer) => {
    const lines = (progress + chunk.toString('utf8')).split('\n');
    progress = lines.pop()!;
    if (progress.length > 16 * 1024) {
      fail(new Error('OUTPUT_INVALID'));
      return;
    }
    try {
      for (const line of lines) {
        if (line.startsWith('out_time_us=')) {
          const value = Number(line.slice('out_time_us='.length));
          if (Number.isFinite(value)) outputSeconds = Math.max(outputSeconds, value / 1_000_000);
        } else if (line.startsWith('progress='))
          options.progress?.(
            line.trim() === 'progress=end'
              ? 1
              : options.durationSeconds
                ? Math.min(0.999, outputSeconds / options.durationSeconds)
                : 0,
          );
      }
    } catch (error) {
      fail(error);
    }
  });
  const abort = () => {
    result.aborted = true;
    child.kill('SIGKILL');
  };
  signal.addEventListener('abort', abort, { once: true });
  const timer = options.checkLimits
    ? setInterval(() => {
        try {
          options.checkLimits!();
        } catch (error) {
          fail(error);
        }
      }, 1000)
    : undefined;
  try {
    if (signal.aborted) abort();
    if (child.pid && onSpawn)
      try {
        onSpawn(child.pid);
      } catch (error) {
        fail(error);
      }
    await closed;
    result.stdout = Buffer.concat(chunks).toString('utf8');
    result.diagnostic = stderr.toString('utf8');
    options.exited?.(result);
    if (failure) {
      if ((failure as NodeJS.ErrnoException).code === 'ENOENT')
        throw new Error('CAPABILITY_UNAVAILABLE');
      throw failure;
    }
    if (waveform && result.exitCode === 0 && !result.aborted) result.waveform = waveform.finish();
    if (packets && result.exitCode === 0 && !result.aborted) {
      const range = packets.finish();
      if (range) {
        result.packetStartSeconds = range.first;
        result.packetEndSeconds = range.end;
      }
    }
    options.checkLimits?.();
    return result;
  } finally {
    if (timer) clearInterval(timer);
    signal.removeEventListener('abort', abort);
  }
}

const requiredMediaFeatures = {
  encoders: [
    'libx264',
    'aac',
    'libvpx-vp9',
    'libmp3lame',
    'libopus',
    'pcm_s16le',
    'mjpeg',
    'png',
    'gif',
  ],
  filters: [
    'scale',
    'fps',
    'setsar',
    'select',
    'metadata',
    'asetpts',
    'atrim',
    'apad',
    'aresample',
    'concat',
    'asetnsamples',
    'astats',
    'ametadata',
    'palettegen',
    'paletteuse',
    'ass',
    'color',
    'anullsrc',
    'setpts',
    'trim',
    'format',
    'pad',
    'tpad',
    'overlay',
    'rotate',
    'drawbox',
    'atempo',
    'aformat',
    'adelay',
    'volume',
    'amix',
    'afade',
    'loudnorm',
    'alimiter',
  ],
  muxers: ['hls', 'mpegts', 'segment'],
  demuxers: ['concat'],
  bsfs: ['noise'],
};

/** Checks installed FFmpeg/ffprobe and the bundled fonts before queue admission. */
export async function checkMediaCapabilities(
  signal: AbortSignal = AbortSignal.timeout(30_000),
): Promise<void> {
  const missing: string[] = [];
  function unavailable(feature?: string): never {
    if (feature) missing.push(feature);
    logMediaDiagnostic({ missing });
    throw new Error('CAPABILITY_UNAVAILABLE');
  }
  const inspect = async (binary: string, args: string[]) => {
    const result = await managedProcess(binary, args, signal, undefined, { capture: true }).catch(
      (error: unknown) => {
        if (error instanceof Error && error.message === 'CAPABILITY_UNAVAILABLE')
          unavailable(binary);
        throw error;
      },
    );
    if (result.aborted || result.exitCode !== 0) unavailable(`${binary} ${args.join(' ')}`);
    return result.stdout;
  };

  for (const [kind, required] of Object.entries(requiredMediaFeatures)) {
    const table = await inspect('ffmpeg', ['-' + kind]);
    const column = kind === 'bsfs' ? 0 : 1;
    const names = new Set(table.split('\n').map((line) => line.trim().split(/\s+/, 2)[column]));
    for (const name of required) {
      if (!names.has(name)) missing.push(`${kind}:${name}`);
    }
  }
  await inspect('ffprobe', ['-version']);
  const sections = await inspect('ffprobe', ['-v', 'error', '-sections']);
  const names = new Set(sections.split(/[\s/]+/));
  for (const section of ['stream_side_data', 'packet_side_data']) {
    if (!names.has(section)) missing.push(`sections:${section}`);
  }
  await inspect('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=16x16:d=0.04',
    '-frames:v',
    '1',
    '-fps_mode',
    'passthrough',
    '-c:v',
    'wrapped_avframe',
    '-f',
    'null',
    '-',
  ]);
  await checkBundledFonts().catch(() => unavailable('bundled fonts'));
  if (missing.length) unavailable();
}
