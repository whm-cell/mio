import type { PoolClient } from 'pg';
import type { VideoJobView } from '../generations/video/contracts.ts';
import type { DramaVideos, ShotVideoResult, ShotVideoTaskRow } from './shot-video-contracts.ts';
import { releaseShotVideoInputs, videoOutcome } from './shot-videos.ts';
import { currentMediaShot } from './storyboard-references.ts';
import type { StoryboardStore } from './storyboard-store.ts';

function currentShot(client: PoolClient, task: ShotVideoTaskRow, index: number) {
  const { shotId, revision } = task.input.targets[index]!;
  return currentMediaShot(client, {
    ownerId: task.ownerId,
    projectId: task.projectId,
    setId: task.input.setId,
    shotId,
    revision,
  });
}

export class ShotVideoResults {
  private readonly storyboard: StoryboardStore;

  constructor(storyboard: StoryboardStore) {
    this.storyboard = storyboard;
  }

  start(task: ShotVideoTaskRow, index: number, videos: DramaVideos) {
    return this.storyboard.db.write(task.ownerId, async (client) => {
      const current = task.output[index]!;
      const shot = await currentShot(client, task, index);
      await this.persist(
        client,
        task,
        index,
        shot === null
          ? { ...current, status: 'conflicted', errorCode: 'REVISION_CONFLICT' }
          : { ...current, status: 'processing' },
        videos,
      );
      return shot !== null;
    });
  }

  save(
    task: ShotVideoTaskRow,
    index: number,
    result: ShotVideoResult,
    videos: DramaVideos,
    sourceProduced = false,
  ) {
    return this.storyboard.db.write(task.ownerId, async (client) => {
      if (sourceProduced) await currentShot(client, task, index);
      await this.persist(client, task, index, result, videos);
    });
  }

  finish(
    task: ShotVideoTaskRow,
    index: number,
    result: ShotVideoResult,
    videos: DramaVideos,
    job: VideoJobView,
  ) {
    return this.storyboard.db.write(task.ownerId, async (client) => {
      const shot = await currentShot(client, task, index);
      const outputs = job.outputs.flatMap(({ assetId, status, index: outputIndex }) =>
        assetId !== null && status === 'registered' ? [{ assetId, outputIndex }] : [],
      );
      if (shot === null && outputs.length > 0) {
        await this.persist(
          client,
          task,
          index,
          { ...result, status: 'conflicted', errorCode: 'REVISION_CONFLICT' },
          videos,
        );
        return;
      }
      const candidates =
        shot === null
          ? []
          : await this.storyboard.appendCandidates(
              client,
              task.ownerId,
              shot,
              outputs.map((output) => ({
                ...output,
                mediaType: 'video',
                source: 'generated',
                displayPrompt: task.input.targets[index]!.request!.parameters.prompt,
                taskId: task.id,
              })),
            );
      if (shot !== null && candidates.length > 0) await this.storyboard.touchShot(client, shot);
      await this.persist(
        client,
        task,
        index,
        { ...result, candidateIds: candidates.map(({ id }) => id) },
        videos,
      );
    });
  }

  private async persist(
    client: PoolClient,
    task: ShotVideoTaskRow,
    index: number,
    result: ShotVideoResult,
    videos: DramaVideos,
  ) {
    const target = task.input.targets[index]!;
    if (
      result.status !== 'pending' &&
      result.status !== 'processing' &&
      (result.status !== 'unknown' || result.jobId !== null)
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
    const running = outcome.status === 'pending' || outcome.status === 'processing';
    await client.query('UPDATE mio_drama_tasks SET state=$2,output=$3,error_code=$4 WHERE id=$1', [
      task.id,
      running ? 'running' : outcome.status,
      JSON.stringify(next),
      running ? null : outcome.errorCode,
    ]);
  }
}
