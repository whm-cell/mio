import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { auditAssetReferences } from '../../src/asset-library/reference-audit.ts';
import type { ReferenceAuditPage } from '../../src/asset-library/reference-audit.ts';
import { canvasSchemaSQL } from '../../src/canvas/schema.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { materialSchemaSQL } from '../../src/materials/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture(full = true) {
  const database = await authDatabase();
  // The writer/observer has a different application name from the audit's pool.
  const pool = new Pool({ connectionString: database.observerURL, statement_timeout: 5000 });
  onTestFinished(async () => {
    await pool.end();
    await database.close();
  });
  const schemas = [assetSchemaSQL, assetLibrarySchemaSQL];
  if (full)
    schemas.push(
      personalLibrarySchemaSQL,
      canvasSchemaSQL,
      computeSchemaSQL,
      generationSchemaSQL,
      materialSchemaSQL,
    );
  await pool.query(schemas.join('\n'));
  return { database, pool };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function seedAssets(pool: Pool, ids: string[] = [randomUUID()], owner = 'owner') {
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at)
     SELECT id,$2,'fixture.png','image/png',3,'staging/'||id::text,'mio/raw/'||id::text||'/'||id::text,'ready','fixture-etag',now()
     FROM unnest($1::uuid[]) AS a(id)`,
    [ids, owner],
  );
  return ids;
}
const snapshot = (assetId: string) => ({
  assetId,
  key: `mio/raw/${assetId}/${assetId}`,
  sizeBytes: 3,
  contentType: 'image/png',
  etag: 'fixture-etag',
});

async function reference(
  pool: Pool,
  asset: string,
  kind: string,
  resource: string,
  position: string,
  owner = 'owner',
) {
  await pool.query(
    'INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,$2,$3,$4,$5,$6)',
    [randomUUID(), owner, asset, kind, resource, position],
  );
}

async function history(pool: Pool, asset: string, deleted = false) {
  const output = randomUUID(),
    id = randomUUID();
  await pool.query(
    "INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id) VALUES($1,'owner','image',$2,0,$3)",
    [output, randomUUID(), asset],
  );
  await pool.query(
    `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot,deleted_at)
     VALUES($1,'owner',$2,$3,'fixture.png','image','{}',CASE WHEN $4 THEN now() ELSE NULL END)`,
    [id, output, asset, deleted],
  );
  return id;
}

async function personal(pool: Pool, asset: string, owner = 'owner') {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO mio_personal_items(id,owner_id,name,name_key,asset_id) VALUES($1,$2,'fixture.png','fixture.png',$3)",
    [id, owner, asset],
  );
  return id;
}

async function canvas(pool: Pool) {
  const project = randomUUID(),
    id = randomUUID(),
    instance = randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      "INSERT INTO mio_canvas_projects(id,owner_id,name,name_key,first_canvas_id) VALUES($1,'owner','Project','project',$2)",
      [project, id],
    );
    await client.query(
      `INSERT INTO mio_canvases(id,project_id,owner_id,title,title_key,document)
       VALUES($1,$2,'owner','Canvas','canvas','{"records":[]}')`,
      [id, project],
    );
    await client.query(
      "INSERT INTO mio_canvas_nodes(canvas_id,owner_id,node_id,instance_id,node_type) VALUES($1,'owner','node:fixture',$2,'image')",
      [id, instance],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return { project, id, instance };
}

async function sessionsClosed(f: Fixture) {
  await expect
    .poll(
      async () =>
        (
          await f.pool.query<{ n: string }>(
            'SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1',
            [f.database.applicationName],
          )
        ).rows[0]!.n,
      { timeout: 1000 },
    )
    .toBe('0');
}

async function observe(f: Fixture, assetIds?: readonly string[]) {
  const pages: ReferenceAuditPage[] = [];
  const summary = await auditAssetReferences(f.database.url, {
    ...(assetIds === undefined ? {} : { assetIds }),
    onPage: async (page) => {
      pages.push(page);
    },
  });
  expect(summary).toMatchObject({
    status: 'complete',
    mode: 'read-only',
    gcEnabled: false,
    deletionEligible: false,
    poolClosed: true,
    errorCode: null,
  });
  expect(summary.pages).toBe(pages.length);
  expect(summary.assets).toBe(pages.flatMap((page) => page.items).length);
  expect(summary.limits.length).toBeGreaterThan(0);
  for (const page of pages) {
    expect(page.type).toBe('assets');
    expect(page.snapshotAt).toBe(summary.snapshotAt);
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.length).toBeLessThanOrEqual(100);
    for (const item of page.items) {
      expect(item.deletionEligible).toBe(false);
      expect(Object.keys(item.holds).sort()).toEqual([
        'business',
        'canvas',
        'history',
        'materials',
        'personal',
        'recycle',
        'tasks',
      ]);
      for (const value of [
        ...Object.values(item.holds),
        item.storedReferences,
        item.unknownReferences,
        item.unverifiedReferences,
        item.invalidReferenceOwners,
        item.dependencyEdges,
      ])
        expect(value).toMatch(/^\d+$/);
      for (const source of Object.values(item.sources))
        for (const value of Object.values(source)) expect(value).toMatch(/^\d+$/);
    }
  }
  await sessionsClosed(f);
  const items = new Map(pages.flatMap((page) => page.items).map((item) => [item.assetId, item]));
  return { summary, pages, items };
}

async function persistedState(pool: Pool) {
  const relations = await pool.query<{ name: string; kind: string }>(
    "SELECT relname AS name,relkind AS kind FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind IN ('r','S') ORDER BY relname",
  );
  const state: Record<string, unknown> = {};
  for (const relation of relations.rows) {
    const name = '"' + relation.name.replaceAll('"', '""') + '"';
    const result =
      relation.kind === 'S'
        ? await pool.query(`SELECT last_value::text,is_called FROM ${name}`)
        : await pool.query(
            `SELECT coalesce(jsonb_agg(value ORDER BY value::text),'[]'::jsonb) AS rows FROM (SELECT to_jsonb(t) AS value FROM ${name} t) data`,
          );
    state[relation.name] = result.rows;
  }
  return state;
}

it('observes history, personal, material and business holds conservatively without changing tables or sequences', async () => {
  const f = await fixture();
  const [historical, saved, material, business] = await seedAssets(
    f.pool,
    Array.from({ length: 4 }, () => randomUUID()),
  );
  await history(f.pool, historical!);
  const item = await personal(f.pool, saved!);
  await reference(f.pool, saved!, 'personal-library-item', item, 'source');
  const group = randomUUID(),
    materialId = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,upstream_scope,group_type,name,auth_status,state)
     VALUES($1,'owner','onelink',$2,'onelink-volc-ark','aigc','Fixtures','not_applicable','ready')`,
    [group, randomUUID()],
  );
  await f.pool.query(
    `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,registration_credential_version)
     VALUES($1,'owner','onelink',$2,$3,'image','fixture','active',1)`,
    [materialId, group, material],
  );
  await reference(f.pool, material!, 'material', materialId, 'source');
  await reference(f.pool, business!, 'conversation-image', 'conversation:retained', 'image:0');
  const before = await persistedState(f.pool);
  const { items, summary } = await observe(f);
  expect(items.get(historical!)!.holds.history).toBe('1');
  // One authoritative location plus its stored tuple are intentionally two observations.
  expect(items.get(saved!)!.holds.personal).toBe('2');
  expect(items.get(saved!)!.sources.personal).toEqual({
    observed: '1',
    missingReference: '0',
    conflictingReference: '0',
    invalidOwner: '0',
  });
  expect(items.get(material!)!.holds.materials).toBe('2');
  expect(items.get(business!)!).toMatchObject({
    holds: { business: '1' },
    unverifiedReferences: '1',
  });
  expect(summary.unobservedSources).toContain('external-provider-audio');
  expect(await persistedState(f.pool)).toEqual(before);
});

it('reports missing, conflicting and foreign-owner positions without repairing them', async () => {
  const f = await fixture();
  const [missing, conflicting, replacement, foreign] = await seedAssets(
    f.pool,
    Array.from({ length: 4 }, () => randomUUID()),
  );
  await personal(f.pool, missing!);
  const location = await personal(f.pool, conflicting!);
  await reference(f.pool, replacement!, 'personal-library-item', location, 'source');
  const invalidLocation = await personal(f.pool, foreign!, 'other-owner');
  await reference(
    f.pool,
    foreign!,
    'personal-library-item',
    invalidLocation,
    'source',
    'other-owner',
  );
  const before = await persistedState(f.pool);
  const { items } = await observe(f);
  expect(items.get(missing!)!.sources.personal).toEqual({
    observed: '1',
    missingReference: '1',
    conflictingReference: '0',
    invalidOwner: '0',
  });
  expect(items.get(conflicting!)!.sources.personal).toEqual({
    observed: '1',
    missingReference: '0',
    conflictingReference: '1',
    invalidOwner: '0',
  });
  expect(items.get(replacement!)!).toMatchObject({
    storedReferences: '1',
    unverifiedReferences: '1',
    holds: { personal: '1' },
  });
  expect(items.get(foreign!)!).toMatchObject({
    invalidReferenceOwners: '1',
    sources: { personal: { observed: '1', invalidOwner: '1' } },
  });
  expect(await persistedState(f.pool)).toEqual(before);
});

it('retains older and current canvas results after both canvas and project are archived', async () => {
  const f = await fixture();
  const [older, current] = await seedAssets(f.pool, [randomUUID(), randomUUID()]);
  const c = await canvas(f.pool),
    results = [randomUUID(), randomUUID()];
  for (const [index, asset] of [older, current].entries())
    await f.pool.query(
      `INSERT INTO mio_canvas_results(id,canvas_id,owner_id,node_instance_id,node_type,asset_id,batch_id,created_output_version)
     VALUES($1,$2,'owner',$3,'image',$4,$5,$6)`,
      [results[index], c.id, c.instance, asset, randomUUID(), index + 1],
    );
  await f.pool.query(
    'UPDATE mio_canvas_nodes SET output_version=2,current_result_id=$1 WHERE instance_id=$2',
    [results[1], c.instance],
  );
  await f.pool.query('UPDATE mio_canvases SET archived_at=now() WHERE id=$1', [c.id]);
  await f.pool.query('UPDATE mio_canvas_projects SET archived_at=now() WHERE id=$1', [c.project]);
  await reference(f.pool, current!, 'canvas-result', c.id, results[1]!);
  const { items } = await observe(f);
  expect(items.get(older!)!).toMatchObject({
    holds: { canvas: '1' },
    sources: { canvas: { observed: '1', missingReference: '1' } },
  });
  expect(items.get(current!)!).toMatchObject({
    holds: { canvas: '2' },
    sources: { canvas: { observed: '1', missingReference: '0' } },
  });
});

it('observes an unexpired recycle batch once and excludes expired batches and deleted history', async () => {
  const f = await fixture();
  const [retained, expired] = await seedAssets(f.pool, [randomUUID(), randomUUID()]);
  for (const [index, asset] of [retained, expired].entries()) {
    const h = await history(f.pool, asset!, true),
      batch = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_library_recycle_batches(id,owner_id,history_id,state,deleted_at,expires_at)
       VALUES($1,'owner',$2,'open',now()-$3::integer*interval '1 day',now()-$3::integer*interval '1 day'+interval '30 days')`,
      [batch, h, index === 0 ? 1 : 31],
    );
    await f.pool.query(
      "INSERT INTO mio_library_recycle_batch_items(id,batch_id,owner_id,history_id,ordinal) VALUES($1,$2,'owner',$3,0)",
      [randomUUID(), batch, h],
    );
  }
  const { items } = await observe(f);
  expect(items.get(retained!)!.holds).toMatchObject({ history: '0', recycle: '1' });
  expect(items.get(expired!)!.holds).toMatchObject({ history: '0', recycle: '0' });
});

it.each([
  'legacy-root',
  'explicit-root',
  'member-stamp',
  'active-member',
  'output-asset',
  'overlap-open',
  'overlap-emptying',
  'overdue-member',
  'terminal-member',
] as const)(
  'diagnoses history recycle %s without changing records or granting deletion',
  async (fault) => {
    const f = await fixture();
    const [asset, replacement] = await seedAssets(f.pool, [randomUUID(), randomUUID()]);
    const h = await history(f.pool, asset!, true),
      batch = randomUUID();
    if (fault === 'overdue-member')
      await f.pool.query(
        "UPDATE mio_library_history SET deleted_at=clock_timestamp()-interval '31 days' WHERE id=$1",
        [h],
      );
    await f.pool.query(
      `INSERT INTO mio_library_recycle_batches(id,owner_id,history_id,state,deleted_at,expires_at)
     SELECT $1,owner_id,id,'open',deleted_at,deleted_at+interval '30 days'
     FROM mio_library_history WHERE id=$2`,
      [batch, h],
    );
    if (fault === 'explicit-root')
      await f.pool.query(
        "INSERT INTO mio_library_recycle_batch_items(id,batch_id,owner_id,history_id,ordinal) VALUES($1,$2,'owner',$3,0)",
        [randomUUID(), batch, h],
      );
    if (['member-stamp', 'overdue-member', 'terminal-member'].includes(fault))
      await f.pool.query(
        "UPDATE mio_library_history SET deleted_at=deleted_at+interval '1 microsecond' WHERE id=$1",
        [h],
      );
    if (fault === 'active-member')
      await f.pool.query('UPDATE mio_library_history SET deleted_at=NULL WHERE id=$1', [h]);
    if (fault === 'output-asset')
      await f.pool.query(
        'UPDATE mio_library_outputs SET asset_id=$2 WHERE id=(SELECT output_id FROM mio_library_history WHERE id=$1)',
        [h, replacement],
      );
    if (fault === 'overlap-open' || fault === 'overlap-emptying') {
      const other = await history(f.pool, replacement!, true),
        otherBatch = randomUUID();
      await f.pool.query(
        'UPDATE mio_library_history SET deleted_at=(SELECT deleted_at FROM mio_library_history WHERE id=$1) WHERE id=$2',
        [h, other],
      );
      await f.pool.query(
        `INSERT INTO mio_library_recycle_batches(id,owner_id,history_id,state,deleted_at,expires_at)
       SELECT $1,owner_id,id,$3,deleted_at,deleted_at+interval '30 days'
       FROM mio_library_history WHERE id=$2`,
        [otherBatch, other, fault === 'overlap-emptying' ? 'emptying' : 'open'],
      );
      await f.pool.query(
        "INSERT INTO mio_library_recycle_batch_items(id,batch_id,owner_id,history_id,ordinal) VALUES($1,$2,'owner',$3,0)",
        [randomUUID(), otherBatch, h],
      );
    }
    if (fault === 'terminal-member')
      await f.pool.query(
        "UPDATE mio_library_recycle_batches SET state='purged',finalized_at=clock_timestamp() WHERE id=$1",
        [batch],
      );
    const before = await persistedState(f.pool);
    const { summary, items } = await observe(f);
    expect(summary.sourceIssues).toMatchObject({
      'history-recycle-member-mismatch': [
        'member-stamp',
        'active-member',
        'overdue-member',
      ].includes(fault)
        ? '1'
        : '0',
      'history-recycle-output-mismatch': fault === 'output-asset' ? '1' : '0',
      'history-recycle-overlapping-members': fault.startsWith('overlap-') ? '1' : '0',
    });
    expect(items.get(asset!)!.holds.recycle).toBe(
      ['overdue-member', 'terminal-member'].includes(fault)
        ? '0'
        : fault.startsWith('overlap-')
          ? '2'
          : '1',
    );
    expect(await persistedState(f.pool)).toEqual(before);
  },
);

it('conservatively observes personal recycle snapshots and current identities, without promoting expired batches', async () => {
  const f = await fixture();
  const [frozen, current, expired] = await seedAssets(f.pool, [
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ]);
  const item = await personal(f.pool, current!);
  const expiredItem = await personal(f.pool, expired!);
  await f.pool.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=ANY($1::uuid[])', [
    [item, expiredItem],
  ]);
  const batch = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_batches
    (id,owner_id,kind,root_item_id,deleted_at,expires_at) VALUES
    ($1,'owner','file',$2,now()-interval '1 day',now()+interval '29 days'),
    ($3,'owner','file',$4,now()-interval '31 days',now()-interval '1 day')`,
    [batch, item, randomUUID(), expiredItem],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_items
    (batch_id,owner_id,item_id,asset_id,name,name_key) VALUES($1,'owner',$2,$3,'fixture.png','fixture.png')`,
    [batch, item, frozen],
  );
  const { items, summary } = await observe(f);
  expect(summary.observedSources).toContain('personal-recycle');
  for (const id of [frozen!, current!])
    expect(items.get(id)).toMatchObject({
      holds: { recycle: '1' },
      sources: { 'personal-recycle': { observed: '1' } },
    });
  expect(items.get(expired!)!.holds.recycle).toBe('0');
});

it('observes frozen folder members only while their batch is open and unexpired', async () => {
  const f = await fixture();
  const [held, restored] = await seedAssets(f.pool, [randomUUID(), randomUUID()]);
  for (const [index, assetId] of [held!, restored!].entries()) {
    const folder = randomUUID(),
      batch = randomUUID();
    const file = await personal(f.pool, assetId);
    await f.pool.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1', [file]);
    await f.pool.query(
      `INSERT INTO mio_personal_folders(id,owner_id,name,name_key,display_depth,deleted_at)
      VALUES($1,'owner','folder','folder',2,now())`,
      [folder],
    );
    await f.pool.query(
      `INSERT INTO mio_personal_recycle_batches
      (id,owner_id,kind,root_folder_id,state,deleted_at,expires_at,restored_at)
      VALUES($1,'owner','folder',$2,$3,now()-interval '1 day',now()+interval '29 days',
        CASE WHEN $3='restored' THEN now() ELSE NULL END)`,
      [batch, folder, index ? 'restored' : 'open'],
    );
    await f.pool.query(
      `INSERT INTO mio_personal_recycle_items
      (batch_id,owner_id,item_id,folder_id,asset_id,name,name_key)
      VALUES($1,'owner',$2,$3,$4,'fixture.png','fixture.png')`,
      [batch, file, folder, assetId],
    );
    await f.pool.query(
      `INSERT INTO mio_personal_recycle_folders
      (batch_id,owner_id,folder_id,name,name_key,display_depth)
      VALUES($1,'owner',$2,'folder','folder',2)`,
      [batch, folder],
    );
  }
  const { items, summary } = await observe(f);
  expect(items.get(held!)!.holds.recycle).toBe('1');
  expect(items.get(restored!)!.holds.recycle).toBe('0');
  // The live folder deletion timestamp differs from the frozen batch timestamp.
  expect(summary.sourceIssues['personal-recycle-folder-mismatch']).toBe('1');
});

it('reports incomplete personal recycle roots, inconsistent snapshots and absent personal holds', async () => {
  const f = await fixture();
  const [original, different] = await seedAssets(f.pool, [randomUUID(), randomUUID()]);
  const item = await personal(f.pool, original!);
  const missingItem = await personal(f.pool, original!);
  const batch = randomUUID(),
    secondBatch = randomUUID();
  await f.pool.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=ANY($1::uuid[])', [
    [item, missingItem],
  ]);
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_batches
    (id,owner_id,kind,root_item_id,deleted_at,expires_at)
    SELECT $1,'owner','file',id,deleted_at,deleted_at+interval '30 days' FROM mio_personal_items WHERE id=$2`,
    [batch, item],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_batches
    (id,owner_id,kind,root_item_id,deleted_at,expires_at)
    SELECT $1,'owner','file',id,deleted_at,deleted_at+interval '30 days' FROM mio_personal_items WHERE id=$2`,
    [secondBatch, missingItem],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_items(batch_id,owner_id,item_id,asset_id,name,name_key)
    VALUES($1,'owner',$2,$3,'fixture.png','fixture.png')`,
    [batch, item, original],
  );
  await reference(f.pool, original!, 'personal-library-item', item, 'source');
  let summary = (await observe(f)).summary;
  expect(summary.sourceIssues).toMatchObject({
    'personal-recycle-missing-root': '1',
    'personal-recycle-item-mismatch': '0',
    'personal-recycle-folder-mismatch': '0',
    'personal-recycle-without-personal-hold': '0',
    'personal-recycle-overlapping-members': '0',
  });
  await f.pool.query('UPDATE mio_personal_recycle_items SET asset_id=$2 WHERE batch_id=$1', [
    batch,
    different,
  ]);
  summary = (await observe(f)).summary;
  expect(summary.sourceIssues).toMatchObject({
    'personal-recycle-missing-root': '1',
    'personal-recycle-item-mismatch': '1',
    'personal-recycle-without-personal-hold': '1',
  });
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_items(batch_id,owner_id,item_id,asset_id,name,name_key)
    VALUES($1,'owner',$2,$3,'fixture.png','fixture.png')`,
    [secondBatch, item, original],
  );
  summary = (await observe(f)).summary;
  expect(summary.sourceIssues['personal-recycle-overlapping-members']).toBe('1');
});

it('diagnoses disconnected or malformed personal recycle trees without treating an empty folder as invalid', async () => {
  const f = await fixture();
  const [original] = await seedAssets(f.pool);
  const file = await personal(f.pool, original!);
  const root = randomUUID(),
    child = randomUUID(),
    batch = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,name_key,display_depth,deleted_at)
    VALUES($1,'owner',NULL,'root','root',2,now()),($2,'owner',$1,'child','child',3,now())`,
    [root, child],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_batches(id,owner_id,kind,root_folder_id,deleted_at,expires_at)
    VALUES($1,'owner','folder',$2,now()-interval '1 day',now()+interval '29 days')`,
    [batch, root],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_folders(batch_id,owner_id,folder_id,parent_id,name,name_key,display_depth)
    VALUES($1,'owner',$2,NULL,'root','root',2),($1,'owner',$3,$2,'child','child',3)`,
    [batch, root, child],
  );
  let summary = (await observe(f)).summary;
  expect(summary.sourceIssues['personal-recycle-tree-invalid']).toBe('0');
  await f.pool.query(
    'UPDATE mio_personal_recycle_folders SET display_depth=display_depth+1 WHERE batch_id=$1',
    [batch],
  );
  expect((await observe(f)).summary.sourceIssues['personal-recycle-tree-invalid']).toBe('1');
  await f.pool.query(
    'UPDATE mio_personal_recycle_folders SET display_depth=display_depth-1 WHERE batch_id=$1',
    [batch],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_items(batch_id,owner_id,item_id,folder_id,asset_id,name,name_key)
    VALUES($1,'owner',$2,$3,$4,'fixture.png','fixture.png')`,
    [batch, file, child, original],
  );
  summary = (await observe(f)).summary;
  expect(summary.sourceIssues['personal-recycle-tree-invalid']).toBe('0');
  await f.pool.query(
    'UPDATE mio_personal_recycle_folders SET display_depth=4 WHERE batch_id=$1 AND folder_id=$2',
    [batch, child],
  );
  summary = (await observe(f)).summary;
  expect(summary.sourceIssues['personal-recycle-tree-invalid']).toBe('1');
  await f.pool.query(
    'UPDATE mio_personal_recycle_folders SET display_depth=3 WHERE batch_id=$1 AND folder_id=$2',
    [batch, child],
  );
  await f.pool.query('UPDATE mio_personal_recycle_items SET folder_id=NULL WHERE batch_id=$1', [
    batch,
  ]);
  summary = (await observe(f)).summary;
  expect(summary.sourceIssues['personal-recycle-tree-invalid']).toBe('1');
});

it('conservatively reconstructs omitted same-batch folder members without reviving earlier deletions', async () => {
  const f = await fixture();
  const [missingAsset, earlierAsset] = await seedAssets(f.pool, [randomUUID(), randomUUID()]);
  const root = randomUUID(),
    child = randomUUID(),
    batch = randomUUID();
  const missingItem = randomUUID(),
    earlierItem = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,name_key,display_depth,deleted_at)
     VALUES($1,'owner',NULL,'root','root',2,now()-interval '1 day'),
       ($2,'owner',$1,'child','child',3,now()-interval '1 day')`,
    [root, child],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_batches(id,owner_id,kind,root_folder_id,deleted_at,expires_at)
     SELECT $1,'owner','folder',id,deleted_at,deleted_at+interval '30 days' FROM mio_personal_folders WHERE id=$2`,
    [batch, root],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_folders(batch_id,owner_id,folder_id,parent_id,name,name_key,display_depth)
     SELECT $1,owner_id,id,parent_id,name,name_key,display_depth FROM mio_personal_folders WHERE id=$2`,
    [batch, root],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_items(id,owner_id,folder_id,name,name_key,asset_id,deleted_at)
     SELECT $1::uuid,'owner',$2::uuid,'missing','missing',$3::uuid,deleted_at FROM mio_personal_folders WHERE id=$2
     UNION ALL SELECT $4::uuid,'owner',$2::uuid,'earlier','earlier',$5::uuid,deleted_at-interval '1 day' FROM mio_personal_folders WHERE id=$2`,
    [missingItem, child, missingAsset, earlierItem, earlierAsset],
  );
  const before = await f.pool.query('SELECT id,deleted_at FROM mio_personal_items ORDER BY id');
  const { summary, items } = await observe(f);
  expect(summary.sourceIssues['personal-recycle-missing-tree-members']).toBe('2');
  expect(items.get(missingAsset!)?.sources['personal-recycle-reconstructed']?.observed).toBe('1');
  expect(items.get(earlierAsset!)?.sources['personal-recycle-reconstructed']).toBeUndefined();
  expect(
    (await f.pool.query('SELECT id,deleted_at FROM mio_personal_items ORDER BY id')).rows,
  ).toEqual(before.rows);
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_folders(batch_id,owner_id,folder_id,parent_id,name,name_key,display_depth)
     SELECT $1,owner_id,id,parent_id,name,name_key,display_depth FROM mio_personal_folders WHERE id=$2`,
    [batch, child],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_items(batch_id,owner_id,item_id,folder_id,asset_id,name,name_key)
     SELECT $1,owner_id,id,folder_id,asset_id,name,name_key FROM mio_personal_items WHERE id=$2`,
    [batch, missingItem],
  );
  const complete = (await observe(f)).summary;
  expect(complete.sourceIssues['personal-recycle-missing-tree-members']).toBe('0');
  expect(complete.sourceIssues['personal-recycle-active-descendants']).toBe('0');
  expect(complete.deletionEligible).toBe(false);
  await f.pool.query(
    `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,name_key,display_depth)
     VALUES($1,'owner',$2,'unexpected','unexpected',4)`,
    [randomUUID(), child],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_items(id,owner_id,folder_id,name,name_key,asset_id)
     VALUES($1,'owner',$2,'unexpected','unexpected',$3)`,
    [randomUUID(), child, earlierAsset],
  );
  const inconsistent = (await observe(f)).summary;
  expect(inconsistent.sourceIssues['personal-recycle-active-descendants']).toBe('2');
  expect(inconsistent.deletionEligible).toBe(false);
});

it('diagnoses a file snapshot containing other members or a different original parent', async () => {
  const f = await fixture();
  const [assetId] = await seedAssets(f.pool);
  const file = await personal(f.pool, assetId!),
    extra = await personal(f.pool, assetId!);
  const batch = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_batches(id,owner_id,kind,root_item_id,deleted_at,expires_at)
    VALUES($1,'owner','file',$2,now()-interval '1 day',now()+interval '29 days')`,
    [batch, file],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_items(batch_id,owner_id,item_id,asset_id,name,name_key)
    VALUES($1,'owner',$2,$3,'fixture.png','fixture.png')`,
    [batch, file, assetId],
  );
  expect((await observe(f)).summary.sourceIssues['personal-recycle-tree-invalid']).toBe('0');
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_items(batch_id,owner_id,item_id,asset_id,name,name_key)
    VALUES($1,'owner',$2,$3,'fixture.png','fixture.png')`,
    [batch, extra, assetId],
  );
  expect((await observe(f)).summary.sourceIssues['personal-recycle-tree-invalid']).toBe('1');
  await f.pool.query('DELETE FROM mio_personal_recycle_items WHERE batch_id=$1 AND item_id=$2', [
    batch,
    extra,
  ]);
  await f.pool.query('UPDATE mio_personal_recycle_items SET folder_id=$2 WHERE batch_id=$1', [
    batch,
    randomUUID(),
  ]);
  expect((await observe(f)).summary.sourceIssues['personal-recycle-tree-invalid']).toBe('1');
});

it('keeps unknown and dangling references visible while dependency edges never become root holds', async () => {
  const f = await fixture();
  const [root, child, unknown] = await seedAssets(
    f.pool,
    Array.from({ length: 3 }, () => randomUUID()),
  );
  await f.pool.query(
    "INSERT INTO mio_library_media_dependencies(id,owner_id,source_asset_id,asset_id,media_job_id,position_key) VALUES($1,'owner',$2,$3,$4,'segment.ts')",
    [randomUUID(), root, child, randomUUID()],
  );
  await reference(f.pool, unknown!, 'future-consumer', 'opaque:resource', 'unknown:position');
  await reference(f.pool, unknown!, 'compute-task', randomUUID(), 'input');
  const { items } = await observe(f);
  for (const asset of [root, child]) {
    expect(items.get(asset!)!.dependencyEdges).toBe('1');
    expect(Object.values(items.get(asset!)!.holds)).toEqual(Array(7).fill('0'));
  }
  expect(items.get(unknown!)!).toMatchObject({
    storedReferences: '2',
    unknownReferences: '1',
    unverifiedReferences: '2',
    holds: { tasks: '1' },
  });
});

it('uses exact compute, media and pending derivative-intent positions while retaining cancellation inputs', async () => {
  const f = await fixture();
  const [compute, media, intent, terminal] = await seedAssets(
    f.pool,
    Array.from({ length: 4 }, () => randomUUID()),
  );
  const computeJob = randomUUID(),
    mediaJob = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_compute_jobs(id,owner_id,request_id,input_asset_id,input_key,input_size,input_etag,state,attempt,attempt_id,command_id)
     VALUES($1,'owner',$2,$3,$4,3,'fixture-etag','running',1,$5,$6)`,
    [computeJob, randomUUID(), compute, snapshot(compute!).key, randomUUID(), randomUUID()],
  );
  await reference(f.pool, compute!, 'compute-task', computeJob, 'input');
  await f.pool.query(
    `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,profile,state,attempt,attempt_id,command_id)
     VALUES($1,'owner',$2,$3,'video.derivatives','{"profile":"ordinary"}',$4,'standard-media','cancel_requested',1,$5,$6)`,
    [
      mediaJob,
      randomUUID(),
      'a'.repeat(64),
      JSON.stringify([snapshot(media!), snapshot(media!)]),
      randomUUID(),
      randomUUID(),
    ],
  );
  await reference(f.pool, media!, 'media-task', mediaJob, 'input:0');
  await f.pool.query(
    "INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile,next_attempt_at) VALUES($1,'owner','ordinary',now()+interval '1 day')",
    [intent],
  );
  await f.pool.query(
    "INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile,error_code) VALUES($1,'owner','ordinary','MEDIA_INPUT_INVALID')",
    [terminal],
  );
  const { items } = await observe(f);
  expect(items.get(compute!)!).toMatchObject({
    holds: { tasks: '2' },
    sources: { compute: { observed: '1', missingReference: '0' } },
  });
  expect(items.get(media!)!).toMatchObject({
    holds: { tasks: '3' },
    sources: { media: { observed: '2', missingReference: '1' } },
  });
  expect(items.get(intent!)!).toMatchObject({
    holds: { tasks: '1' },
    sources: { 'derivative-intents': { observed: '1', missingReference: '1' } },
  });
  expect(items.get(terminal!)!.holds.tasks).toBe('0');
});

it('observes image masks, recovery failures, video query limits and failed canvas admission with exact tuples', async () => {
  const f = await fixture();
  const [image, mask, recovery, video, terminal, pending, admitted] = await seedAssets(
    f.pool,
    Array.from({ length: 7 }, () => randomUUID()),
  );
  const imageJob = randomUUID(),
    videoJob = randomUUID();
  const insertImage =
    "INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state,upstream_task_id,error_code) VALUES($1,'owner',$2,$3,$4,$5,$6,$7)";
  await f.pool.query(insertImage, [
    imageJob,
    randomUUID(),
    'a'.repeat(64),
    JSON.stringify({ input: { images: [snapshot(image!)], mask: snapshot(mask!) } }),
    'partial',
    null,
    null,
  ]);
  await reference(f.pool, image!, 'image-generation-task', imageJob, 'image:0');
  // A wrong mask position is retained, but cannot satisfy the authoritative mask position.
  await reference(f.pool, mask!, 'image-generation-task', imageJob, 'image:1');
  await f.pool.query(insertImage, [
    randomUUID(),
    randomUUID(),
    'b'.repeat(64),
    JSON.stringify({ input: { image: snapshot(recovery!) } }),
    'failed',
    'upstream:recoverable',
    'IMAGE_QUERY_FAILED',
  ]);
  await f.pool.query(insertImage, [
    randomUUID(),
    randomUUID(),
    'c'.repeat(64),
    JSON.stringify({ input: { image: snapshot(recovery!) } }),
    'failed',
    null,
    'IMAGE_QUERY_LIMIT',
  ]);
  await f.pool.query(insertImage, [
    randomUUID(),
    randomUUID(),
    'd'.repeat(64),
    JSON.stringify({ input: { image: snapshot(terminal!) } }),
    'failed',
    null,
    'IMAGE_REJECTED',
  ]);
  await f.pool.query(
    "INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state,error_code) VALUES($1,'owner',$2,$3,$4,'failed','VIDEO_QUERY_LIMIT')",
    [
      videoJob,
      randomUUID(),
      'e'.repeat(64),
      JSON.stringify({ inputSnapshot: [snapshot(video!), snapshot(video!)] }),
    ],
  );
  await reference(f.pool, video!, 'video-generation-task', videoJob, 'input:1');
  const c = await canvas(f.pool);
  for (const [index, asset] of [pending, admitted].entries())
    await f.pool.query(
      `INSERT INTO mio_canvas_image_executions(id,owner_id,project_id,canvas_id,node_id,node_instance_id,request_id,input_hash,generation_request_id,
     base_revision,expected_output_version,model_ref,parameters,input_snapshot,source_snapshot,admitted_job_id,admission_error_code)
     VALUES($1,'owner',$2,$3,'node:fixture',$4,$5,$6,$7,0,0,'fixture-model','{}',$8,'{}',$9,'IMAGE_UNAVAILABLE')`,
      [
        randomUUID(),
        c.project,
        c.id,
        c.instance,
        randomUUID(),
        'f'.repeat(64),
        randomUUID(),
        JSON.stringify({ originals: [snapshot(asset!)] }),
        index === 0 ? null : imageJob,
      ],
    );
  const { items } = await observe(f);
  expect(items.get(image!)!).toMatchObject({
    holds: { tasks: '2' },
    sources: { image: { observed: '1', missingReference: '0' } },
  });
  expect(items.get(mask!)!).toMatchObject({
    holds: { tasks: '2' },
    unverifiedReferences: '1',
    sources: { image: { observed: '1', missingReference: '1' } },
  });
  expect(items.get(recovery!)!).toMatchObject({
    holds: { tasks: '2' },
    sources: { image: { observed: '2', missingReference: '2' } },
  });
  expect(items.get(video!)!).toMatchObject({
    holds: { tasks: '3' },
    sources: { video: { observed: '2', missingReference: '1' } },
  });
  expect(items.get(pending!)!).toMatchObject({
    holds: { tasks: '1' },
    sources: { 'canvas-intents': { observed: '1', missingReference: '1' } },
  });
  for (const asset of [terminal, admitted]) expect(items.get(asset!)!.holds.tasks).toBe('0');
});

it('streams more than 100 assets from one snapshot despite committed mutations after the first page', async () => {
  const f = await fixture();
  const ids = Array.from(
    { length: 205 },
    (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
  );
  await seedAssets(f.pool, ids);
  const retainedReference = randomUUID();
  await reference(f.pool, ids[100]!, 'conversation-image', retainedReference, 'image:0');
  const pages: ReferenceAuditPage[] = [],
    later = randomUUID();
  const summary = await auditAssetReferences(f.database.url, {
    onPage: async (page) => {
      pages.push(page);
      if (pages.length !== 1) return;
      const transaction = await f.pool.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM pg_stat_activity WHERE application_name=$1 AND state='idle in transaction' AND xact_start IS NOT NULL",
        [f.database.applicationName],
      );
      expect(transaction.rows[0]!.n).toBe('1');
      await f.pool.query('DELETE FROM mio_library_references WHERE resource_id=$1', [
        retainedReference,
      ]);
      await reference(f.pool, ids[101]!, 'conversation-image', randomUUID(), 'image:0');
      await f.pool.query("UPDATE mio_assets SET state='pending',raw_key=NULL WHERE id=$1", [
        ids[200],
      ]);
      await seedAssets(f.pool, [later]);
    },
  });
  expect(summary).toMatchObject({
    status: 'complete',
    poolClosed: true,
    assets: 205,
    pages: 3,
    gcEnabled: false,
    deletionEligible: false,
  });
  expect(pages.map((page) => page.items.length)).toEqual([100, 100, 5]);
  expect(new Set(pages.map((page) => page.snapshotAt))).toEqual(new Set([summary.snapshotAt]));
  const items = pages.flatMap((page) => page.items);
  expect(items.map((item) => item.assetId)).toEqual(ids);
  expect(items.find((item) => item.assetId === ids[100])!.storedReferences).toBe('1');
  expect(items.find((item) => item.assetId === ids[101])!.storedReferences).toBe('0');
  expect(items.find((item) => item.assetId === ids[200])!.registeredKeyPresent).toBe(true);
  expect(items.every((item) => item.deletionEligible === false)).toBe(true);
  await sessionsClosed(f);
  // The next audit sees the changes, proving they really committed outside the first snapshot.
  const next = await observe(f, [ids[100]!, ids[101]!, ids[200]!, later]);
  expect(next.items.get(ids[100]!)!.storedReferences).toBe('0');
  expect(next.items.get(ids[101]!)!.storedReferences).toBe('1');
  expect(next.summary.missingRequestedIds).toEqual([ids[200]]);
  expect(next.items.has(later)).toBe(true);
});

it('reports absent and pending requested IDs, deduplicates requests and never infers eligibility from no key', async () => {
  const f = await fixture();
  const [ready, pending, noKey, outside] = await seedAssets(
    f.pool,
    Array.from({ length: 4 }, () => randomUUID()),
  );
  const missing = randomUUID();
  await f.pool.query("UPDATE mio_assets SET state='pending',raw_key=NULL WHERE id=$1", [pending]);
  await f.pool.query('UPDATE mio_assets SET raw_key=NULL WHERE id=$1', [noKey]);
  const { summary, items } = await observe(f, [ready!, pending!, missing, ready!, noKey!]);
  expect(summary.missingRequestedIds).toEqual([pending, missing]);
  expect([...items.keys()].sort()).toEqual([ready, noKey].sort());
  expect(items.has(outside!)).toBe(false);
  expect(items.get(noKey!)!).toMatchObject({
    registeredKeyPresent: false,
    deletionEligible: false,
  });
});

it('reports unavailable domain tables and malformed JSON identities instead of silently clearing them', async () => {
  const f = await fixture();
  const [asset] = await seedAssets(f.pool);
  await f.pool.query(
    "INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state) VALUES($1,'owner',$2,$3,$4,'accepted')",
    [
      randomUUID(),
      randomUUID(),
      'a'.repeat(64),
      JSON.stringify({ inputSnapshot: [{ assetId: 'not-a-uuid' }] }),
    ],
  );
  const { summary } = await observe(f, [asset!]);
  expect(summary.sourceIssues['video-input-shape']).toBe('1');
  const partial = await fixture(false);
  await seedAssets(partial.pool);
  const unavailable = await observe(partial);
  expect(unavailable.summary.unobservedSources).toEqual(
    expect.arrayContaining([
      'personal',
      'canvas',
      'materials',
      'image',
      'video',
      'compute',
      'media',
      'canvas-intents',
    ]),
  );
});

it.each([
  { name: 'empty list', assetIds: [] },
  { name: 'more than 100 IDs', assetIds: Array.from({ length: 101 }, () => randomUUID()) },
  { name: 'malformed ID', assetIds: ['not-a-uuid'] },
  { name: 'UUID with another version', assetIds: ['00000000-0000-1000-8000-000000000001'] },
])('rejects $name before parsing a database URL', async ({ assetIds }) => {
  let called = false;
  await expect(
    auditAssetReferences('not-a-database-url', {
      assetIds,
      onPage: async () => {
        called = true;
      },
    }),
  ).rejects.toThrow('REFERENCE_AUDIT_INPUT_INVALID');
  expect(called).toBe(false);
});

it('rejects CLI --apply before database configuration or connection', () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.endsWith('_DATABASE_URL')) delete env[key];
  const child = spawnSync(
    process.execPath,
    ['scripts/service/audit-asset-references.ts', '--apply'],
    {
      cwd: process.cwd(),
      env,
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(1);
  expect(JSON.parse(child.stdout.trim())).toMatchObject({
    type: 'summary',
    status: 'failed',
    mode: 'read-only',
    errorCode: 'REFERENCE_AUDIT_INPUT_INVALID',
    gcEnabled: false,
    deletionEligible: false,
  });
});

it.each(['callback-failure', 'already-aborted', 'abort-after-page'] as const)(
  'closes the transaction and pool after %s',
  async (scenario) => {
    const f = await fixture();
    await seedAssets(
      f.pool,
      Array.from({ length: 101 }, () => randomUUID()),
    );
    const controller = new AbortController();
    if (scenario === 'already-aborted') controller.abort();
    const before = await persistedState(f.pool);
    let calls = 0;
    const summary = await auditAssetReferences(f.database.url, {
      signal: controller.signal,
      onPage: async (page) => {
        calls++;
        expect(page.items).toHaveLength(100);
        if (scenario === 'callback-failure') throw new Error('fixture callback rejected');
        controller.abort();
      },
    });
    expect(summary).toMatchObject({
      status: scenario === 'callback-failure' ? 'failed' : 'interrupted',
      poolClosed: true,
      gcEnabled: false,
      deletionEligible: false,
      errorCode:
        scenario === 'callback-failure' ? 'REFERENCE_AUDIT_FAILED' : 'REFERENCE_AUDIT_INTERRUPTED',
    });
    expect(calls).toBe(scenario === 'already-aborted' ? 0 : 1);
    await sessionsClosed(f);
    expect(await persistedState(f.pool)).toEqual(before);
  },
);

it('fails closed and closes its connection when the required schema is absent', async () => {
  const f = await fixture(false);
  await f.pool.query('ALTER TABLE mio_library_references RENAME TO retained_reference_fixture');
  let calls = 0;
  const summary = await auditAssetReferences(f.database.url, {
    onPage: async () => {
      calls++;
    },
  });
  expect(summary).toMatchObject({
    status: 'failed',
    errorCode: 'REFERENCE_AUDIT_SCHEMA_REQUIRED',
    poolClosed: true,
    gcEnabled: false,
    deletionEligible: false,
  });
  expect(calls).toBe(0);
  await sessionsClosed(f);
});

it('diagnoses expired open personal recycle batches without counting them as unexpired holds', async () => {
  const f = await fixture();
  const [asset] = await seedAssets(f.pool);
  const item = await personal(f.pool, asset!);
  const batch = randomUUID();
  await f.pool.query(
    "UPDATE mio_personal_items SET deleted_at=now()-interval '31 days' WHERE id=$1",
    [item],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_batches
    (id,owner_id,kind,root_item_id,deleted_at,expires_at)
    SELECT $1,owner_id,'file',id,deleted_at,deleted_at+interval '30 days' FROM mio_personal_items WHERE id=$2`,
    [batch, item],
  );
  const { items, summary } = await observe(f);
  expect(items.get(asset!)!.holds.recycle).toBe('0');
  expect(summary.sourceIssues['personal-recycle-missing-root']).toBe('1');
  expect(summary.sourceIssues['personal-recycle-tree-invalid']).toBe('1');
  expect(summary.deletionEligible).toBe(false);
});

it('reconstructs expired open folder trees to find omitted frozen members', async () => {
  const f = await fixture();
  const [asset] = await seedAssets(f.pool);
  const folder = randomUUID(),
    batch = randomUUID(),
    item = await personal(f.pool, asset!);
  await f.pool.query(
    `INSERT INTO mio_personal_folders(id,owner_id,name,name_key,display_depth,deleted_at)
    VALUES($1,'owner','folder','folder',2,now()-interval '31 days')`,
    [folder],
  );
  await f.pool.query(
    'UPDATE mio_personal_items SET folder_id=$2,deleted_at=(SELECT deleted_at FROM mio_personal_folders WHERE id=$2) WHERE id=$1',
    [item, folder],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_batches(id,owner_id,kind,root_folder_id,deleted_at,expires_at)
    SELECT $1,owner_id,'folder',id,deleted_at,deleted_at+interval '30 days' FROM mio_personal_folders WHERE id=$2`,
    [batch, folder],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_folders(batch_id,owner_id,folder_id,name,name_key,display_depth)
    VALUES($1,'owner',$2,'folder','folder',2)`,
    [batch, folder],
  );
  const { items, summary } = await observe(f);
  expect(summary.sourceIssues['personal-recycle-missing-tree-members']).toBe('1');
  expect(items.get(asset!)!.holds.recycle).toBe('0');
});

it('audits failed video inputs when query outcome does not establish upstream termination', async () => {
  const f = await fixture();
  const [uncertain, failed] = await seedAssets(f.pool, [randomUUID(), randomUUID()]);
  for (const [asset, code] of [
    [uncertain, 'VIDEO_AUTH'],
    [failed, 'VIDEO_UPSTREAM_FAILED'],
  ]) {
    await f.pool.query(
      "INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state,error_code) VALUES($1,'owner',$2,$3,$4,'failed',$5)",
      [
        randomUUID(),
        randomUUID(),
        randomUUID().replaceAll('-', ''),
        JSON.stringify({ inputSnapshot: [snapshot(asset!)] }),
        code,
      ],
    );
  }
  const { items } = await observe(f);
  expect(items.get(uncertain!)!.sources.video).toMatchObject({
    observed: '1',
    missingReference: '1',
  });
  expect(items.get(failed!)!.holds.tasks).toBe('0');
});
