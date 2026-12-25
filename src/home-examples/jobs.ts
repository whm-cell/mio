import type { DisplayNames, MediaPool, VoiceBindings } from './contracts.ts';
import { saveClaim, type DramaClaim } from './claims.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { HttpError } from '@mio/foundation/errors';
import { createLogger } from '@mio/foundation/logging';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { lockAssetOwner } from '../asset-library/references.ts';
import { transaction } from '../generations/transaction.ts';
import { HOME_EXAMPLE_OWNER_ID as system } from './contracts.ts';
import { snapshotCanvas } from './canvas.ts';
import { latestDramaFilms, snapshotDrama, type ExampleVoices } from './drama.ts';
import { canvasCoverCandidates, prepareCover, type CoverMedia } from './cover.ts';
import { planCopies, withCopies } from './assets.ts';
import { publish, requireSource, type Publication } from './slots.ts';
import { cleanupRetired } from './cleanup.ts';

const log = createLogger('app', 'home-examples');
export interface ExampleRuntime extends DisplayNames {
  pool: MediaPool;
  objects: AssetObjectStore;
  voices?: ExampleVoices | undefined;
  media?: CoverMedia | undefined;
}

type Job = (Publication & { kind: 'publish' }) | (DramaClaim & { bindings: VoiceBindings | null });
async function copyProject(runtime: ExampleRuntime, job: Job) {
  const { pool, objects, voices, media } = runtime;
  const { source_owner_id: owner, source_project_id: id, slot } = job;
  const { snapshot, candidates } = await transaction(pool, async (client) => {
    await lockAssetOwner(client, owner);
    await requireSource(client, slot, owner, id);
    if (slot === 'drama') {
      const bindings = job.kind === 'claim_drama' ? job.bindings : undefined;
      if (bindings === null)
        throw new HttpError(HTTP_STATUS.CONFLICT, 'HOME_EXAMPLE_REVISION_CONFLICT');
      const films = job.kind === 'publish' ? await latestDramaFilms(client, owner, id) : [];
      return {
        snapshot: await snapshotDrama(client, owner, id, voices, films, bindings),
        candidates: [],
      };
    }
    const snapshot = await snapshotCanvas(client, owner, id, runtime);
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
        const target = job.kind === 'publish' ? system : job.actor_id;
        const restore = async () => {
          await plan.register(client, target);
          return snapshot.restore(client, target, plan.ids);
        };
        let projectId: string;
        let revision: number;
        if (job.kind === 'publish') {
          ({ projectId, revision } = await publish(
            client,
            job,
            restore,
            snapshot.name,
            coverId,
            snapshot.voiceBindings,
          ));
        } else {
          await lockAssetOwner(client, target);
          ({ projectId } = await restore());
          revision = job.example_revision;
          await saveClaim(client, target, 'drama', revision, projectId);
        }
        await plan.handoff(client, target);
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

interface Admission {
  id: string;
  bindings: VoiceBindings;
}
export async function runNextExample(
  runtime: ExampleRuntime,
  admissions = new Map<string, VoiceBindings>(),
) {
  const local = [...admissions.keys()];
  const { pool } = runtime;
  const { rows } = await pool.query<Job>(
    `WITH selected AS (
    SELECT j.id,e.drama_voice_bindings AS bindings
    FROM mio_home_example_jobs j LEFT JOIN mio_home_examples e
      ON e.slot=j.slot AND e.revision=j.example_revision AND e.example_project_id=j.source_project_id
    WHERE j.status='pending'
      AND (j.kind='publish' OR e.slot IS NOT NULL OR j.id=ANY($1::uuid[]) OR j.created_at<now()-interval '30 minutes')
    ORDER BY j.created_at,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
   ) UPDATE mio_home_example_jobs j SET status='running',updated_at=now()
     FROM selected s WHERE j.id=s.id RETURNING j.*,s.bindings`,
    [local],
  );
  const job = rows[0];
  if (!job) {
    // The other instances have taken these jobs. Keep any admitted during this query.
    for (const id of local) admissions.delete(id);
    return false;
  }
  const bindings = admissions.get(job.id);
  admissions.delete(job.id);
  try {
    await copyProject(runtime, job.kind === 'claim_drama' && bindings ? { ...job, bindings } : job);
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
  // Preserve the exact binding snapshot for locally admitted claims even if the slot
  // switches before the next database poll. The worker never reads the replacement's voices.
  const admissions = new Map<string, VoiceBindings>();
  function wake(admission?: Admission) {
    if (admission) admissions.set(admission.id, admission.bindings);
    if (stopping || active) return;
    active = (async () => {
      // Expired attempts must never be replayed against a different source snapshot.
      await runtime.pool
        .query(`UPDATE mio_home_example_jobs SET status='failed',error_code='HOME_EXAMPLE_INTERRUPTED',updated_at=now()
      WHERE status='running' AND updated_at<now()-interval '30 minutes'`);
      while (!stopping || admissions.size) {
        const ran = await runNextExample(runtime, admissions);
        await cleanupRetired(runtime.pool);
        if (!ran && !admissions.size) break;
      }
    })()
      .catch(() => log.error('HOME_EXAMPLE_WORKER_FAILED'))
      .finally(() => {
        active = undefined;
      });
  }
  const timer = setInterval(() => wake(), 5000);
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
