import { createId } from '@mio/foundation/identifiers';
import type { VideoExecution } from './execution.ts';
import type { VideoExecutionStore } from './execution-store.ts';
import {
  MAX_INFLIGHT_CHUNKS,
  planSubtitleChunks,
  subtitleBatchSize,
  subtitleTargetSeconds,
  type SubtitleChunk,
  type SubtitlePipeline,
} from './subtitle-chunks.ts';
import { resultMedia, videoSeconds, type UpscaleMedia } from './upscale.ts';

async function processChunks(
  store: VideoExecutionStore,
  media: UpscaleMedia,
  row: VideoExecution,
  pipeline: SubtitlePipeline,
) {
  const { chunks, source } = pipeline;
  let awaitingReceipt = false;
  const running = chunks.filter((chunk) => chunk.state === 'child_running');
  if (running.length) {
    const jobs = await store.subtitleChildren(
      row.id,
      running.map((chunk) => chunk.childJobId),
    );
    for (const chunk of running) {
      const child = jobs.get(chunk.childJobId)!;
      if (child.state === 'completed' && child.staged) {
        chunks[chunk.index] = { ...chunk, state: 'staged_verified', stagedAssetId: child.staged };
      } else if (child.awaiting_receipt) {
        awaitingReceipt = true;
        continue;
      } else if (child.state === 'unknown' || child.error_code === 'VIDEO_QUERY_LIMIT') {
        chunks[chunk.index] = { ...chunk, state: 'failed', errorCode: 'VIDEO_SUBMISSION_UNKNOWN' };
      } else if (
        [
          'rejected',
          'failed',
          'cancelled',
          'materialization_failed',
          'completed',
          'partial',
        ].includes(child.state)
      ) {
        chunks[chunk.index] = {
          ...chunk,
          state: 'failed',
          errorCode:
            child.state === 'completed' || child.state === 'partial'
              ? 'VIDEO_UPSCALE_OUTPUT_INVALID'
              : child.error_code!,
        };
      } else continue;
      return store.saveSubtitle(row, pipeline);
    }
  }

  if (awaitingReceipt) return store.release(row);
  const failed = chunks.find((chunk) => chunk.state === 'failed');
  const slicing = chunks.filter((chunk) => chunk.state === 'slicing');
  if (!failed && running.length + slicing.length < MAX_INFLIGHT_CHUNKS) {
    const next = chunks.find((chunk) => chunk.state === 'pending');
    if (next) {
      chunks[next.index] = { ...next, state: 'slicing' };
      return store.saveSubtitle(row, pipeline);
    }
  }

  for (const chunk of slicing) {
    let assetId = chunk.sliceAssetId;
    if (!assetId) {
      const slice = await resultMedia(
        media,
        row.owner_id,
        {
          requestId: chunk.sliceRequestId,
          operation: 'video.slice',
          inputs: [{ assetId: row.command.inputSnapshot[0]!.assetId }],
          parameters: {
            startSeconds: source.start + chunk.startSec,
            endSeconds: source.start + chunk.endSec,
            fps: source.fps,
          },
        },
        { subtitleParentId: row.id },
      );
      if (slice === null) continue;
      if (slice === 'failed') {
        chunks[chunk.index] = {
          ...chunk,
          state: 'failed',
          errorCode: 'VIDEO_UPSCALE_POSTPROCESS_FAILED',
        };
        return store.saveSubtitle(row, pipeline);
      }
      assetId = slice.outputs[0]!.assetId;
    }
    // Let in-flight slices register their holders before the failed parent settles.
    if (failed) {
      chunks[chunk.index] = { ...chunk, state: 'pending', sliceAssetId: assetId };
      return store.saveSubtitle(row, pipeline);
    }
    const child: SubtitleChunk = {
      ...chunk,
      state: 'child_running',
      sliceAssetId: assetId,
      childJobId: createId(),
    };
    chunks[chunk.index] = child;
    return store.saveSubtitle(row, pipeline, child);
  }
  if (running.length || slicing.length) return store.release(row);
  if (failed) {
    const unknown = chunks.some(
      (chunk) => chunk.state === 'failed' && chunk.errorCode === 'VIDEO_SUBMISSION_UNKNOWN',
    );
    await store.terminal(
      row,
      unknown ? 'unknown' : 'failed',
      unknown ? 'VIDEO_SUBMISSION_UNKNOWN' : failed.errorCode,
      null,
    );
    return;
  }

  const inputs = chunks.map((chunk) => {
    if (chunk.state !== 'staged_verified') throw new Error('VIDEO_CHECKPOINT_INVALID');
    return chunk.stagedAssetId;
  });
  return store.saveSubtitle(row, {
    stage: 'concatenating',
    source,
    chunks,
    inputs,
    level: 0,
    offset: 0,
    outputs: [],
    requestId: createId(),
  });
}

async function concatenate(
  store: VideoExecutionStore,
  media: UpscaleMedia,
  row: VideoExecution,
  pipeline: Extract<SubtitlePipeline, { stage: 'concatenating' }>,
) {
  const { source, chunks, level, offset, inputs, outputs } = pipeline;
  const { width, height, fps } = source;
  const end = offset + subtitleBatchSize(inputs.length - offset);
  const parameters =
    level === 0
      ? {
          width,
          height,
          fps,
          streamCopy: false,
          targetDurations: chunks
            .slice(offset, end)
            .map((chunk) => subtitleTargetSeconds(chunk, fps)),
        }
      : { width, height, fps, streamCopy: true };
  const batch = await resultMedia(
    media,
    row.owner_id,
    {
      requestId: pipeline.requestId,
      operation: 'video.concat',
      inputs: inputs.slice(offset, end).map((assetId) => ({ assetId })),
      parameters,
    },
    { subtitleParentId: row.id },
  );
  if (batch === null) return store.release(row);
  if (batch === 'failed') {
    await store.terminal(row, 'failed', 'VIDEO_UPSCALE_POSTPROCESS_FAILED', null);
    return;
  }
  const file = batch.outputs[0]!;
  outputs.push(file.assetId);
  const requestId = createId();
  if (end < inputs.length) return store.saveSubtitle(row, { ...pipeline, offset: end, requestId });
  if (outputs.length > 1)
    return store.saveSubtitle(row, {
      ...pipeline,
      level: level + 1,
      inputs: outputs,
      offset: 0,
      outputs: [],
      requestId,
    });
  return store.saveSubtitle(row, {
    stage: source.hasAudio ? 'remuxing' : 'verifying_final',
    source,
    chunks,
    requestId,
    video: { ...file, mediaJobId: batch.jobId },
  });
}

// Every dispatch uses the ID from the last committed checkpoint. Pending work
// yields its claim to the existing executor; no polling loop holds a slot.
export async function advanceSubtitlePipeline(
  store: VideoExecutionStore,
  media: UpscaleMedia,
  row: VideoExecution,
  pipeline: SubtitlePipeline,
  stop: AbortSignal,
) {
  const { source, requestId } = pipeline;
  const original = { assetId: row.command.inputSnapshot[0]!.assetId };
  switch (pipeline.stage) {
    case 'detecting_scenes': {
      const detected = await resultMedia(media, row.owner_id, {
        operation: 'scenes.detect',
        requestId,
        inputs: [original],
        parameters: { subtitleRemoval: true },
      });
      if (detected === null) return store.release(row);
      if (detected === 'failed') {
        await store.terminal(row, 'failed', 'VIDEO_UPSCALE_SOURCE_INVALID', null);
        return;
      }
      const cuts = detected.data.scenes!.map((t) => t - source.start);
      const chunks = planSubtitleChunks(source.durationSeconds, cuts).map((segment, index) => ({
        ...segment,
        index,
        state: 'pending' as const,
        sliceRequestId: createId(),
        childRequestId: createId(),
      }));
      return store.saveSubtitle(row, { stage: 'processing_chunks', source, chunks, requestId });
    }
    case 'processing_chunks':
      return processChunks(store, media, row, pipeline);
    case 'concatenating':
      return concatenate(store, media, row, pipeline);
    case 'remuxing': {
      const remux = await resultMedia(
        media,
        row.owner_id,
        {
          operation: 'audio.remux',
          requestId,
          inputs: [{ assetId: pipeline.video.assetId }, original],
          parameters: { sourceDurationSeconds: source.durationSeconds, subtitleRemoval: true },
        },
        { subtitleParentId: row.id },
      );
      if (remux === null) return store.release(row);
      if (remux === 'failed') {
        await store.terminal(row, 'failed', 'VIDEO_UPSCALE_POSTPROCESS_FAILED', null);
        return;
      }
      return store.saveSubtitle(row, {
        ...pipeline,
        stage: 'verifying_final',
        requestId: createId(),
        video: { ...remux.outputs[0]!, mediaJobId: remux.jobId },
      });
    }
    case 'verifying_final': {
      const { video } = pipeline;
      const result = await resultMedia(media, row.owner_id, {
        operation: 'media.probe',
        requestId,
        inputs: [{ assetId: video.assetId }],
        parameters: { sourceRanges: true, subtitleRemoval: true },
      });
      if (result === null) return store.release(row);
      const probe = result === 'failed' ? undefined : result.data.probe;
      const seconds = videoSeconds(probe);
      if (
        !seconds ||
        Math.abs(Number((seconds - source.durationSeconds).toFixed(6))) > 0.35 ||
        probe?.width !== source.width ||
        probe.height !== source.height ||
        probe.hasAudio !== source.hasAudio
      ) {
        await store.terminal(row, 'failed', 'VIDEO_UPSCALE_OUTPUT_INVALID', null);
        return;
      }
      const published = await store.writeOutput(
        row,
        0,
        {
          ...video,
          index: 0,
          width: source.width,
          height: source.height,
          durationMs: Math.round(seconds * 1000),
          hasAudio: source.hasAudio,
        },
        stop,
      );
      if (published) return store.terminal(row, 'completed', null, null, stop);
    }
  }
}
