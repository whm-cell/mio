import { transaction } from '../generations/transaction.ts';
import { startExampleWorker, type ExampleRuntime } from './jobs.ts';
import { admitClaim, claimJob } from './claims.ts';
import { createExampleManagement, readCards } from './management.ts';
import type { Slot } from './contracts.ts';
import { previewCanvas } from './preview-canvas.ts';
import { previewDrama } from './preview-drama.ts';
import { previewText } from './preview-media.ts';

export function createHomeExamples(runtime: ExampleRuntime) {
  const worker = startExampleWorker(runtime);
  return {
    management: createExampleManagement(runtime, worker.wake),
    cards: () => readCards(runtime),
    preview: (slot: Slot) =>
      transaction(runtime.pool, async (client) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const { rows } = await client.query<{
          revision: number;
          title: string;
          example_project_id: string;
        }>('SELECT revision,title,example_project_id FROM mio_home_examples WHERE slot=$1', [slot]);
        if (!rows[0]) return null;
        const { revision, title, example_project_id: projectId } = rows[0];
        const read = slot === 'canvas' ? previewCanvas : previewDrama;
        return {
          slot,
          revision,
          title: previewText(title),
          ...(await read(client, projectId, runtime.objects, revision)),
        };
      }),
    async claim(owner: string, slot: Slot) {
      const result = await admitClaim(runtime.pool, owner, slot);
      if (result.status === 'ready') return result;
      if (result.bindings) worker.wake({ id: result.jobId, bindings: result.bindings });
      return { status: result.status, slot: result.slot, jobId: result.jobId };
    },
    claimJob: (owner: string, id: string) => claimJob(runtime.pool, owner, id),
    close: worker.close,
  };
}
export type HomeExamples = ReturnType<typeof createHomeExamples>;
