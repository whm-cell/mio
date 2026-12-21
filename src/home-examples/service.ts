import { startExampleWorker, type ExampleRuntime } from './jobs.ts';
import { admitClaim, claimJob } from './claims.ts';
import { HOME_EXAMPLE_OWNER_ID as system } from './contracts.ts';
import type { Slot } from './contracts.ts';

interface CardRow {
  slot: Slot;
  revision: number;
  title: string;
  raw_key: string | null;
  content_type: string | null;
}
export async function readCards({ pool, objects }: ExampleRuntime) {
  const { rows } = await pool.query<CardRow>(
    `SELECT e.slot,e.revision,e.title,a.raw_key,a.content_type
 FROM mio_home_examples e LEFT JOIN mio_assets a ON a.id=e.cover_asset_id AND a.owner_id=$1
 AND a.state='ready' AND a.content_type LIKE 'image/%' AND NOT EXISTS(
 SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key AND g.state IN ('pending','deleting','deleted'))`,
    [system],
  );
  function card(slot: Slot) {
    const row = rows.find((item) => item.slot === slot);
    if (!row) return null;
    const coverUrl =
      row.raw_key && row.content_type ? objects.originalUrl!(row.raw_key, row.content_type) : null;
    return { slot, revision: row.revision, title: row.title, coverUrl };
  }
  return { canvas: card('canvas'), drama: card('drama') };
}

export function createHomeExamples(runtime: ExampleRuntime) {
  const worker = startExampleWorker(runtime);
  return {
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
