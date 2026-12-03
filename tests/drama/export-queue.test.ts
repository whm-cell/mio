import { randomUUID } from 'node:crypto';
import { sha256Bytes } from '@mio/foundation/hash';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { openZip } from '../../src/drama/imports/zip.ts';
import type { ExportSnapshot } from '../../src/drama/jianying-export-source.ts';
import { dramaSchemaSQL } from '../../src/drama/schema.ts';
import type { DramaMedia } from '../../src/drama/shot-media-contracts.ts';
import { DramaStore } from '../../src/drama/store.ts';
import { authDatabase } from '../support/auth-database.ts';

let database: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
let store: DramaStore;
beforeAll(async () => {
  database = await authDatabase();
  pool = new Pool({ connectionString: database.url });
  await pool.query(assetSchemaSQL);
  await pool.query(dramaSchemaSQL);
  store = new DramaStore(pool, async () => {});
}, 45000);
afterAll(async () => {
  await pool?.end();
  await database?.close();
});

async function scene(archived = false) {
  const ownerId = randomUUID();
  const projectId = randomUUID();
  const episodeId = randomUUID();
  await pool.query(
    `INSERT INTO mio_drama_projects
    (id,owner_id,name,aspect_ratio,creation_mode,visual_style,language,status)
    VALUES($1,$2,'导出项目','16:9','dialogue','水墨','zh-CN',$3)`,
    [projectId, ownerId, archived ? 'archived' : 'active'],
  );
  await pool.query(
    `INSERT INTO mio_drama_episodes(id,owner_id,project_id,episode_number,title)
    VALUES($1,$2,$3,1,'第一集')`,
    [episodeId, ownerId, projectId],
  );
  return { ownerId, projectId, episodeId };
}
type Scene = Awaited<ReturnType<typeof scene>>;

async function enqueue(
  s: Scene,
  snapshot: ExportSnapshot | { assets: readonly [] },
  state = 'pending',
  when = '2026-01-01T00:00:00Z',
) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO mio_drama_exports
    (id,owner_id,project_id,episode_id,source,request_id,snapshot,state,created_at,next_attempt_at)
    VALUES($1,$2,$3,$4,'storyboard',$5,$6,$7,now(),$8)`,
    [id, s.ownerId, s.projectId, s.episodeId, randomUUID(), JSON.stringify(snapshot), state, when],
  );
  return id;
}

const row = async (id: string) =>
  (
    await pool.query(
      'SELECT state,error_code,prepared,output_asset_id FROM mio_drama_exports WHERE id=$1',
      [id],
    )
  ).rows[0];
const emptyStore = () => ({
  head: vi.fn(async () => {
    throw new Error('unexpected HEAD');
  }),
  readMedia: vi.fn(async () => {
    throw new Error('unexpected read');
  }),
  putArchive: vi.fn(async () => {
    throw new Error('unexpected write');
  }),
});

it('selects at most four different owners in due order and removes an unknown orphan', async () => {
  const bulk = await scene(true);
  const batch = [];
  for (let i = 1; i <= 4; i++)
    batch.push(await enqueue(bulk, { assets: [] }, 'pending', '2026-01-0' + i + 'T00:00:00Z'));
  const others = [];
  for (let i = 5; i <= 8; i++)
    others.push(
      await enqueue(await scene(true), { assets: [] }, 'pending', '2026-01-0' + i + 'T00:00:00Z'),
    );
  const missing = await scene();
  const orphan = await enqueue(missing, { assets: [] }, 'unknown', 'infinity');
  await pool.query('DELETE FROM mio_drama_episodes WHERE id=$1', [missing.episodeId]);

  const objects = emptyStore();
  const round = () => store.jianyingExports.round(objects as unknown as AssetObjectStore);
  await round();
  for (const id of [batch[0]!, ...others.slice(0, 3)])
    expect(await row(id)).toMatchObject({ state: 'conflicted', error_code: 'PROJECT_ARCHIVED' });
  for (const id of [...batch.slice(1), others[3]!])
    expect(await row(id)).toMatchObject({ state: 'pending' });
  expect(await row(orphan)).toMatchObject({ state: 'unknown' });
  await round();
  expect(await row(others[3]!)).toMatchObject({ state: 'conflicted' });
  expect(await row(batch[1]!)).toMatchObject({ state: 'conflicted' });
  expect(await row(batch[2]!)).toMatchObject({ state: 'pending' });
  expect(await row(orphan)).toBeUndefined();
  expect(objects.putArchive).not.toHaveBeenCalled();
  await round();
  await round();
});

function deadlines() {
  let now = 0;
  const calls: Array<{ duration: number; at: number; controller: AbortController }> = [];
  const original = AbortSignal.timeout;
  const mock = vi.spyOn(AbortSignal, 'timeout').mockImplementation((duration) => {
    if (duration !== 90_000 && duration !== 60_000) return original(duration);
    const controller = new AbortController();
    calls.push({ duration, at: now, controller });
    return controller.signal;
  });
  return {
    calls,
    restore: () => mock.mockRestore(),
    advance(duration: number) {
      now += duration;
      for (const entry of calls)
        if (entry.at + entry.duration <= now)
          entry.controller.abort(new DOMException('fixture timeout', 'TimeoutError'));
    },
  };
}

async function imageExport() {
  const s = await scene();
  const bytes = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#557799' } })
    .png()
    .toBuffer();
  const assetId = randomUUID();
  const key = 'fixture-still';
  const snapshot: ExportSnapshot = {
    source: 'storyboard',
    draft: { name: '第一集', aspectRatio: '16:9', resolution: '720p' },
    shots: [
      { durationSeconds: 2, finalImageAssetId: assetId, finalVideoAssetId: null, audioClips: [] },
    ],
    assets: [
      {
        assetId,
        key,
        contentType: 'image/png',
        sizeBytes: bytes.length,
        width: null,
        height: null,
        durationSeconds: null,
      },
    ],
  };
  const id = await enqueue(s, snapshot);
  return { s, id, assetId, key, bytes };
}

it('does not dispatch a stale selection if its due time changed before taking the lock', async () => {
  const { id } = await imageExport();
  const picked = Promise.withResolvers<void>(),
    continueRound = Promise.withResolvers<void>();
  const original = pool.query.bind(pool);
  const spy = vi.spyOn(pool, 'query').mockImplementation(((sql: unknown, ...params: unknown[]) => {
    const result = Reflect.apply(original, pool, [sql, ...params]);
    if (typeof sql === 'string' && sql.includes('SELECT DISTINCT ON (e.owner_id)')) {
      return (result as Promise<{ rows: { id: string }[] }>).then(async (selected) => {
        expect(selected.rows).toContainEqual({ id });
        picked.resolve();
        await continueRound.promise;
        return selected;
      });
    }
    return result;
  }) as Pool['query']);
  const objects = emptyStore();
  const pending = store.jianyingExports.round(objects as unknown as AssetObjectStore);
  try {
    await Promise.race([
      picked.promise,
      pending.then(() => {
        throw new Error('selection ended before the gate');
      }),
    ]);
    await pool.query(
      "UPDATE mio_drama_exports SET next_attempt_at=clock_timestamp()+interval '5 seconds' WHERE id=$1",
      [id],
    );
    continueRound.resolve();
    await pending;
    expect(await row(id)).toMatchObject({ state: 'pending', prepared: null });
    expect(objects.head).not.toHaveBeenCalled();
    expect(objects.putArchive).not.toHaveBeenCalled();
  } finally {
    continueRound.resolve();
    spy.mockRestore();
    await pending.catch(() => {});
    await pool.query('DELETE FROM mio_drama_exports WHERE id=$1', [id]);
  }
});

function archiveContents(archive: Uint8Array, assetId: string, bytes: Buffer) {
  const zip = openZip(Buffer.from(archive));
  expect(zip.read('第一集/Resources/' + assetId + '.png')).toEqual(bytes);
  expect(JSON.parse(zip.read('第一集/draft_content.json').toString('utf8'))).toMatchObject({
    version: 360000,
    new_version: '114.0.0',
  });
  expect(JSON.parse(zip.read('第一集/draft_meta_info.json').toString('utf8'))).toEqual(
    expect.any(Object),
  );
}

it('starts a fresh 60-second upload after a near-90-second build and uploads a readable archive', async () => {
  const { id, assetId, bytes } = await imageExport();
  const clock = deadlines();
  const head = vi.fn(async () => ({ size: bytes.length, etag: 'original-etag' }));
  const readMedia = vi.fn<NonNullable<AssetObjectStore['readMedia']>>(
    async (_key, _etag, _size, signal) => {
      expect(signal).toBe(clock.calls[0]!.controller.signal);
      clock.advance(89_000);
      return bytes;
    },
  );
  const putArchive = vi.fn<NonNullable<AssetObjectStore['putArchive']>>(
    async (key, archive, sha256, signal) => {
      const [build, upload] = clock.calls;
      expect(clock.calls.map(({ duration, at }) => [duration, at])).toEqual([
        [90_000, 0],
        [60_000, 89_000],
      ]);
      expect(signal).toBe(upload!.controller.signal);
      expect(signal).not.toBe(build!.controller.signal);
      expect(await row(id)).toMatchObject({
        state: 'running',
        prepared: { sha256, sizeBytes: archive.length },
      });
      clock.advance(59_000);
      expect(build!.controller.signal.aborted).toBe(true);
      expect(signal.aborted).toBe(false);
      expect(sha256Bytes(archive)).toBe(sha256);
      archiveContents(archive, assetId, bytes);
      return {
        key,
        etag: 'zip-receipt',
        sha256,
        sizeBytes: archive.length,
        contentType: 'application/zip',
      };
    },
  );
  try {
    await store.jianyingExports.round({
      head,
      readMedia,
      putArchive,
    } as unknown as AssetObjectStore);
    expect(putArchive).toHaveBeenCalledOnce();
    expect(await row(id)).toMatchObject({
      state: 'succeeded',
      output_asset_id: id,
      error_code: null,
    });
  } finally {
    clock.restore();
  }
});

it('stops waiting on an upload at 60 seconds and checks the late receipt without another PUT', async () => {
  const { s, id, assetId, key: originalKey, bytes } = await imageExport();
  const clock = deadlines();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    put = Promise.withResolvers<void>();
  let uploaded: { size: number; etag: string; sha256: string; contentType: string } | undefined;
  const head = vi.fn(async (key: string) => {
    if (key === originalKey) return { size: bytes.length, etag: 'original-etag' };
    if (uploaded === undefined)
      throw Object.assign(new Error('fixture object unavailable'), { statusCode: 404 });
    return uploaded;
  });
  const readMedia = vi.fn(async () => bytes);
  const putArchive = vi.fn<NonNullable<AssetObjectStore['putArchive']>>(
    async (key, archive, sha256) => {
      archiveContents(archive, assetId, bytes);
      entered.resolve();
      // This synthetic transport keeps going even when the caller stops waiting.
      await release.promise;
      uploaded = {
        size: archive.length,
        etag: 'late-receipt',
        sha256,
        contentType: 'application/zip',
      };
      put.resolve();
      return {
        key,
        etag: uploaded.etag,
        sha256,
        sizeBytes: archive.length,
        contentType: 'application/zip',
      };
    },
  );
  const objects = { head, readMedia, putArchive } as unknown as AssetObjectStore;
  let finished = false;
  const first = store.jianyingExports.round(objects).finally(() => {
    finished = true;
  });
  try {
    await Promise.race([
      entered.promise,
      first.then(() => {
        throw new Error('export finished before PUT');
      }),
    ]);
    clock.advance(60_000);
    await vi.waitFor(() => expect(finished).toBe(true));
    await first;
    expect(uploaded).toBeUndefined();
    expect(await row(id)).toMatchObject({
      state: 'unknown',
      error_code: 'JIANYING_EXPORT_RECEIPT_UNKNOWN',
      prepared: expect.any(Object),
    });
    await store.jianyingExports.round(objects);
    expect(putArchive).toHaveBeenCalledOnce();

    release.resolve();
    await put.promise;
    await store.jianyingExports.get(s.ownerId, s.episodeId, id);
    await store.jianyingExports.round(objects);
    expect(await row(id)).toMatchObject({ state: 'succeeded', output_asset_id: id });
    expect(putArchive).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    clock.restore();
    await first.catch(() => {});
  }
});

it('uses the build budget while waiting for probe receipts without preparing or submitting after expiry', async () => {
  const s = await scene(),
    assetId = randomUUID();
  const snapshot: ExportSnapshot = {
    source: 'storyboard',
    draft: { name: '探测', aspectRatio: '16:9', resolution: '720p' },
    shots: [
      { durationSeconds: 1, finalImageAssetId: null, finalVideoAssetId: assetId, audioClips: [] },
    ],
    assets: [
      {
        assetId,
        key: 'timed-source',
        contentType: 'video/mp4',
        sizeBytes: 4,
        width: null,
        height: null,
        durationSeconds: null,
      },
    ],
  };
  const id = await enqueue(s, snapshot);
  const entered = Promise.withResolvers<void>(),
    receipt =
      Promise.withResolvers<Array<{ assetId: string; state: null; probe: null; etag: null }>>();
  const clock = deadlines();
  const sourceProbes = vi.fn(async () => {
    entered.resolve();
    return receipt.promise;
  });
  const createForBusiness = vi.fn();
  const media = { sourceProbes, createForBusiness } as unknown as DramaMedia;
  const objects = emptyStore();
  let finished = false;
  const pending = store.jianyingExports
    .round(objects as unknown as AssetObjectStore, media)
    .finally(() => {
      finished = true;
    });
  const empty = [{ assetId, state: null, probe: null, etag: null }];
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => {
        throw new Error('export finished before probe');
      }),
    ]);
    clock.advance(90_000);
    await vi.waitFor(() => expect(finished).toBe(true));
    await pending;
    expect(await row(id)).toMatchObject({ state: 'pending', prepared: null });
    expect(clock.calls.map(({ duration }) => duration)).toEqual([90_000]);
    receipt.resolve(empty);
    await sourceProbes.mock.results[0]!.value;
    expect(createForBusiness).not.toHaveBeenCalled();
    expect(objects.putArchive).not.toHaveBeenCalled();
  } finally {
    receipt.resolve(empty);
    clock.restore();
    await pending.catch(() => {});
  }
});
