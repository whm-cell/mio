import type { PoolClient } from 'pg';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import type { MediaBusinessContext } from '../compute/media/model.ts';
import { DramaError } from './contracts.ts';
import { checkRevision } from './database.ts';
import { outputUnavailable, retryableAdmission } from './media-dispatch.ts';
import { withDramaTaskLock } from './media-task-lock.ts';
import { syncDramaReferences } from './references.ts';
import type { TaskRow } from './script-contracts.ts';
import type {
  DramaMedia,
  MediaEditScope,
  ShotFrameInput,
  ShotMediaEditTaskRow,
  ShotTrimInput,
} from './shot-media-contracts.ts';
import { currentMediaShot, shotHistoryContext } from './storyboard-references.ts';
import type { StoryboardStore } from './storyboard-store.ts';
import { taskColumns, taskView } from './tasks.ts';

const log = createLogger('app', 'drama');

function frameView(task: ShotMediaEditTaskRow) {
  return {
    jobId: task.id,
    state: task.state,
    target: task.input.target!,
    assetId: task.output?.assetId ?? null,
    candidateId: task.output?.candidateId ?? null,
    revision: task.settledRevision,
    errorCode: task.errorCode,
  };
}

function mediaEditPlan(
  input: ShotFrameInput | ShotTrimInput,
  assetId: string,
): Pick<MediaEditScope, 'request' | 'target'> & {
  readonly output: NonNullable<MediaBusinessContext['output']>;
} {
  const common = { requestId: createId(), inputs: [{ assetId }] };
  if ('mode' in input)
    return {
      request: {
        ...common,
        operation: 'video.trim',
        parameters: { startSeconds: input.startSeconds, endSeconds: input.endSeconds },
      },
      output: { role: 'primary' },
    };
  const { target } = input;
  const last = 'position' in target && target.position === 'last';
  return {
    request: {
      ...common,
      operation: 'frames.extract',
      parameters:
        'position' in target
          ? { mode: 'first_last', maxFrames: last ? 2 : 1 }
          : { mode: 'timestamps', timestamps: [target.timestampSeconds], maxFrames: 1 },
    },
    output: { role: 'frame', name: last ? 'frame-1.jpg' : 'frame-0.jpg' },
    target,
  };
}

function pinMediaEditInput(client: PoolClient, task: ShotMediaEditTaskRow, release = false) {
  return syncDramaReferences(
    client,
    task.ownerId,
    task.projectId,
    [
      {
        position: {
          kind: 'shot-candidate',
          episodeId: task.input.episodeId,
          id: `${task.itemId}/task/${task.id}`,
        },
        assetIds: release ? [] : task.input.request.inputs.map(({ assetId }) => assetId),
      },
    ],
    'video',
    { ownerLocked: true },
  );
}

export class ShotMediaEdits {
  readonly storyboards: StoryboardStore;
  constructor(storyboards: StoryboardStore) {
    this.storyboards = storyboards;
  }

  createFrame(ownerId: string, shotId: string, input: ShotFrameInput) {
    return this.create(ownerId, shotId, input, 'shot_frame', frameView);
  }

  trim(ownerId: string, shotId: string, input: ShotTrimInput) {
    return this.create(ownerId, shotId, input, 'shot_video_trim', taskView);
  }

  async frame(ownerId: string, shotId: string, jobId: string) {
    const { rows } = await this.storyboards.db.pool.query<ShotMediaEditTaskRow>(
      `SELECT ${taskColumns} FROM mio_drama_tasks WHERE owner_id=$1 AND item_id=$2 AND id=$3
      AND action='shot_frame'`,
      [ownerId, shotId, jobId],
    );
    if (rows[0] === undefined) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'FRAME_JOB_NOT_FOUND');
    return frameView(rows[0]);
  }

  private create<T>(
    ownerId: string,
    shotId: string,
    input: ShotFrameInput | ShotTrimInput,
    action: ShotMediaEditTaskRow['action'],
    view: (task: ShotMediaEditTaskRow) => T,
  ) {
    const { db } = this.storyboards;
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, `${action}:shot:${shotId}`, input.requestId, input, async () => {
        const { shot } = await this.storyboards.loadShot(client, ownerId, shotId);
        checkRevision(shot.revision, input.baseRevision);
        const source = (
          await client.query<{ assetId: string }>(
            `SELECT asset_id AS "assetId" FROM mio_drama_shot_candidates
             WHERE shot_id=$1 AND id=$2 AND media_type='video'`,
            [shotId, input.candidateId],
          )
        ).rows[0];
        if (source === undefined)
          throw new DramaError(HTTP_STATUS.NOT_FOUND, 'CANDIDATE_NOT_FOUND');
        const { request, output, target } = mediaEditPlan(input, source.assetId);
        const plan: MediaEditScope = {
          episodeId: shot.episodeId,
          setId: shot.setId,
          request,
          business: {
            context: shotHistoryContext(shot.projectId, shotId),
            output,
            sourceLabel: output.role === 'frame' ? '镜头抽帧' : '镜头视频裁剪',
            sourceSnapshot: { episodeId: shot.episodeId, shotNumber: shot.shotNumber },
          },
          ...(target === undefined ? {} : { target }),
        };
        const { rows } = await client.query<ShotMediaEditTaskRow>(
          `INSERT INTO mio_drama_tasks(id,owner_id,project_id,request_id,base_revision,action,
            item_id,model_ref,template_version,snapshot,credential_snapshot,input)
          VALUES($1,$2,$3,$4,$5,$6,$7,'compute.media',$8,'{}','{}',$9) RETURNING ${taskColumns}`,
          [
            createId(),
            ownerId,
            shot.projectId,
            input.requestId,
            input.baseRevision,
            action,
            shotId,
            `drama.${action}@v1`,
            JSON.stringify(plan),
          ],
        );
        await pinMediaEditInput(client, rows[0]!);
        return view(rows[0]!);
      }),
    );
  }

  async round(media: DramaMedia) {
    const { pool } = this.storyboards.db;
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM (SELECT DISTINCT ON (owner_id) id,created_at FROM mio_drama_tasks t
        WHERE t.action IN ('shot_frame','shot_video_trim')
          AND (t.state IN ('pending','running') OR (t.state='unknown' AND EXISTS (
            SELECT 1 FROM mio_media_jobs j WHERE j.owner_id=t.owner_id
              AND j.request_id=(t.input#>>'{request,requestId}')::uuid
              AND j.state<>'reconciling')))
          AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=t.owner_id)
        ORDER BY owner_id,created_at,id) tasks ORDER BY created_at,id LIMIT 20`,
    );
    for (const { id } of rows) {
      try {
        await withDramaTaskLock(pool, id, async (client) => {
          const { rows } = await client.query<ShotMediaEditTaskRow>(
            `SELECT ${taskColumns} FROM mio_drama_tasks
              WHERE id=$1 AND state IN ('pending','running','unknown')`,
            [id],
          );
          if (rows[0] !== undefined) await this.advance(client, rows[0], media);
        });
      } catch {
        log.error('DRAMA_SHOT_MEDIA_EDIT_ROUND_FAILED');
      }
    }
  }

  private current(client: PoolClient, task: ShotMediaEditTaskRow) {
    return currentMediaShot(client, {
      ownerId: task.ownerId,
      projectId: task.projectId,
      setId: task.input.setId,
      shotId: task.itemId,
      revision: task.baseRevision,
    });
  }

  private async advance(session: PoolClient, task: ShotMediaEditTaskRow, media: DramaMedia) {
    const actor = { userId: task.ownerId };
    const { request, business } = task.input;
    let previousState = task.state;
    let previousError = task.errorCode;
    const lookup = () => media.findForBusiness(actor, request.requestId);
    let job = task.state === 'pending' ? null : await lookup();
    if (job === null) {
      if (task.state === 'unknown') return;
      const active = await this.storyboards.db.writeOnSession(
        session,
        task.ownerId,
        async (client) => {
          if ((await this.current(client, task)) === null) {
            await this.persist(client, task, 'conflicted', 'REVISION_CONFLICT');
            return false;
          }
          if (task.state !== 'running') await this.persist(client, task, 'running', null);
          return true;
        },
      );
      if (!active) return;
      previousState = 'running';
      previousError = null;
      try {
        job = (await media.createForBusiness(actor, request, business)).job;
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        const retryable = retryableAdmission(error);
        if (retryable) job = await lookup();
        if (job === null) {
          await this.storyboards.db.writeOnSession(session, task.ownerId, (client) =>
            this.persist(client, task, retryable ? 'pending' : 'failed', error.code),
          );
          return;
        }
      }
    }

    if (job.status === 'succeeded') {
      try {
        await this.finish(session, task, job.outputs[0]!.assetId);
      } catch (error) {
        if (!outputUnavailable(error)) throw error;
        await this.storyboards.db.writeOnSession(session, task.ownerId, (client) =>
          this.persist(client, task, 'failed', error.code),
        );
      }
      return;
    }
    const state =
      job.status === 'failed' || job.status === 'cancelled'
        ? 'failed'
        : job.status === 'reconciling'
          ? 'unknown'
          : 'running';
    if (state !== previousState || job.errorCode !== previousError)
      await this.storyboards.db.writeOnSession(session, task.ownerId, (client) =>
        this.persist(client, task, state, job.errorCode),
      );
  }

  private async finish(session: PoolClient, task: ShotMediaEditTaskRow, assetId: string) {
    await this.storyboards.db.writeOnSession(session, task.ownerId, async (client) => {
      const shot = await this.current(client, task);
      if (shot === null) return this.persist(client, task, 'conflicted', 'REVISION_CONFLICT');
      const candidate = await this.storyboards.appendCandidate(client, task.ownerId, shot, {
        assetId,
        mediaType: task.action === 'shot_frame' ? 'image' : 'video',
        source: 'edited',
        displayPrompt: null,
        taskId: task.id,
        outputIndex: 0,
      });
      const revision = await this.storyboards.touchShot(client, shot);
      return this.persist(
        client,
        task,
        'succeeded',
        null,
        { assetId: candidate.assetId, candidateId: candidate.id },
        revision,
      );
    });
  }

  private async persist(
    client: PoolClient,
    task: ShotMediaEditTaskRow,
    state: TaskRow['state'],
    errorCode: string | null,
    output: ShotMediaEditTaskRow['output'] = null,
    revision: number | null = null,
  ) {
    await client.query(
      `UPDATE mio_drama_tasks SET state=$3,error_code=$4,output=$5,settled_revision=$6
        WHERE owner_id=$1 AND id=$2`,
      [
        task.ownerId,
        task.id,
        state,
        errorCode,
        output === null ? null : JSON.stringify(output),
        revision,
      ],
    );
    if (state === 'succeeded' || state === 'failed' || state === 'conflicted')
      await pinMediaEditInput(client, task, true);
  }
}
