import { startExampleWorker, type ExampleRuntime } from './jobs.ts';
import { admitClaim, claimJob } from './claims.ts';
import { createExampleManagement, readCards } from './management.ts';
import type { Slot } from './contracts.ts';

export function createHomeExamples(runtime: ExampleRuntime) {
  const worker = startExampleWorker(runtime);
  return {
    management: createExampleManagement(runtime, worker.wake),
    cards: () => readCards(runtime),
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
