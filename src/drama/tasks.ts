import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { PoolClient } from 'pg';
import type {
  AccountCredentialSnapshot,
  ModelObservation,
  ProviderPrincipal,
} from '../providers/contracts.ts';
import type { ProviderService } from '../providers/service.ts';
import { assertTemplateVersion } from '../prompts/contracts.ts';
import { DramaError } from './contracts.ts';
import { checkRevision } from './database.ts';
import type { ScriptWorkspace } from './script-workspace.ts';
import { editable } from './script-workspace.ts';
import type {
  FrozenChat,
  ScriptStructure,
  TaskAction,
  TaskInput,
  TaskRow,
} from './script-contracts.ts';
import { structureSpec } from './structure-spec.ts';
import { planStructure } from './task-plan.ts';
import { structureFitsBudget } from './structure-limits.ts';
import type { AnyDramaTask, SubjectTaskRow } from './subject-contracts.ts';
import type { ShotMediaTaskRow } from './shot-media-contracts.ts';
import type { ShotMediaEditTaskRow } from './shot-media-contracts.ts';
import type { ShotVideoTaskRow } from './shot-video-contracts.ts';
import { STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST } from './storyboard-task-contracts.ts';
import type { StoryboardTaskRow } from './storyboard-task-contracts.ts';

export const taskColumns = `id,owner_id AS "ownerId",project_id AS "projectId",request_id AS "requestId",base_revision AS "baseRevision",action,item_id AS "itemId",state,model_ref AS "modelRef",template_version AS "templateVersion",snapshot,input,output,observations,error_code AS "errorCode",settled_revision AS "settledRevision"`;
export const structuredTaskPredicate = `action IN
  ('script_confirm','script_resplit','episode_regenerate','subject_extract','subject_fields','storyboard_generate','storyboard_rework')`;
export type DramaProviders = Pick<
  ProviderService,
  'selectChat' | 'resolveChat' | 'snapshotAccount' | 'openAccountSnapshot'
>;
export type ClaimedTask = (TaskRow | SubjectTaskRow | StoryboardTaskRow) & {
  readonly credential: AccountCredentialSnapshot;
};
type TaskViewRow =
  AnyDramaTask | StoryboardTaskRow | ShotMediaTaskRow | ShotMediaEditTaskRow | ShotVideoTaskRow;

export async function freezeDramaChat(
  providers: DramaProviders,
  actor: ProviderPrincipal,
  modelRef: string,
): Promise<{ snapshot: FrozenChat; credential: AccountCredentialSnapshot }> {
  const selection = await providers.selectChat(actor, modelRef);
  const runtime = await providers.resolveChat(actor, selection);
  const credential = await providers.snapshotAccount(actor.userId);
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
    templateVersion: row.templateVersion,
    output:
      row.action === 'subject_extract' || row.action === 'subject_fields'
        ? (row.output?.map(
            ({ kind, name, description, attributes, displayPrompt, episodeIds }) => ({
              kind,
              name,
              description,
              attributes,
              displayPrompt,
              episodeIds,
            }),
          ) ?? null)
        : row.action === 'shot_video'
          ? row.output.map(({ shotId, jobId, status, candidateIds, errorCode }) => ({
              shotId,
              jobId,
              status,
              candidateIds,
              errorCode,
            }))
          : row.output,
    observations: row.observations,
    errorCode: row.errorCode,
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
      const workspace = await db.workspace(client, projectId);
      checkRevision(workspace.revision, input.baseRevision);
      editable(workspace);
      const { rows } = await client.query<{ data: ScriptStructure | null }>(
        'SELECT data FROM mio_drama_structures WHERE project_id=$1',
        [projectId],
      );
      return { project, workspace, current: rows[0]?.data ?? null };
    });
    if (source.response !== undefined) return source.response;

    const { current, project, workspace } = source;
    const hasFullScript = workspace.text.trim().length !== 0;
    if (action !== 'script_confirm' && current === null)
      throw new DramaError(
        HTTP_STATUS.CONFLICT,
        hasFullScript ? 'STRUCTURE_REQUIRED' : 'SCRIPT_REQUIRED',
      );
    const item = current?.items.find((value) => value.itemId === itemId);
    if (action === 'episode_regenerate' && item === undefined)
      throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STRUCTURE_ITEM_NOT_FOUND');
    const text =
      item?.text ??
      (action === 'script_resplit' && !hasFullScript
        ? current!.items.map((episode) => episode.text).join('\n\n')
        : workspace.text);
    if (text.trim().length === 0) throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_REQUIRED');

    const { snapshot, credential } = await freezeDramaChat(providers, actor, input.modelRef);
    const plan = planStructure({
      action,
      request: input,
      snapshot,
      text,
      context: JSON.stringify({
        visualStyle: project.visualStyle,
        creationMode: project.creationMode,
        aspectRatio: project.aspectRatio,
        worldbuilding: current?.worldbuilding ?? '',
        scriptDesign: current?.scriptDesign ?? '',
        subjects: current?.subjects ?? [],
      }),
      itemId,
      previousIds: current?.items.map((value) => value.itemId) ?? [],
    });
    const template = structureSpec(action).templateVersion;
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
      JSON.stringify(plan),
    ];

    return db.write(actor.userId, (client) =>
      db.replay(client, actor.userId, scope, input.requestId, input, async () => {
        const locked = await this.workspace.admission(
          client,
          actor.userId,
          projectId,
          input.baseRevision,
          true,
        );
        checkRevision(locked.projectRevision, project.revision);
        const { rows } = await client.query<TaskRow>(
          `INSERT INTO mio_drama_tasks(owner_id,project_id,request_id,base_revision,action,item_id,model_ref,template_version,snapshot,credential_snapshot,input)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${taskColumns}`,
          parameters,
        );
        return taskView(rows[0]!);
      }),
    );
  }

  async get(ownerId: string, projectId: string, taskId: string) {
    const { db } = this.workspace;
    await db.project(db.pool, ownerId, projectId);
    const row = (
      await db.pool.query<TaskViewRow>(
        `SELECT ${taskColumns} FROM mio_drama_tasks WHERE owner_id=$1 AND project_id=$2 AND id=$3`,
        [ownerId, projectId, taskId],
      )
    ).rows[0];
    if (!row) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'DRAMA_TASK_NOT_FOUND');
    if (
      row.action === 'storyboard_rework' &&
      row.input.mode === 'execute' &&
      row.errorCode === STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST
    ) {
      throw new DramaError(HTTP_STATUS.CONFLICT, STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST);
    }
    return taskView(row);
  }

  async observe(
    client: PoolClient,
    task: Pick<TaskRow, 'ownerId' | 'id'>,
    observation: ModelObservation,
  ): Promise<void> {
    await client.query(
      `UPDATE mio_drama_tasks SET observations=observations || $3::jsonb WHERE owner_id=$1 AND id=$2`,
      [task.ownerId, task.id, JSON.stringify([observation])],
    );
  }

  async requeueUnstarted(client: PoolClient, task: Pick<TaskRow, 'ownerId' | 'id'>): Promise<void> {
    await this.workspace.db.writeOnSession(client, task.ownerId, async (writer) => {
      await writer.query(
        `UPDATE mio_drama_tasks SET state='pending',error_code=NULL WHERE owner_id=$1 AND id=$2 AND state='running'`,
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
          const current =
            task.action === 'episode_regenerate'
              ? await this.workspace.requireStructure(client, task.projectId)
              : null;
          const structure =
            current === null
              ? output
              : {
                  ...current.data,
                  items: current.data.items.map((item) =>
                    item.itemId === task.itemId ? output.items[0]! : item,
                  ),
                };
          if (current !== null && !structureFitsBudget(structure)) {
            finalState = 'failed';
            finalError = 'STRUCTURE_OUTPUT_TOO_LARGE';
          } else {
            revision = (
              await this.workspace.save(client, task.ownerId, task.projectId, {
                text: workspace.text,
                stage: 'structured',
                source: 'confirm',
                structure,
              })
            ).revision;
          }
        }
      }
      await client.query(
        `UPDATE mio_drama_tasks SET state=$3,output=$4,error_code=$5,settled_revision=$6 WHERE owner_id=$1 AND id=$2`,
        [
          task.ownerId,
          task.id,
          finalState,
          output === null ? null : JSON.stringify(output),
          finalError,
          revision,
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
          `UPDATE mio_drama_tasks SET state='unknown',error_code='EXECUTION_INTERRUPTED' WHERE id=$1`,
          [id],
        );
        return null;
      }
      const project = await db.project(writer, row.ownerId, row.projectId);
      if (project.status === 'archived') {
        await writer.query(
          `UPDATE mio_drama_tasks SET state='failed',error_code='PROJECT_ARCHIVED' WHERE id=$1`,
          [id],
        );
        return null;
      }
      await writer.query(`UPDATE mio_drama_tasks SET state='running' WHERE id=$1`, [id]);
      return row;
    });
  }
}
