import type { ImageRequestParameters } from '../generations/image/contracts.ts';
import type { ChatSelection, ModelObservation } from '../providers/contracts.ts';
import type { CanvasResult, UsedInput } from './contracts.ts';

export const remoteImageOperations = ['image.generate', 'image.edit', 'image.outpaint'] as const;
export type RemoteImageOperation = (typeof remoteImageOperations)[number];
export type CanvasOperation = RemoteImageOperation | 'image.transform' | 'text.generate';
export type CanvasExecutionStatus =
  'queued' | 'running' | 'succeeded' | 'partial' | 'failed' | 'unknown' | 'cancelled';

interface ExecutionRequestIdentity {
  readonly requestId: string;
  readonly nodeId: string;
  readonly baseRevision: number;
  readonly expectedOutputVersion: number;
}
export type CanvasImageParameters = Omit<ImageRequestParameters, 'prompt' | 'operation'> & {
  readonly prompt?: string;
};
export type ExecutionInput = ExecutionRequestIdentity &
  (
    | {
        readonly operation: RemoteImageOperation;
        readonly modelRef: string;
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
  );

export interface FrozenSource extends UsedInput {
  readonly text: string | null;
  readonly assetId: string | null;
  readonly materialId: string | null;
}

export type PreparedExecution =
  | {
      readonly operation: RemoteImageOperation;
      readonly modelRef: string;
      readonly displayPrompt: string | null;
      readonly parameters: Omit<ImageRequestParameters, 'prompt'>;
      readonly sources: readonly FrozenSource[];
      readonly selectedSlots: readonly { positionId: string; assetId: string }[];
      readonly inputAssetIds: readonly string[];
    }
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
  readonly expected_output_version: number;
  readonly prepared: PreparedExecution;
  readonly operation: CanvasOperation;
  readonly used_inputs: readonly UsedInput[];
  readonly status: CanvasExecutionStatus;
  readonly downstream_id: string | null;
  readonly can_recover: boolean;
  readonly current_can_recover?: boolean;
  readonly recovery_checkpoint: ImageRecoveryCheckpoint | null;
  readonly error_code: string | null;
  readonly cancel_requested: boolean;
  readonly text_abort_cause: 'user' | 'shutdown' | null;
  readonly model_observation: ModelObservation | null;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly list_order: string;
  readonly outputs?: readonly CanvasResult[];
  readonly lease_id: string | null;
}
