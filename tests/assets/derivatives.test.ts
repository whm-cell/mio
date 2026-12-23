import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import type { AssetObjectStore, AssetPrincipal } from '../../src/assets/contracts.ts';
import { startAssetDerivatives } from '../../src/assets/derivatives.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { createAssetService } from '../../src/assets/service.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { MediaStore } from '../../src/compute/media/store.ts';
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

it('commits both intents atomically and resumes quota-pending admissions in priority order with stable identities', async () => {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  const store = new AssetStore(new Pool({ connectionString: db.url }), true);
  const service = createAssetService(store, objects);
  const media = new MediaStore(new Pool({ connectionString: db.url }));
  let scheduler: ReturnType<typeof startAssetDerivatives> | undefined;
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(computeSchemaSQL);
    const id = await stage(service, actor);
    expect(await service.complete(actor, id)).toMatchObject({
      status: 'ready',
      downloadUrl: expect.stringContaining(id),
      derivatives: {
        enabled: true,
        status: 'enabled',
        profiles: [
          { profile: 'ordinary', status: 'pending' },
          { profile: 'poster', status: 'pending' },
        ],
      },
    });
    expect(await service.complete(actor, id)).toMatchObject({ status: 'ready' });
    const { rows } = await pool.query<{ request_id: string }>(
      'SELECT request_id FROM mio_asset_derivative_intents WHERE asset_id=$1 ORDER BY profile',
      [id],
    );
    expect(rows).toHaveLength(2);
    const ordinaryRequest = rows[0]!.request_id;
    const posterRequest = rows[1]!.request_id;
    expect(ordinaryRequest).not.toBe(posterRequest);
    await pool.query(
      "UPDATE mio_asset_derivative_intents SET next_attempt_at=now()-interval '1 hour' WHERE profile='ordinary'",
    );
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
          parameters: { profile: 'ordinary' | 'poster' };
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
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    await scheduler.close();
    expect(await service.get(actor, id)).toMatchObject({
      status: 'ready',
      downloadUrl: expect.stringContaining(id),
      derivatives: {
        profiles: [
          { profile: 'ordinary', jobId: null, status: 'pending' },
          { profile: 'poster', jobId: null, status: 'pending' },
        ],
      },
    });
    expect(create.mock.calls.map(([, body]) => body.parameters.profile)).toEqual([
      'poster',
      'ordinary',
    ]);
    expect(await media.request(actor.userId, ordinaryRequest)).toBeUndefined();
    expect(await media.request(actor.userId, posterRequest)).toBeUndefined();

    const makeDue = () =>
      pool.query(
        'UPDATE mio_asset_derivative_intents SET next_attempt_at=now() WHERE asset_id=$1',
        [id],
      );
    await pool.query("UPDATE mio_media_jobs SET state='cancelled' WHERE operation='media.probe'");
    await makeDue();
    scheduler = startAssetDerivatives(store, { create });
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(4));
    await scheduler.close();
    const ordinary = await media.request(actor.userId, ordinaryRequest);
    const poster = await media.request(actor.userId, posterRequest);
    expect(ordinary?.id).toBeTruthy();
    expect(poster?.id).toBeTruthy();
    expect(poster?.id).not.toBe(ordinary?.id);
    expect(await service.get(actor, id)).toMatchObject({
      derivatives: {
        profiles: [
          { profile: 'ordinary', jobId: ordinary?.id, status: 'scheduled' },
          { profile: 'poster', jobId: poster?.id, status: 'scheduled' },
        ],
      },
    });

    // Recreate the visible effect of a crash after admission committed but before linking ran.
    await pool.query('UPDATE mio_asset_derivative_intents SET job_id=NULL WHERE asset_id=$1', [id]);
    await makeDue();
    scheduler = startAssetDerivatives(store, { create });
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(6));
    await scheduler.close();
    expect(create.mock.calls.map(([, body]) => body.requestId)).toEqual(
      Array(3).fill([posterRequest, ordinaryRequest]).flat(),
    );
    for (const errorCode of ['INPUT_INVALID', 'CAPABILITY_UNAVAILABLE']) {
      await pool.query("UPDATE mio_media_jobs SET state='failed',error_code=$2 WHERE id=$1", [
        ordinary?.id,
        errorCode,
      ]);
      expect(await service.get(actor, id)).toMatchObject({
        status: 'ready',
        downloadUrl: expect.stringContaining(id),
        derivatives: {
          profiles: [
            { profile: 'ordinary', jobId: ordinary?.id, status: 'failed', errorCode },
            { profile: 'poster', jobId: poster?.id, status: 'scheduled' },
          ],
        },
      });
    }
    const jobs = await pool.query(
      "SELECT id FROM mio_media_jobs WHERE operation='video.derivatives' ORDER BY parameters->>'profile'",
    );
    expect(jobs.rows).toEqual([{ id: ordinary?.id }, { id: poster?.id }]);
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

it('upgrades the ordinary-only constraint twice without replacing existing requests or backfilling jobs', async () => {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  const service = createAssetService(
    new AssetStore(new Pool({ connectionString: db.url })),
    objects,
  );
  try {
    await pool.query(assetSchemaSQL);
    const id = await stage(service, actor);
    await service.complete(actor, id);
    await pool.query(`ALTER TABLE mio_asset_derivative_intents
      DROP CONSTRAINT mio_asset_derivative_profiles, ADD CHECK (profile='ordinary')`);
    const insert = (profile: string) =>
      pool.query<{ request_id: string; profile: string }>(
        'INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile) VALUES($1,$2,$3) RETURNING profile,request_id',
        [id, actor.userId, profile],
      );
    const ordinary = await insert('ordinary');
    await expect(insert('poster')).rejects.toMatchObject({
      code: '23514',
      constraint: 'mio_asset_derivative_intents_profile_check',
    });
    await pool.query(assetSchemaSQL);
    expect(
      (await pool.query('SELECT profile,request_id FROM mio_asset_derivative_intents')).rows,
    ).toEqual(ordinary.rows);
    const poster = await insert('poster');
    await pool.query(assetSchemaSQL);
    expect(
      (
        await pool.query(
          'SELECT profile,request_id FROM mio_asset_derivative_intents ORDER BY profile',
        )
      ).rows,
    ).toEqual([...ordinary.rows, ...poster.rows]);
    await expect(insert('canvas')).rejects.toMatchObject({ code: '23514' });
  } finally {
    await Promise.all([service.close(), pool.end()]);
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

it('wakes the derivative scheduler immediately on video upload completion without waiting for the 5s interval', async () => {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  const store = new AssetStore(new Pool({ connectionString: db.url }), true);
  let scheduler: ReturnType<typeof startAssetDerivatives> | undefined;
  const service = createAssetService(store, objects, () => scheduler?.wake());
  const create = vi.fn(async () => ({ job: { jobId: randomUUID() } }));
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(computeSchemaSQL);
    scheduler = startAssetDerivatives(store, { create });
    // Let the initial startup poll finish with zero pending intents.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(create).not.toHaveBeenCalled();
    const id = await stage(service, actor);
    const started = performance.now();
    await service.complete(actor, id);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(performance.now() - started).toBeLessThan(1500);
  } finally {
    await scheduler?.close();
    await Promise.all([service.close(), pool.end()]);
    await db.close();
    sources.clear();
  }
});
