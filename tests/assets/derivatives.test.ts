import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import type { AssetObjectStore, AssetPrincipal } from '../../src/assets/contracts.ts';
import { startAssetDerivatives } from '../../src/assets/derivatives.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { createAssetService } from '../../src/assets/service.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { MediaStore } from '../../src/compute/media-store.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

const actor = { userId: 'derivatives-owner', sessionId: 'session' };
const sources = new Map<string, string>();
const objects: AssetObjectStore = {
  uploadUrl: (key) => key,
  downloadUrl: (key) => 'https://private.example/' + key,
  async head(key) {
    const etag = sources.get(key);
    if (!etag) throw Object.assign(new Error('MISSING'), { statusCode: 404 });
    return { size: 12, etag };
  },
  async copy(source, target, etag) {
    if (sources.get(source) !== etag) throw new Error('ETAG_MISMATCH');
    sources.set(target, 'raw-' + etag);
  },
  async delete(key) {
    sources.delete(key);
  },
};

async function stage(service: ReturnType<typeof createAssetService>, owner: AssetPrincipal) {
  const { assetId, uploadUrl } = await service.create(owner, 'clip.mp4', 'VIDEO/MP4', 12);
  sources.set(uploadUrl, 'staging-fixture');
  return assetId;
}

it('commits one ordinary intent atomically and resumes quota-pending admission with the same request identity', async () => {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  const store = new AssetStore(new Pool({ connectionString: db.url }), true);
  const service = createAssetService(store, objects);
  const media = new MediaStore(new Pool({ connectionString: db.url }));
  let scheduler: ReturnType<typeof startAssetDerivatives> | undefined;
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(assetLibrarySchemaSQL);
    await pool.query(computeSchemaSQL);
    const id = await stage(service, actor);
    expect(await service.complete(actor, id)).toMatchObject({
      status: 'ready',
      downloadUrl: expect.stringContaining(id),
      derivatives: {
        enabled: true,
        status: 'enabled',
        profiles: [{ profile: 'ordinary', status: 'pending' }],
      },
    });
    expect(await service.complete(actor, id)).toMatchObject({ status: 'ready' });
    const { rows } = await pool.query<{ request_id: string }>(
      'SELECT request_id FROM mio_asset_derivative_intents WHERE asset_id=$1',
      [id],
    );
    expect(rows).toHaveLength(1);
    const intentHolds = async () =>
      (
        await pool.query(
          "SELECT asset_id,resource_id,position_key FROM mio_library_references WHERE consumer_kind='asset-derivative-intent' AND owner_id=$1",
          [actor.userId],
        )
      ).rows;
    expect(await intentHolds()).toEqual([
      { asset_id: id, resource_id: id, position_key: 'ordinary' },
    ]);
    const snapshot = async (assetId: string) => {
      const raw = (await store.owned(assetId, actor.userId)).raw_key!;
      return { assetId, key: raw, sizeBytes: 12, etag: sources.get(raw)! };
    };
    const frozen = await snapshot(id);
    const create = vi.fn(
      async (
        principal: AssetPrincipal,
        request: {
          requestId: string;
          operation: 'video.derivatives';
          inputs: [{ assetId: string }];
          parameters: { profile: 'ordinary' };
        },
      ) => {
        const result = await media.create(principal.userId, request, [frozen]);
        return { job: { jobId: result.job.id } };
      },
    );
    for (let index = 0; index < 10; index++)
      await media.create(
        actor.userId,
        {
          requestId: randomUUID(),
          operation: 'media.probe',
          inputs: [{ assetId: id }],
          parameters: {},
        },
        [frozen],
      );

    scheduler = startAssetDerivatives(store, { create });
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    await scheduler.close();
    expect(await service.get(actor, id)).toMatchObject({
      status: 'ready',
      downloadUrl: expect.stringContaining(id),
      derivatives: { profiles: [{ jobId: null, status: 'pending' }] },
    });
    expect(await media.request(actor.userId, rows[0]!.request_id)).toBeUndefined();
    expect(await intentHolds()).toHaveLength(1);

    const makeDue = () =>
      pool.query(
        'UPDATE mio_asset_derivative_intents SET next_attempt_at=now() WHERE asset_id=$1',
        [id],
      );
    await pool.query("UPDATE mio_media_jobs SET state='cancelled' WHERE operation='media.probe'");
    await makeDue();
    scheduler = startAssetDerivatives(store, { create });
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    await scheduler.close();
    const first = await media.request(actor.userId, rows[0]!.request_id);
    expect(first?.id).toBeTruthy();
    expect(await intentHolds()).toEqual([]);
    expect(
      (
        await pool.query(
          "SELECT asset_id FROM mio_library_references WHERE consumer_kind='media-task' AND resource_id=$1",
          [first!.id],
        )
      ).rows,
    ).toEqual([{ asset_id: id }]);
    expect(await service.get(actor, id)).toMatchObject({
      derivatives: { profiles: [{ jobId: first?.id, status: 'scheduled' }] },
    });

    // Recreate the visible effect of a crash after admission committed but before linking ran.
    await pool.query('UPDATE mio_asset_derivative_intents SET job_id=NULL WHERE asset_id=$1', [id]);
    await makeDue();
    scheduler = startAssetDerivatives(store, { create });
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(3));
    await scheduler.close();
    expect(create.mock.calls.map(([, body]) => body.requestId)).toEqual(
      Array(3).fill(rows[0]!.request_id),
    );
    for (const errorCode of ['INPUT_INVALID', 'CAPABILITY_UNAVAILABLE']) {
      await pool.query("UPDATE mio_media_jobs SET state='failed',error_code=$2 WHERE id=$1", [
        first?.id,
        errorCode,
      ]);
      expect(await service.get(actor, id)).toMatchObject({
        status: 'ready',
        downloadUrl: expect.stringContaining(id),
        derivatives: { profiles: [{ jobId: first?.id, status: 'failed', errorCode }] },
      });
    }
    const jobs = await pool.query(
      "SELECT id FROM mio_media_jobs WHERE operation='video.derivatives'",
    );
    expect(jobs.rows).toEqual([{ id: first?.id }]);
    await expect(service.get({ ...actor, userId: 'different-owner' }, id)).rejects.toMatchObject({
      status: 404,
      code: 'ASSET_NOT_FOUND',
    });
  } finally {
    await scheduler?.close();
    await Promise.all([service.close(), media.close(), pool.end()]);
    await db.close();
    sources.clear();
  }
});

it('preserves pre-upgrade assets, exposes disabled video, and rolls back ready if the intent insert fails', async () => {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  const enabledStore = new AssetStore(new Pool({ connectionString: db.url }), true);
  const enabled = createAssetService(enabledStore, objects);
  const disabled = createAssetService(
    new AssetStore(new Pool({ connectionString: db.url })),
    objects,
  );
  try {
    await pool.query(assetSchemaSQL);
    const id = await stage(disabled, actor);
    expect(await disabled.complete(actor, id)).toMatchObject({
      status: 'ready',
      derivatives: { enabled: false, status: 'disabled', profiles: [] },
    });
    expect((await pool.query('SELECT 1 FROM mio_asset_derivative_intents')).rowCount).toBe(0);

    await pool.query(assetSchemaSQL);
    await pool.query(computeSchemaSQL);
    expect(await enabled.get(actor, id)).toMatchObject({
      status: 'ready',
      derivatives: { enabled: true, status: 'not_applicable', profiles: [] },
    });
    const bad = { ...actor, userId: 'reject-intent' };
    const rejected = await stage(enabled, bad);
    await pool.query(
      "ALTER TABLE mio_asset_derivative_intents ADD CONSTRAINT reject_test_owner CHECK(owner_id <> 'reject-intent')",
    );
    await expect(enabled.complete(bad, rejected)).rejects.toMatchObject({ code: '23514' });
    expect(await enabledStore.owned(rejected, bad.userId)).toMatchObject({
      state: 'finalizing',
      raw_key: null,
    });
    expect((await pool.query('SELECT 1 FROM mio_asset_derivative_intents')).rowCount).toBe(0);
  } finally {
    await Promise.all([enabled.close(), disabled.close(), pool.end()]);
    await db.close();
    sources.clear();
  }
});

it('rolls ready and intent back when the initial hold fails, then transfers protection only to the exact job', async () => {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  const store = new AssetStore(new Pool({ connectionString: db.url }), true);
  const media = new MediaStore(new Pool({ connectionString: db.url }));
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(assetLibrarySchemaSQL);
    await pool.query(computeSchemaSQL);
    const id = randomUUID(),
      lease = randomUUID();
    await store.create(id, actor.userId, 'clip.mp4', 'video/mp4', 12);
    await store.claim(id, actor.userId, 'stage-etag', lease);
    await pool.query(`CREATE FUNCTION reject_intent_hold() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic hold failure'; END $$;
      CREATE TRIGGER reject_intent_hold BEFORE INSERT ON mio_library_references
      FOR EACH ROW EXECUTE FUNCTION reject_intent_hold()`);
    const key = `mio/raw/${id}/${randomUUID()}`;
    await expect(store.commit(id, actor.userId, lease, key)).rejects.toMatchObject({
      code: 'P0001',
    });
    expect(await store.owned(id, actor.userId)).toMatchObject({
      state: 'finalizing',
      raw_key: null,
    });
    expect((await pool.query('SELECT 1 FROM mio_asset_derivative_intents')).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM mio_library_references')).rowCount).toBe(0);
    await pool.query(
      'DROP TRIGGER reject_intent_hold ON mio_library_references; DROP FUNCTION reject_intent_hold()',
    );
    expect(await store.commit(id, actor.userId, lease, key)).toMatchObject({ state: 'ready' });
    const intent = (await store.claimDerivative())!;
    const pendingHolds = () =>
      pool.query(
        "SELECT 1 FROM mio_library_references WHERE consumer_kind='asset-derivative-intent'",
      );
    const snapshot = [{ assetId: id, key, sizeBytes: 12, etag: 'raw-etag' }];
    const wrong = (
      await media.create(
        actor.userId,
        {
          requestId: randomUUID(),
          operation: 'video.derivatives',
          inputs: [{ assetId: id }],
          parameters: { profile: 'ordinary' },
        },
        snapshot,
      )
    ).job;
    await store.linkDerivative(intent, wrong.id);
    expect((await pendingHolds()).rowCount).toBe(1);
    expect((await pool.query('SELECT job_id FROM mio_asset_derivative_intents')).rows).toEqual([
      { job_id: null },
    ]);
    const job = (
      await media.create(
        actor.userId,
        {
          requestId: intent.request_id,
          operation: 'video.derivatives',
          inputs: [{ assetId: id }],
          parameters: { profile: 'ordinary' },
        },
        snapshot,
      )
    ).job;
    // A failed release must roll back the link as well, preserving pending protection.
    await pool.query(`CREATE FUNCTION reject_intent_release() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic release failure'; END $$;
      CREATE TRIGGER reject_intent_release BEFORE DELETE ON mio_library_references
      FOR EACH ROW WHEN (OLD.consumer_kind='asset-derivative-intent') EXECUTE FUNCTION reject_intent_release()`);
    await expect(store.linkDerivative(intent, job.id)).rejects.toMatchObject({ code: 'P0001' });
    expect((await pendingHolds()).rowCount).toBe(1);
    expect((await pool.query('SELECT job_id FROM mio_asset_derivative_intents')).rows).toEqual([
      { job_id: null },
    ]);
    await pool.query(
      'DROP TRIGGER reject_intent_release ON mio_library_references; DROP FUNCTION reject_intent_release()',
    );
    await store.linkDerivative(intent, job.id);
    await store.linkDerivative(intent, job.id);
    expect((await pendingHolds()).rowCount).toBe(0);
    expect((await pool.query('SELECT job_id FROM mio_asset_derivative_intents')).rows).toEqual([
      { job_id: job.id },
    ]);
    expect(
      (
        await pool.query(
          "SELECT asset_id FROM mio_library_references WHERE consumer_kind='media-task' AND resource_id=$1",
          [job.id],
        )
      ).rows,
    ).toEqual([{ asset_id: id }]);
    await store.rejectDerivative(intent, 'STALE_REJECTION');
    expect((await pool.query('SELECT error_code FROM mio_asset_derivative_intents')).rows).toEqual([
      { error_code: null },
    ]);
  } finally {
    await Promise.all([store.close(), media.close(), pool.end()]);
    await db.close();
  }
});

it('releases only its exact unadmitted intent on a definitive rejection and keeps unrelated holds', async () => {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  const store = new AssetStore(new Pool({ connectionString: db.url }), true);
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(assetLibrarySchemaSQL);
    await pool.query(computeSchemaSQL);
    const id = randomUUID(),
      lease = randomUUID();
    await store.create(id, actor.userId, 'clip.mp4', 'video/mp4', 12);
    await store.claim(id, actor.userId, 'stage-etag', lease);
    await store.commit(id, actor.userId, lease, `mio/raw/${id}/${randomUUID()}`);
    const intent = (await store.claimDerivative())!;
    await pool.query(
      "INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,$2,$3,'audio-clone-input','different-request','sample')",
      [randomUUID(), actor.userId, id],
    );
    await store.rejectDerivative({ ...intent, request_id: randomUUID() }, 'STALE');
    expect((await pool.query('SELECT 1 FROM mio_library_references')).rowCount).toBe(2);
    await store.rejectDerivative(intent, 'INPUT_INVALID');
    await store.rejectDerivative(intent, 'STALE');
    expect((await pool.query('SELECT consumer_kind FROM mio_library_references')).rows).toEqual([
      { consumer_kind: 'audio-clone-input' },
    ]);
    expect((await pool.query('SELECT error_code FROM mio_asset_derivative_intents')).rows).toEqual([
      { error_code: 'INPUT_INVALID' },
    ]);
    expect(await store.owned(id, actor.userId)).toMatchObject({ state: 'ready' });
  } finally {
    await store.close();
    await pool.end();
    await db.close();
  }
});
