import { transaction } from '../generations/transaction.ts';
import { startExampleWorker, type ExampleRuntime } from './jobs.ts';
import { admitClaim, claimJob } from './claims.ts';
import { createExampleManagement, readCards } from './management.ts';
import { HOME_EXAMPLE_OWNER_ID as system, type Slot } from './contracts.ts';
import { previewCanvas } from './preview-canvas.ts';
import { previewDrama } from './preview-drama.ts';

function coalesceInFlight<T>(loader: () => Promise<T>): () => Promise<T> {
  let active: Promise<T> | undefined;
  return () => {
    if (active) return active;
    const promise = Promise.resolve()
      .then(loader)
      .finally(() => {
        if (active === promise) active = undefined;
      });
    active = promise;
    return promise;
  };
}

export function createHomeExamples(runtime: ExampleRuntime) {
  const loadPreview = (slot: Slot) =>
    transaction(runtime.pool, async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const { rows } = await client.query<{
        revision: number;
        title: string;
        example_project_id: string;
        source_owner_id: string;
      }>(
        'SELECT revision,title,example_project_id,source_owner_id FROM mio_home_examples WHERE slot=$1',
        [slot],
      );
      if (!rows[0]) return null;
      const { revision, title, example_project_id: projectId, source_owner_id: owner } = rows[0];
      // Publication preserves literal IDs in author text, including non-UUID account IDs.
      const previewText = (value: string) =>
        value
          .replaceAll(system, '…')
          .replace(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/gi, '…')
          .replaceAll(owner, '…');
      const read = slot === 'canvas' ? previewCanvas : previewDrama;
      return {
        slot,
        revision,
        title: previewText(title),
        ...(await read(client, projectId, runtime.objects, revision, previewText)),
      };
    });

  const readCardsCoalesced = coalesceInFlight(() => readCards(runtime));
  const previewCoalesced: Record<Slot, () => Promise<Awaited<ReturnType<typeof loadPreview>>>> = {
    canvas: coalesceInFlight(() => loadPreview('canvas')),
    drama: coalesceInFlight(() => loadPreview('drama')),
  };
  const worker = startExampleWorker(runtime);
  return {
    management: createExampleManagement(runtime, worker.wake),
    cards: readCardsCoalesced,
    preview: (slot: Slot) => previewCoalesced[slot](),
    async claim(owner: string, slot: Slot) {
      const result = await admitClaim(runtime.pool, owner, slot);
      if (result.status === 'ready') return result;
      if (result.bindings) worker.wake({ id: result.jobId, bindings: result.bindings });
      return { status: result.status, slot: result.slot, jobId: result.jobId };
    },
    claimJob: (owner: string, id: string) => claimJob(runtime.pool, owner, id),
    close: () => worker.close(),
  };
}
export type HomeExamples = ReturnType<typeof createHomeExamples>;
