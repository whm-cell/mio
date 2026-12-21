import type { MediaPool } from './contracts.ts';
import { HttpError } from '@mio/foundation/errors';
import { createLogger } from '@mio/foundation/logging';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { lockAssetOwner } from '../asset-library/references.ts';
import { transaction } from '../generations/transaction.ts';
import { HOME_EXAMPLE_OWNER_ID as system } from './contracts.ts';
import { snapshotCanvas } from './canvas.ts';
import { snapshotDrama, type ExampleVoices } from './drama.ts';
import { canvasCoverCandidates, prepareCover, type CoverMedia } from './cover.ts';
import { planCopies, withCopies } from './assets.ts';
import { publish, requireSource, type Publication } from './slots.ts';
import { cleanupRetired } from './cleanup.ts';

const log = createLogger('app', 'home-examples');
export interface ExampleRuntime {
  pool: MediaPool;
  objects: AssetObjectStore;
  voices?: ExampleVoices | undefined;
  media?: CoverMedia | undefined;
}

async function freeze({ pool, objects, voices, media }: ExampleRuntime, job: Publication) {
  const { source_owner_id: owner, source_project_id: id, slot } = job;
  const { snapshot, candidates } = await transaction(pool, async (client) => {
    await lockAssetOwner(client, owner);
    await requireSource(client, slot, owner, id);
    if (slot === 'drama')
      return { snapshot: await snapshotDrama(client, owner, id, voices), candidates: [] };
    const snapshot = await snapshotCanvas(client, owner, id);
    const candidates = await canvasCoverCandidates(client, owner, id);
    return {
      snapshot,
      candidates: candidates.filter((candidate) => snapshot.assets.has(candidate)),
    };
  });
  const cover = await prepareCover(pool, objects, candidates, media);
  const plan = await planCopies(pool, objects, snapshot, cover, slot === 'canvas');
  const coverId = snapshot.coverId === null ? plan.coverId : plan.ids.get(snapshot.coverId)!;
  await withCopies(
    objects,
    plan.transfers,
    async () => {
      await transaction(pool, async (client) => {
        const { projectId, revision } = await publish(
          client,
          job,
          async () => {
            await plan.register(client, system);
            return snapshot.restore(client, system, plan.ids);
          },
          snapshot.name,
          coverId,
          snapshot.voiceBindings,
        );
        await plan.handoff(client, system);
        const result = await client.query(
          `UPDATE mio_home_example_jobs SET status='succeeded',updated_at=now(),result_project_id=$2,example_revision=$3 WHERE id=$1 AND status='running'`,
          [job.id, projectId, revision],
        );
        if (!result.rowCount) throw new Error('EXAMPLE_JOB_EXPIRED');
      });
    },
    { pool, id: job.id },
  );
}

export async function runNextExample(runtime: ExampleRuntime) {
  const { pool } = runtime;
  const { rows } =
    await pool.query<Publication>(`UPDATE mio_home_example_jobs SET status='running',updated_at=now()
   WHERE id=(SELECT id FROM mio_home_example_jobs WHERE kind='publish' AND status='pending' ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
   RETURNING *`);
  const job = rows[0];
  if (!job) return false;
  try {
    await freeze(runtime, job);
  } catch (error) {
    const code = error instanceof HttpError ? error.code : 'HOME_EXAMPLE_COPY_FAILED';
    log.error('HOME_EXAMPLE_JOB_FAILED', { jobId: job.id, errorCode: code });
    await pool.query(
      `UPDATE mio_home_example_jobs SET status='failed',error_code=$2,error_message=$2,updated_at=now()
     WHERE id=$1 AND status='running'`,
      [job.id, code],
    );
  }
  return true;
}

export function startExampleWorker(runtime: ExampleRuntime) {
  let active: Promise<void> | undefined;
  let stopping = false;
  function wake() {
    if (stopping || active) return;
    active = (async () => {
      // Expired attempts must never be replayed against a different source snapshot.
      await runtime.pool
        .query(`UPDATE mio_home_example_jobs SET status='failed',error_code='HOME_EXAMPLE_INTERRUPTED',updated_at=now()
      WHERE status='running' AND updated_at<now()-interval '30 minutes'`);
      while (!stopping && (await runNextExample(runtime))) await cleanupRetired(runtime.pool);
      if (!stopping) await cleanupRetired(runtime.pool);
    })()
      .catch(() => log.error('HOME_EXAMPLE_WORKER_FAILED'))
      .finally(() => {
        active = undefined;
      });
  }
  const timer = setInterval(wake, 5000);
  timer.unref();
  wake();
  return {
    wake,
    async close() {
      stopping = true;
      clearInterval(timer);
      await active;
    },
  };
}
