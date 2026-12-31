import { MEDIA_VERSION } from '@mio/compute-contracts';
import { sha256Utf8 } from '@mio/foundation/hash';
import { HttpError } from '@mio/foundation/errors';
import type { HistoryContext, HistoryRegistration } from '../../asset-library/contracts.ts';
import type {
  MediaCommand,
  MediaData,
  MediaFile,
  MediaInputSnapshot,
  MediaOperation,
  MediaRequest,
  WorkerResourceClass,
} from '@mio/compute-contracts';

export type MediaCommandLane = WorkerResourceClass | 'control';
export class MediaError extends HttpError<string> {}
export type MediaBusinessRequest = Extract<
  MediaRequest,
  {
    operation:
      | 'frames.extract'
      | 'video.trim'
      | 'video.slice'
      | 'video.concat'
      | 'scenes.detect'
      | 'composition.render'
      | 'audio.trim'
      | 'audio.speed'
      | 'audio.waveform'
      | 'audio.remux'
      | 'media.probe';
  }
>;

interface PublishedMediaContext {
  readonly context: NonNullable<HistoryRegistration['context']>;
  readonly output:
    | { readonly role: 'primary' }
    | { readonly role: 'audio' }
    | { readonly role: 'frame'; readonly name: 'frame-0.jpg' | 'frame-1.jpg' };
  readonly sourceLabel: string;
  readonly sourceSnapshot: Readonly<Record<string, unknown>>;
}

export type MediaBusinessContext =
  | PublishedMediaContext
  | { readonly context?: HistoryContext; readonly output: null; readonly clipExportId?: string }
  // The owning video job publishes its final file with the original request and measurements.
  | {
      readonly context?: never;
      readonly publish: false;
      readonly clipExportId?: string;
      readonly subtitleParentId?: string;
      readonly settleInvalidManifest?: true;
      readonly output: { readonly role: 'primary' };
    };

export interface MediaJobRow {
  id: string;
  owner_id: string;
  request_id: string;
  request_hash: string;
  operation: MediaOperation;
  parameters: MediaRequest['parameters'];
  inputs: MediaInputSnapshot[];
  business_context: MediaBusinessContext | null;
  profile: MediaCommand['profile'];
  state:
    | 'accepted'
    | 'queued'
    | 'running'
    | 'reconciling'
    | 'cancel_requested'
    | 'succeeded'
    | 'failed'
    | 'cancelled';
  attempt: 1 | 2 | 3;
  attempt_id: string;
  command_id: string;
  cancel_requested: boolean;
  error_code: string | null;
  stage: string | null;
  progress: number;
  data: MediaData;
  created_at: Date;
  updated_at: Date;
}
export interface MediaJobViewRow extends MediaJobRow {
  outputs: {
    assetId: string;
    name: string;
    role: MediaFile['role'];
    contentType: string;
    sizeBytes: number;
  }[];
}
export interface MediaInputRow {
  id: string;
  raw_key: string;
  size_bytes: string;
  source_etag: string | null;
}
/** Object key order has no application meaning; input and timeline array order does. */
export function canonicalMedia(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalMedia).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return (
      '{' +
      Object.keys(record)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canonicalMedia(record[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}
export function mediaRequestHash(request: MediaRequest, business?: MediaBusinessContext): string {
  return sha256Utf8(
    canonicalMedia({
      operation: request.operation,
      inputs: request.inputs,
      parameters: request.parameters,
      ...(business === undefined ? {} : { business }),
    }),
  );
}
export function businessOutput(
  file: Pick<MediaFile, 'role' | 'name' | 'contentType'>,
  { output }: MediaBusinessContext,
): boolean {
  if (output === null) return false;
  if (output.role === 'audio') return file.role === 'audio' && file.contentType === 'audio/mpeg';
  if (output.role === 'primary')
    return file.role === 'primary' && file.contentType.startsWith('video/');
  return (
    file.role === 'frame' && file.name === output.name && file.contentType.startsWith('image/')
  );
}

export function mediaCommand(job: MediaJobRow): MediaCommand {
  return {
    version: MEDIA_VERSION,
    type: 'media.request',
    messageId: job.command_id,
    jobId: job.id,
    attemptId: job.attempt_id,
    attempt: job.attempt,
    profile: job.profile,
    operation: job.operation,
    parameters: job.parameters,
    inputs: job.inputs,
  } as MediaCommand;
}
export function mediaTerminal(job: Pick<MediaJobRow, 'state'>): boolean {
  return ['succeeded', 'failed', 'cancelled'].includes(job.state);
}
