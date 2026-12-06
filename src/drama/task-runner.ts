import { createLogger } from '@mio/foundation/logging';
import type { DramaTaskClient } from './media-task-lock.ts';
import type { PromptRuntime } from '../prompts/runner.ts';
import { createDramaPromptRunner, dramaPromptFailure } from './prompt-execution.ts';
import type { DramaPromptRunner } from './prompt-execution.ts';
import type { TaskRow } from './script-contracts.ts';
import { withDramaTaskLock } from './media-task-lock.ts';
import { makeScriptProgressWriter } from './script-progress.ts';
import { executeFormalEpisodeScript, executeScriptTask } from './script-task-runner.ts';
import { structureFitsBudget } from './structure-limits.ts';
import type { DramaTaskStore } from './tasks.ts';
import type { ClaimedTask, DramaProviders } from './tasks.ts';
import { structuredTaskPredicate } from './tasks.ts';
import type { SubjectTaskStore, ClaimedSubjectTask } from './subject-tasks.ts';
import { subjectSpec } from './subject-spec.ts';
import { refineSubjectExtraction } from './subject-prompt-refinement.ts';
import {
  combineSubjectContributions,
  completeReviewedSubjects,
  subjectTaskOutput,
} from './subject-extraction.ts';
import type { ExtractedSubject } from './subject-contracts.ts';
import { executeStoryboardTask } from './storyboard-task-runner.ts';
import type { StoryboardTaskStore } from './storyboard-tasks.ts';

const log = createLogger('app', 'drama');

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
        return this.storyboards!.settle(client, task, 'failed', null, error);
      if (isSubjectTask(task)) return this.subjects.settle(client, task, 'failed', null, error);
      if (task.action === 'episode_script_generate')
        return this.store.settleEpisodeScript(client, task, 'failed', null, error);
      return this.store.settle(client, task, 'failed', null, error);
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
      await this.executeSubjects(client, task, execution.run);
      return;
    }
    if (task.action === 'episode_script_generate') {
      const result = await executeFormalEpisodeScript(task, execution.run).catch(
        dramaPromptFailure,
      );
      if (result.state === 'pending') return this.store.requeueUnstarted(client, task);
      return result.state === 'succeeded'
        ? this.store.settleEpisodeScript(client, task, 'succeeded', result.text, null)
        : this.store.settleEpisodeScript(client, task, result.state, null, result.error);
    }
    const result = await executeScriptTask(
      task,
      snapshot,
      execution,
      makeScriptProgressWriter(client, task),
    ).catch(dramaPromptFailure);
    if (result.state === 'pending') return this.store.requeueUnstarted(client, task);
    if (result.state !== 'succeeded')
      return this.store.settle(client, task, result.state, null, result.error);
    if (task.action !== 'episode_regenerate' && !structureFitsBudget(result.output))
      return this.store.settle(client, task, 'failed', null, 'STRUCTURE_OUTPUT_TOO_LARGE');
    return this.store.settle(client, task, 'succeeded', result.output, null);
  }

  private async executeSubjects(
    client: DramaTaskClient,
    task: ClaimedSubjectTask,
    run: DramaPromptRunner['run'],
  ): Promise<void> {
    const output: (readonly ExtractedSubject[])[] = [];
    const roster = task.input.chunks[0]?.roster;
    const spec = subjectSpec(task.action, task.input.field, roster !== undefined);
    let combined: readonly ExtractedSubject[];
    try {
      for (const [index, input] of task.input.chunks.entries()) {
        const result = await run(spec, input, String(index), index === 0);
        if (result.status === 'pending') {
          await this.store.requeueUnstarted(client, task);
          return;
        }
        if (result.status !== 'succeeded') {
          await this.subjects.settle(
            client,
            task,
            result.status === 'unknown' ? 'unknown' : 'failed',
            null,
            result.status === 'cancelled' ? 'CANCELLED' : result.error,
          );
          return;
        }
        output.push(completeReviewedSubjects(result.value, input));
      }
      if (task.input.field === 'description') {
        const descriptions = output.flat().filter(({ description }) => description.length > 0);
        const first = descriptions[0];
        if (first === undefined) {
          return this.subjects.settle(client, task, 'failed', null, 'SCENE_DESCRIPTION_NOT_FOUND');
        }
        const description = [...new Set(descriptions.map((row) => row.description))].join('\n');
        if (Array.from(description).length > 3000)
          return this.subjects.settle(client, task, 'failed', null, 'SUBJECT_OUTPUT_TOO_LARGE');
        combined = [{ ...first, description }];
      } else
        combined =
          task.action === 'subject_extract'
            ? combineSubjectContributions(output, roster)
            : output[0]!;
      if (task.action === 'subject_extract' && combined.length <= 54) {
        const refined = await refineSubjectExtraction(combined, task.input.chunks, run);
        if (refined.status === 'unknown') {
          await this.subjects.settle(client, task, 'unknown', null, refined.error);
          return;
        }
        if (refined.status === 'failed') {
          await this.subjects.settle(
            client,
            task,
            'failed',
            refined.value,
            'SUBJECT_OUTPUT_TOO_LARGE',
          );
          return;
        }
        combined = refined.value;
      }
    } catch (error) {
      const failure = dramaPromptFailure(error);
      await this.subjects.settle(client, task, failure.state, null, failure.error);
      return;
    }
    if (
      combined.length > 54 ||
      Buffer.byteLength(JSON.stringify(subjectTaskOutput(combined))) > 512 * 1024
    ) {
      await this.subjects.settle(client, task, 'failed', combined, 'SUBJECT_OUTPUT_TOO_LARGE');
      return;
    }
    await this.subjects.settle(client, task, 'succeeded', combined, null);
  }

  async round(): Promise<void> {
    const pool = this.store.workspace.db.pool;
    const predicate =
      this.storyboards === undefined
        ? `${structuredTaskPredicate} AND action NOT IN ('storyboard_generate','storyboard_rework')`
        : structuredTaskPredicate;
    const pending = await pool.query<
      Pick<TaskRow, 'id'>
    >(`SELECT id FROM mio_drama_tasks t WHERE state IN ('pending','running')
      AND ${predicate}
      AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=t.owner_id) ORDER BY created_at,id LIMIT 20`);
    for (const { id } of pending.rows) {
      try {
        await withDramaTaskLock(pool, id, async (client) => {
          const task = await this.store.claim(client, id);
          if (task !== null) await this.execute(client, task);
        });
      } catch {
        log.error('DRAMA_TASK_ROUND_FAILED');
      }
    }
  }
}
