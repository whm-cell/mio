import type { LogContext } from '@mio/foundation/logging';
import type { ImageAssetRef, ImageDriver, ImageInput, ImageRouteConfig } from './contracts.ts';
import type {
  AccountCredentialSnapshot,
  ImageAdmissionSnapshot,
  ImageCapabilityMetadata,
} from '../../providers/contracts.ts';
import type { AssetObjectStore } from '../../assets/contracts.ts';
import type { HistoryContext } from '../../asset-library/contracts.ts';

export type ImageRouteTarget =
  | { readonly kind: 'model'; readonly modelRef: string }
  | { readonly kind: 'scene'; readonly sceneKey: string };

export interface FrozenImageCandidate {
  readonly modelName: string;
  readonly modelKey: string;
  readonly modelRef: string;
  readonly modelId: string;
  readonly vendor: string;
  readonly profile: ImageDriver;
  readonly adaptationVersion: number;
  readonly route: ImageRouteConfig;
  readonly input: ImageInput;
  readonly expiresAt: number;
  readonly async?: ImageCapabilityMetadata['async'];
}

type SharedSceneInput = 'prompt' | 'image' | 'images' | 'mask';
export type FrozenSceneCandidate = Omit<FrozenImageCandidate, 'input'> & {
  readonly input: Omit<ImageInput, SharedSceneInput>;
};

export interface FrozenImageSceneRouting {
  readonly sceneKey: string;
  readonly sceneRevision: number;
  readonly candidateIndex: number;
  readonly candidates: readonly FrozenSceneCandidate[];
  readonly requestedAspectRatio?: string;
  /** Older jobs stored the mask on input and omitted the inpaint mode. */
  readonly mask?: ImageAssetRef;
  readonly maskMode?: 'inpaint' | 'erase';
  /** Keep the existing JSONB key for both modes, including in-flight erasures. */
  readonly resolvedErasePrompt?: string;
  /** Present when an internal instruction replaces the user's text. */
  readonly editPrompt?: string;
}

// The upload is still an input for admission limits and asset retention.
export function imageInputsWithMask({ input, sceneRouting }: GenerationRequest): ImageInput {
  return sceneRouting?.mask ? { ...input, mask: sceneRouting.mask } : input;
}

export function freezeSceneCandidate({
  input,
  ...candidate
}: FrozenImageCandidate): FrozenSceneCandidate {
  const { prompt, image, images, mask, ...options } = input;
  void prompt;
  void image;
  void images;
  void mask;
  return { ...candidate, input: options };
}

export function activateSceneCandidate(
  command: GenerationRequest,
  scene: FrozenImageSceneRouting,
  candidateIndex: number,
): GenerationRequest {
  const { profile, route, expiresAt, input } = scene.candidates[candidateIndex]!;
  const { prompt, image, images, mask } = command.input;
  const refs = images ?? (image ? [image] : undefined);
  const edit = input.operation === 'edit' || input.operation === 'outpaint';
  return {
    ...command,
    profile,
    route,
    expiresAt,
    input: {
      ...input,
      prompt,
      ...(refs === undefined
        ? {}
        : edit && refs.length === 1
          ? { image: refs[0]! }
          : { images: refs }),
      ...(edit && mask !== undefined ? { mask } : {}),
    },
    sceneRouting: { ...scene, candidateIndex },
  };
}

export function imageCandidateAdmission(candidate: FrozenImageCandidate | FrozenSceneCandidate) {
  const {
    modelKey,
    modelRef,
    modelId,
    modelName,
    vendor,
    profile,
    adaptationVersion,
    input,
    async,
  } = candidate;
  return {
    modelKey,
    modelRef,
    modelId,
    modelName,
    vendor,
    profile,
    adaptationVersion,
    ...(async === undefined ? {} : { async }),
    operation:
      input.operation === 'outpaint'
        ? 'image.outpaint'
        : input.operation === 'edit'
          ? 'image.edit'
          : 'image.generate',
  };
}

/** Trusted application metadata, never part of the public compute request body. */
export interface ImageBusinessHistory {
  readonly displayPrompt: string | null;
  readonly context: HistoryContext;
  readonly sourceSnapshot: Readonly<Record<string, unknown>>;
  readonly sourceLabel: string;
}

export interface GenerationRequest {
  version: 1;
  type: 'image.request';
  messageId: string;
  jobId: string;
  ownerId: string;
  expiresAt: number;
  profile: ImageDriver;
  route: ImageRouteConfig;
  input: ImageInput;
  readonly sceneRouting?: FrozenImageSceneRouting;
  readonly history?: ImageBusinessHistory;
  /** Only when the provider operation differs from the business action. */
  readonly businessOperation?: 'generate';
  readonly source?: 'workbench';
}

export interface GeneratedObject {
  key: string;
  sizeBytes: number;
  sha256: string;
  etag: string;
  contentType: string;
  width?: number;
  height?: number;
}

export type GenerationObjects = AssetObjectStore;

export interface SavedImage {
  index: number;
  file: string;
  format: 'png' | 'jpeg' | 'webp';
  sizeBytes: number;
  sha256: string;
}

/** No supplier credential is ever written into this recovery document. */
export interface ImageCheckpoint {
  version: 1;
  revision: number;
  jobId: string;
  commandId: string;
  expectedCount: number;
  receivedAll: boolean;
  images: SavedImage[];
  invalidIndices: number[];
  outputs: Record<string, GeneratedObject>;
  attemptedKeys: Record<string, string[]>;
  attempts: number;
  lastRecoverySequence: number;
}

export interface CheckpointRef {
  file: string;
  sha256: string;
  revision: number;
}

export interface GenerationExecution {
  id: string;
  owner_id: string;
  state: string;
  error_code: string | null;
  command: GenerationRequest;
  admitted: Record<string, unknown> &
    Partial<Pick<ImageAdmissionSnapshot, 'providerConfigId' | 'endpoint'>>;
  active_recovery_seq: number;
  upstream_task_id: string | null;
  query_attempt: number;
  async_max_queries: number | null;
  async_deadline: Date | null;
  phase: 'ready' | 'submitting' | 'waiting' | 'querying' | 'materializing' | 'done';
  claim_id: string;
  snapshot: AccountCredentialSnapshot | null;
  checkpoint: CheckpointRef | null;
}

export type ImageQueryDiagnostics = Pick<
  LogContext,
  'httpStatus' | 'upstreamCode' | 'queryOutcome'
>;

export type ImageQueryOutcome = (
  | { state: 'processing' }
  | { state: 'returned' }
  | { state: 'failed'; code: 'IMAGE_QUERY_FAILED' | 'IMAGE_QUERY_LIMIT'; publicMessage?: string }
  | { state: 'unknown'; code: 'IMAGE_QUERY_UNKNOWN' }
  | {
      state: 'retry';
      code: 'IMAGE_QUERY_UNKNOWN' | 'IMAGE_DOWNLOAD_FAILED' | 'IMAGE_STORAGE_UNAVAILABLE';
    }
) &
  ImageQueryDiagnostics;
