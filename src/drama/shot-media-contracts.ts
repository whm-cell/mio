import type { AudioParameters } from '../audio/contracts.ts';
import type { AudioJobService } from '../audio/jobs/service.ts';
import type { AudioBusinessHistory, createAudioStore } from '../audio/jobs/store.ts';
import type { ImageGeometry, ImageRequestParameters } from '../generations/image/contracts.ts';
import type { ImageBusinessHistory } from '../generations/image/execution.ts';
import type { DramaImageTaskRoute, TaskRow, RevisionInput } from './script-contracts.ts';
import type { MediaBusinessContext, MediaBusinessRequest } from '../compute/media/model.ts';
import type { createMediaService } from '../compute/media/service.ts';
import type {
  CandidateEditInput,
  CandidateGenerationSnapshot,
  SubjectImageParameters,
} from './subject-contracts.ts';

export type DramaAudio = Pick<
  AudioJobService,
  'findIncompatibleVoice' | 'createBusinessAudio' | 'findBusinessAudio' | 'getBusinessAudio'
>;
export type VoiceReferenceAssetLookup = ReturnType<typeof createAudioStore>['voiceReferenceAssets'];
export type ShotMediaScope = { readonly shotId: string } | { readonly episodeId: string };

interface GenerationInput {
  readonly requestId: string;
  readonly baseRevision: number;
  readonly modelRef: string;
}
export interface ShotImageGenerationInput extends GenerationInput {
  readonly parameters: SubjectImageParameters;
  readonly promptOverride?: string;
  readonly onlyWithoutFinalImage?: boolean;
}
export interface ShotAudioGenerationInput extends GenerationInput {
  readonly parameters?: Partial<AudioParameters>;
}
export type ShotImageEditInput =
  | CandidateEditInput
  | (Extract<CandidateEditInput, { mode: 'model' }> & {
      readonly operation: 'outpaint';
      readonly parameters: SubjectImageParameters & { readonly geometry: ImageGeometry };
    });

interface ShotTarget {
  readonly shotId: string;
  readonly revision: number;
}
export interface ShotImageTarget extends ShotTarget {
  readonly references?: CandidateGenerationSnapshot['references'];
  readonly kind: 'image';
  readonly requestId: string;
  readonly parameters: ImageRequestParameters;
  readonly history: ImageBusinessHistory;
}
export interface ShotAudioLine {
  readonly requestId: string;
  readonly dialogueIndex: number;
  readonly voiceRef: string;
  readonly text: string;
  readonly speed?: number;
  readonly history: AudioBusinessHistory;
}
export interface ShotAudioTarget extends ShotTarget {
  readonly kind: 'audio';
  readonly lines: readonly ShotAudioLine[];
  readonly parameters?: Partial<AudioParameters>;
}

export interface ShotMediaPlan {
  readonly episodeId: string;
  readonly setId: string;
  readonly targets: readonly (ShotImageTarget | ShotAudioTarget)[];
}

export type MediaStatus =
  'pending' | 'processing' | 'succeeded' | 'failed' | 'unknown' | 'conflicted';
export interface MediaDispatch {
  readonly jobId: string | null;
  readonly status: MediaStatus;
  readonly errorCode: string | null;
  readonly errorMessage?: string | null;
}
export interface ShotImageResult extends MediaDispatch {
  readonly kind: 'image';
  readonly shotId: string;
  readonly candidateIds: readonly string[];
}
export interface ShotAudioLineResult extends MediaDispatch {
  readonly dialogueIndex: number;
  readonly clipId: string | null;
  readonly assetId: string | null;
  readonly durationMs: number | null;
  readonly speed?: number | null;
}
export interface ShotAudioResult {
  readonly kind: 'audio';
  readonly shotId: string;
  readonly status: MediaStatus;
  readonly errorCode: string | null;
  readonly errorMessage?: string | null;
  readonly lines: readonly ShotAudioLineResult[];
}
export type ShotMediaResult = ShotImageResult | ShotAudioResult;

export const shotMediaActions = ['shot_image', 'shot_image_edit', 'shot_audio'] as const;
export type ShotMediaTaskRow = Omit<TaskRow, 'action' | 'input' | 'output' | 'modelRef'> & {
  readonly input: ShotMediaPlan;
  readonly output: readonly ShotMediaResult[] | null;
} & (
    | { readonly action: 'shot_audio'; readonly modelRef: string; readonly sceneKey: null }
    | (DramaImageTaskRoute & { readonly action: 'shot_image' | 'shot_image_edit' })
  );

export type DramaMedia = Pick<
  ReturnType<typeof createMediaService>,
  | 'createForBusiness'
  | 'findForBusiness'
  | 'getForBusiness'
  | 'sourceProbes'
  | 'findSucceededWaveform'
>;
export type FrameTarget =
  { readonly position: 'first' | 'last' } | { readonly timestampSeconds: number };
export interface ShotFrameInput extends RevisionInput {
  readonly candidateId: string;
  readonly target: FrameTarget;
}
export interface ShotTrimInput extends RevisionInput {
  readonly mode: 'trim';
  readonly candidateId: string;
  readonly startSeconds: number;
  readonly endSeconds: number;
}
export interface MediaEditScope {
  readonly episodeId: string;
  readonly setId: string;
  readonly request: MediaBusinessRequest;
  readonly business: MediaBusinessContext;
  readonly target?: FrameTarget;
}
export type ShotMediaEditTaskRow = Omit<TaskRow, 'action' | 'itemId' | 'input' | 'output'> & {
  readonly action: 'shot_frame' | 'shot_video_trim';
  readonly itemId: string;
  readonly input: MediaEditScope;
  readonly output: { readonly assetId: string; readonly candidateId: string } | null;
};
