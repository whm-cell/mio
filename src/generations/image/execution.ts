import type { LogContext } from '@mio/foundation/logging';
import type { ImageDriver, ImageInput, ImageRouteConfig } from './contracts.ts';
import type { ImageAdmissionSnapshot } from '../../providers/contracts.ts';
import type { AssetObjectStore } from '../../assets/contracts.ts';
import type { HistoryContext } from '../../asset-library/contracts.ts';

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
  readonly history?: ImageBusinessHistory;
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
  admitted: Record<string, unknown>;
  active_recovery_seq: number;
  upstream_task_id: string | null;
  query_attempt: number;
  async_max_queries: number | null;
  async_deadline: Date | null;
  phase: 'ready' | 'submitting' | 'waiting' | 'querying' | 'materializing' | 'done';
  claim_id: string;
  snapshot: ImageAdmissionSnapshot | null;
  checkpoint: CheckpointRef | null;
}

export type ImageQueryDiagnostics = Pick<
  LogContext,
  'httpStatus' | 'upstreamCode' | 'queryOutcome'
>;

export type ImageQueryOutcome = (
  | { state: 'processing' }
  | { state: 'returned' }
  | { state: 'failed'; code: 'IMAGE_QUERY_FAILED' | 'IMAGE_QUERY_LIMIT' }
  | { state: 'unknown'; code: 'IMAGE_QUERY_UNKNOWN' }
  | {
      state: 'retry';
      code: 'IMAGE_QUERY_UNKNOWN' | 'IMAGE_DOWNLOAD_FAILED' | 'IMAGE_STORAGE_UNAVAILABLE';
    }
) &
  ImageQueryDiagnostics;
