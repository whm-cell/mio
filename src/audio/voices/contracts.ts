import { HttpError } from '@mio/foundation/errors';

export const VOICE_SOURCES = ['system', 'voice_cloning', 'voice_generation'] as const;
export type VoiceSource = (typeof VOICE_SOURCES)[number];
export interface Recording {
  key: string;
  etag: string;
  sha256: string;
  sizeBytes: number;
}
type TimedRecording = Recording & { durationMs: number };
export interface OfficialPreview {
  preview: TimedRecording;
  sample: TimedRecording | null;
}

export interface CatalogVoice {
  upstreamId: string;
  source: VoiceSource;
  name: string;
  descriptions: string[];
}
export interface VoiceFilterOptions {
  languages: string[];
  accents: string[];
  genders: string[];
  ages: string[];
}
export interface VoiceFilters {
  modelKey?: string;
  language?: string;
  accent?: string;
  gender?: string;
  age?: string;
  search: string;
  source: VoiceSource | null;
  favorite: boolean | null;
  limit: number;
  before: { time: string; id: string } | null;
}
export interface VoiceRow {
  id: string;
  upstream_id: string | null;
  source: VoiceSource;
  name: string;
  descriptions: string[];
  favorite: boolean;
  clone_status: 'pending' | 'ready' | 'failed';
  tags: string[];
  notes: string | null;
  error_code: string | null;
  error_message?: string | null;
  preview_asset_id?: string | null;
  registration_model_key?: string | null;
  official_voice_id?: string | null;
  model_keys?: string[] | null;
  has_preview?: boolean;
  language?: string | null;
  accent?: string | null;
  gender?: string | null;
  age?: string | null;
  style?: string | null;
  generation_available?: boolean;
  available: boolean;
  created_at: string;
  cursor_time: string;
}
export class VoiceError extends HttpError {}
