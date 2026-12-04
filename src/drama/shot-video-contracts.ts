import type {
  VideoBusinessCreateRequest,
  VideoBusinessPreflight,
} from '../generations/video/business.ts';
import type {
  VideoJobState,
  VideoMode,
  VideoRequestParameters,
} from '../generations/video/contracts.ts';
import type { createVideoGenerationService } from '../generations/video/service.ts';
import type { TaskRow } from './script-contracts.ts';
import type { MediaDispatch } from './shot-media-contracts.ts';

export const SHOT_VIDEO_MODES = [
  'text_to_video',
  'first_frame',
  'last_frame',
  'start_end',
  'reference_subjects',
  'full',
] as const satisfies readonly VideoMode[];

export type ShotVideoParameters = Pick<
  VideoRequestParameters,
  | 'ratio'
  | 'resolution'
  | 'durationSeconds'
  | 'generateAudio'
  | 'audioType'
  | 'audioSetting'
  | 'watermark'
  | 'offPeak'
> & { readonly mode: (typeof SHOT_VIDEO_MODES)[number] };

export interface ShotVideoGenerationInput {
  readonly requestId: string;
  readonly baseRevision: number;
  readonly modelRef: string;
  readonly expectedCapabilitiesVersion: string;
  readonly parameters: ShotVideoParameters;
  readonly promptOverride?: string;
  readonly onlyWithoutFinalVideo?: boolean;
}

export type DramaVideos = Pick<
  ReturnType<typeof createVideoGenerationService>,
  | 'admissionForBusiness'
  | 'preflightForBusiness'
  | 'reserveForBusiness'
  | 'releaseForBusiness'
  | 'createForBusiness'
  | 'findByRequest'
  | 'get'
>;

export interface ShotVideoTarget {
  readonly shotId: string;
  readonly revision: number;
  readonly request: VideoBusinessCreateRequest | null;
}

export interface ShotVideoResult extends MediaDispatch {
  readonly shotId: string;
  readonly candidateIds: readonly string[];
  readonly recovery?: {
    readonly shotRevision: number;
    readonly nativeState: VideoJobState;
    readonly observedIndexes: readonly number[];
    readonly candidates: readonly { readonly outputIndex: number; readonly id: string }[];
  };
}

export interface ShotVideoPlan {
  readonly episodeId: string;
  readonly setId: string;
  readonly targets: readonly ShotVideoTarget[];
  readonly preflight: VideoBusinessPreflight | null;
}

export interface ShotVideoTaskRow extends Omit<TaskRow, 'action' | 'input' | 'output'> {
  readonly action: 'shot_video';
  readonly input: ShotVideoPlan;
  readonly output: readonly ShotVideoResult[];
}
