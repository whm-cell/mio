import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AccountCredentialSnapshot, CustomProviderEndpoint } from '../providers/contracts.ts';

export class AudioError extends HttpError {}
export type AudioOperation = 'tts' | 'clone';
export type AudioFormat = 'mp3' | 'wav' | 'flac';
export interface AudioSegment {
  readonly text: string;
  readonly emotion?: string;
}

/** Billing follows adjacent runs. Original boundaries belong to the immutable request. */
export function audioRuns(segments: readonly AudioSegment[]): AudioSegment[] {
  const runs: AudioSegment[] = [];
  for (const part of segments) {
    const last = runs.at(-1);
    if (last && last.emotion === part.emotion)
      runs[runs.length - 1] = { ...last, text: last.text + part.text };
    else runs.push(part);
  }
  return runs;
}
export interface AudioParameters {
  speed: number;
  volume: number;
  pitch: number;
  format: AudioFormat;
  emotion?: string;
  voiceModify?: Partial<Record<'pitch' | 'intensity' | 'timbre', number>> & {
    soundEffects?: string;
  };
}
export interface AudioRange {
  min: number;
  max: number;
  default: number;
}
export interface AudioCapabilities {
  speed: AudioRange;
  volume: AudioRange;
  pitch: AudioRange;
  formats: AudioFormat[];
  defaultFormat: AudioFormat;
  textMaxCodePoints: number;
  textMaxBytes: number;
  allowedSampleTypes?: readonly string[];
  sampleMaxBytes: number;
  sampleMinSeconds: number;
  sampleMaxSeconds: number;
  voiceModify?:
    | (Record<'pitch' | 'intensity' | 'timbre', Pick<AudioRange, 'min' | 'max'>> & {
        formats: AudioFormat[];
        soundEffects: string[];
      })
    | null;
  emotions?: string[];
  supportsSegmentedSynthesis?: true;
  textMarkers?: { pause: boolean; interjections: string[]; segmentedEmotion: false };
}
export interface AudioAdmission extends AccountCredentialSnapshot {
  endpoint?: CustomProviderEndpoint;
  modelRef: string;
  modelId: string;
  /** Older persisted admissions have the same canonical modelRef without these fields. */
  modelKey?: string;
  profile?: 'minimax-tts' | 'minimax-clone';
  catalogVersion: number | null;
  adaptationVersion: number;
  operation: AudioOperation;
  submitPath: string;
  capabilities: AudioCapabilities;
}
export interface AudioContext {
  modelRef?: string;
  voiceRef?: string;
  parameters?: Partial<AudioParameters>;
  sample?: { assetId: string; authorized: true; name: string; auditionText: string };
}
export type AudioJobStatus =
  'queued' | 'submitted' | 'unknown' | 'materializing' | 'ready' | 'failed' | 'cancelled';
export interface AudioJobView {
  jobId: string;
  kind: AudioOperation;
  status: AudioJobStatus;
  errorCode: string | null;
  errorMessage: string | null;
  recordId: string | null;
  voiceRef: string | null;
  text: string;
  segments?: readonly AudioSegment[];
  parameters: AudioParameters | null;
  recoverable: boolean;
  upstreamConfirmed?: boolean;
  cancelRequested: boolean;
  assetIds: string[];
  outputs: { index: number; assetId: string; durationMs: number; format: string }[];
}
export const AUDIO_TEXT_POINTS = 10000;
export const AUDIO_TEXT_BYTES = 80 * 1024;
export const AUDIO_OUTPUT_BYTES = 100 * 1024 * 1024;
// Hex encodes each audio byte as two ASCII bytes. Reserve 64 KiB for the JSON envelope.
export const AUDIO_SUBMIT_RESPONSE_BYTES = AUDIO_OUTPUT_BYTES * 2 + 65536;
export const AUDIO_SAMPLE_BYTES = 20 * 1024 * 1024;
export function audioText(
  value: unknown,
  maxPoints = AUDIO_TEXT_POINTS,
  maxBytes = AUDIO_TEXT_BYTES,
  label = '配音文案',
): string {
  if (typeof value !== 'string' || !value.isWellFormed())
    throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_TEXT_INVALID');
  if (!value.trim())
    throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_TEXT_INVALID', undefined, {
      publicMessage: `请输入${label}`,
    });
  const points = Array.from(value).length;
  if (points > maxPoints)
    throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_TEXT_INVALID', undefined, {
      publicMessage: `${label}共 ${points} 字，超出当前模型 ${maxPoints} 字上限，请精简后重试`,
    });
  if (Buffer.byteLength(value) > maxBytes)
    throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_TEXT_INVALID', undefined, {
      publicMessage: `${label}体积超出当前模型上限，请精简后重试`,
    });
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value))
    throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_TEXT_INVALID', undefined, {
      publicMessage: `${label}包含不支持的控制字符，请清理后重试`,
    });
  return value;
}

function invalidParameters(publicMessage?: string): never {
  throw new AudioError(
    HTTP_STATUS.BAD_REQUEST,
    'AUDIO_PARAMETERS_INVALID',
    undefined,
    publicMessage ? { publicMessage } : undefined,
  );
}

export function audioParameters(
  raw: Record<string, unknown>,
  capabilities: AudioCapabilities,
): AudioParameters {
  const result = {} as AudioParameters;
  for (const key of ['speed', 'volume', 'pitch'] as const) {
    const range = capabilities[key],
      entry = raw[key] === undefined ? range.default : raw[key];
    const label = { speed: '语速', volume: '音量', pitch: '音调' }[key];
    if (typeof entry !== 'number' || !Number.isFinite(entry))
      invalidParameters(`${label}需要填写有效数字`);
    if (entry < range.min || entry > range.max) {
      invalidParameters(`${label}超出当前模型允许范围（${range.min} ~ ${range.max}）`);
    }
    if (key === 'pitch' && !Number.isInteger(entry))
      invalidParameters(`音调需为当前模型允许范围内的整数（${range.min} ~ ${range.max}）`);
    result[key] = entry;
  }
  const format = raw.format === undefined ? capabilities.defaultFormat : raw.format;
  if (typeof format !== 'string')
    throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_FORMAT_INVALID');
  if (!capabilities.formats.includes(format as AudioFormat))
    throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_FORMAT_INVALID', undefined, {
      publicMessage: `当前配音模型不支持输出格式 ${format}（可选：${capabilities.formats.join('、')}）`,
    });
  result.format = format as AudioFormat;
  if (raw.emotion !== undefined) {
    if (typeof raw.emotion !== 'string') invalidParameters('请重新选择配音情绪');
    if (!capabilities.emotions?.includes(raw.emotion))
      invalidParameters('当前配音模型不支持所选情绪');
    result.emotion = raw.emotion;
  }
  if (raw.voiceModify !== undefined) {
    const settings = raw.voiceModify;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings))
      invalidParameters('音色调节配置无效，请重新设置');
    const entries = Object.entries(settings);
    if (!entries.length) invalidParameters('请至少设置一项音色调节参数或关闭音色调节');
    const spec = capabilities.voiceModify?.formats.includes(result.format)
      ? capabilities.voiceModify
      : null;
    const effects: NonNullable<AudioParameters['voiceModify']> = {};
    const unsupported = '当前配音模型或输出格式不支持音色调节';
    const outOfRange = '音色调节参数超出当前模型允许范围';
    for (const [key, value] of entries) {
      if (key === 'soundEffects') {
        if (typeof value !== 'string') invalidParameters('请重新选择音效');
        if (!spec) invalidParameters(unsupported);
        if (!spec.soundEffects.includes(value)) invalidParameters(outOfRange);
        effects.soundEffects = value;
      } else {
        if (key !== 'pitch' && key !== 'intensity' && key !== 'timbre') invalidParameters();
        if (typeof value !== 'number') invalidParameters('音色调节参数需要填写整数');
        if (!spec) invalidParameters(unsupported);
        if (!Number.isInteger(value) || value < spec[key].min || value > spec[key].max)
          invalidParameters(outOfRange);
        effects[key] = value;
      }
    }
    result.voiceModify = effects;
  }
  return result;
}
