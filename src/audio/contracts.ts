import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AccountCredentialSnapshot, CustomProviderEndpoint } from '../providers/contracts.ts';

export class AudioError extends HttpError {}
export type AudioOperation = 'tts' | 'clone';
export type AudioFormat = 'mp3' | 'wav' | 'flac';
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
): string {
  if (
    typeof value !== 'string' ||
    !value.isWellFormed() ||
    !value.trim() ||
    Array.from(value).length > maxPoints ||
    Buffer.byteLength(value) > maxBytes ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)
  )
    throw new AudioError(400, 'AUDIO_TEXT_INVALID');
  return value;
}
export function audioParameters(
  raw: Record<string, unknown>,
  capabilities: AudioCapabilities,
): AudioParameters {
  const result = {} as AudioParameters;
  for (const key of ['speed', 'volume', 'pitch'] as const) {
    const range = capabilities[key],
      entry = raw[key] === undefined ? range.default : raw[key];
    if (
      typeof entry !== 'number' ||
      !Number.isFinite(entry) ||
      entry < range.min ||
      entry > range.max ||
      (key === 'pitch' && !Number.isInteger(entry))
    )
      throw new AudioError(400, 'AUDIO_PARAMETERS_INVALID');
    result[key] = entry;
  }
  const format = raw.format === undefined ? capabilities.defaultFormat : raw.format;
  if (!capabilities.formats.includes(format as AudioFormat))
    throw new AudioError(400, 'AUDIO_FORMAT_INVALID');
  result.format = format as AudioFormat;
  if (raw.emotion !== undefined) {
    if (typeof raw.emotion !== 'string' || !capabilities.emotions?.includes(raw.emotion))
      throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_PARAMETERS_INVALID');
    result.emotion = raw.emotion;
  }
  if (raw.voiceModify !== undefined) {
    const settings = raw.voiceModify;
    const spec = capabilities.voiceModify;
    if (
      !spec ||
      !spec.formats.includes(result.format) ||
      !settings ||
      typeof settings !== 'object' ||
      Array.isArray(settings)
    )
      throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_PARAMETERS_INVALID');
    const effects: NonNullable<AudioParameters['voiceModify']> = {};
    const numeric = ['pitch', 'intensity', 'timbre'] as const;
    const entries = Object.entries(settings);
    if (!entries.length) throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_PARAMETERS_INVALID');
    for (const [key, value] of entries) {
      if (key === 'soundEffects' && typeof value === 'string' && spec.soundEffects.includes(value))
        effects.soundEffects = value;
      else if (numeric.some((field) => field === key)) {
        const effect = key as (typeof numeric)[number];
        if (
          typeof value !== 'number' ||
          !Number.isInteger(value) ||
          value < spec[effect].min ||
          value > spec[effect].max
        )
          throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_PARAMETERS_INVALID');
        effects[effect] = value;
      } else throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_PARAMETERS_INVALID');
    }
    result.voiceModify = effects;
  }
  return result;
}
