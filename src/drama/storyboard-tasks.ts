import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { PoolClient } from 'pg';
import type { ProviderPrincipal } from '../providers/contracts.ts';
import { DramaError } from './contracts.ts';
import type { FrozenChat } from './script-contracts.ts';
import { planStoryboardGeneration, planStoryboardRework } from './storyboard-plan.ts';
import { checkSetRevision } from './storyboard-persistence.ts';
import { freezeTaskShot, shotSubjectMentions } from './storyboard-spec-fields.ts';
import { storyboardGenerateSpec, storyboardReworkSpec } from './storyboard-spec.ts';
import { STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST } from './storyboard-task-contracts.ts';
import type {
  GenerateStoryboardInput,
  ReworkStoryboardInput,
  StoryboardGeneratePlan,
  StoryboardReworkPlan,
  StoryboardTaskAction,
  StoryboardTaskOutput,
  StoryboardTaskPersistence,
  StoryboardTaskPlanBase,
  StoryboardTaskRow,
  StoryboardTaskSnapshot,
  StoryboardTaskSubject,
} from './storyboard-task-contracts.ts';
import { freezeDramaChat, taskColumns, taskView } from './tasks.ts';
import type { DramaProviders } from './tasks.ts';

function targetShots(current: StoryboardTaskSnapshot['current'], request: ReworkStoryboardInput) {
  if (current === null || current.shots.length === 0) {
    throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_REQUIRED');
  }
  if (request.targetShotIds === undefined) return current.shots.map(freezeTaskShot);
  const requested = new Set(request.targetShotIds);
  const selected = current.shots.filter((shot) => requested.has(shot.id));
  if (selected.length !== requested.size)
    throw new DramaError(HTTP_STATUS.NOT_FOUND, 'SHOT_NOT_FOUND');
  return selected.map(freezeTaskShot);
}

function planTask(
  base: StoryboardTaskPlanBase,
  loaded: StoryboardTaskSnapshot,
  input: GenerateStoryboardInput | ReworkStoryboardInput,
  snapshot: FrozenChat,
): StoryboardGeneratePlan | StoryboardReworkPlan {
  if ('mode' in input) {
    const shots = targetShots(loaded.current, input);
    if (input.mode === 'execute') {
      const known = new Set(base.subjects.map((subject) => subject.id));
      if (shots.some((shot) => [...shotSubjectMentions(shot)].some((id) => !known.has(id)))) {
        throw new DramaError(HTTP_STATUS.CONFLICT, STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST);
      }
    }
    const context = { ...base, mode: input.mode, shots };
    return { ...context, chunkEnds: planStoryboardRework(context, snapshot) };
  }
  return {
    ...base,
    chunks: planStoryboardGeneration({ ...base, text: loaded.episode.text }, snapshot),
  };
}

function sameSource(
  task: StoryboardTaskRow,
  loaded: StoryboardTaskSnapshot | null,
): loaded is StoryboardTaskSnapshot {
  return (
    loaded !== null &&
    loaded.project.status !== 'archived' &&
    loaded.project.revision === task.input.projectRevision &&
    loaded.episode.revision === task.input.episodeRevision &&
    (loaded.current?.id ?? null) === (task.input.current?.id ?? null) &&
    (loaded.current?.revision ?? null) === (task.input.current?.revision ?? null)
  );
}

async function refsStillInProject(
  client: PoolClient,
  task: StoryboardTaskRow,
  output: StoryboardTaskOutput,
): Promise<boolean> {
  const ids =
    'shots' in output
      ? output.shots.flatMap((shot) => shot.subjectIds)
      : output.mode === 'execute'
        ? output.changes.flatMap(({ changes }) => changes.subjectIds ?? [])
        : [];
  if (!ids.length) return true;
  const unique = [...new Set(ids)];
  const found = await client.query(
    'SELECT id FROM mio_drama_subjects WHERE owner_id=$1 AND project_id=$2 AND id=ANY($3::uuid[])',
    [task.ownerId, task.projectId, unique],
  );
  return found.rowCount === unique.length;
}

export class StoryboardTaskStore {
  private readonly storyboards: StoryboardTaskPersistence;
  constructor(storyboards: StoryboardTaskPersistence) {
    this.storyboards = storyboards;
  }

  create(
    actor: ProviderPrincipal,
    episodeId: string,
    action: StoryboardTaskAction,
    input: GenerateStoryboardInput | ReworkStoryboardInput,
    providers: DramaProviders,
  ) {
    const { db } = this.storyboards;
    return db.write(actor.userId, (client) =>
      db.replay(
        client,
        actor.userId,
        `${action}:${episodeId}`,
        input.requestId,
        input,
        async () => {
          const loaded = await this.storyboards.taskSnapshot(client, actor.userId, episodeId);
          if (loaded === null) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
          const { episode, project, current } = loaded;
          if (project.status === 'archived')
            throw new DramaError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
          if ('mode' in input && current === null)
            throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_REQUIRED');
          checkSetRevision(current, input.baseSetRevision);
          if (!('mode' in input) && (episode.status === 'draft' || !episode.text.trim())) {
            throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_REQUIRED');
          }
          const subjects = await client.query<StoryboardTaskSubject>(
            'SELECT id,kind,name FROM mio_drama_subjects WHERE owner_id=$1 AND project_id=$2 ORDER BY kind,name,id',
            [actor.userId, project.id],
          );
          const styleProfile = await db.style(client, actor.userId, project.visualStyle);
          const { snapshot, credential } = await freezeDramaChat(providers, actor, input.modelRef);
          const base = {
            projectRevision: project.revision,
            episodeRevision: episode.revision,
            current: current === null ? null : { id: current.id, revision: current.revision },
            context: JSON.stringify({
              title: episode.title,
              summary: episode.summary,
              visualStyle: project.visualStyle,
              styleProfile,
              creationMode: project.creationMode,
              aspectRatio: project.aspectRatio,
              language: project.language,
            }),
            subjects: subjects.rows,
            instruction: input.instruction ?? '',
          };
          const plan = planTask(base, loaded, input, snapshot);
          const templateVersion =
            action === 'storyboard_generate'
              ? storyboardGenerateSpec.templateVersion
              : storyboardReworkSpec.templateVersion;
          const row = await client.query<StoryboardTaskRow>(
            `INSERT INTO mio_drama_tasks(owner_id,project_id,request_id,base_revision,action,item_id,model_ref,template_version,snapshot,credential_snapshot,input)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${taskColumns}`,
            [
              actor.userId,
              project.id,
              input.requestId,
              current?.revision ?? episode.revision,
              action,
              episode.id,
              snapshot.modelRef,
              templateVersion,
              JSON.stringify(snapshot),
              JSON.stringify(credential),
              JSON.stringify(plan),
            ],
          );
          return taskView(row.rows[0]!);
        },
      ),
    );
  }

  settle(
    task: StoryboardTaskRow,
    state: 'succeeded' | 'failed' | 'unknown',
    output: StoryboardTaskOutput | null,
    error: string | null,
  ) {
    return this.storyboards.db.write(task.ownerId, async (client) => {
      let finalState: StoryboardTaskRow['state'] = state;
      let finalError = error;
      let revision: number | null = null;
      let result = output;
      if (state === 'succeeded' && output !== null) {
        const loaded = await this.storyboards.taskSnapshot(client, task.ownerId, task.itemId);
        if (!sameSource(task, loaded) || !(await refsStillInProject(client, task, output))) {
          finalState = 'conflicted';
          finalError = 'REVISION_CONFLICT';
        } else if ('shots' in output) {
          const {
            id,
            version,
            revision: setRevision,
          } = await this.storyboards.createVersion(
            client,
            task.ownerId,
            loaded.episode,
            loaded.current,
            output.shots,
          );
          result = { ...output, storyboardSet: { id, version, revision: setRevision } };
          revision = setRevision;
        } else if (output.mode === 'execute') {
          const {
            id,
            version,
            revision: setRevision,
          } = await this.storyboards.applyTaskChanges(
            client,
            task.ownerId,
            loaded.episode,
            loaded.current!,
            output.changes,
          );
          result = { ...output, storyboardSet: { id, version, revision: setRevision } };
          revision = setRevision;
        } else {
          revision = loaded.current?.revision ?? null;
        }
      }
      await client.query(
        `UPDATE mio_drama_tasks SET state=$3,output=$4,error_code=$5,settled_revision=$6 WHERE owner_id=$1 AND id=$2`,
        [
          task.ownerId,
          task.id,
          finalState,
          result === null ? null : JSON.stringify(result),
          finalError,
          revision,
        ],
      );
    });
  }
}
