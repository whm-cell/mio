import { VIDEO_CONCAT_MAX_INPUTS } from '@mio/compute-contracts';

const MIN_CHUNK_SEC = 3.2;
const MAX_CHUNK_SEC = 14.5;
const OVERLAP = 0;
export const MAX_INFLIGHT_CHUNKS = 2;

interface Segment {
  readonly startSec: number;
  readonly endSec: number;
}

// Scene metadata is already ordered by the manifest parser. A single cursor also
// handles the unsampled tail after the detector's 4096th cut.
export function planSubtitleChunks(durationSeconds: number, sceneTimestamps: readonly number[]) {
  if (!Number.isFinite(durationSeconds) || durationSeconds < MIN_CHUNK_SEC)
    throw new RangeError('VIDEO_UPSCALE_DURATION_UNSUPPORTED');
  const chunks: Segment[] = [];
  let startSec = 0;
  let cursor = 0;
  while (durationSeconds - startSec > MAX_CHUNK_SEC) {
    let endSec: number | undefined;
    while (
      cursor < sceneTimestamps.length &&
      sceneTimestamps[cursor]! - startSec <= MAX_CHUNK_SEC
    ) {
      const cut = sceneTimestamps[cursor++]!;
      if (cut - startSec >= MIN_CHUNK_SEC && durationSeconds - cut >= MIN_CHUNK_SEC) endSec = cut;
    }
    if (endSec === undefined) {
      // No legal cut. Divide a long shot before packing its final part with
      // the next shot, so a tiny tail cannot move all the earlier boundaries.
      const next = sceneTimestamps[cursor];
      const end = next !== undefined && next < durationSeconds ? next : durationSeconds;
      const length = end - startSec;
      const count = Math.ceil(length / MAX_CHUNK_SEC);
      const first = startSec;
      for (let i = 1; i < count; i++) {
        const boundary = first + (length * i) / count;
        chunks.push({ startSec, endSec: boundary });
        startSec = boundary;
      }
      if (end < durationSeconds && durationSeconds - end < MIN_CHUNK_SEC) {
        const remaining = durationSeconds - startSec;
        endSec = remaining > MAX_CHUNK_SEC ? startSec + remaining / 2 : durationSeconds;
      } else endSec = end;
    }
    chunks.push({ startSec, endSec });
    startSec = endSec - OVERLAP;
  }
  if (startSec < durationSeconds) chunks.push({ startSec, endSec: durationSeconds });
  return chunks;
}

// Round absolute cuts across every batch. A verified child must cover the
// same frame budget the leaf encoder will request.
export function subtitleTargetSeconds(segment: Segment, fps: number) {
  const frame = (seconds: number) => Math.ceil(seconds * fps - 0.000001);
  return (frame(segment.endSec) - frame(segment.startSec)) / fps;
}

// Leave two for the last batch rather than an unnormalized singleton.
export function subtitleBatchSize(remaining: number) {
  return remaining === VIDEO_CONCAT_MAX_INPUTS + 1
    ? VIDEO_CONCAT_MAX_INPUTS - 1
    : Math.min(VIDEO_CONCAT_MAX_INPUTS, remaining);
}

export type SubtitleChunk = Segment & {
  readonly index: number;
  readonly sliceRequestId: string;
  readonly childRequestId: string;
} & (
    | { state: 'pending' | 'slicing'; sliceAssetId?: string }
    | { state: 'child_running'; sliceAssetId: string; childJobId: string }
    | { state: 'staged_verified'; sliceAssetId: string; childJobId: string; stagedAssetId: string }
    | { state: 'failed'; sliceAssetId?: string; childJobId?: string; errorCode: string }
  );

export interface SubtitleSource {
  start: number;
  durationSeconds: number;
  hasAudio: boolean;
  width: number;
  height: number;
  fps: number;
}

interface StitchedVideo {
  assetId: string;
  mediaJobId: string;
  contentType: string;
  sizeBytes: number;
}

export type SubtitlePipeline = {
  source: SubtitleSource;
  chunks: SubtitleChunk[];
  requestId: string;
} & (
  | { stage: 'detecting_scenes' }
  | { stage: 'processing_chunks' }
  | { stage: 'concatenating'; level: number; inputs: string[]; offset: number; outputs: string[] }
  | { stage: 'remuxing' | 'verifying_final'; video: StitchedVideo }
);
