import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { aggregateMedia } from './media-dispatch.ts';
import { syncShotImageInputs } from './shot-media-plan.ts';
import { currentMediaShot } from './storyboard-references.ts';
import { syncShotAudio } from './shot-media.ts';
import type {
  ShotAudioResult,
  ShotAudioTarget,
  ShotImageResult,
  ShotImageTarget,
  ShotMediaResult,
  ShotMediaTaskRow,
} from './shot-media-contracts.ts';
import type { StoryboardStore } from './storyboard-store.ts';
import type { DramaImages } from './subject-images.ts';

type ImageReceipt = Awaited<ReturnType<DramaImages['getBusinessImage']>>;

function currentShot(
  client: PoolClient,
  task: ShotMediaTaskRow,
  target: ShotImageTarget | ShotAudioTarget,
) {
  return currentMediaShot(client, {
    ownerId: task.ownerId,
    projectId: task.projectId,
    setId: task.input.setId,
    shotId: target.shotId,
    expectedRevision: target.kind === 'audio' ? target.revision : 'any',
  });
}

export class ShotMediaResults {
  private readonly storyboards: StoryboardStore;

  constructor(storyboards: StoryboardStore) {
    this.storyboards = storyboards;
  }

  start(
    session: PoolClient,
    task: ShotMediaTaskRow,
    progress: readonly ShotMediaResult[],
    index: number,
    result: ShotMediaResult,
  ) {
    return this.storyboards.db.writeOnSession(session, task.ownerId, async (client) => {
      const shot = await currentShot(client, task, task.input.targets[index]!);
      return this.persist(
        client,
        task,
        progress,
        index,
        shot === null
          ? {
              ...progress[index]!,
              status: 'conflicted',
              errorCode: 'REVISION_CONFLICT',
              errorMessage: null,
            }
          : result,
      );
    });
  }

  save(
    session: PoolClient,
    task: ShotMediaTaskRow,
    progress: readonly ShotMediaResult[],
    index: number,
    result: ShotMediaResult,
    produced?: ShotImageTarget,
  ) {
    return this.storyboards.db.writeOnSession(session, task.ownerId, async (client) => {
      // Materialization can publish history before the image job reaches a final state.
      if (produced !== undefined) await currentShot(client, task, produced);
      return this.persist(client, task, progress, index, result);
    });
  }

  finishImage(
    session: PoolClient,
    task: ShotMediaTaskRow,
    progress: readonly ShotMediaResult[],
    index: number,
    target: ShotImageTarget,
    result: ShotImageResult,
    job: ImageReceipt,
  ) {
    return this.storyboards.db.writeOnSession(session, task.ownerId, async (client) => {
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
                generation:
                  target.references === undefined
                    ? null
                    : {
                        ...job.execution,
                        completedAt: output.completedAt,
                        references: target.references,
                      },
              })),
            );
      if (shot !== null && candidates.length !== 0) await this.storyboards.touchShot(client, shot);
      const candidateIds = candidates.map(({ id }) => id);
      const next: ShotImageResult =
        job.outputs.length > 0 && shot === null
          ? { ...result, status: 'conflicted', errorCode: 'REVISION_CONFLICT', errorMessage: null }
          : { ...result, candidateIds };
      return this.persist(client, task, progress, index, next);
    });
  }

  finishAudio(
    session: PoolClient,
    task: ShotMediaTaskRow,
    progress: readonly ShotMediaResult[],
    index: number,
    target: ShotAudioTarget,
    result: ShotAudioResult,
  ) {
    return this.storyboards.db.writeOnSession(session, task.ownerId, async (client) => {
      const outcome = aggregateMedia(result.lines);
      const ready = result.lines.filter((line) => line.status === 'succeeded');
      if (ready.length === 0)
        return this.persist(client, task, progress, index, { ...result, ...outcome });
      const shot = await currentShot(client, task, target);
      if (shot === null)
        return this.persist(client, task, progress, index, {
          ...result,
          status: 'conflicted',
          errorCode: 'REVISION_CONFLICT',
          errorMessage: null,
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
          speed: line.speed ?? null,
          dialogueSpeed: input.speed ?? null,
        };
      });
      // Retire copied takes only where a new clip landed. A real voice override stays explicit.
      await client.query(
        `WITH inserted AS (
           INSERT INTO mio_drama_shot_audio_clips(id,owner_id,project_id,shot_id,asset_id,task_id,output_index,
             dialogue_index,voice_ref,transcript,duration_ms,speed,dialogue_speed)
           SELECT id,$1,$2,$3,"assetId",$4,"dialogueIndex","dialogueIndex","voiceRef",transcript,"durationMs",speed,"dialogueSpeed"
           FROM jsonb_to_recordset($5::jsonb) AS line(id uuid,"assetId" uuid,"dialogueIndex" integer,
             "voiceRef" uuid,transcript text,"durationMs" integer,speed double precision,"dialogueSpeed" double precision)
           RETURNING dialogue_index
         )
         UPDATE mio_drama_shots s SET dialogues=(
           SELECT jsonb_agg(CASE
             WHEN i.dialogue_index IS NULL THEN line
             WHEN line->'voiceRef'='null'::jsonb THEN line - 'voiceRef' - 'frozenAudioAssetId'
             ELSE line - 'frozenAudioAssetId'
           END ORDER BY ord)
           FROM jsonb_array_elements(s.dialogues) WITH ORDINALITY AS d(line,ord)
           LEFT JOIN inserted i ON i.dialogue_index=ord-1
         )
         WHERE s.id=$3 AND s.owner_id=$1 AND EXISTS (
           SELECT 1 FROM inserted WHERE s.dialogues->dialogue_index ? 'frozenAudioAssetId'
             OR s.dialogues->dialogue_index->'voiceRef'='null'::jsonb
         )`,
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
    const outcome = aggregateMedia(next);
    const running = outcome.status === 'pending' || outcome.status === 'processing';
    if (!running) await syncShotImageInputs(client, task, true);
    await client.query(
      'UPDATE mio_drama_tasks SET state=$2,output=$3,error_code=$4,error_message=$5 WHERE id=$1',
      [
        task.id,
        running ? 'running' : outcome.status,
        JSON.stringify(next),
        running ? null : outcome.errorCode,
        outcome.errorMessage,
      ],
    );
    return next;
  }
}
