import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { markHistorySourceDeleted } from '../asset-library/history.ts';
import { shotHistoryContext, syncShotImageInputs } from './shot-media-plan.ts';
import { syncShotAudio } from './shot-media.ts';
import type {
  MediaDispatch,
  ShotAudioResult,
  ShotAudioTarget,
  ShotImageResult,
  ShotImageTarget,
  ShotMediaResult,
  ShotMediaTaskRow,
} from './shot-media-contracts.ts';
import type { StoryboardStore } from './storyboard-store.ts';
import type { ShotRow } from './storyboard-contracts.ts';
import type { DramaImages } from './subject-images.ts';

type ShotPosition = Pick<ShotRow, 'id' | 'projectId' | 'episodeId' | 'setId' | 'revision'>;
type ImageReceipt = Awaited<ReturnType<DramaImages['getImage']>>;
type Outcome = Pick<MediaDispatch, 'status' | 'errorCode'>;

function aggregate(items: readonly Outcome[]): Outcome {
  const precedence = ['processing', 'pending', 'unknown', 'conflicted', 'failed'] as const;
  for (const status of precedence) {
    const item = items.find((value) => value.status === status);
    if (item !== undefined) return { status, errorCode: item.errorCode };
  }
  return { status: 'succeeded', errorCode: null };
}

async function currentShot(
  client: PoolClient,
  task: ShotMediaTaskRow,
  target: ShotImageTarget | ShotAudioTarget,
): Promise<ShotPosition | null> {
  const shot = (
    await client.query<ShotPosition & { readonly isCurrent: boolean; readonly active: boolean }>(
      `SELECT s.id,s.project_id AS "projectId",v.episode_id AS "episodeId",s.set_id AS "setId",
        s.revision,v.is_current AS "isCurrent",(p.status='active') AS active
       FROM mio_drama_shots s JOIN mio_drama_storyboard_sets v ON v.id=s.set_id
       JOIN mio_drama_projects p ON p.id=s.project_id
       WHERE s.owner_id=$1 AND s.project_id=$2 AND s.id=$3 FOR UPDATE OF s`,
      [task.ownerId, task.projectId, target.shotId],
    )
  ).rows[0];
  if (shot === undefined) {
    await markHistorySourceDeleted(
      client,
      task.ownerId,
      shotHistoryContext(task.projectId, target.shotId),
    );
    return null;
  }
  return shot.active &&
    shot.isCurrent &&
    shot.setId === task.input.setId &&
    shot.revision === target.revision
    ? shot
    : null;
}

export class ShotMediaResults {
  private readonly storyboards: StoryboardStore;

  constructor(storyboards: StoryboardStore) {
    this.storyboards = storyboards;
  }

  start(
    task: ShotMediaTaskRow,
    progress: readonly ShotMediaResult[],
    index: number,
    result: ShotMediaResult,
  ) {
    return this.storyboards.db.write(task.ownerId, async (client) => {
      const shot = await currentShot(client, task, task.input.targets[index]!);
      return this.persist(
        client,
        task,
        progress,
        index,
        shot === null
          ? { ...progress[index]!, status: 'conflicted', errorCode: 'REVISION_CONFLICT' }
          : result,
      );
    });
  }

  save(
    task: ShotMediaTaskRow,
    progress: readonly ShotMediaResult[],
    index: number,
    result: ShotMediaResult,
    produced?: ShotImageTarget,
  ) {
    return this.storyboards.db.write(task.ownerId, async (client) => {
      // Materialization can publish history before the image job reaches a final state.
      if (produced !== undefined) await currentShot(client, task, produced);
      return this.persist(client, task, progress, index, result);
    });
  }

  finishImage(
    task: ShotMediaTaskRow,
    progress: readonly ShotMediaResult[],
    index: number,
    target: ShotImageTarget,
    result: ShotImageResult,
    job: ImageReceipt,
  ) {
    return this.storyboards.db.write(task.ownerId, async (client) => {
      const shot = await currentShot(client, task, target);
      const candidates =
        shot === null
          ? []
          : await this.storyboards.appendCandidates(
              client,
              task.ownerId,
              shot,
              job.outputs.map((output) => ({
                assetId: output.assetId,
                mediaType: 'image',
                source: task.action === 'shot_image_edit' ? 'edited' : 'generated',
                displayPrompt: target.history.displayPrompt,
                taskId: task.id,
                outputIndex: output.index,
              })),
            );
      if (shot !== null && candidates.length !== 0) await this.storyboards.touchShot(client, shot);
      const candidateIds = candidates.map(({ id }) => id);
      const next: ShotImageResult =
        job.outputs.length > 0 && shot === null
          ? { ...result, status: 'conflicted', errorCode: 'REVISION_CONFLICT' }
          : { ...result, candidateIds };
      return this.persist(client, task, progress, index, next);
    });
  }

  finishAudio(
    task: ShotMediaTaskRow,
    progress: readonly ShotMediaResult[],
    index: number,
    target: ShotAudioTarget,
    result: ShotAudioResult,
  ) {
    return this.storyboards.db.write(task.ownerId, async (client) => {
      const outcome = aggregate(result.lines);
      const ready = result.lines.filter((line) => line.status === 'succeeded');
      if (ready.length === 0)
        return this.persist(client, task, progress, index, { ...result, ...outcome });
      const shot = await currentShot(client, task, target);
      if (shot === null)
        return this.persist(client, task, progress, index, {
          ...result,
          status: 'conflicted',
          errorCode: 'REVISION_CONFLICT',
        });
      const clips = ready.map((line) => {
        const input = target.lines[line.dialogueIndex]!;
        return {
          id: createId(),
          assetId: line.assetId,
          durationMs: line.durationMs,
          dialogueIndex: line.dialogueIndex,
          voiceRef: input.voiceRef,
          transcript: input.text,
        };
      });
      await client.query(
        `INSERT INTO mio_drama_shot_audio_clips(id,owner_id,project_id,shot_id,asset_id,task_id,output_index,
          dialogue_index,voice_ref,transcript,duration_ms)
         SELECT id,$1,$2,$3,"assetId",$4,"dialogueIndex","dialogueIndex","voiceRef",transcript,"durationMs"
         FROM jsonb_to_recordset($5::jsonb) AS line(id uuid,"assetId" uuid,"dialogueIndex" integer,
          "voiceRef" uuid,transcript text,"durationMs" integer)`,
        [task.ownerId, task.projectId, shot.id, task.id, JSON.stringify(clips)],
      );
      await syncShotAudio(client, task.ownerId, shot);
      await this.storyboards.touchShot(client, shot);
      const byDialogue = new Map(clips.map((clip) => [clip.dialogueIndex, clip.id]));
      return this.persist(client, task, progress, index, {
        ...result,
        ...outcome,
        lines: result.lines.map((line) => ({
          ...line,
          clipId: byDialogue.get(line.dialogueIndex) ?? null,
        })),
      });
    });
  }

  private async persist(
    client: PoolClient,
    task: ShotMediaTaskRow,
    progress: readonly ShotMediaResult[],
    index: number,
    result: ShotMediaResult,
  ) {
    const next = Array.from(progress);
    next[index] = result;
    const outcome = aggregate(next);
    const running = outcome.status === 'pending' || outcome.status === 'processing';
    if (!running) await syncShotImageInputs(client, task, true);
    await client.query('UPDATE mio_drama_tasks SET state=$2,output=$3,error_code=$4 WHERE id=$1', [
      task.id,
      running ? 'running' : outcome.status,
      JSON.stringify(next),
      running ? null : outcome.errorCode,
    ]);
    return next;
  }
}
