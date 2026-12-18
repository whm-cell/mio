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
import type { SubjectKind } from './subject-contracts.ts';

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

export interface SubtitleRemovalRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type ShotVideoEditInput = Pick<ShotVideoGenerationInput, 'requestId' | 'baseRevision'> & {
  readonly candidateId: string;
} & (
    | (Pick<ShotVideoGenerationInput, 'modelRef' | 'expectedCapabilitiesVersion'> & {
        readonly mode: 'subtitle_remove';
        readonly region?: SubtitleRemovalRegion;
      })
    | { readonly mode: 'upscale'; readonly resolution: '1080p' | '4k' }
  );

export interface ShotVideoEditPlan {
  readonly assetId: string;
  readonly key: string;
  readonly requestId: string;
  readonly postprocessRequestId: string;
  readonly ratios: readonly string[];
  readonly durations: readonly number[];
  readonly source?: {
    readonly durationSeconds: number;
    readonly postprocess: 'audio.remux' | null;
  };
}

export type DramaVideos = Pick<
  ReturnType<typeof createVideoGenerationService>,
  | 'admissionForBusiness'
  | 'editAdmissionForBusiness'
  | 'planUpscaleForBusiness'
  | 'preflightForBusiness'
  | 'reserveForBusiness'
  | 'releaseForBusiness'
  | 'createForBusiness'
  | 'findByRequest'
  | 'get'
>;

export type ShotVideoReference = (
  | { readonly assetId: string; readonly mediaType: 'image' | 'audio' | 'video' }
  | { readonly materialId: string; readonly mediaType: 'image' }
) & {
  readonly role:
    | 'first_frame'
    | 'last_frame'
    | 'reference_image'
    | 'reference_audio'
    | 'reference_video'
    | SubjectKind;
  readonly name?: string;
};

export interface ShotVideoGenerationSnapshot {
  readonly mediaType: 'video';
  readonly modelRef: string;
  readonly modelName: string | null;
  readonly mode: ShotVideoParameters['mode'];
  readonly ratio: string | null;
  readonly resolution: string | null;
  readonly durationSeconds: number | null;
  readonly generateAudio: boolean | null;
  readonly completedAt: string | null;
  readonly references: readonly ShotVideoReference[];
}

export interface ShotVideoTarget {
  // Edits and previously queued tasks have no public input snapshot.
  readonly generation?: Omit<ShotVideoGenerationSnapshot, 'completedAt'>;
  readonly shotId: string;
  readonly revision: number;
  readonly request: VideoBusinessCreateRequest | null;
}

export interface ShotVideoResult extends MediaDispatch {
  readonly shotId: string;
  readonly candidateIds: readonly string[];
  readonly recovery?: {
    readonly shotRevision?: number;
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
  // Native upscale jobs own probing and postprocessing. Queued edits retain the old plan.
  readonly edit?: ShotVideoEditPlan | 'upscale';
}

export interface ShotVideoTaskRow extends Omit<TaskRow, 'action' | 'input' | 'output'> {
  readonly action: 'shot_video';
  readonly input: ShotVideoPlan;
  readonly output: readonly ShotVideoResult[];
}
