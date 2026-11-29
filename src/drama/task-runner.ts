import { createLogger } from '@mio/foundation/logging';
import type { PromptRuntime } from '../prompts/runner.ts';
import type { ScriptStructure, TaskRow } from './script-contracts.ts';
import { structureSpec } from './structure-spec.ts';
import type { DramaTaskStore } from './tasks.ts';
import type { ClaimedTask, DramaProviders } from './tasks.ts';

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

export class DramaTaskRunner {
  readonly store: DramaTaskStore;
  readonly runtime: PromptRuntime;
  readonly providers: DramaProviders;
  constructor(store: DramaTaskStore, runtime: PromptRuntime, providers: DramaProviders) {
    this.store = store;
    this.runtime = runtime;
    this.providers = providers;
  }

  private async execute(task: ClaimedTask): Promise<void> {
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
    if (
      Buffer.byteLength(JSON.stringify(value)) > 1024 * 1024 ||
      value.subjects.length > 54 ||
      value.items.some(
        (item) =>
          Buffer.byteLength(item.text) > 256 * 1024 || Array.from(item.summary).length > 3000,
      )
    ) {
      await this.store.settle(task, 'failed', value, 'STRUCTURE_OUTPUT_TOO_LARGE');
      return;
    }
    await this.store.settle(task, 'succeeded', value, null);
  }

  async round(): Promise<void> {
    const pool = this.store.workspace.db.pool;
    const pending = await pool.query<
      Pick<TaskRow, 'id'>
    >(`SELECT id FROM mio_drama_tasks t WHERE state IN ('pending','running')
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
        if (locked) await client.query('SELECT pg_advisory_unlock(7401,hashtext($1))', [id]);
        client.release();
      }
    }
  }
}
