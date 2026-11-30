import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { MEDIA_VERSION } from '@mio/compute-contracts';
import type { MediaResult } from '@mio/compute-contracts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { MediaStore } from '../../src/compute/media-store.ts';
import { insertMedia } from '../../src/compute/media-mutations.ts';
import { mediaRequestHash } from '../../src/compute/media-model.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture() {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  const store = new AssetStore(new Pool({ connectionString: db.url }), true);
  const media = new MediaStore(new Pool({ connectionString: db.url }));
  onTestFinished(async () => {
    await Promise.all([pool.end(), store.close(), media.close()]);
    await db.close();
  });
  await pool.query(assetSchemaSQL);
  await pool.query(computeSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  const id = randomUUID(),
    lease = randomUUID();
  const owner = 'handoff-owner',
    key = `mio/raw/${id}/${randomUUID()}`;
  await store.create(id, owner, 'clip.mp4', 'video/mp4', 3);
  await store.claim(id, owner, 'stage-etag', lease);
  await store.commit(id, owner, lease, key);
  const intent = (await store.claimDerivative())!;
  const request = {
    requestId: intent.request_id,
    operation: 'video.derivatives' as const,
    inputs: [{ assetId: id }],
    parameters: { profile: 'ordinary' as const },
  };
  const snapshot = [{ assetId: id, key, sizeBytes: 3, etag: 'raw-etag' }];
  const holds = async () =>
    (
      await pool.query(
        'SELECT consumer_kind,resource_id,asset_id,position_key FROM mio_library_references ORDER BY consumer_kind',
      )
    ).rows;
  const pending = {
    consumer_kind: 'asset-derivative-intent',
    resource_id: id,
    asset_id: id,
    position_key: 'ordinary',
  };
  return { db, pool, store, media, id, owner, intent, request, snapshot, holds, pending };
}

it.each(['link-first', 'result-first'] as const)(
  'serializes %s handoff against a terminal result without resurrecting task holds',
  async (order) => {
    const f = await fixture();
    const job = (await f.media.create(f.owner, f.request, f.snapshot)).job;
    const result: MediaResult = {
      version: MEDIA_VERSION,
      type: 'media.result',
      messageId: randomUUID(),
      commandId: job.command_id,
      jobId: job.id,
      attemptId: job.attempt_id,
      attempt: job.attempt,
      state: 'failed',
      errorCode: 'INPUT_INVALID',
    };
    const blocker = await f.pool.connect();
    await blocker.query('BEGIN');
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    await blocker.query('SELECT id FROM mio_media_jobs WHERE id=$1 FOR UPDATE', [job.id]);
    const first =
      order === 'link-first' ? f.store.linkDerivative(f.intent, job.id) : f.media.accept(result);
    let second: Promise<void> | undefined;
    try {
      await vi.waitFor(
        async () =>
          expect(
            (
              await f.pool.query(
                'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
                [pid],
              )
            ).rowCount,
          ).toBeGreaterThan(0),
        { timeout: 4000 },
      );
      second =
        order === 'link-first' ? f.media.accept(result) : f.store.linkDerivative(f.intent, job.id);
      expect(await f.holds()).toEqual([
        f.pending,
        {
          consumer_kind: 'media-task',
          resource_id: job.id,
          asset_id: f.id,
          position_key: 'input:0',
        },
      ]);
      await blocker.query('COMMIT');
      await Promise.all([first, second]);
      expect((await f.media.ownerView(job.id, f.owner))!.state).toBe('failed');
      expect(await f.holds()).toEqual([]);
      await f.store.linkDerivative(f.intent, job.id);
      expect(await f.holds()).toEqual([]);
      expect(
        (await f.pool.query('SELECT job_id,error_code FROM mio_asset_derivative_intents')).rows,
      ).toEqual([{ job_id: job.id, error_code: null }]);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      await Promise.all([first, second]);
    }
  },
);

it('retains the admitted task hold when a rejection commits before its admission becomes visible', async () => {
  const f = await fixture();
  const admission = await f.pool.connect();
  await admission.query('BEGIN');
  try {
    const job = await insertMedia(
      admission,
      f.owner,
      f.request,
      mediaRequestHash(f.request),
      f.snapshot,
    );
    // The source/hold are committed together when admission finishes, even if intent rejection wins first.
    await f.store.rejectDerivative(f.intent, 'INPUT_INVALID');
    expect(await f.holds()).toEqual([]);
    await admission.query('COMMIT');
    expect(await f.holds()).toEqual([
      { consumer_kind: 'media-task', resource_id: job.id, asset_id: f.id, position_key: 'input:0' },
    ]);
    await f.store.linkDerivative(f.intent, job.id);
    expect(
      (await f.pool.query('SELECT job_id,error_code FROM mio_asset_derivative_intents')).rows,
    ).toEqual([{ job_id: job.id, error_code: null }]);
    await f.media.accept({
      version: MEDIA_VERSION,
      type: 'media.result',
      messageId: randomUUID(),
      commandId: job.command_id,
      jobId: job.id,
      attemptId: job.attempt_id,
      attempt: job.attempt,
      state: 'failed',
      errorCode: 'INPUT_INVALID',
    });
    expect(await f.holds()).toEqual([]);
  } finally {
    await admission.query('ROLLBACK');
    admission.release();
  }
});
