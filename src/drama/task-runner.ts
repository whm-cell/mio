import { createLogger } from '@mio/foundation/logging';
import type { PromptRuntime } from '../prompts/runner.ts';
import type { ScriptStructure, TaskRow } from './script-contracts.ts';
import { structureSpec } from './structure-spec.ts';
import { structureFitsBudget } from './structure-limits.ts';
import type { DramaTaskStore } from './tasks.ts';
import type { ClaimedTask, DramaProviders } from './tasks.ts';
import { structuredTaskPredicate } from './tasks.ts';
import type { SubjectTaskStore, ClaimedSubjectTask } from './subject-tasks.ts';
import { combineSubjects } from './subject-tasks.ts';
import { subjectSpec } from './subject-spec.ts';
import type { ExtractedSubject } from './subject-contracts.ts';
import { executeStoryboardTask } from './storyboard-task-runner.ts';
import type { StoryboardTaskStore } from './storyboard-tasks.ts';

const log = createLogger('app', 'drama');

/** Ordered chunk contributions use frozen episode refs. No second model merge or fallback. */
function combine(parts: readonly ScriptStructure[]): ScriptStructure {
  const first = parts[0]!;
  const subjects = new Map<string, ScriptStructure['subjects'][number]>();
  for (const part of parts)
    for (const subject of part.subjects)
      subjects.set(JSON.stringify([subject.kind, subject.name]), subject);
  return {
    ...first,
    worldbuilding: parts
      .map((part) => part.worldbuilding)
      .filter((text) => text.length > 0)
      .join('\n'),
    scriptDesign: parts
      .map((part) => part.scriptDesign)
      .filter((text) => text.length > 0)
      .join('\n'),
    subjects: [...subjects.values()],
    items: first.items.map((item, index) => ({
      ...item,
      summary: parts
        .map((part) => part.items[index]!.summary)
        .filter((text) => text.length > 0)
        .join('\n'),
      text: parts
        .map((part) => part.items[index]!.text)
        .filter((text) => text.length > 0)
        .join('\n'),
    })),
  };
}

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

  private async execute(task: ClaimedTask): Promise<void> {
    if (task.action === 'storyboard_generate' || task.action === 'storyboard_rework') {
      if (this.storyboards === undefined) throw new TypeError('Storyboard task store required');
      await executeStoryboardTask(task, this.runtime, this.providers, this.store, this.storyboards);
      return;
    }
    if (isSubjectTask(task)) {
      await this.executeSubjects(task);
      return;
    }
    let apiKey: string;
    try {
      apiKey = this.providers.openAccountSnapshot(task.ownerId, task.credential);
    } catch {
      await this.store.settle(task, 'failed', null, 'PROVIDER_CREDENTIAL_UNAVAILABLE');
      return;
    }
    const output: ScriptStructure[] = [];
    try {
      for (const [index, input] of task.input.entries()) {
        const result = await this.runtime.executeStructuredPrompt({
          ownerId: task.ownerId,
          snapshot: { ...task.snapshot, apiKey },
          signal: new AbortController().signal,
          evidence: `${task.id}:${task.requestId}:${index}`,
          spec: structureSpec(task.action),
          input,
          observe: (observation) => this.store.observe(task, observation),
        });
        if (result.status !== 'succeeded') {
          await this.store.settle(
            task,
            result.status === 'unknown' ? 'unknown' : 'failed',
            null,
            result.status === 'cancelled' ? 'CANCELLED' : result.error,
          );
          return;
        }
        output.push(result.value);
      }
    } catch {
      // Unexpected execution/observation loss cannot prove whether an outbound request ran.
      await this.store.settle(task, 'unknown', null, 'EXECUTION_INTERRUPTED');
      return;
    }
    const value = combine(output);
    if (!structureFitsBudget(value)) {
      await this.store.settle(task, 'failed', value, 'STRUCTURE_OUTPUT_TOO_LARGE');
      return;
    }
    await this.store.settle(task, 'succeeded', value, null);
  }

  private async executeSubjects(task: ClaimedSubjectTask): Promise<void> {
    let apiKey: string;
    try {
      apiKey = this.providers.openAccountSnapshot(task.ownerId, task.credential);
    } catch {
      await this.subjects.settle(task, 'failed', null, 'PROVIDER_CREDENTIAL_UNAVAILABLE');
      return;
    }
    const output: (readonly ExtractedSubject[])[] = [];
    try {
      for (const [index, input] of task.input.chunks.entries()) {
        const result = await this.runtime.executeStructuredPrompt({
          ownerId: task.ownerId,
          snapshot: { ...task.snapshot, apiKey },
          signal: new AbortController().signal,
          evidence: `${task.id}:${task.requestId}:${index}`,
          spec: subjectSpec(task.action),
          input,
          observe: (observation) => this.store.observe(task, observation),
        });
        if (result.status !== 'succeeded') {
          await this.subjects.settle(
            task,
            result.status === 'unknown' ? 'unknown' : 'failed',
            null,
            result.status === 'cancelled' ? 'CANCELLED' : result.error,
          );
          return;
        }
        output.push(result.value);
      }
    } catch {
      await this.subjects.settle(task, 'unknown', null, 'EXECUTION_INTERRUPTED');
      return;
    }
    const combined = combineSubjects(output);
    if (combined.length > 54 || Buffer.byteLength(JSON.stringify(combined)) > 512 * 1024) {
      await this.subjects.settle(task, 'failed', combined, 'SUBJECT_OUTPUT_TOO_LARGE');
      return;
    }
    await this.subjects.settle(task, 'succeeded', combined, null);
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
      const client = await pool.connect();
      let locked = false;
      try {
        locked = (
          await client.query<{ locked: boolean }>(
            'SELECT pg_try_advisory_lock(7401,hashtext($1)) AS locked',
            [id],
          )
        ).rows[0]!.locked;
        if (!locked) continue;
        const task = await this.store.claim(client, id);
        if (task !== null) await this.execute(task);
      } catch {
        log.error('DRAMA_TASK_ROUND_FAILED');
      } finally {
        let broken = false;
        if (locked) {
          try {
            await client.query('SELECT pg_advisory_unlock(7401,hashtext($1))', [id]);
          } catch {
            broken = true;
          }
        }
        client.release(broken);
      }
    }
  }
}
