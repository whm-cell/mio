import type { PoolClient } from 'pg';
import { registerAssetHistory } from '../asset-library/history.ts';
import type { VideoJobView } from '../generations/video/contracts.ts';
import type { DramaVideos, ShotVideoResult, ShotVideoTaskRow } from './shot-video-contracts.ts';
import { releaseShotVideoInputs, videoOutcome } from './shot-videos.ts';
import { currentMediaShot } from './storyboard-references.ts';
import type { StoryboardStore } from './storyboard-store.ts';

/** Progress owned by the task lock and updated only after each write commits. */
export type ShotVideoTaskProgress = ShotVideoTaskRow & { readonly output: ShotVideoResult[] };

function currentShot(client: PoolClient, task: ShotVideoTaskRow, index: number) {
  const { shotId, revision } = task.input.targets[index]!;
  return currentMediaShot(client, {
    ownerId: task.ownerId,
    projectId: task.projectId,
    setId: task.input.setId,
    shotId,
    revision: task.output[index]!.recovery?.shotRevision ?? revision,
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
          ? { ...current, status: 'conflicted', errorCode: 'REVISION_CONFLICT' }
          : { ...current, status: 'processing' },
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
                displayPrompt:
                  task.input.edit === undefined
                    ? task.input.targets[index]!.request!.parameters.prompt
                    : null,
                taskId: task.id,
              })),
            );
      if (publishHistory && candidates.length > 0) {
        const { context, sourceLabel, sourceSnapshot } =
          task.input.targets[index]!.request!.history;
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
      const currentRevision =
        shot !== null && candidates.length > 0
          ? await this.storyboard.touchShot(client, shot)
          : (previous?.shotRevision ?? task.input.targets[index]!.revision);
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
          ...(conflict ? { status: 'conflicted', errorCode: 'REVISION_CONFLICT' } : {}),
          candidateIds: attached.map(({ id }) => id),
          ...(job.state === 'partial' && job.recovery.available
            ? {
                recovery: {
                  shotRevision: currentRevision,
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
      if (target.request !== null && result.jobId === null)
        await videos.releaseForBusiness(client, { userId: task.ownerId }, [
          target.request.requestId,
        ]);
    }
    const next = Array.from(task.output);
    next[index] = result;
    const outcome = videoOutcome(next);
    const state =
      outcome.status === 'pending' || outcome.status === 'processing' ? 'running' : outcome.status;
    const errorCode = state === 'running' ? null : outcome.errorCode;
    await client.query('UPDATE mio_drama_tasks SET state=$2,output=$3,error_code=$4 WHERE id=$1', [
      task.id,
      state,
      JSON.stringify(next),
      errorCode,
    ]);
    return result;
  }
}
