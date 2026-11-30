import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { auditAssetDependencies } from '../../src/asset-library/dependency-audit.ts';
import type {
  DependencyAuditAsset,
  DependencyAuditPage,
} from '../../src/asset-library/dependency-audit.ts';
import { canvasSchemaSQL } from '../../src/canvas/schema.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { materialSchemaSQL } from '../../src/materials/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture(full = false) {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.observerURL, statement_timeout: 5000 });
  onTestFinished(async () => {
    await pool.end();
    await database.close();
  });
  // The genuine compute migration owns asset_kind and brings its actual task tables.
  const schemas = [assetSchemaSQL, assetLibrarySchemaSQL, computeSchemaSQL];
  if (full)
    schemas.push(personalLibrarySchemaSQL, canvasSchemaSQL, generationSchemaSQL, materialSchemaSQL);
  await pool.query(schemas.join('\n'));
  return { database, pool };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type AssetOptions = {
  owner?: string;
  kind?: 'original' | 'derived';
  state?: string;
  key?: string | null;
};

async function seedAssets(f: Fixture, ids: string[], options: AssetOptions = {}) {
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at,asset_kind)
     SELECT id,$2,'fixture.png','image/png',3,'staging/'||id::text,
       CASE WHEN $5::boolean THEN $6::text ELSE 'mio/raw/'||id::text||'/'||id::text END,$3,'fixture-etag',now(),$4
     FROM unnest($1::uuid[]) a(id)`,
    [
      ids,
      options.owner ?? 'owner',
      options.state ?? 'ready',
      options.kind ?? 'derived',
      options.key !== undefined,
      options.key ?? null,
    ],
  );
  return ids;
}

async function asset(f: Fixture, options: AssetOptions = {}) {
  const id = randomUUID();
  await seedAssets(f, [id], options);
  return id;
}

async function edge(f: Fixture, parent: string, child: string, owner = 'owner') {
  const id = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_library_media_dependencies(id,owner_id,source_asset_id,asset_id,media_job_id,position_key)
     VALUES($1,$2,$3,$4,$5,'fixture.ts')`,
    [id, owner, parent, child, randomUUID()],
  );
  return id;
}

async function root(f: Fixture, assetId: string, owner = 'owner', kind = 'future-consumer') {
  const id = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
     VALUES($1,$2,$3,$4,$5,'opaque-position')`,
    [id, owner, assetId, kind, randomUUID()],
  );
  return id;
}

async function history(f: Fixture, assetId: string, deleted = false) {
  const output = randomUUID(),
    id = randomUUID();
  await f.pool.query(
    "INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id) VALUES($1,'owner','image',$2,0,$3)",
    [output, randomUUID(), assetId],
  );
  await f.pool.query(
    `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot,deleted_at)
     VALUES($1,'owner',$2,$3,'fixture.png','image','{}',CASE WHEN $4 THEN now() ELSE NULL END)`,
    [id, output, assetId, deleted],
  );
  return id;
}

async function personal(f: Fixture, assetId: string, owner = 'owner', deleted = false) {
  const id = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_personal_items(id,owner_id,name,name_key,asset_id,deleted_at)
     VALUES($1,$2,'fixture.png','fixture.png',$3,CASE WHEN $4 THEN now() ELSE NULL END)`,
    [id, owner, assetId, deleted],
  );
  return id;
}

async function recycle(f: Fixture, assetId: string, expired = false) {
  const h = await history(f, assetId, true),
    batch = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_library_recycle_batches(id,owner_id,history_id,state,deleted_at,expires_at)
     VALUES($1,'owner',$2,'open',now()-$3::integer*interval '1 day',now()-$3::integer*interval '1 day'+interval '30 days')`,
    [batch, h, expired ? 31 : 1],
  );
  await f.pool.query(
    `UPDATE mio_library_history h SET deleted_at=b.deleted_at
     FROM mio_library_recycle_batches b WHERE b.history_id=h.id AND b.id=$1`,
    [batch],
  );
  await f.pool.query(
    "INSERT INTO mio_library_recycle_batch_items(id,batch_id,owner_id,history_id,ordinal) VALUES($1,$2,'owner',$3,0)",
    [randomUUID(), batch, h],
  );
}

async function canvas(f: Fixture) {
  const project = randomUUID(),
    id = randomUUID(),
    instance = randomUUID();
  const client = await f.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      "INSERT INTO mio_canvas_projects(id,owner_id,name,name_key,first_canvas_id) VALUES($1,'owner','Project','project',$2)",
      [project, id],
    );
    await client.query(
      `INSERT INTO mio_canvases(id,project_id,owner_id,title,title_key,document) VALUES($1,$2,'owner','Canvas','canvas','{"records":[]}')`,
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

const snapshot = (id: string) => ({
  assetId: id,
  key: `mio/raw/${id}/${id}`,
  sizeBytes: 3,
  contentType: 'image/png',
  etag: 'fixture-etag',
});

async function imageJob(f: Fixture, command: unknown, state = 'accepted') {
  const id = randomUUID();
  await f.pool.query(
    "INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state) VALUES($1,'owner',$2,$3,$4,$5)",
    [id, randomUUID(), 'a'.repeat(64), JSON.stringify(command), state],
  );
  return id;
}

async function mediaJob(f: Fixture, inputs: unknown, state = 'cancel_requested') {
  await f.pool.query(
    `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,profile,state,attempt,attempt_id,command_id)
     VALUES($1,'owner',$2,$3,'fixture-operation','{}',$4,'standard-media',$5,1,$6,$7)`,
    [
      randomUUID(),
      randomUUID(),
      'b'.repeat(64),
      JSON.stringify(inputs),
      state,
      randomUUID(),
      randomUUID(),
    ],
  );
}

async function persistedState(f: Fixture) {
  const relations = await f.pool.query<{ name: string; kind: string }>(
    "SELECT relname AS name,relkind AS kind FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind IN ('r','S') ORDER BY relname",
  );
  const state: Record<string, unknown> = {};
  for (const { name, kind } of relations.rows) {
    const quoted = '"' + name.replaceAll('"', '""') + '"';
    const rows = await f.pool.query(
      kind === 'S'
        ? `SELECT last_value::text,is_called FROM ${quoted}`
        : `SELECT count(*)::text AS count,md5(string_agg(row_to_json(t)::text,E'\\n' ORDER BY row_to_json(t)::text)) AS digest FROM ${quoted} t`,
    );
    state[name] = rows.rows;
  }
  return state;
}

async function sessionsClosed(f: Fixture) {
  await expect
    .poll(
      async () =>
        (
          await f.pool.query(
            'SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1',
            [f.database.applicationName],
          )
        ).rows,
      { timeout: 1000 },
    )
    .toEqual([]);
}

async function observe(f: Fixture, onPage?: (page: DependencyAuditPage) => Promise<void>) {
  const pages: DependencyAuditPage[] = [];
  const summary = await auditAssetDependencies(f.database.url, {
    onPage: async (page) => {
      pages.push(page);
      await onPage?.(page);
    },
  });
  const emitted = pages.flatMap((page) => page.items);
  expect(summary).toMatchObject({
    type: 'summary',
    mode: 'read-only',
    scope: 'dependencies',
    status: 'complete',
    errorCode: null,
    poolClosed: true,
    gcEnabled: false,
    deletionEligible: false,
    dependencyAuthorityVerified: false,
    assets: emitted.length,
    pages: pages.length,
    protectedAssets: emitted.filter((item) => item.protectedByObservedRoots).length,
  });
  expect(new Date(summary.snapshotAt!).toISOString()).toBe(summary.snapshotAt);
  for (const value of [
    summary.dependencyEdges,
    summary.invalidDependencyEdges,
    summary.unresolvedRootPositions,
    ...Object.values(summary.sourceIssues),
  ])
    expect(value).toMatch(/^\d+$/);
  for (const page of pages) {
    expect(page).toMatchObject({ type: 'dependency-assets', snapshotAt: summary.snapshotAt });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.length).toBeLessThanOrEqual(100);
    for (const item of page.items) {
      expect(item.deletionEligible).toBe(false);
      for (const field of [
        'directPositions',
        'storedReferences',
        'invalidRootOwners',
        'incomingDependencies',
        'outgoingDependencies',
        'invalidDependencies',
      ] as const)
        expect(item[field]).toMatch(/^\d+$/);
    }
  }
  const ids = emitted.map((item) => item.assetId);
  expect(ids).toEqual([...ids].sort());
  expect(new Set(ids).size).toBe(ids.length);
  expect(summary.unobservedSources).toEqual(
    expect.arrayContaining([
      'external-auth',
      'external-provider-audio',
      'native-conversation-logs',
      'drama-domain',
      'personal-folder-recycle',
      'media-dependency-source-authority',
    ]),
  );
  await sessionsClosed(f);
  return { summary, pages, items: new Map(emitted.map((item) => [item.assetId, item])) };
}

it('propagates a personal recycle root through its stored dependency', async () => {
  const f = await fixture(true);
  const source = await asset(f),
    child = await asset(f);
  const item = await personal(f, source, 'owner', true);
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_batches
    (id,owner_id,kind,root_item_id,deleted_at,expires_at)
    VALUES($1,'owner','file',$2,now()-interval '1 day',now()+interval '29 days')`,
    [randomUUID(), item],
  );
  await edge(f, source, child);
  const { items } = await observe(f);
  expect(items.get(source)).toMatchObject({ directPositions: '1', protectedByObservedRoots: true });
  expect(items.get(child)).toMatchObject({ directPositions: '0', protectedByObservedRoots: true });
});

it('follows parent-to-child chains, shares descendants once and preserves an independent child root', async () => {
  const f = await fixture();
  const [first, second, bridge, leaf, disconnected, isolatedChild] = await seedAssets(
    f,
    Array.from({ length: 6 }, () => randomUUID()),
  );
  const parentHolds = [await root(f, first!), await root(f, second!)];
  await root(f, leaf!);
  await edge(f, first!, bridge!);
  await edge(f, bridge!, leaf!);
  await edge(f, second!, leaf!);
  await edge(f, disconnected!, isolatedChild!);
  const before = await persistedState(f);
  const { items, summary } = await observe(f);
  expect(summary).toMatchObject({
    assets: 6,
    protectedAssets: 4,
    dependencyEdges: '4',
    invalidDependencyEdges: '0',
    unresolvedRootPositions: '0',
  });
  expect(items.get(bridge!)).toMatchObject({
    storedReferences: '0',
    directPositions: '0',
    incomingDependencies: '1',
    outgoingDependencies: '1',
    protectedByObservedRoots: true,
  });
  expect(items.get(leaf!)).toMatchObject({
    storedReferences: '1',
    incomingDependencies: '2',
    outgoingDependencies: '0',
    protectedByObservedRoots: true,
  });
  for (const id of [disconnected, isolatedChild])
    expect(items.get(id!)!.protectedByObservedRoots).toBe(false);
  expect(await persistedState(f)).toEqual(before);
  await f.pool.query('DELETE FROM mio_library_references WHERE id=ANY($1::uuid[])', [parentHolds]);
  const next = await observe(f);
  expect(next.summary.protectedAssets).toBe(1);
  expect(next.items.get(leaf!)!.protectedByObservedRoots).toBe(true);
  for (const id of [first, second, bridge])
    expect(next.items.get(id!)!.protectedByObservedRoots).toBe(false);
});

it('terminates rooted and rootless cycles without inventing roots or traversing edges backwards', async () => {
  const f = await fixture();
  const [a, b, c, d, e, upstream, heldChild] = await seedAssets(
    f,
    Array.from({ length: 7 }, () => randomUUID()),
  );
  for (const [parent, child] of [
    [a, b],
    [b, c],
    [c, a],
    [d, e],
    [e, d],
    [upstream, heldChild],
  ])
    await edge(f, parent!, child!);
  await root(f, d!);
  await root(f, heldChild!);
  const { items, summary } = await observe(f);
  expect(summary).toMatchObject({
    assets: 7,
    protectedAssets: 3,
    dependencyEdges: '6',
    invalidDependencyEdges: '0',
  });
  for (const id of [a, b, c, upstream])
    expect(items.get(id!)!.protectedByObservedRoots).toBe(false);
  for (const id of [d, e, heldChild]) expect(items.get(id!)!.protectedByObservedRoots).toBe(true);
  for (const id of [a, b, c, e]) expect(items.get(id!)!.storedReferences).toBe('0');
});

it('keeps unknown, stale and foreign-owner stored or direct roots conservative', async () => {
  const f = await fixture(true);
  const roots = await seedAssets(
    f,
    Array.from({ length: 4 }, () => randomUUID()),
  );
  const children = await seedAssets(
    f,
    Array.from({ length: 4 }, () => randomUUID()),
  );
  await root(f, roots[0]!, 'owner', 'future-consumer');
  await root(f, roots[1]!, 'owner', 'profile-avatar');
  await root(f, roots[2]!, 'foreign-owner', 'audio-output');
  await personal(f, roots[3]!, 'foreign-owner');
  for (let i = 0; i < roots.length; i++) await edge(f, roots[i]!, children[i]!);
  const before = await persistedState(f);
  const { items, summary } = await observe(f);
  expect(summary).toMatchObject({
    protectedAssets: 8,
    dependencyEdges: '4',
    invalidDependencyEdges: '0',
  });
  for (const id of roots) expect(items.get(id)!.protectedByObservedRoots).toBe(true);
  expect(items.get(roots[2]!)).toMatchObject({
    storedReferences: '1',
    directPositions: '0',
    invalidRootOwners: '1',
  });
  expect(items.get(roots[3]!)).toMatchObject({
    storedReferences: '0',
    directPositions: '1',
    invalidRootOwners: '1',
  });
  expect(items.get(roots[0]!)!.invalidRootOwners).toBe('0');
  expect(await persistedState(f)).toEqual(before);
});

it.each([
  { name: 'parent owner', parent: { owner: 'foreign-owner' }, child: {}, edgeOwner: 'owner' },
  { name: 'child owner', parent: {}, child: { owner: 'foreign-owner' }, edgeOwner: 'owner' },
  { name: 'edge owner', parent: {}, child: {}, edgeOwner: 'foreign-owner' },
  { name: 'parent state', parent: { state: 'pending' }, child: {}, edgeOwner: 'owner' },
  { name: 'child state', parent: {}, child: { state: 'pending' }, edgeOwner: 'owner' },
  { name: 'null parent key', parent: { key: null }, child: {}, edgeOwner: 'owner' },
  { name: 'empty parent key', parent: { key: '' }, child: {}, edgeOwner: 'owner' },
  { name: 'null child key', parent: {}, child: { key: null }, edgeOwner: 'owner' },
  { name: 'empty child key', parent: {}, child: { key: '' }, edgeOwner: 'owner' },
  { name: 'original child kind', parent: {}, child: { kind: 'original' }, edgeOwner: 'owner' },
] satisfies { name: string; parent: AssetOptions; child: AssetOptions; edgeOwner: string }[])(
  'excludes and diagnoses an edge with invalid $name',
  async ({ parent, child, edgeOwner }) => {
    const f = await fixture();
    const source = await asset(f, parent),
      target = await asset(f, child);
    await root(f, source, parent.owner ?? 'owner');
    await edge(f, source, target, edgeOwner);
    const before = await persistedState(f);
    const { items, summary } = await observe(f);
    expect(summary).toMatchObject({ dependencyEdges: '1', invalidDependencyEdges: '1' });
    if (parent.state !== 'pending')
      expect(items.get(source)).toMatchObject({
        protectedByObservedRoots: true,
        outgoingDependencies: '1',
        incomingDependencies: '0',
        invalidDependencies: '1',
      });
    else expect(items.has(source)).toBe(false);
    if (child.state !== 'pending')
      expect(items.get(target)).toMatchObject({
        protectedByObservedRoots: false,
        outgoingDependencies: '0',
        incomingDependencies: '1',
        invalidDependencies: '1',
      });
    else expect(items.has(target)).toBe(false);
    expect(await persistedState(f)).toEqual(before);
  },
);

it('observes genuine history, personal, canvas, material, recycle and pending task roots', async () => {
  const f = await fixture(true);
  const names = [
    'history',
    'personal',
    'canvas-old',
    'canvas-current',
    'materials',
    'recycle',
    'image',
    'video',
    'canvas-intents',
    'compute',
    'media',
    'derivative-intents',
  ];
  const roots: Record<string, string> = {},
    children: Record<string, string> = {};
  for (const name of names) {
    roots[name] = await asset(f, { kind: 'original' });
    children[name] = await asset(f);
    await edge(f, roots[name]!, children[name]!);
  }
  await history(f, roots.history!);
  await personal(f, roots.personal!);
  await root(f, roots.personal!, 'owner', 'personal-library-item');
  const c = await canvas(f),
    resultIds = [randomUUID(), randomUUID()];
  for (const [index, name] of ['canvas-old', 'canvas-current'].entries())
    await f.pool.query(
      `INSERT INTO mio_canvas_results(id,canvas_id,owner_id,node_instance_id,node_type,asset_id,batch_id,created_output_version)
       VALUES($1,$2,'owner',$3,'image',$4,$5,$6)`,
      [resultIds[index], c.id, c.instance, roots[name], randomUUID(), index + 1],
    );
  await f.pool.query(
    'UPDATE mio_canvas_nodes SET current_result_id=$1,output_version=2 WHERE instance_id=$2',
    [resultIds[1], c.instance],
  );
  await f.pool.query('UPDATE mio_canvases SET archived_at=now() WHERE id=$1', [c.id]);
  await f.pool.query('UPDATE mio_canvas_projects SET archived_at=now() WHERE id=$1', [c.project]);
  const group = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,upstream_scope,group_type,name,auth_status,state)
     VALUES($1,'owner','onelink',$2,'onelink-volc-ark','aigc','Fixtures','not_applicable','ready')`,
    [group, randomUUID()],
  );
  await f.pool.query(
    `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,registration_credential_version)
     VALUES($1,'owner','onelink',$2,$3,'image','fixture','active',1)`,
    [randomUUID(), group, roots.materials],
  );
  await recycle(f, roots.recycle!);
  const image = await imageJob(f, { input: { image: snapshot(roots.image!) } }, 'failed');
  await f.pool.query("UPDATE mio_image_jobs SET upstream_task_id='recoverable-task' WHERE id=$1", [
    image,
  ]);
  await f.pool.query(
    `INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state,error_code)
     VALUES($1,'owner',$2,$3,$4,'failed','VIDEO_QUERY_LIMIT')`,
    [
      randomUUID(),
      randomUUID(),
      'c'.repeat(64),
      JSON.stringify({ inputSnapshot: [snapshot(roots.video!)] }),
    ],
  );
  await f.pool.query(
    `INSERT INTO mio_canvas_image_executions(id,owner_id,project_id,canvas_id,node_id,node_instance_id,request_id,input_hash,generation_request_id,
       base_revision,expected_output_version,model_ref,parameters,input_snapshot,source_snapshot,admission_error_code)
     VALUES($1,'owner',$2,$3,'node:fixture',$4,$5,$6,$7,0,0,'fixture-model','{}',$8,'{}','IMAGE_UNAVAILABLE')`,
    [
      randomUUID(),
      c.project,
      c.id,
      c.instance,
      randomUUID(),
      'd'.repeat(64),
      randomUUID(),
      JSON.stringify({ originals: [snapshot(roots['canvas-intents']!)] }),
    ],
  );
  await f.pool.query(
    `INSERT INTO mio_compute_jobs(id,owner_id,request_id,input_asset_id,input_key,input_size,input_etag,state,attempt,attempt_id,command_id)
     VALUES($1,'owner',$2,$3,$4,3,'fixture-etag','running',1,$5,$6)`,
    [
      randomUUID(),
      randomUUID(),
      roots.compute,
      snapshot(roots.compute!).key,
      randomUUID(),
      randomUUID(),
    ],
  );
  await mediaJob(f, [snapshot(roots.media!)]);
  await f.pool.query(
    "INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile) VALUES($1,'owner','ordinary')",
    [roots['derivative-intents']],
  );
  const before = await persistedState(f);
  const { items, summary } = await observe(f);
  expect(summary).toMatchObject({
    assets: 24,
    protectedAssets: 24,
    dependencyEdges: '12',
    invalidDependencyEdges: '0',
    unresolvedRootPositions: '0',
  });
  expect(summary.observedSources.sort()).toEqual(
    [
      'history',
      'personal',
      'canvas',
      'materials',
      'recycle',
      'personal-recycle',
      'personal-recycle-reconstructed',
      'image',
      'video',
      'canvas-intents',
      'compute',
      'media',
      'derivative-intents',
    ].sort(),
  );
  expect(Object.values(summary.sourceIssues).every((count) => count === '0')).toBe(true);
  for (const name of names) {
    expect(items.get(roots[name]!)).toMatchObject({
      directPositions: '1',
      invalidRootOwners: '0',
      protectedByObservedRoots: true,
    });
    expect(items.get(children[name]!)).toMatchObject({
      directPositions: '0',
      storedReferences: '0',
      incomingDependencies: '1',
      protectedByObservedRoots: true,
    });
  }
  expect(items.get(roots.personal!)!.storedReferences).toBe('1');
  expect(await persistedState(f)).toEqual(before);
});

it('does not invent roots from provenance, integrity metadata, dependencies or inactive positions', async () => {
  const f = await fixture(true);
  const [
    provenance,
    integrity,
    parent,
    child,
    deletedHistory,
    deletedItem,
    expiredRecycle,
    terminalTask,
  ] = await seedAssets(
    f,
    Array.from({ length: 8 }, () => randomUUID()),
  );
  await f.pool.query(
    "INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id) VALUES($1,'owner','image',$2,0,$3)",
    [randomUUID(), randomUUID(), provenance],
  );
  await f.pool.query(
    `INSERT INTO mio_library_asset_integrity(asset_id,owner_id,object_key,content_type,size_bytes,sha256)
     VALUES($1,'owner',$2,'image/png',3,$3)`,
    [integrity, snapshot(integrity!).key, 'a'.repeat(64)],
  );
  await edge(f, parent!, child!);
  await history(f, deletedHistory!, true);
  await personal(f, deletedItem!, 'owner', true);
  await recycle(f, expiredRecycle!, true);
  await imageJob(f, { input: { image: snapshot(terminalTask!) } }, 'completed');
  await mediaJob(f, [snapshot(terminalTask!)], 'cancelled');
  await f.pool.query(
    "INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile,job_id) VALUES($1,'owner','ordinary',$2)",
    [terminalTask, randomUUID()],
  );
  const before = await persistedState(f);
  const { summary, items } = await observe(f);
  expect(summary).toMatchObject({
    assets: 8,
    protectedAssets: 0,
    dependencyEdges: '1',
    invalidDependencyEdges: '0',
    unresolvedRootPositions: '0',
  });
  for (const item of items.values())
    expect(item).toMatchObject({
      directPositions: '0',
      storedReferences: '0',
      protectedByObservedRoots: false,
      deletionEligible: false,
    });
  expect(await persistedState(f)).toEqual(before);
});

it('reports unresolved missing, nonready and keyless root positions without treating invalid edges as protection', async () => {
  const f = await fixture(true);
  const missing = randomUUID(),
    pending = await asset(f, { state: 'pending' });
  const noKey = await asset(f, { key: null }),
    emptyKey = await asset(f, { key: '' });
  const child = await asset(f);
  await imageJob(f, {
    input: { images: [missing, missing, pending, noKey, emptyKey].map(snapshot) },
  });
  await root(f, pending);
  await root(f, noKey);
  for (const parent of [pending, noKey, emptyKey]) await edge(f, parent, child);
  const { items, summary } = await observe(f);
  expect(summary).toMatchObject({
    assets: 3,
    protectedAssets: 2,
    unresolvedRootPositions: '7',
    dependencyEdges: '3',
    invalidDependencyEdges: '3',
  });
  expect(items.has(missing)).toBe(false);
  expect(items.has(pending)).toBe(false);
  expect(items.get(noKey)).toMatchObject({
    directPositions: '1',
    storedReferences: '1',
    protectedByObservedRoots: true,
  });
  expect(items.get(emptyKey)).toMatchObject({
    directPositions: '1',
    protectedByObservedRoots: true,
  });
  expect(items.get(child)).toMatchObject({
    incomingDependencies: '3',
    invalidDependencies: '3',
    protectedByObservedRoots: false,
  });
});

it('retains graph statistics when no ready asset is available to emit', async () => {
  const f = await fixture();
  const parent = await asset(f, { state: 'pending' }),
    child = await asset(f, { state: 'pending' });
  await root(f, parent);
  await edge(f, parent, child);
  const { summary, pages } = await observe(f);
  expect(summary).toMatchObject({
    assets: 0,
    pages: 0,
    protectedAssets: 0,
    dependencyEdges: '1',
    invalidDependencyEdges: '1',
    unresolvedRootPositions: '1',
  });
  expect(pages).toEqual([]);
});

it('reports skipped malformed source identities rather than silently claiming complete source authority', async () => {
  const f = await fixture(true);
  const unused = await asset(f);
  await imageJob(f, { input: { image: { assetId: 'not-a-uuid' } } });
  await f.pool.query(
    "INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state) VALUES($1,'owner',$2,$3,$4,'accepted')",
    [
      randomUUID(),
      randomUUID(),
      'a'.repeat(64),
      JSON.stringify({ inputSnapshot: [{ assetId: 'malformed' }] }),
    ],
  );
  await mediaJob(f, { input: 'not-an-array' });
  const { summary, items } = await observe(f);
  expect(summary.sourceIssues).toMatchObject({
    'image-input-shape': '1',
    'video-input-shape': '1',
    'media-input-shape': '1',
  });
  expect(items.get(unused)).toMatchObject({
    directPositions: '0',
    storedReferences: '0',
    protectedByObservedRoots: false,
  });
  expect(summary.dependencyAuthorityVerified).toBe(false);
});

it('streams more than 100 sorted assets once while committed graph mutations remain outside its snapshot', async () => {
  const f = await fixture();
  const ids = Array.from(
    { length: 205 },
    (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
  );
  await seedAssets(f, ids);
  const hold = await root(f, ids[0]!);
  await f.pool.query(
    `INSERT INTO mio_library_media_dependencies(id,owner_id,source_asset_id,asset_id,media_job_id,position_key)
     SELECT gen_random_uuid(),'owner',p,c,gen_random_uuid(),'fixture.ts' FROM unnest($1::uuid[],$2::uuid[]) e(p,c)`,
    [ids.slice(0, -1), ids.slice(1)],
  );
  let committed: Awaited<ReturnType<typeof persistedState>> | undefined;
  let later: string | undefined;
  const { summary, pages, items } = await observe(f, async () => {
    if (committed) return;
    expect(
      (
        await f.pool.query(
          "SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND state='idle in transaction' AND xact_start IS NOT NULL",
          [f.database.applicationName],
        )
      ).rows,
    ).toHaveLength(1);
    await f.pool.query('DELETE FROM mio_library_references WHERE id=$1', [hold]);
    await f.pool.query('DELETE FROM mio_library_media_dependencies WHERE source_asset_id=$1', [
      ids[150],
    ]);
    await f.pool.query("UPDATE mio_assets SET state='pending',raw_key=NULL WHERE id=$1", [
      ids[204],
    ]);
    later = await asset(f);
    await root(f, later);
    committed = await persistedState(f);
  });
  expect(summary).toMatchObject({
    assets: 205,
    pages: 3,
    protectedAssets: 205,
    dependencyEdges: '204',
    invalidDependencyEdges: '0',
  });
  expect(pages.map((page) => page.items.length)).toEqual([100, 100, 5]);
  expect([...items.keys()]).toEqual(ids);
  expect(new Set(pages.map((page) => page.snapshotAt))).toEqual(new Set([summary.snapshotAt]));
  expect(committed).toBeDefined();
  expect(await persistedState(f)).toEqual(committed);
  const next = await observe(f);
  expect(next.summary).toMatchObject({
    assets: 205,
    protectedAssets: 1,
    dependencyEdges: '203',
    invalidDependencyEdges: '1',
  });
  expect(next.items.has(ids[204]!)).toBe(false);
  expect(next.items.get(later!)!.protectedByObservedRoots).toBe(true);
  expect(next.items.get(ids[0]!)!.protectedByObservedRoots).toBe(false);
  expect(await persistedState(f)).toEqual(committed);
});

it('runs its actual graph query under repeatable-read and read-only GUCs', async () => {
  const f = await fixture();
  const parent = await asset(f),
    child = await asset(f);
  await root(f, parent);
  await edge(f, parent, child);
  await f.pool.query(`
    CREATE FUNCTION require_dependency_snapshot() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
    BEGIN
      IF current_setting('transaction_isolation') <> 'repeatable read'
        OR current_setting('transaction_read_only') <> 'on'
        OR current_setting('default_transaction_read_only') <> 'on' THEN
        RAISE EXCEPTION 'dependency snapshot contract was not applied';
      END IF;
      RETURN true;
    END $$;
    ALTER TABLE mio_assets RENAME TO dependency_snapshot_rows;
    CREATE VIEW mio_assets AS SELECT * FROM dependency_snapshot_rows WHERE require_dependency_snapshot();
  `);
  const before = await persistedState(f);
  const { summary } = await observe(f);
  expect(summary).toMatchObject({ assets: 2, protectedAssets: 2, dependencyEdges: '1' });
  expect(await persistedState(f)).toEqual(before);
});

it.each([
  'first-callback-failure',
  'second-callback-failure',
  'already-aborted',
  'abort-after-page',
] as const)('counts only successful pages and closes the session after %s', async (scenario) => {
  const f = await fixture();
  const ids = await seedAssets(
    f,
    Array.from({ length: 205 }, () => randomUUID()),
  );
  await f.pool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
       SELECT gen_random_uuid(),'owner',id,'future-consumer',id::text,'fixture' FROM unnest($1::uuid[]) a(id)`,
    [ids],
  );
  const controller = new AbortController();
  if (scenario === 'already-aborted') controller.abort();
  const emitted: DependencyAuditAsset[] = [];
  let calls = 0,
    emittedPages = 0;
  const before = await persistedState(f);
  const summary = await auditAssetDependencies(f.database.url, {
    signal: controller.signal,
    onPage: async (page) => {
      calls++;
      expect(page.items).toHaveLength(100);
      if (
        scenario === 'first-callback-failure' ||
        (scenario === 'second-callback-failure' && calls === 2)
      )
        throw new Error('synthetic rejected dependency page');
      emitted.push(...page.items);
      emittedPages++;
      if (scenario === 'abort-after-page') controller.abort();
    },
  });
  const failed = scenario.endsWith('callback-failure');
  expect(summary).toMatchObject({
    status: failed ? 'failed' : 'interrupted',
    poolClosed: true,
    errorCode: failed ? 'REFERENCE_AUDIT_FAILED' : 'REFERENCE_AUDIT_INTERRUPTED',
    assets: emitted.length,
    pages: emittedPages,
    protectedAssets: emitted.filter((item) => item.protectedByObservedRoots).length,
    gcEnabled: false,
    deletionEligible: false,
    dependencyAuthorityVerified: false,
  });
  expect(calls).toBe(
    scenario === 'already-aborted' ? 0 : scenario === 'second-callback-failure' ? 2 : 1,
  );
  await sessionsClosed(f);
  expect(await persistedState(f)).toEqual(before);
});

it('lists omitted domain authorities explicitly without promoting dependency metadata to a root', async () => {
  const f = await fixture();
  const parent = await asset(f),
    child = await asset(f);
  await edge(f, parent, child);
  const { summary } = await observe(f);
  expect(summary.unobservedSources).toEqual(
    expect.arrayContaining(['personal', 'canvas', 'materials', 'image', 'video', 'canvas-intents']),
  );
  expect(summary.observedSources.sort()).toEqual(
    ['history', 'recycle', 'compute', 'media', 'derivative-intents'].sort(),
  );
  expect(summary.protectedAssets).toBe(0);
});

it.each(['mio_assets', 'mio_library_references', 'mio_library_media_dependencies'] as const)(
  'fails closed when required relation %s is absent',
  async (table) => {
    const f = await fixture();
    await root(f, await asset(f));
    await f.pool.query(`ALTER TABLE "${table}" RENAME TO missing_core_fixture`);
    const before = await persistedState(f);
    let calls = 0;
    const summary = await auditAssetDependencies(f.database.url, {
      onPage: async () => {
        calls++;
      },
    });
    expect(summary).toMatchObject({
      status: 'failed',
      errorCode: 'REFERENCE_AUDIT_SCHEMA_REQUIRED',
      poolClosed: true,
      assets: 0,
      pages: 0,
      protectedAssets: 0,
      gcEnabled: false,
      deletionEligible: false,
      dependencyAuthorityVerified: false,
    });
    expect(calls).toBe(0);
    await sessionsClosed(f);
    expect(await persistedState(f)).toEqual(before);
  },
);

it.each([
  'ALTER TABLE mio_assets RENAME COLUMN asset_kind TO missing_kind_fixture',
  'ALTER TABLE mio_personal_items RENAME COLUMN asset_id TO missing_identity_fixture',
])('fails and cleans up an incompatible required or present optional schema: %s', async (sql) => {
  const f = await fixture(true);
  await personal(f, await asset(f));
  await f.pool.query(sql);
  const before = await persistedState(f);
  let calls = 0;
  const summary = await auditAssetDependencies(f.database.url, {
    onPage: async () => {
      calls++;
    },
  });
  expect(summary).toMatchObject({
    status: 'failed',
    errorCode: 'REFERENCE_AUDIT_FAILED',
    poolClosed: true,
    assets: 0,
    pages: 0,
    protectedAssets: 0,
    gcEnabled: false,
    deletionEligible: false,
    dependencyAuthorityVerified: false,
  });
  expect(calls).toBe(0);
  await sessionsClosed(f);
  expect(await persistedState(f)).toEqual(before);
});

it('rejects a non-PostgreSQL URL before attempting any audit callback', async () => {
  let calls = 0;
  await expect(
    auditAssetDependencies('file:///must-not-be-opened', {
      onPage: async () => {
        calls++;
      },
    }),
  ).rejects.toThrow('REFERENCE_AUDIT_CONFIG_REQUIRED');
  expect(calls).toBe(0);
});

function cli(args: string[], url?: string) {
  const child = spawn(process.execPath, ['scripts/service/audit-asset-references.ts', ...args], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      ...(url ? { MIO_ASSETS_DATABASE_URL: url } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (part: Buffer) => {
    stdout += part.toString();
  });
  child.stderr.on('data', (part: Buffer) => {
    stderr += part.toString();
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
  const result = exit.then((outcome) => {
    clearTimeout(timeout);
    return { ...outcome, stdout, stderr };
  });
  onTestFinished(async () => {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await result;
  });
  return result;
}

it('streams the real dependency CLI pages and summary using only its explicit asset fixture URL', async () => {
  const f = await fixture();
  const ids = Array.from(
    { length: 101 },
    (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
  );
  await seedAssets(f, ids);
  await root(f, ids[0]!);
  await edge(f, ids[0]!, ids[100]!);
  const before = await persistedState(f);
  const result = await cli(['--dependencies'], f.database.url);
  expect(result, result.stderr).toMatchObject({ code: 0, signal: null, stderr: '' });
  const values = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(values.map((value) => value.type)).toEqual([
    'dependency-assets',
    'dependency-assets',
    'summary',
  ]);
  const summary = values.at(-1);
  expect(summary).toMatchObject({
    type: 'summary',
    mode: 'read-only',
    scope: 'dependencies',
    status: 'complete',
    poolClosed: true,
    assets: 101,
    pages: 2,
    protectedAssets: 2,
    dependencyEdges: '1',
    invalidDependencyEdges: '0',
    unresolvedRootPositions: '0',
    gcEnabled: false,
    deletionEligible: false,
    dependencyAuthorityVerified: false,
    errorCode: null,
  });
  const pages: DependencyAuditPage[] = values.slice(0, -1);
  expect(pages.map((page) => page.items.length)).toEqual([100, 1]);
  expect(pages.flatMap((page) => page.items.map((item) => item.assetId))).toEqual(ids);
  for (const page of pages) {
    expect(page.snapshotAt).toBe(summary.snapshotAt);
    for (const item of page.items) expect(item.deletionEligible).toBe(false);
  }
  await sessionsClosed(f);
  expect(await persistedState(f)).toEqual(before);
});

it.each([
  ['--dependencies', '--external'],
  ['--external', '--dependencies'],
  ['--dependencies', '--asset-id', randomUUID()],
  ['--asset-id', randomUUID(), '--dependencies'],
  ['--dependencies', '--apply'],
  ['--dependencies', '--dependencies'],
])('rejects mixed dependency CLI arguments before database configuration: %j', async (...args) => {
  const result = await cli(args);
  expect(result).toMatchObject({ code: 1, signal: null, stderr: '' });
  expect(JSON.parse(result.stdout.trim())).toMatchObject({
    type: 'summary',
    status: 'failed',
    errorCode: 'REFERENCE_AUDIT_INPUT_INVALID',
    gcEnabled: false,
    deletionEligible: false,
  });
});

it('requires an explicit asset database URL for dependency CLI mode', async () => {
  const result = await cli(['--dependencies']);
  expect(result).toMatchObject({ code: 1, signal: null, stderr: '' });
  expect(JSON.parse(result.stdout.trim())).toMatchObject({
    type: 'summary',
    status: 'failed',
    errorCode: 'REFERENCE_AUDIT_CONFIG_REQUIRED',
    gcEnabled: false,
    deletionEligible: false,
  });
});
