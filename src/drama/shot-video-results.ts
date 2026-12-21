import type { PoolClient } from 'pg';
import { registerAssetHistory } from '../asset-library/history.ts';
import { replaceAssetHolders } from '../asset-library/references.ts';
import { videoRecoverableSQL } from '../generations/video/recovery.ts';
import type { VideoJobView } from '../generations/video/contracts.ts';
import type { DramaVideos, ShotVideoResult, ShotVideoTaskRow } from './shot-video-contracts.ts';
import { aggregateMedia } from './media-dispatch.ts';
import { releaseShotVideoInputs } from './shot-videos.ts';
import { currentMediaShot } from './storyboard-references.ts';
import type { StoryboardStore } from './storyboard-store.ts';

/** Progress owned by the task lock and updated only after each write commits. */
export type ShotVideoTaskProgress = ShotVideoTaskRow & { readonly output: ShotVideoResult[] };

function currentShot(client: PoolClient, task: ShotVideoTaskRow, index: number) {
  const { shotId } = task.input.targets[index]!;
  return currentMediaShot(client, {
    ownerId: task.ownerId,
    projectId: task.projectId,
    setId: task.input.setId,
    shotId,
    expectedRevision: 'any',
  });
}

export class ShotVideoResults {
  private readonly storyboard: StoryboardStore;

  constructor(storyboard: StoryboardStore) {
    this.storyboard = storyboard;
  }

  async start(
    session: PoolClient,
    task: ShotVideoTaskProgress,
    index: number,
    videos: DramaVideos,
  ) {
    const saved = await this.storyboard.db.writeOnSession(session, task.ownerId, async (client) => {
      const current = task.output[index]!;
      const shot = await currentShot(client, task, index);
      return this.persist(
        client,
        task,
        index,
        shot === null
          ? { ...current, status: 'conflicted', errorCode: 'REVISION_CONFLICT', errorMessage: null }
          : { ...current, status: 'processing', errorMessage: null },
        videos,
      );
    });
    task.output[index] = saved;
    return saved.status === 'processing';
  }

  async save(
    session: PoolClient,
    task: ShotVideoTaskProgress,
    index: number,
    result: ShotVideoResult,
    videos: DramaVideos,
    sourceProduced = false,
  ) {
    const saved = await this.storyboard.db.writeOnSession(session, task.ownerId, async (client) => {
      if (sourceProduced) await currentShot(client, task, index);
      return this.persist(client, task, index, result, videos);
    });
    task.output[index] = saved;
  }

  async finish(
    session: PoolClient,
    task: ShotVideoTaskProgress,
    index: number,
    result: ShotVideoResult,
    videos: DramaVideos,
    job: VideoJobView,
    publishHistory: boolean,
  ) {
    const saved = await this.storyboard.db.writeOnSession(session, task.ownerId, async (client) => {
      const shot = await currentShot(client, task, index);
      const outputs = job.outputs.flatMap(({ assetId, status, index: outputIndex }) =>
        assetId !== null && status === 'registered' ? [{ assetId, outputIndex }] : [],
      );
      const { request, generation } = task.input.targets[index]!;
      const { recovery: previous, ...publicResult } = result;
      const observed = new Set(previous?.observedIndexes);
      const fresh = outputs.filter(({ outputIndex }) => !observed.has(outputIndex));
      const candidates =
        shot === null
          ? []
          : await this.storyboard.appendCandidates(
              client,
              task.ownerId,
              shot,
              fresh.map((output) => ({
                ...output,
                mediaType: 'video',
                source: task.input.edit === undefined ? 'generated' : 'edited',
                displayPrompt: task.input.edit === undefined ? request!.parameters.prompt : null,
                generation: generation ? { ...generation, completedAt: job.completedAt } : null,
                taskId: task.id,
              })),
            );
      if (publishHistory && candidates.length > 0) {
        const { context, sourceLabel, sourceSnapshot } = request!.history;
        const { durationSeconds, width, height } = job.outputs[0]!;
        await registerAssetHistory(
          client,
          {
            ownerId: task.ownerId,
            producerKind: 'video',
            businessTaskId: job.id,
            outputIndex: fresh[0]!.outputIndex,
            assetId: fresh[0]!.assetId,
            mediaType: 'video',
            completedAt: job.completedAt ?? job.updatedAt,
            outputKind: 'edit',
            displayPrompt: null,
            transcript: null,
            sourceLabel,
            sourceSnapshot: { ...sourceSnapshot, name: '视频编辑', modelRef: job.modelRef },
            context,
            width,
            height,
            durationSeconds,
          },
          { ownerLocked: true },
        );
      }
      if (shot !== null && candidates.length > 0) await this.storyboard.touchShot(client, shot);
      const attached = [
        ...(previous?.candidates ?? []),
        ...candidates.map(({ id }, position) => ({
          id,
          outputIndex: fresh[position]!.outputIndex,
        })),
      ].sort((first, second) => first.outputIndex - second.outputIndex);
      const conflict = shot === null && outputs.length > 0;
      return this.persist(
        client,
        task,
        index,
        {
          ...publicResult,
          ...(conflict
            ? { status: 'conflicted', errorCode: 'REVISION_CONFLICT', errorMessage: null }
            : {}),
          candidateIds: attached.map(({ id }) => id),
          ...(job.state === 'partial' && job.recovery.available
            ? {
                recovery: {
                  nativeState: job.state,
                  observedIndexes: outputs.map(({ outputIndex }) => outputIndex),
                  candidates: attached,
                },
              }
            : {}),
        },
        videos,
      );
    });
    task.output[index] = saved;
  }

  private async persist(
    client: PoolClient,
    task: ShotVideoTaskRow,
    index: number,
    result: ShotVideoResult,
    videos: DramaVideos,
  ): Promise<ShotVideoResult> {
    const target = task.input.targets[index]!;
    if (
      result.status !== 'pending' &&
      result.status !== 'processing' &&
      (result.status !== 'unknown' || (result.jobId !== null && task.input.edit === undefined))
    ) {
      await releaseShotVideoInputs(client, task, target);
      if (target.request?.history.publish === false && result.jobId && !result.recovery) {
        // A failed edit can still have a recoverable partial native result.
        const terminal = await client.query(
          `SELECT 1 FROM mio_video_jobs j JOIN mio_video_executions e ON e.job_id=j.id
           WHERE j.owner_id=$1 AND j.id=$2 AND e.phase='done' AND NOT (${videoRecoverableSQL})`,
          [task.ownerId, result.jobId],
        );
        if (terminal.rowCount)
          await replaceAssetHolders(
            client,
            task.ownerId,
            [{ type: 'video_output', id: result.jobId, assetIds: [] }],
            undefined,
            { ownerLocked: true },
          );
      }
      if (target.request !== null && result.jobId === null)
        await videos.releaseForBusiness(client, { userId: task.ownerId }, [
          target.request.requestId,
        ]);
    }
    const next = Array.from(task.output);
    next[index] = result;
    const outcome = aggregateMedia(next);
    const state =
      outcome.status === 'pending' || outcome.status === 'processing' ? 'running' : outcome.status;
    const errorCode = state === 'running' ? null : outcome.errorCode;
    await client.query(
      'UPDATE mio_drama_tasks SET state=$2,output=$3,error_code=$4,error_message=$5 WHERE id=$1',
      [task.id, state, JSON.stringify(next), errorCode, outcome.errorMessage],
    );
    return result;
  }
}
