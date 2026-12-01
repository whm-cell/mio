import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import type { Pool } from 'pg';
import { expect, test, vi } from 'vitest';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { createMediaAssetGc } from '../../src/assets/gc.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { realGcSources } from './gc-sources-fixture.ts';
import { migrationFixture } from './load-fixture.ts';

const bins = [
  'history',
  'historyInput',
  'personal',
  'drama',
  'canvas',
  'material',
  'recycle',
  'activeJob',
  'avatar',
  'conversation',
  'audio',
  'unheld',
] as const;
const size = 1200;
const pageLockBudgetMs = 4_000;
const raw = (id: string) => 'mio/raw/' + id + '/' + id;

async function loadAssets(pool: Pool, owner: string, direct: readonly string[]) {
  const { rows } = await pool.query<{ id: string }>(
    `WITH ids AS MATERIALIZED (
      SELECT gen_random_uuid() AS id FROM generate_series(1,$1)
    ), inserted AS (
      INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,staging_deleted_at)
      SELECT id,$2,'ready.mp4','video/mp4',15,'mio/staging/'||id,'mio/raw/'||id||'/'||id,'ready',now(),now()
      FROM ids RETURNING id
    )
    INSERT INTO mio_asset_history(owner_id,producer_kind,business_task_id,output_index,asset_id,media_type,
      state,display_name,source_snapshot)
    SELECT $2,'workbench',id::text,0,id,'video','active','historical.mp4','{}' FROM inserted RETURNING asset_id AS id`,
    [size, owner],
  );
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,staging_deleted_at)
      SELECT id,$2,'ready.png',CASE WHEN id=$3 THEN 'audio/mpeg' ELSE 'image/png' END,
        15,'mio/staging/'||id,'mio/raw/'||id||'/'||id,'ready',now(),now()
      FROM unnest($1::uuid[]) id`,
    [direct, owner, direct[bins.indexOf('audio')]],
  );
  return rows.map(({ id }) => id);
}

async function recordHistoricalJobs(pool: Pool, owner: string, ids: readonly string[]) {
  return pool.query<{ key: string }>(
    `WITH jobs AS (
      INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,profile,state,attempt,attempt_id,command_id)
      SELECT gen_random_uuid(),$1,gen_random_uuid(),'legacy','scenes.detect','{}',
        jsonb_build_array(jsonb_build_object('assetId',a.id,'key',a.raw_key)),
        'standard-media','succeeded',1,gen_random_uuid(),gen_random_uuid()
      FROM mio_assets a WHERE a.owner_id=$1 AND a.id=ANY($2::uuid[])
      RETURNING id,attempt_id,command_id
    )
    INSERT INTO mio_media_inbox(id,payload)
      SELECT gen_random_uuid(),jsonb_build_object('jobId',id,'attemptId',attempt_id,'commandId',command_id,
        'state','succeeded','manifest',jsonb_build_object('key','mio/media/'||id||'/'||attempt_id||'/manifest.json'))
      FROM jobs
    RETURNING payload->'manifest'->>'key' AS key`,
    [owner, ids],
  );
}

type Direct = Record<(typeof bins)[number], string>;

async function loadNativeHolders(pool: Pool, owner: string, ids: Direct) {
  await pool.query(
    `WITH row AS (
      INSERT INTO mio_asset_history(owner_id,producer_kind,business_task_id,output_index,asset_id,
        media_type,state,display_name,source_snapshot,context_type)
      VALUES($1,'workbench','history-only',0,$2,'image','active','history.png','{}','workbench')
      RETURNING id
    ) INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT $1,$3,'history_input',id FROM row`,
    [owner, ids.history, ids.historyInput],
  );
  await pool.query(
    `INSERT INTO mio_personal_items(owner_id,name,asset_id,media_type,source)
      VALUES($1,'personal.png',$2,'image','{}')`,
    [owner, ids.personal],
  );
  await pool.query(
    `WITH project AS (
      INSERT INTO mio_drama_projects(owner_id,name,cover_asset_id,aspect_ratio,creation_mode,visual_style,language,status)
      SELECT $1,'old drama '||n,$2,'16:9','dialogue','classic','zh','archived'
      FROM generate_series(1,6) n RETURNING id
    )
    INSERT INTO mio_asset_holders(owner_id,holder_type,holder_id,asset_id)
      SELECT $1,'drama_project:'||id,'cover',$2 FROM project`,
    [owner, ids.drama],
  );
  await pool.query(
    `WITH projects AS (
      INSERT INTO mio_canvas_projects(id,owner_id,name)
      SELECT gen_random_uuid(),$1,'old canvas '||n FROM generate_series(1,7) n RETURNING id
    ), canvases AS (
      INSERT INTO mio_canvases(id,owner_id,project_id,title,document)
      SELECT gen_random_uuid(),$1,id,'old canvas','{}' FROM projects RETURNING id
    ), nodes AS (
      INSERT INTO mio_canvas_nodes(owner_id,canvas_id,node_id,node_type)
      SELECT $1,id,'image1','image' FROM canvases RETURNING canvas_id
    ), inputs AS (
      INSERT INTO mio_canvas_inputs(owner_id,canvas_id,node_id,position_id,asset_id,position_order)
      SELECT $1,canvas_id,'image1','input:image1',$2,0 FROM nodes RETURNING canvas_id
    )
    INSERT INTO mio_asset_holders(owner_id,holder_type,holder_id,asset_id)
      SELECT $1,'canvas:'||canvas_id,'input:image1',$2 FROM inputs`,
    [owner, ids.canvas],
  );
  await pool.query(
    `WITH group_row AS (
      INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,upstream_scope,
        upstream_group_id,group_type,name,auth_status,state)
      VALUES(gen_random_uuid(),$1,'onelink',gen_random_uuid(),'onelink-volc-ark','dry-run-group','aigc','fixture','not_applicable','ready')
      RETURNING id
    )
    INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,upstream_asset_id,
      asset_type,name,state,registration_credential_version)
    SELECT gen_random_uuid(),$1,'onelink',id,$2,'dry-run-material','image','fixture','active',1 FROM group_row`,
    [owner, ids.material],
  );
  await pool.query(
    `WITH batch AS (
      INSERT INTO mio_recycle_batches(id,owner_id,root_kind,root_id,state,deleted_at,expires_at,original_snapshot)
      VALUES(gen_random_uuid(),$1,'history',gen_random_uuid(),'open',now(),now()+interval '30 days','{}')
      RETURNING id,root_id
    )
    INSERT INTO mio_recycle_members(owner_id,batch_id,member_kind,member_id,asset_id,original_snapshot)
    SELECT $1,id,'history',root_id,$2,'{}' FROM batch`,
    [owner, ids.recycle],
  );
  await pool.query(
    `WITH job AS (
      INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,profile,state,attempt,attempt_id,command_id)
      VALUES(gen_random_uuid(),$1,gen_random_uuid(),'active','media.probe','{}',
        jsonb_build_array(jsonb_build_object('assetId',$2::text)),'standard-media','running',
        1,gen_random_uuid(),gen_random_uuid()) RETURNING id
    ), outbox AS (
      INSERT INTO mio_media_outbox(id,job_id,command)
      SELECT gen_random_uuid(),id,'{"type":"media.command"}' FROM job
    )
    INSERT INTO mio_asset_holders(owner_id,holder_type,holder_id,asset_id)
    SELECT $1,'media:input',id::text,$2::uuid FROM job`,
    [owner, ids.activeJob],
  );
}

function observeQueries() {
  const original = Client.prototype.query;
  const current = new Map<Client, number>();
  const locks: number[] = [];
  let packs = 0;
  let inbox = 0;
  const tap = function (this: Client, ...args: unknown[]) {
    const query = Reflect.apply(original, this, args) as unknown;
    const sql = args[0];
    if (typeof sql !== 'string' || !(query instanceof Promise)) return query;
    if (sql === 'SELECT owner_id FROM mio_storage_usage WHERE owner_id=$1 FOR UPDATE') {
      void query.then(
        () => current.set(this, performance.now()),
        () => {},
      );
    } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
      const start = current.get(this);
      if (start !== undefined) {
        current.delete(this);
        void query.then(
          () => locks.push(performance.now() - start),
          () => {},
        );
      }
    } else if (current.has(this)) {
      packs += Number(sql.includes('WITH RECURSIVE linked'));
      inbox += Number(sql.includes('mio_media_inbox'));
    }
    return query;
  };
  const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(tap as typeof original);
  return { stop: () => spy.mockRestore(), snapshot: () => ({ locks, packs, inbox }) };
}

async function state(pool: Pool) {
  return (
    await pool.query(
      `SELECT
      (SELECT md5(jsonb_agg(to_jsonb(a) ORDER BY id)::text) FROM mio_assets a) AS assets,
      (SELECT jsonb_agg(to_jsonb(g) ORDER BY object_key) FROM mio_asset_gc_objects g) AS gc,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY object_key,owner_id) FROM mio_asset_gc_requests r) AS requests,
      (SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM mio_media_outbox o) AS media_outbox,
      (SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY id)::text) FROM mio_media_inbox i) AS inbox`,
    )
  ).rows[0];
}

test('scans all seven holder groups and three independently persisted cross-database sources at scale', async () => {
  const f = await migrationFixture();
  const media = f.targets.media;
  await media.query(computeSchemaSQL);
  const owner = randomUUID();
  const ids = Object.fromEntries(bins.map((kind) => [kind, randomUUID()])) as Direct;
  const bulk = await loadAssets(
    media,
    owner,
    bins.map((kind) => ids[kind]),
  );
  await loadNativeHolders(media, owner, ids);
  await media.query("DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='asset'", [
    owner,
  ]);
  const receipts = await recordHistoricalJobs(media, owner, bulk);
  expect(receipts.rowCount).toBe(size);
  const { sources, reads } = await realGcSources(f, { owner, ...ids });
  const soleCross = [ids.avatar, ids.conversation, ids.audio];
  expect(
    (
      await media.query('SELECT 1 FROM mio_asset_holders WHERE asset_id=ANY($1::uuid[])', [
        soleCross,
      ])
    ).rowCount,
  ).toBe(0);
  for (const [index, assetId] of soleCross.entries())
    expect((await sources[index]!.read(owner, 'gc')).flatMap(({ assetIds }) => assetIds)).toEqual([
      assetId,
    ]);

  const snapshot = await state(media);
  const keys = new Set(
    [...bulk, ...Object.values(ids)].map(raw).concat(receipts.rows.map(({ key }) => key)),
  );
  const originalKeys = [...keys].sort();
  const remove = vi.fn(async (key: string) => {
    keys.delete(key);
  });
  const head = vi.fn(async (key: string) => {
    if (!keys.has(key)) throw Object.assign(new Error('fixture absent'), { statusCode: 404 });
    return { size: 15, etag: 'fixtures' };
  });
  const objects: AssetObjectStore = { ...f.cos.reader, delete: remove, head };
  const domain = new AccountDomainStore(media);
  const dry = createMediaAssetGc(domain, objects, sources, false);
  const monitor = observeQueries();
  const observed = new Map<string, string>();
  const pages: {
    rows: number;
    wallMs: number;
    lockMs: number[];
    packReads: number;
    inboxReads: number;
  }[] = [];
  try {
    let cursor: string | undefined;
    do {
      const before = monitor.snapshot();
      const lockCount = before.locks.length;
      const started = performance.now();
      const page = await dry.scan(cursor);
      const after = monitor.snapshot();
      const metrics = {
        rows: page.observations.length,
        wallMs: Math.round((performance.now() - started) * 100) / 100,
        lockMs: after.locks.slice(lockCount).map((ms) => Math.round(ms * 100) / 100),
        packReads: after.packs - before.packs,
        inboxReads: after.inbox - before.inbox,
      };
      expect(metrics.rows).toBeLessThanOrEqual(40);
      expect(metrics.wallMs).toBeLessThan(pageLockBudgetMs);
      expect(metrics.lockMs).toHaveLength(1);
      expect(metrics.lockMs[0]).toBeLessThan(pageLockBudgetMs);
      if (page.observations.every((row) => row.outcome === 'held'))
        expect([metrics.packReads, metrics.inboxReads]).toEqual([0, 0]);
      for (const claim of page.candidates)
        expect(claim).toEqual({
          assetId: ids.unheld,
          ownerId: owner,
          exactObjectKeys: [raw(ids.unheld)],
        });
      pages.push(metrics);
      for (const row of page.observations) {
        expect(observed.has(row.assetId)).toBe(false);
        observed.set(row.assetId, row.outcome);
      }
      cursor = page.next;
    } while (cursor !== undefined);
  } finally {
    monitor.stop();
  }
  const work = monitor.snapshot();
  const allHeld = [...bulk, ...bins.filter((kind) => kind !== 'unheld').map((kind) => ids[kind])];
  expect(observed.size).toBe(allHeld.length + 1);
  expect(allHeld.every((id) => observed.get(id) === 'held')).toBe(true);
  expect(observed.get(ids.unheld)).toBe('candidate');
  expect([...observed.values()]).not.toContain('unavailable');
  expect(work).toMatchObject({ packs: 1, inbox: 1 });
  expect(work.locks).toHaveLength(pages.length);
  expect(work.locks.every((ms) => ms > 0)).toBe(true);
  expect(reads).toEqual({
    avatar: pages.length + 1,
    conversation: pages.length + 1,
    audio: pages.length + 1,
  });
  expect(await state(media)).toEqual(snapshot);
  expect([...keys].sort()).toEqual(originalKeys);
  expect(head).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();

  const outage = createMediaAssetGc(
    domain,
    objects,
    [
      ...sources,
      {
        type: 'conversation',
        read: async () => {
          throw new Error('fixture unavailable');
        },
      },
    ],
    false,
  );
  const failure = await outage.scan();
  expect(failure.observations.length).toBeGreaterThan(0);
  expect(failure.observations.every((r) => r.outcome === 'unavailable')).toBe(true);
  process.stdout.write('U5_GC_PAGES=' + JSON.stringify(pages) + '\n');
  process.stdout.write(
    `U5 dry-run scanned ${observed.size} assets across ${pages.length} pages and ${receipts.rowCount} persisted media receipts. Held ${allHeld.length}; candidate 1; pack/inbox reads ${work.packs}/${work.inbox}. PG lock acknowledgement windows total ${Math.round(work.locks.reduce((sum, ms) => sum + ms, 0))} ms, max ${Math.round(Math.max(...work.locks))} ms against a ${pageLockBudgetMs} ms rehearsal budget.\n`,
  );
}, 30_000);
