import type { MediaRequest } from '@mio/compute-contracts';
import type { AudioSegment } from '../audio/contracts.ts';
import type { AudioBusinessHistory } from '../audio/jobs/store.ts';
import type { MediaBusinessContext } from '../compute/media/model.ts';
import type { ImageRequestParameters } from '../generations/image/contracts.ts';
import type { ImageBusinessHistory, ImageRouteTarget } from '../generations/image/execution.ts';
import type {
  VideoBusinessCreateRequest,
  VideoBusinessHistory,
} from '../generations/video/business.ts';
import type {
  SubtitleRemovalRegion,
  VideoSceneRequest,
  VideoUpscaleRequest,
} from '../generations/video/contracts.ts';
import type { ChatSelection, ModelObservation } from '../providers/contracts.ts';
import type { CanvasResult, NodeKind, UsedInput } from './contracts.ts';

export const remoteImageOperations = [
  'image.generate',
  'image.edit',
  'image.erase',
  'image.outpaint',
  'image.smart_upscale',
] as const;
export type RemoteImageOperation = (typeof remoteImageOperations)[number];
export type VideoSceneEditOperation = 'video.upscale' | 'video.subtitle_remove';
export type MediaEditOperation = 'video.extract_frame' | 'video.trim';
export type MediaOperation = (typeof mediaOperations)[number];
export type CanvasOperation =
  RemoteImageOperation | 'image.transform' | 'text.generate' | MediaOperation;
export const mediaOperations = [
  'video.generate',
  'video.upscale',
  'video.subtitle_remove',
  'audio.generate',
  'video.extract_frame',
  'video.trim',
  'clip.render',
] as const;

export function isVideoJobOperation(operation: CanvasOperation) {
  return (
    operation === 'video.generate' ||
    operation === 'video.upscale' ||
    operation === 'video.subtitle_remove'
  );
}

export type CanvasExecutionStatus =
  'queued' | 'running' | 'succeeded' | 'partial' | 'failed' | 'unknown' | 'cancelled';

export interface ExecutionRequestIdentity {
  readonly requestId: string;
  readonly nodeId: string;
  readonly baseRevision: number;
  readonly expectedOutputVersion: number;
}
export type CanvasImageParameters = Omit<
  ImageRequestParameters,
  'prompt' | 'operation' | 'maskMode'
> & {
  readonly prompt?: string;
};
export interface MediaEditTargetInput {
  readonly targetNodeId: string;
  readonly expectedTargetOutputVersion?: number;
}
interface CanvasSpeech {
  readonly voiceRef: string;
  readonly text?: string;
  readonly segments?: readonly AudioSegment[];
  readonly parameters?: {
    readonly speed?: number;
    readonly volume?: number;
    readonly pitch?: number;
    readonly format?: string;
    readonly emotion?: string;
  };
}
export type MediaExecutionInput = ExecutionRequestIdentity &
  (
    | {
        readonly operation: 'video.generate';
        readonly modelRef: string;
        readonly expectedCapabilitiesVersion: string;
        readonly parameters: Readonly<Record<string, unknown>>;
      }
    | {
        readonly operation: 'audio.generate';
        readonly modelRef: string;
        readonly parameters: CanvasSpeech;
      }
    | {
        readonly operation: 'video.upscale';
        readonly sceneKey: VideoUpscaleRequest['sceneKey'];
        readonly parameters: MediaEditTargetInput & { readonly resolution: '1080p' | '4k' };
      }
    | {
        readonly operation: 'video.subtitle_remove';
        readonly sceneKey: 'video.subtitle_remove';
        readonly parameters: MediaEditTargetInput & { readonly region?: SubtitleRemovalRegion };
      }
    | {
        readonly operation: 'video.extract_frame';
        readonly parameters: MediaEditTargetInput & { readonly timestampSeconds: number };
      }
    | {
        readonly operation: 'clip.render';
        readonly parameters: { readonly targetNodeId: string };
      }
    | {
        readonly operation: 'video.trim';
        readonly parameters: MediaEditTargetInput & {
          readonly startSeconds: number;
          readonly endSeconds: number;
        };
      }
  );
export type ExecutionInput =
  | MediaExecutionInput
  | (ExecutionRequestIdentity &
      (
        | {
            readonly operation: RemoteImageOperation;
            readonly routeTarget: ImageRouteTarget;
            readonly parameters: CanvasImageParameters;
          }
        | {
            readonly operation: 'image.transform';
            readonly parameters: { readonly sourceAssetId: string; readonly assetId: string };
          }
        | {
            readonly operation: 'text.generate';
            readonly modelRef?: string;
            readonly parameters: { readonly prompt?: string };
          }
      ));

export interface FrozenSource extends UsedInput {
  readonly nodeType: Exclude<NodeKind, 'clip'>;
  readonly text: string | null;
  readonly assetId: string | null;
  readonly materialId: string | null;
}

export interface MediaEditTarget {
  readonly nodeId: string;
  readonly nodeType: 'image' | 'video';
  readonly generation: number | null;
  readonly expectedOutputVersion: number | null;
}

export interface ClipTarget {
  readonly nodeId: string;
  readonly nodeType: 'video';
  readonly position: { readonly x: number; readonly y: number };
}

export interface PreparedBusinessVideo {
  readonly operation: 'video.generate';
  readonly request: VideoBusinessCreateRequest;
  readonly displayPrompt: string | null;
  readonly inputAssetIds: readonly string[];
}

export type PreparedMediaExecution =
  | PreparedBusinessVideo
  | {
      readonly operation: VideoSceneEditOperation;
      readonly destination: MediaEditTarget;
      readonly request: VideoSceneRequest;
      readonly history: VideoBusinessHistory;
      readonly inputAssetIds: readonly string[];
    }
  | {
      readonly operation: 'video.generate';
      readonly requestJson: string;
      readonly displayPrompt: string;
      readonly inputAssetIds: readonly string[];
    }
  | {
      readonly operation: 'audio.generate';
      /** Older accepted executions predate model-specific marker validation. */
      readonly origin?: { readonly source: 'canvas' };
      readonly history?: AudioBusinessHistory;
      readonly request: CanvasSpeech & {
        readonly requestId: string;
        readonly modelRef: string;
        readonly mode: 'standard';
      };
    }
  | {
      readonly operation: 'clip.render';
      readonly business: MediaBusinessContext;
      readonly request: Extract<MediaRequest, { operation: 'composition.render' }>;
      readonly destination: ClipTarget;
      readonly inputAssetIds: readonly string[];
    }
  | {
      readonly operation: MediaEditOperation;
      readonly business?: MediaBusinessContext;
      readonly request: Extract<MediaRequest, { operation: 'video.trim' | 'frames.extract' }>;
      readonly destination: MediaEditTarget;
      readonly inputAssetIds: readonly string[];
    };

type PreparedImage = {
  readonly operation: RemoteImageOperation;
  readonly history?: ImageBusinessHistory;
  readonly providerPrompt?: string;
  readonly displayPrompt: string | null;
  readonly parameters: Omit<ImageRequestParameters, 'prompt'>;
  readonly sources: readonly FrozenSource[];
  readonly selectedSlots: readonly { positionId: string; assetId: string }[];
  readonly inputAssetIds: readonly string[];
};

export type PreparedExecution =
  | PreparedMediaExecution
  | (PreparedImage & ({ readonly routeTarget: ImageRouteTarget } | { readonly modelRef: string }))
  | {
      readonly operation: 'image.transform';
      readonly sourceAssetId: string;
      readonly assetId: string;
    }
  | {
      readonly operation: 'text.generate';
      readonly binding: ChatSelection;
      readonly bindingFingerprint: string;
      readonly prompt: string | null;
      readonly sources: readonly { readonly nodeId: string; readonly text: string }[];
    };

export type ExecutionOutput = { readonly index: number } & (
  { readonly assetId: string; readonly transcript?: string } | { readonly text: string }
);

export interface ImageRecoveryCheckpoint {
  readonly sequence: number;
  readonly queryAttempt: number;
}
export interface ExecutionRow {
  readonly id: string;
  readonly owner_id: string;
  readonly canvas_id: string;
  readonly node_id: string;
  readonly node_generation: number;
  readonly result_node_id: string | null;
  readonly expected_output_version: number;
  readonly prepared: PreparedExecution;
  readonly operation: CanvasOperation;
  readonly used_inputs: readonly UsedInput[];
  readonly status: CanvasExecutionStatus;
  readonly downstream_id: string | null;
  readonly can_recover: boolean;
  readonly current_can_recover?: boolean;
  readonly recovery_until: Date | null;
  readonly recovery_checkpoint:
    ImageRecoveryCheckpoint | { readonly nativeRevision: string } | null;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly cancel_requested: boolean;
  readonly text_abort_cause: 'user' | 'shutdown' | null;
  readonly model_observation: ModelObservation | null;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly list_order: string;
  readonly outputs?: readonly CanvasResult[];
  readonly lease_id: string | null;
}
