import { createLogger } from '@mio/foundation/logging';
import type { DramaTaskClient } from './media-task-lock.ts';
import type { PromptRuntime } from '../prompts/runner.ts';
import { createDramaPromptRunner, dramaPromptFailure } from './prompt-execution.ts';
import type { TaskRow } from './script-contracts.ts';
import { withDramaTaskLock } from './media-task-lock.ts';
import { makeScriptProgressWriter } from './script-progress.ts';
import { executeFormalEpisodeScript, executeScriptTask } from './script-task-runner.ts';
import { structureFitsBudget } from './structure-limits.ts';
import type { DramaTaskStore } from './tasks.ts';
import type { ClaimedTask, DramaProviders } from './tasks.ts';
import { structuredTaskPredicate } from './tasks.ts';
import type { SubjectTaskStore, ClaimedSubjectTask } from './subject-tasks.ts';
import { executeSubjectTask } from './subject-task-runner.ts';
import { executeStoryboardTask } from './storyboard-task-runner.ts';
import type { StoryboardTaskStore } from './storyboard-tasks.ts';

const log = createLogger('app', 'drama');
const taskConcurrency = 4;

function isSubjectTask(task: ClaimedTask): task is ClaimedSubjectTask {
  return task.action === 'subject_extract' || task.action === 'subject_fields';
}

export class DramaTaskRunner {
  readonly store: DramaTaskStore;
  readonly runtime: PromptRuntime;
  readonly providers: DramaProviders;
  readonly subjects: SubjectTaskStore;
  readonly storyboards: StoryboardTaskStore | undefined;
  constructor(
    store: DramaTaskStore,
    runtime: PromptRuntime,
    providers: DramaProviders,
    subjects: SubjectTaskStore,
    storyboards?: StoryboardTaskStore,
  ) {
    this.store = store;
    this.runtime = runtime;
    this.providers = providers;
    this.subjects = subjects;
    this.storyboards = storyboards;
  }

  private async execute(client: DramaTaskClient, task: ClaimedTask): Promise<void> {
    let apiKey: string;
    try {
      apiKey = this.providers.openAccountSnapshot(task.ownerId, task.credential);
    } catch {
      const error = 'PROVIDER_CREDENTIAL_UNAVAILABLE';
      if (task.action === 'storyboard_generate' || task.action === 'storyboard_rework')
        return this.storyboards!.settle(client, task, 'failed', null, error, null);
      if (isSubjectTask(task))
        return this.subjects.settle(client, task, 'failed', null, error, null);
      if (task.action === 'episode_script_generate')
        return this.store.settleEpisodeScript(client, task, 'failed', null, error, null);
      return this.store.settle(client, task, 'failed', null, error, null);
    }
    const snapshot = { ...task.snapshot, apiKey };
    const execution = createDramaPromptRunner(this.runtime, task, snapshot, {
      beforeAttempt: () =>
        this.providers.assertChatRouteAvailable({ userId: task.ownerId }, task.snapshot),
      observe: (observation) => this.store.observe(client, task, observation),
      recordValidationIssues: (issues) => this.store.recordValidationIssues(client, task, issues),
    });
    if (task.action === 'storyboard_generate' || task.action === 'storyboard_rework') {
      if (this.storyboards === undefined) throw new TypeError('Storyboard task store required');
      await executeStoryboardTask(client, task, execution.run, this.store, this.storyboards);
      return;
    }
    if (isSubjectTask(task)) {
      const result = await this.subjects
        .withFrozenCards(client, task)
        .then((frozen) => executeSubjectTask(frozen, execution.run))
        .catch(dramaPromptFailure);
      if (result.state === 'pending') return this.store.requeueUnstarted(client, task);
      if (result.state !== 'succeeded')
        return this.subjects.settle(
          client,
          task,
          result.state,
          null,
          result.error,
          result.errorMessage ?? null,
        );
      return this.subjects.settle(client, task, 'succeeded', result.output, null, null);
    }
    if (task.action === 'episode_script_generate') {
      const result = await executeFormalEpisodeScript(task, execution.run).catch(
        dramaPromptFailure,
      );
      if (result.state === 'pending') return this.store.requeueUnstarted(client, task);
      return result.state === 'succeeded'
        ? this.store.settleEpisodeScript(client, task, 'succeeded', result.text, null, null)
        : this.store.settleEpisodeScript(
            client,
            task,
            result.state,
            null,
            result.error,
            result.errorMessage ?? null,
          );
    }
    const result = await executeScriptTask(
      task,
      snapshot,
      execution,
      makeScriptProgressWriter(client, task),
    ).catch(dramaPromptFailure);
    if (result.state === 'pending') return this.store.requeueUnstarted(client, task);
    if (result.state !== 'succeeded')
      return this.store.settle(
        client,
        task,
        result.state,
        null,
        result.error,
        result.errorMessage ?? null,
      );
    if (task.action !== 'episode_regenerate' && !structureFitsBudget(result.output))
      return this.store.settle(client, task, 'failed', null, 'STRUCTURE_OUTPUT_TOO_LARGE', null);
    return this.store.settle(client, task, 'succeeded', result.output, null, null);
  }

  async round(): Promise<void> {
    const pool = this.store.workspace.db.pool;
    const predicate =
      this.storyboards === undefined
        ? `${structuredTaskPredicate} AND action NOT IN ('storyboard_generate','storyboard_rework')`
        : structuredTaskPredicate;
    const { rows } = await pool.query<Pick<TaskRow, 'id'>>(
      `SELECT id FROM (
         SELECT DISTINCT ON (t.owner_id) t.id,t.created_at FROM mio_drama_tasks t
         WHERE t.state IN ('pending','running') AND ${predicate}
         AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=t.owner_id)
         ORDER BY t.owner_id,t.created_at,t.id
       ) eligible ORDER BY created_at,id LIMIT 20`,
    );
    const pending = rows.values();
    const worker = async () => {
      for (const { id } of pending) {
        try {
          await withDramaTaskLock(pool, id, async (client) => {
            const task = await this.store.claim(client, id);
            if (task !== null) await this.execute(client, task);
          });
        } catch {
          log.error('DRAMA_TASK_ROUND_FAILED');
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(taskConcurrency, rows.length) }, worker));
  }
}
