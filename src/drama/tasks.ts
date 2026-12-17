import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { PoolClient } from 'pg';
import { ProviderError, snapshotMaxTokens } from '../providers/contracts.ts';
import type {
  AccountCredentialSnapshot,
  ModelObservation,
  ProviderPrincipal,
} from '../providers/contracts.ts';
import type { ProviderService } from '../providers/service.ts';
import { assertTemplateVersion } from '../prompts/contracts.ts';
import { DramaError } from './contracts.ts';
import { checkRevision } from './database.ts';
import { writeEpisodeScript } from './episodes.ts';
import type { ScriptWorkspace } from './script-workspace.ts';
import { editable } from './script-workspace.ts';
import { scriptProgressView } from './script-progress.ts';
import type {
  EpisodeScriptGenerationInput,
  EpisodeScriptGenerationPlan,
  EpisodeScriptTaskRow,
  FrozenChat,
  RevisionInput,
  ScriptEpisodeProgress,
  ScriptStructure,
  TaskAction,
  TaskInput,
  TaskRow,
} from './script-contracts.ts';
import {
  planStructure,
  prepareScriptTaskBudget,
  requireFormalEpisodeScriptBudget,
  scriptProjectContext,
  scriptTaskTemplate,
} from './task-plan.ts';
import { formalEpisodeScriptSpec } from './structure-spec.ts';
import { structureFitsBudget } from './structure-limits.ts';
import type { SubjectImageTaskRow, SubjectTaskRow } from './subject-contracts.ts';
import type { ShotMediaTaskRow } from './shot-media-contracts.ts';
import type { ShotMediaEditTaskRow } from './shot-media-contracts.ts';
import type { ShotVideoTaskRow } from './shot-video-contracts.ts';
import {
  STORYBOARD_REWORK_FIELD_SCOPE_VIOLATION,
  STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST,
} from './storyboard-task-contracts.ts';
import type { StoryboardTaskRow } from './storyboard-task-contracts.ts';

const taskViewColumns = `id,owner_id AS "ownerId",project_id AS "projectId",request_id AS "requestId",base_revision AS "baseRevision",action,item_id AS "itemId",state,model_ref AS "modelRef",scene_key AS "sceneKey",template_version AS "templateVersion",output,observations,error_code AS "errorCode",error_message AS "errorMessage",settled_revision AS "settledRevision"`;
export const taskColumns = `${taskViewColumns},snapshot,input,script_progress AS "scriptCheckpoint"`;
export const structuredTaskPredicate = `action IN
  ('script_confirm','script_resplit','episode_regenerate','script_blueprint_refresh','episode_script_generate','subject_extract','subject_fields','storyboard_generate','storyboard_rework')`;
export type DramaProviders = Pick<
  ProviderService,
  | 'selectChat'
  | 'resolveChat'
  | 'assertChatRouteAvailable'
  | 'snapshotAccount'
  | 'openAccountSnapshot'
>;
export type ClaimedTask = (TaskRow | EpisodeScriptTaskRow | SubjectTaskRow | StoryboardTaskRow) & {
  readonly credential: AccountCredentialSnapshot;
};
type FullTaskViewRow =
  | TaskRow
  | EpisodeScriptTaskRow
  | SubjectTaskRow
  | SubjectImageTaskRow
  | StoryboardTaskRow
  | ShotMediaTaskRow
  | ShotMediaEditTaskRow
  | ShotVideoTaskRow;

type PublicColumns<Row> = Row extends unknown
  ? Omit<Row, 'snapshot' | 'input' | 'scriptCheckpoint'>
  : never;
type TaskViewRow = PublicColumns<FullTaskViewRow>;

export async function freezeDramaChat(
  providers: DramaProviders,
  actor: ProviderPrincipal,
  modelRef: string,
): Promise<{ snapshot: FrozenChat; credential: AccountCredentialSnapshot }> {
  const selection = await providers.selectChat(actor, modelRef);
  const runtime = await providers
    .resolveChat(actor, selection, { requireExplicitMaxOutputTokens: true })
    .catch((error: unknown) => {
      if (error instanceof ProviderError && error.code === 'MODEL_MAX_OUTPUT_TOKENS_REQUIRED')
        throw new DramaError(HTTP_STATUS.CONFLICT, error.code);
      throw error;
    });
  const credential = await providers.snapshotAccount(actor.userId, runtime.providerConfigId);
  if (
    credential.providerConfigId !== runtime.providerConfigId ||
    credential.credentialVersion !== runtime.credentialVersion
  )
    throw new DramaError(HTTP_STATUS.CONFLICT, 'PROVIDER_SNAPSHOT_CONFLICT');
  const { apiKey, ...snapshot } = runtime;
  void apiKey; // The durable route snapshot must never contain the decrypted credential.
  return { snapshot, credential };
}

export function taskView(row: TaskViewRow) {
  return {
    id: row.id,
    projectId: row.projectId,
    requestId: row.requestId,
    baseRevision: row.baseRevision,
    action: row.action,
    itemId: row.itemId,
    state: row.state,
    modelRef: row.modelRef,
    ...('sceneKey' in row && row.sceneKey !== null ? { sceneKey: row.sceneKey } : {}),
    templateVersion: row.templateVersion,
    output:
      row.action === 'subject_extract' || row.action === 'subject_fields'
        ? (row.output?.map(
            ({ kind, name, description, attributes, displayPrompt, episodeIds, evidence }) => ({
              kind,
              name,
              description,
              attributes,
              displayPrompt,
              episodeIds,
              ...(evidence === undefined ? {} : { evidence }),
            }),
          ) ?? null)
        : row.action === 'shot_video'
          ? row.output.map(({ shotId, jobId, status, candidateIds, errorCode, errorMessage }) => ({
              shotId,
              jobId,
              status,
              candidateIds,
              errorCode,
              errorMessage: errorMessage ?? null,
            }))
          : row.output,
    observations: row.observations,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    settledRevision: row.settledRevision,
  };
}

export class DramaTaskStore {
  readonly workspace: ScriptWorkspace;
  constructor(workspace: ScriptWorkspace) {
    this.workspace = workspace;
  }

  async create(
    actor: ProviderPrincipal,
    projectId: string,
    action: TaskAction,
    itemId: string | null,
    input: TaskInput,
    providers: DramaProviders,
  ) {
    const { db } = this.workspace;
    const scope = `task:${projectId}:${action}:${itemId ?? ''}`;
    const source = await db.read(async (client) => {
      const response = await db.replayed<ReturnType<typeof taskView>>(
        client,
        actor.userId,
        scope,
        input.requestId,
        input,
        true,
      );
      if (response !== undefined) return { response };
      const project = await db.project(client, actor.userId, projectId, 'active');
      const workspace = await this.workspace.taskSource(client, projectId);
      checkRevision(workspace.revision, input.baseRevision);
      editable(workspace, action);
      const style = await db.styleSnapshot(client, actor.userId, project.visualStyle);
      if (style === undefined) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STYLE_NOT_FOUND');
      const current =
        workspace.current && action !== 'script_confirm'
          ? await this.workspace.effectiveStructure(
              client,
              actor.userId,
              projectId,
              workspace.current,
            )
          : workspace.current;
      return { project, workspace, style, current };
    });
    if (source.response !== undefined) return source.response;

    const { project, workspace, style, current } = source;
    const requestedPlan = planStructure({
      action,
      request: action === 'script_confirm' ? { ...workspace.dialogueSettings, ...input } : input,
      text: workspace.text,
      project,
      style,
      itemId,
      current,
    });
    const { snapshot, credential } = await freezeDramaChat(providers, actor, input.modelRef);
    const plan = prepareScriptTaskBudget(requestedPlan, snapshot, current);
    const template = scriptTaskTemplate(action);
    assertTemplateVersion(template);
    const parameters = [
      actor.userId,
      projectId,
      input.requestId,
      input.baseRevision,
      action,
      itemId,
      snapshot.modelRef,
      template,
      JSON.stringify(snapshot),
      JSON.stringify(credential),
      JSON.stringify(plan.input),
    ];

    return db.write(actor.userId, (client) =>
      db.replay(client, actor.userId, scope, input.requestId, input, async () => {
        const locked = await this.workspace.admission(
          client,
          actor.userId,
          projectId,
          input.baseRevision,
          true,
          action,
        );
        checkRevision(locked.projectRevision, project.revision);
        const { rows } = await client.query<PublicColumns<TaskRow>>(
          `INSERT INTO mio_drama_tasks(owner_id,project_id,request_id,base_revision,action,item_id,model_ref,template_version,snapshot,credential_snapshot,input)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${taskViewColumns}`,
          parameters,
        );
        return taskView(rows[0]!);
      }),
    );
  }

  async createEpisodeScript(
    actor: ProviderPrincipal,
    episodeId: string,
    input: EpisodeScriptGenerationInput,
    providers: DramaProviders,
  ) {
    const { db } = this.workspace;
    const ownerId = actor.userId;
    const scope = 'episode-script:' + episodeId;
    const source = await db.read(async (client) => {
      const response = await db.replayed<ReturnType<typeof taskView>>(
        client,
        ownerId,
        scope,
        input.requestId,
        input,
        true,
      );
      if (response !== undefined) return { response };
      const episode = await db.findEpisode(client, ownerId, episodeId);
      if (!episode) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
      const project = await db.project(client, ownerId, episode.projectId, 'active');
      checkRevision(episode.revision, input.baseRevision);
      if (episode.text.trim()) throw new DramaError(HTTP_STATUS.CONFLICT, 'EPISODE_SCRIPT_EXISTS');
      const style = await db.styleSnapshot(client, ownerId, project.visualStyle);
      if (!style) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STYLE_NOT_FOUND');
      return { project, episode, style };
    });
    if (source.response !== undefined) return source.response;
    const { project, episode, style } = source;
    const { episodeNumber, title, summary } = episode;
    const plan: EpisodeScriptGenerationPlan = {
      project: scriptProjectContext(project, style, input.episodeDurationSeconds ?? null),
      projectRevision: project.revision,
      episode: { episodeNumber, title, summary },
      instruction: input.instruction ?? '',
    };
    const { snapshot, credential } = await freezeDramaChat(providers, actor, input.modelRef);
    requireFormalEpisodeScriptBudget(plan, snapshot);
    const template = formalEpisodeScriptSpec.templateVersion;
    assertTemplateVersion(template);

    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, scope, input.requestId, input, async () => {
        const locked = await db.episode(client, ownerId, episodeId);
        checkRevision(locked.revision, input.baseRevision);
        const current = await db.project(client, ownerId, locked.projectId);
        checkRevision(current.revision, project.revision);
        const { rows } = await client.query<PublicColumns<EpisodeScriptTaskRow>>(
          `INSERT INTO mio_drama_tasks(owner_id,project_id,request_id,base_revision,action,item_id,
            model_ref,template_version,snapshot,credential_snapshot,input)
           VALUES($1,$2,$3,$4,'episode_script_generate',$5,$6,$7,$8,$9,$10)
           RETURNING ${taskViewColumns}`,
          [
            ownerId,
            project.id,
            input.requestId,
            input.baseRevision,
            episodeId,
            snapshot.modelRef,
            template,
            JSON.stringify(snapshot),
            JSON.stringify(credential),
            JSON.stringify(plan),
          ],
        );
        return taskView(rows[0]!);
      }),
    );
  }

  async get(ownerId: string, projectId: string, taskId: string) {
    const { db } = this.workspace;
    await db.project(db.pool, ownerId, projectId);
    const row = (
      await db.pool.query<
        TaskViewRow & {
          readonly reworkMode: string | null;
          readonly progress: Pick<ScriptEpisodeProgress, 'states' | 'recoveryUsed'> | null;
        }
      >(
        `SELECT ${taskViewColumns},
          CASE WHEN action='storyboard_rework' THEN input->>'mode' END AS "reworkMode",
          CASE WHEN script_progress IS NOT NULL THEN
            jsonb_build_object('states',script_progress->'states','recoveryUsed',script_progress->'recoveryUsed')
          END AS progress
         FROM mio_drama_tasks WHERE owner_id=$1 AND project_id=$2 AND id=$3`,
        [ownerId, projectId, taskId],
      )
    ).rows[0];
    if (!row) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'DRAMA_TASK_NOT_FOUND');
    if (
      row.action === 'storyboard_rework' &&
      row.reworkMode === 'execute' &&
      (row.errorCode === STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST ||
        row.errorCode === STORYBOARD_REWORK_FIELD_SCOPE_VIOLATION)
    ) {
      throw new DramaError(HTTP_STATUS.CONFLICT, row.errorCode);
    }
    return {
      ...taskView(row),
      ...(row.progress ? { scriptProgress: scriptProgressView(row, row.progress) } : {}),
    };
  }

  recoverEpisodes(ownerId: string, projectId: string, taskId: string, input: RevisionInput) {
    const { db } = this.workspace;
    return db.write(ownerId, (client) =>
      db.replay(
        client,
        ownerId,
        'script-episode-recovery:' + projectId + ':' + taskId,
        input.requestId,
        input,
        async () => {
          await this.workspace.admission(client, ownerId, projectId, input.baseRevision, true);
          const row = (
            await client.query<TaskViewRow & { readonly progress: ScriptEpisodeProgress | null }>(
              `SELECT ${taskViewColumns},script_progress AS progress FROM mio_drama_tasks
           WHERE owner_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE`,
              [ownerId, projectId, taskId],
            )
          ).rows[0];
          if (!row) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'DRAMA_TASK_NOT_FOUND');
          checkRevision(row.baseRevision, input.baseRevision);
          if (
            (row.action !== 'script_confirm' && row.action !== 'script_resplit') ||
            !row.progress ||
            !scriptProgressView(row, row.progress).canRecover
          )
            throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_EPISODE_RECOVERY_UNAVAILABLE');

          await client.query(
            `UPDATE mio_drama_tasks SET state='pending',error_code=NULL,error_message=NULL,
            script_progress=jsonb_set(script_progress,'{recoveryUsed}','true')
           WHERE owner_id=$1 AND id=$2`,
            [ownerId, taskId],
          );
          const queued = { ...row, state: 'pending' as const, errorCode: null, errorMessage: null };
          return { ...taskView(queued), scriptProgress: scriptProgressView(queued, row.progress) };
        },
      ),
    );
  }

  async observe(
    client: PoolClient,
    task: Pick<TaskRow, 'ownerId' | 'id'>,
    observation: ModelObservation,
  ): Promise<number> {
    const { rows } = await client.query<{ index: number }>(
      `UPDATE mio_drama_tasks SET observations=observations || $3::jsonb WHERE owner_id=$1 AND id=$2
       RETURNING jsonb_array_length(observations) - 1 AS index`,
      [task.ownerId, task.id, JSON.stringify([observation])],
    );
    return rows[0]!.index;
  }

  async recordValidationIssues(
    client: PoolClient,
    task: Pick<TaskRow, 'ownerId' | 'id'>,
    issues: Readonly<Record<number, NonNullable<ModelObservation['validationIssues']>>>,
  ): Promise<void> {
    await client.query(
      `UPDATE mio_drama_tasks SET observations=(
         SELECT jsonb_agg(
           CASE WHEN $3::jsonb ? (ordinal - 1)::text
                THEN jsonb_set(observation, '{validationIssues}', $3::jsonb -> (ordinal - 1)::text)
                ELSE observation END ORDER BY ordinal
         )
         FROM jsonb_array_elements(observations) WITH ORDINALITY AS items(observation, ordinal)
       ) WHERE owner_id=$1 AND id=$2`,
      [task.ownerId, task.id, JSON.stringify(issues)],
    );
  }

  async requeueUnstarted(client: PoolClient, task: Pick<TaskRow, 'ownerId' | 'id'>): Promise<void> {
    await this.workspace.db.writeOnSession(client, task.ownerId, async (writer) => {
      await writer.query(
        `UPDATE mio_drama_tasks SET state='pending',error_code=NULL,error_message=NULL WHERE owner_id=$1 AND id=$2 AND state='running'`,
        [task.ownerId, task.id],
      );
    });
  }

  settle(
    session: PoolClient,
    task: TaskRow,
    state: 'succeeded' | 'failed' | 'unknown',
    output: ScriptStructure | null,
    error: string | null,
    errorMessage: string | null = null,
  ) {
    const { db } = this.workspace;
    return db.writeOnSession(session, task.ownerId, async (client) => {
      const project = await db.project(client, task.ownerId, task.projectId);
      const workspace = await db.workspace(client, task.projectId);
      let finalState: TaskRow['state'] = state;
      let finalError = error;
      let revision: number | null = null;
      if (state === 'succeeded' && output !== null) {
        if (project.status === 'archived' || workspace.revision !== task.baseRevision)
          finalState = 'conflicted';
        else {
          const structure =
            task.action === 'episode_regenerate'
              ? {
                  ...task.input.structure,
                  items: task.input.structure.items.map((item) =>
                    item.itemId === task.itemId ? output.items[0]! : item,
                  ),
                }
              : output;
          if (task.action === 'episode_regenerate' && !structureFitsBudget(structure)) {
            finalState = 'failed';
            finalError = 'STRUCTURE_OUTPUT_TOO_LARGE';
          } else {
            const stage =
              task.action === 'script_blueprint_refresh' ? workspace.stage : 'structured';
            revision = (
              await this.workspace.save(client, task.ownerId, task.projectId, {
                text: workspace.text,
                stage,
                publish: stage === 'published',
                source: 'confirm',
                structure,
                ...(task.action === 'script_confirm'
                  ? {
                      dialogueSettings: {
                        episodeCount: task.input.episodeCount,
                        episodeDurationSeconds: task.input.episodeDurationSeconds,
                      },
                    }
                  : {}),
              })
            ).revision;
          }
        }
      }
      await client.query(
        `UPDATE mio_drama_tasks SET state=$3,output=$4,error_code=$5,settled_revision=$6,error_message=$7,
          script_progress=CASE WHEN $3 IN ('succeeded','conflicted') THEN NULL ELSE script_progress END
          WHERE owner_id=$1 AND id=$2`,
        [
          task.ownerId,
          task.id,
          finalState,
          output === null ? null : JSON.stringify(output),
          finalError,
          revision,
          finalState === 'failed' ? errorMessage : null,
        ],
      );
    });
  }

  settleEpisodeScript(
    session: PoolClient,
    task: EpisodeScriptTaskRow,
    state: 'succeeded' | 'failed' | 'unknown',
    text: string | null,
    error: string | null,
    errorMessage: string | null = null,
  ) {
    const { db } = this.workspace;
    return db.writeOnSession(session, task.ownerId, async (client) => {
      let finalState: TaskRow['state'] = state;
      let revision: number | null = null;
      if (state === 'succeeded' && text !== null) {
        const project = await db.project(client, task.ownerId, task.projectId);
        const episode = await db.findEpisode(client, task.ownerId, task.itemId, true);
        if (
          !episode ||
          episode.projectId !== project.id ||
          episode.revision !== task.baseRevision ||
          episode.text.trim() ||
          project.status !== 'active' ||
          project.revision !== task.input.projectRevision
        )
          finalState = 'conflicted';
        else revision = (await writeEpisodeScript(client, task.ownerId, episode.id, text)).revision;
      }
      await client.query(
        `UPDATE mio_drama_tasks SET state=$3,output=$4,error_code=$5,settled_revision=$6,error_message=$7
         WHERE owner_id=$1 AND id=$2`,
        [
          task.ownerId,
          task.id,
          finalState,
          text === null ? null : JSON.stringify({ episodeId: task.itemId, text }),
          error,
          revision,
          finalState === 'failed' ? errorMessage : null,
        ],
      );
    });
  }

  /** Session advisory lock survives short transactions but is released on process loss. */
  async claim(client: PoolClient, id: string): Promise<ClaimedTask | null> {
    const { db } = this.workspace;
    const row = (
      await client.query<ClaimedTask>(
        `SELECT ${taskColumns},credential_snapshot AS credential FROM mio_drama_tasks WHERE id=$1 AND ${structuredTaskPredicate}`,
        [id],
      )
    ).rows[0];
    if (!row || (row.state !== 'pending' && row.state !== 'running')) return null;
    return db.writeOnSession(client, row.ownerId, async (writer) => {
      if (row.state === 'running') {
        await writer.query(
          `UPDATE mio_drama_tasks SET state='unknown',error_code='EXECUTION_INTERRUPTED',error_message=NULL WHERE id=$1`,
          [id],
        );
        return null;
      }
      const project = await db.project(writer, row.ownerId, row.projectId);
      let errorCode: string | undefined;
      if (project.status === 'archived') errorCode = 'PROJECT_ARCHIVED';
      else {
        try {
          snapshotMaxTokens(row.snapshot);
        } catch (error) {
          if (!(error instanceof ProviderError)) throw error;
          errorCode = error.code;
        }
      }
      if (errorCode !== undefined) {
        await writer.query(
          `UPDATE mio_drama_tasks SET state='failed',error_code=$2,error_message=NULL WHERE id=$1`,
          [id, errorCode],
        );
        return null;
      }
      await writer.query(
        `UPDATE mio_drama_tasks SET state='running',error_message=NULL WHERE id=$1`,
        [id],
      );
      return row;
    });
  }
}
