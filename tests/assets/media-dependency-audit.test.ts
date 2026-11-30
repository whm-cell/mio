import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { mediaObjectPrefix } from '@mio/compute-contracts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { auditMediaDependencies } from '../../src/asset-library/media-dependency-audit.ts';
import type {
  MediaDependencyAuditObservation,
  MediaDependencyAuditPage,
} from '../../src/asset-library/media-dependency-audit.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture() {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.observerURL, statement_timeout: 5000 });
  onTestFinished(async () => {
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL + computeSchemaSQL + assetLibrarySchemaSQL);
  return { database, pool };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Source = { assetId: string; key: string; sizeBytes: number; etag: string };
type File = Source & { name: string; role: string; type: string; ordinal: number };
type Plan = [name: string, role: string, type: string];

async function asset(
  f: Fixture,
  options: {
    id?: string;
    owner?: string;
    kind?: string;
    name?: string;
    key?: string | null;
    type?: string;
    state?: string;
    etag?: string | null;
    size?: number;
  } = {},
): Promise<Source> {
  const id = options.id ?? randomUUID(),
    key = options.key === undefined ? `mio/raw/${id}/${id}` : options.key;
  const etag = options.etag === undefined ? 'source-etag' : options.etag,
    size = options.size ?? 3;
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at,asset_kind)
     VALUES($1,$2,$3,$4,$5,NULL,$6,$7,$8,now(),$9)`,
    [
      id,
      options.owner ?? 'owner',
      options.name ?? 'source.mp4',
      options.type ?? 'video/mp4',
      size,
      key,
      options.state ?? 'ready',
      etag,
      options.kind ?? 'original',
    ],
  );
  return { assetId: id, key: key ?? '', sizeBytes: size, etag: etag ?? 'frozen-source-etag' };
}

async function bulkSources(f: Fixture, ids: string[]) {
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at,asset_kind)
     SELECT id,'owner','source.mp4','video/mp4',3,NULL,'mio/raw/'||id::text||'/'||id::text,'ready','source-etag',now(),'original'
     FROM unnest($1::uuid[]) a(id)`,
    [ids],
  );
  return ids.map((id) => ({
    assetId: id,
    key: `mio/raw/${id}/${id}`,
    sizeBytes: 3,
    etag: 'source-etag',
  }));
}

function plans(profile: 'ordinary' | 'canvas' = 'ordinary', segments = 1, low = false): Plan[] {
  const inventory: Plan[] = [
    ['preview.mp4', 'preview', 'video/mp4'],
    ['poster.jpg', 'poster', 'image/jpeg'],
    ['master.m3u8', 'hls', 'application/vnd.apple.mpegurl'],
  ];
  for (const rendition of profile === 'ordinary' ? ['ordinary'] : low ? ['720', '480'] : ['720']) {
    inventory.push([`sub-${rendition}.m3u8`, 'hls', 'application/vnd.apple.mpegurl']);
    for (let index = 0; index < segments; index++)
      inventory.push([
        profile === 'ordinary'
          ? `sub-ordinary${index}.ts`
          : `seg-${rendition}-${String(index).padStart(3, '0')}.ts`,
        'segment',
        'video/mp2t',
      ]);
  }
  return inventory;
}

async function job(
  f: Fixture,
  source: Source,
  options: {
    id?: string;
    owner?: string;
    profile?: 'ordinary' | 'canvas';
    state?: string;
    operation?: string;
    inputs?: unknown;
    parameters?: unknown;
    inventory?: Plan[];
  } = {},
) {
  const id = options.id ?? randomUUID(),
    attemptId = randomUUID(),
    commandId = randomUUID();
  const owner = options.owner ?? 'owner',
    profile = options.profile ?? 'ordinary';
  await f.pool.query(
    `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,profile,state,attempt,attempt_id,command_id)
     VALUES($1,$2,$3,'synthetic-hash',$4,$5,$6,'standard-media',$7,1,$8,$9)`,
    [
      id,
      owner,
      randomUUID(),
      options.operation ?? 'video.derivatives',
      JSON.stringify(options.parameters ?? { profile }),
      JSON.stringify(options.inputs ?? [source]),
      options.state ?? 'succeeded',
      attemptId,
      commandId,
    ],
  );
  const files: File[] = (options.inventory ?? plans(profile)).map(
    ([name, role, type], ordinal) => ({
      assetId: randomUUID(),
      name,
      role,
      type,
      ordinal,
      key: mediaObjectPrefix(id, attemptId) + name,
      sizeBytes: 3,
      etag: 'file-etag',
    }),
  );
  if (files.length) {
    const rows = JSON.stringify(files);
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at,asset_kind)
       SELECT "assetId",$2,name,type,"sizeBytes",NULL,key,'ready',etag,now(),'derived'
       FROM jsonb_to_recordset($1::jsonb) f("assetId" uuid,name text,type text,"sizeBytes" bigint,key text,etag text)`,
      [rows, owner],
    );
    await f.pool.query(
      `INSERT INTO mio_media_files(asset_id,job_id,name,role,object_key,size_bytes,etag,sha256,content_type,ordinal)
       SELECT "assetId",$2,name,role,key,"sizeBytes",etag,$3,type,ordinal
       FROM jsonb_to_recordset($1::jsonb) f("assetId" uuid,name text,role text,key text,"sizeBytes" bigint,etag text,type text,ordinal integer)`,
      [rows, id, 'a'.repeat(64)],
    );
  }
  return { id, attemptId, commandId, owner, source, files };
}
type Job = Awaited<ReturnType<typeof job>>;

async function intent(
  f: Fixture,
  source: Source,
  options: { owner?: string; state?: 'pending' | 'linked' | 'rejected' } = {},
) {
  await f.pool.query(
    `INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile,job_id,error_code) VALUES($1,$2,'ordinary',$3,$4)`,
    [
      source.assetId,
      options.owner ?? 'owner',
      options.state === 'linked' ? randomUUID() : null,
      options.state === 'rejected' ? 'INPUT_INVALID' : null,
    ],
  );
}

async function reference(
  f: Fixture,
  source: Source,
  options: { owner?: string; resource?: string; position?: string; kind?: string } = {},
) {
  const id = randomUUID();
  await f.pool.query(
    'INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,$2,$3,$4,$5,$6)',
    [
      id,
      options.owner ?? 'owner',
      source.assetId,
      options.kind ?? 'asset-derivative-intent',
      options.resource ?? source.assetId,
      options.position ?? 'ordinary',
    ],
  );
  return id;
}

async function dependency(
  f: Fixture,
  j: Job,
  options: {
    source?: string;
    asset?: string;
    jobId?: string;
    position?: string;
    owner?: string;
    file?: File;
  } = {},
) {
  const id = randomUUID(),
    file = options.file ?? j.files[0]!;
  await f.pool.query(
    'INSERT INTO mio_library_media_dependencies(id,owner_id,source_asset_id,asset_id,media_job_id,position_key) VALUES($1,$2,$3,$4,$5,$6)',
    [
      id,
      options.owner ?? j.owner,
      options.source ?? j.source.assetId,
      options.asset ?? file.assetId,
      options.jobId ?? j.id,
      options.position ?? file.name,
    ],
  );
  return id;
}

const hash = (identity: unknown[]) =>
  createHash('sha256').update(JSON.stringify(identity)).digest('hex');
const intentKey = (source: Source, owner = 'owner') =>
  hash(['asset-derivative-intent', owner, source.assetId, 'ordinary']);
const fileKey = (j: Job, file: File) => hash(['media-dependency', j.owner, j.id, file.name]);

function find(items: MediaDependencyAuditObservation[], key: string) {
  const matches = items.filter((item) => item.sourceKey === key);
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

async function persistedState(f: Fixture) {
  const relations = (
    await f.pool.query<{ name: string; kind: string }>(
      "SELECT relname AS name,relkind AS kind FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind IN ('r','S') ORDER BY relname",
    )
  ).rows;
  const result: Record<string, unknown> = {};
  for (const { name, kind } of relations) {
    const table = '"' + name.replaceAll('"', '""') + '"';
    result[name] = (
      await f.pool.query(
        kind === 'S'
          ? `SELECT last_value::text,is_called FROM ${table}`
          : `SELECT count(*)::text AS count,md5(string_agg(row_to_json(t)::text,E'\\n' ORDER BY row_to_json(t)::text)) AS digest FROM ${table} t`,
      )
    ).rows;
  }
  return result;
}

async function sessions(f: Fixture) {
  return (
    await f.pool.query<{ pid: number; state: string; query: string; started: string }>(
      'SELECT pid,state,query,query_start::text AS started FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1',
      [f.database.applicationName],
    )
  ).rows;
}
async function sessionsClosed(f: Fixture) {
  await expect.poll(() => sessions(f), { timeout: 1000 }).toEqual([]);
}

const sourceCounts = (items: MediaDependencyAuditObservation[]) => ({
  intent: items.filter((item) => item.source === 'intent').length,
  job: items.filter((item) => item.source === 'job').length,
  file: items.filter((item) => item.source === 'file').length,
  reference: items.filter((item) => item.source === 'reference').length,
  dependency: items.filter((item) => item.source === 'dependency').length,
});

async function observe(f: Fixture, onPage?: (page: MediaDependencyAuditPage) => Promise<void>) {
  const pages: MediaDependencyAuditPage[] = [];
  const summary = await auditMediaDependencies(f.database.url, {
    onPage: async (page) => {
      pages.push(page);
      await onPage?.(page);
    },
  });
  const items = pages.flatMap((page) => page.items);
  expect(summary).toMatchObject({
    type: 'summary',
    mode: 'read-only',
    scope: 'media-dependencies',
    status: 'complete',
    phase: 'complete',
    positions: items.length,
    sourceCounts: sourceCounts(items),
    issues: items.reduce((count, item) => count + item.issues.length, 0),
    poolClosed: true,
    metadataOnly: true,
    gcEnabled: false,
    deletionEligible: false,
    errorCode: null,
  });
  expect(new Date(summary.snapshotAt!).toISOString()).toBe(summary.snapshotAt);
  expect(summary.unobservedSources).toEqual([
    'cos-object-bytes',
    'media-playlist-contents',
    'external-auth',
    'external-provider-audio',
    'native-conversation-logs',
    'drama-domain',
    'personal-folder-recycle',
  ]);
  for (const page of pages) {
    expect(page).toMatchObject({
      type: 'media-dependency-positions',
      snapshotAt: summary.snapshotAt,
    });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.length).toBeLessThanOrEqual(100);
    for (const item of page.items) {
      expect(Object.keys(item).sort()).toEqual(
        [
          'source',
          'sourceKey',
          'sourceAssetId',
          'assetId',
          'issues',
          'retained',
          'deletionEligible',
        ].sort(),
      );
      expect(item).toMatchObject({ retained: true, deletionEligible: false });
      expect(item.sourceKey).toMatch(/^[0-9a-f]{64}$/);
    }
  }
  expect(new Set(items.map((item) => item.sourceKey)).size).toBe(items.length);
  await sessionsClosed(f);
  return { summary, pages, items };
}

it('observes pending intent holds and retains malformed, unknown, foreign and noncurrent reverse references', async () => {
  const f = await fixture();
  const current = await asset(f),
    missing = await asset(f),
    conflicting = await asset(f);
  await intent(f, current);
  await intent(f, missing);
  await intent(f, conflicting);
  const held = await reference(f, current);
  const conflict = await reference(f, current, { resource: conflicting.assetId });
  const bad = await reference(f, current, {
    resource: 'private-malformed-resource',
    position: 'private-position',
  });
  const unknown = await reference(f, await asset(f));
  const foreign = await reference(f, current, { owner: 'foreign-owner' });
  const stale = [];
  for (const state of ['linked', 'rejected'] as const) {
    const source = await asset(f);
    await intent(f, source, { state });
    stale.push(await reference(f, source));
  }
  await reference(f, current, { kind: 'unrelated-kind', resource: 'opaque', position: 'ignored' });
  const before = await persistedState(f);
  const { items, summary } = await observe(f);
  expect(summary.sourceCounts).toEqual({ intent: 3, job: 0, file: 0, reference: 7, dependency: 0 });
  expect(find(items, intentKey(current)).issues).toEqual([]);
  expect(find(items, intentKey(missing)).issues).toEqual(['REFERENCE_MISSING']);
  expect(find(items, intentKey(conflicting)).issues).toEqual(['REFERENCE_CONFLICT']);
  expect(find(items, hash(['reference', held])).issues).toEqual([]);
  for (const id of [conflict, bad])
    expect(find(items, hash(['reference', id])).issues).toEqual(['REFERENCE_IDENTITY_INVALID']);
  expect(find(items, hash(['reference', unknown])).issues).toEqual(['UNKNOWN_HOLD_RETAINED']);
  expect(find(items, hash(['reference', foreign])).issues).toEqual(['MISMATCHED_HOLD_RETAINED']);
  for (const id of stale)
    expect(find(items, hash(['reference', id])).issues).toEqual(['NONCURRENT_HOLD_RETAINED']);
  expect(await persistedState(f)).toEqual(before);
});

it('reports invalid intent video ownership, state and key independently of missing holds', async () => {
  const f = await fixture();
  const sources = [
    await asset(f, { owner: 'foreign-owner' }),
    await asset(f, { state: 'pending' }),
    await asset(f, { key: null }),
    await asset(f, { key: '' }),
    await asset(f, { type: 'image/png' }),
  ];
  for (const source of sources) await intent(f, source);
  const { items, summary } = await observe(f);
  expect(summary.sourceCounts.intent).toBe(5);
  for (const source of sources)
    expect(find(items, intentKey(source))).toMatchObject({
      sourceAssetId: source.assetId,
      assetId: source.assetId,
      issues: ['SOURCE_INVALID', 'REFERENCE_MISSING'],
    });
});

it('emits a job header and exact file tuples for both complete video profiles without granting byte integrity', async () => {
  const f = await fixture(),
    source = await asset(f);
  const ordinary = await job(f, source),
    canvas = await job(f, source, { profile: 'canvas', inventory: plans('canvas', 2, true) });
  for (const current of [ordinary, canvas])
    for (const file of current.files) await dependency(f, current, { file });
  const before = await persistedState(f);
  const { items, summary } = await observe(f);
  expect(summary.sourceCounts).toEqual({
    intent: 0,
    job: 2,
    file: 14,
    reference: 0,
    dependency: 14,
  });
  expect(summary.issues).toBe(0);
  for (const current of [ordinary, canvas]) {
    expect(find(items, hash(['media-job', current.id]))).toMatchObject({
      source: 'job',
      sourceAssetId: source.assetId,
      assetId: null,
      issues: [],
    });
    for (const file of current.files)
      expect(find(items, fileKey(current, file))).toMatchObject({
        source: 'file',
        sourceAssetId: source.assetId,
        assetId: file.assetId,
        issues: [],
      });
  }
  expect(JSON.stringify({ items, summary })).not.toContain(source.key);
  expect(JSON.stringify({ items, summary })).not.toContain('sub-ordinary0.ts');
  expect(await persistedState(f)).toEqual(before);
});

it.each([
  { name: 'empty inventory', profile: 'ordinary', inventory: [] },
  {
    name: 'missing poster',
    profile: 'ordinary',
    inventory: plans().filter(([name]) => name !== 'poster.jpg'),
  },
  {
    name: 'wrong preview role',
    profile: 'ordinary',
    inventory: plans().map(([name, role, type]) => [
      name,
      name === 'preview.mp4' ? 'primary' : role,
      type,
    ]),
  },
  {
    name: 'wrong poster type',
    profile: 'ordinary',
    inventory: plans().map(([name, role, type]) => [
      name,
      role,
      name === 'poster.jpg' ? 'image/png' : type,
    ]),
  },
  {
    name: 'ordinary segment gap',
    profile: 'ordinary',
    inventory: plans('ordinary', 2).filter(([name]) => name !== 'sub-ordinary0.ts'),
  },
  {
    name: 'canvas segment gap',
    profile: 'canvas',
    inventory: plans('canvas', 2).filter(([name]) => name !== 'seg-720-000.ts'),
  },
  { name: 'canvas 121 segments', profile: 'canvas', inventory: plans('canvas', 121) },
  {
    name: 'canvas four-digit gap',
    profile: 'canvas',
    inventory: [...plans('canvas'), ['seg-720-1001.ts', 'segment', 'video/mp2t']],
  },
  {
    name: 'optional480 missing sub',
    profile: 'canvas',
    inventory: plans('canvas', 1, true).filter(([name]) => name !== 'sub-480.m3u8'),
  },
  {
    name: 'optional480 missing segments',
    profile: 'canvas',
    inventory: plans('canvas', 1, true).filter(([name]) => !name.startsWith('seg-480-')),
  },
] as { name: string; profile: 'ordinary' | 'canvas'; inventory: Plan[] }[])(
  'reports an invalid job header with no file positions for $name',
  async ({ profile, inventory }) => {
    const f = await fixture(),
      source = await asset(f);
    const current = await job(f, source, { profile, inventory });
    const { items, summary } = await observe(f);
    expect(summary.sourceCounts).toEqual({
      intent: 0,
      job: 1,
      file: 0,
      reference: 0,
      dependency: 0,
    });
    expect(items).toHaveLength(1);
    expect(find(items, hash(['media-job', current.id]))).toMatchObject({
      source: 'job',
      sourceAssetId: source.assetId,
      assetId: null,
      issues: ['FILES_INVALID_OR_INCOMPLETE'],
    });
  },
);

it('accepts the 4096-file ordinary boundary and diagnoses a 4097-file overflow instead of truncating it', async () => {
  const f = await fixture(),
    source = await asset(f);
  const maximum = await job(f, source, { inventory: plans('ordinary', 4092) });
  const overflow = await job(f, source, { inventory: plans('ordinary', 4093) });
  expect(maximum.files).toHaveLength(4096);
  expect(overflow.files).toHaveLength(4097);
  const before = await persistedState(f);
  const { items, summary, pages } = await observe(f);
  expect(summary.sourceCounts).toEqual({
    intent: 0,
    job: 2,
    file: 4096,
    reference: 0,
    dependency: 0,
  });
  expect(find(items, hash(['media-job', maximum.id])).issues).toEqual([]);
  expect(find(items, hash(['media-job', overflow.id])).issues).toEqual([
    'FILES_INVALID_OR_INCOMPLETE',
  ]);
  expect(items.filter((item) => item.source === 'file').map((item) => item.sourceKey)).toEqual(
    maximum.files.map((file) => fileKey(maximum, file)),
  );
  expect(pages.some((page) => page.items.length === 100)).toBe(true);
  expect(summary.issues).toBe(4097);
  expect(await persistedState(f)).toEqual(before);
});

it('accepts a complete 120-segment canvas package and preserves the optional480 inventory rule', async () => {
  const f = await fixture(),
    source = await asset(f);
  const current = await job(f, source, {
    profile: 'canvas',
    inventory: plans('canvas', 120, true),
  });
  const { items, summary } = await observe(f);
  expect(summary.sourceCounts).toEqual({
    intent: 0,
    job: 1,
    file: 245,
    reference: 0,
    dependency: 0,
  });
  expect(find(items, hash(['media-job', current.id])).issues).toEqual([]);
  expect(items.filter((item) => item.source === 'file')).toHaveLength(245);
});

it.each([
  'extra input field',
  'multiple inputs',
  'malformed asset ID',
  'invalid parameters',
  'extra parameter',
  'empty etag',
])('rejects a frozen source command with %s', async (scenario) => {
  const f = await fixture(),
    source = await asset(f),
    other = await asset(f);
  const options: { inputs?: unknown; parameters?: unknown } = {};
  if (scenario === 'extra input field')
    options.inputs = [{ ...source, filename: 'private-source.mp4' }];
  if (scenario === 'multiple inputs') options.inputs = [source, other];
  if (scenario === 'malformed asset ID')
    options.inputs = [{ ...source, assetId: 'private-invalid-source-id' }];
  if (scenario === 'invalid parameters') options.parameters = { profile: 'not-a-profile' };
  if (scenario === 'extra parameter')
    options.parameters = { profile: 'ordinary', extra: 'private-value' };
  if (scenario === 'empty etag') options.inputs = [{ ...source, etag: '' }];
  const current = await job(f, source, options);
  const { items, summary } = await observe(f);
  expect(summary.sourceCounts).toEqual({ intent: 0, job: 1, file: 0, reference: 0, dependency: 0 });
  expect(find(items, hash(['media-job', current.id]))).toMatchObject({
    sourceAssetId: null,
    assetId: null,
    issues: ['SOURCE_INVALID'],
  });
  expect(JSON.stringify({ items, summary })).not.toContain('private-');
});

it.each([
  "owner_id='foreign-owner'",
  "state='pending'",
  'raw_key=NULL',
  'size_bytes=4',
  "content_type='image/png'",
])('rejects registered source metadata differing from its frozen command: %s', async (mutation) => {
  const f = await fixture(),
    source = await asset(f),
    current = await job(f, source);
  await f.pool.query(`UPDATE mio_assets SET ${mutation} WHERE id=$1`, [source.assetId]);
  const { items, summary } = await observe(f);
  expect(summary.sourceCounts).toEqual({ intent: 0, job: 1, file: 0, reference: 0, dependency: 0 });
  expect(find(items, hash(['media-job', current.id]))).toMatchObject({
    sourceAssetId: source.assetId,
    assetId: null,
    issues: ['SOURCE_INVALID'],
  });
});

it('preserves old raw-source ETag compatibility while checking nonraw source ETags', async () => {
  const f = await fixture();
  const raw = await asset(f),
    nonraw = await asset(f, { key: mediaObjectPrefix(randomUUID(), randomUUID()) + 'source.mp4' });
  const withoutTag = await asset(f, {
    key: mediaObjectPrefix(randomUUID(), randomUUID()) + 'source.mp4',
    etag: null,
  });
  const rawJob = await job(f, raw),
    nonrawJob = await job(f, nonraw),
    nullTagJob = await job(f, withoutTag);
  await f.pool.query(
    "UPDATE mio_assets SET source_etag='new-registered-etag' WHERE id=ANY($1::uuid[])",
    [[raw.assetId, nonraw.assetId]],
  );
  const { items } = await observe(f);
  for (const current of [rawJob, nullTagJob]) {
    expect(find(items, hash(['media-job', current.id])).issues).toEqual([]);
    for (const file of current.files)
      expect(find(items, fileKey(current, file)).issues).toEqual(['DEPENDENCY_MISSING']);
  }
  expect(find(items, hash(['media-job', nonrawJob.id])).issues).toEqual(['SOURCE_INVALID']);
});

it.each([
  "owner_id='foreign-owner'",
  "state='pending'",
  'raw_key=NULL',
  'size_bytes=4',
  "source_etag='changed'",
  "filename='private-wrong-name.mp4'",
  "content_type='video/MP4'",
  "asset_kind='original'",
])('reports file metadata and missing dependency independently for %s', async (mutation) => {
  const f = await fixture(),
    source = await asset(f),
    current = await job(f, source),
    file = current.files[0]!;
  await f.pool.query(`UPDATE mio_assets SET ${mutation} WHERE id=$1`, [file.assetId]);
  const { items } = await observe(f);
  expect(find(items, hash(['media-job', current.id])).issues).toEqual([]);
  expect(find(items, fileKey(current, file))).toMatchObject({
    assetId: file.assetId,
    issues: ['FILE_INVALID', 'DEPENDENCY_MISSING'],
  });
});

it('reports exact frozen manifest prefix and SHA metadata failures without claiming measured integrity', async () => {
  const f = await fixture(),
    source = await asset(f);
  const prefix = await job(f, source),
    sha = await job(f, source);
  await f.pool.query('UPDATE mio_media_files SET object_key=$2 WHERE asset_id=$1', [
    prefix.files[0]!.assetId,
    mediaObjectPrefix(prefix.id, randomUUID()) + 'preview.mp4',
  ]);
  await f.pool.query("UPDATE mio_media_files SET sha256='not-a-sha256' WHERE asset_id=$1", [
    sha.files[0]!.assetId,
  ]);
  const { items } = await observe(f);
  for (const current of [prefix, sha])
    expect(find(items, hash(['media-job', current.id])).issues).toEqual([
      'FILES_INVALID_OR_INCOMPLETE',
    ]);
  expect(items.filter((item) => item.source === 'file')).toEqual([]);
});

it('reports missing and conflicting dependency tuples while retaining reverse anomalies', async () => {
  const f = await fixture(),
    source = await asset(f),
    current = await job(f, source),
    other = await asset(f);
  const held = await dependency(f, current, { file: current.files[0]! });
  const conflict = await dependency(f, current, { file: current.files[1]!, asset: other.assetId });
  const wrongSource = await dependency(f, current, {
    file: current.files[2]!,
    source: other.assetId,
  });
  const { items } = await observe(f);
  expect(find(items, fileKey(current, current.files[0]!)).issues).toEqual([]);
  for (const file of [current.files[1]!, current.files[2]!])
    expect(find(items, fileKey(current, file)).issues).toEqual(['DEPENDENCY_CONFLICT']);
  for (const file of current.files.slice(3))
    expect(find(items, fileKey(current, file)).issues).toEqual(['DEPENDENCY_MISSING']);
  expect(find(items, hash(['dependency', held])).issues).toEqual([]);
  for (const id of [conflict, wrongSource])
    expect(find(items, hash(['dependency', id])).issues).toEqual([
      'MISMATCHED_DEPENDENCY_RETAINED',
    ]);
});

it('matches reverse positions independently of complete package availability', async () => {
  const f = await fixture(),
    source = await asset(f),
    current = await job(f, source);
  const held = await dependency(f, current);
  await f.pool.query("DELETE FROM mio_media_files WHERE job_id=$1 AND name='poster.jpg'", [
    current.id,
  ]);
  const before = await persistedState(f);
  const { items } = await observe(f);
  expect(find(items, hash(['media-job', current.id])).issues).toEqual([
    'FILES_INVALID_OR_INCOMPLETE',
  ]);
  expect(items.filter((item) => item.source === 'file')).toEqual([]);
  expect(find(items, hash(['dependency', held])).issues).toEqual([]);
  expect(await persistedState(f)).toEqual(before);
});

it('retains unknown, noncurrent, foreign and mismatched reverse dependency positions', async () => {
  const f = await fixture(),
    source = await asset(f),
    current = await job(f, source),
    other = await job(f, source);
  const held = await dependency(f, current);
  const unknown = await dependency(f, current, { jobId: randomUUID() });
  const queued = await job(f, source, { state: 'queued' });
  const noncurrent = [await dependency(f, queued)];
  const unrelated = await job(f, source, { operation: 'media.probe', parameters: {} });
  noncurrent.push(await dependency(f, unrelated));
  const mismatched = [
    await dependency(f, current, { owner: 'foreign-owner' }),
    await dependency(f, current, { position: 'private-unknown-file' }),
    await dependency(f, current, { jobId: other.id }),
  ];
  const corrupt = await job(f, source);
  await f.pool.query("UPDATE mio_assets SET owner_id='foreign-owner' WHERE id=$1", [
    corrupt.files[0]!.assetId,
  ]);
  mismatched.push(await dependency(f, corrupt));
  const removed = await job(f, source);
  await f.pool.query('DELETE FROM mio_media_files WHERE asset_id=$1', [removed.files[0]!.assetId]);
  mismatched.push(await dependency(f, removed));
  const malformed = await job(f, source, { inputs: [{ ...source, key: 'private-malformed-key' }] });
  mismatched.push(await dependency(f, malformed));
  const before = await persistedState(f);
  const { items } = await observe(f);
  expect(find(items, hash(['dependency', held])).issues).toEqual([]);
  expect(find(items, hash(['dependency', unknown])).issues).toEqual([
    'UNKNOWN_DEPENDENCY_RETAINED',
  ]);
  for (const id of noncurrent)
    expect(find(items, hash(['dependency', id])).issues).toEqual([
      'NONCURRENT_DEPENDENCY_RETAINED',
    ]);
  for (const id of mismatched)
    expect(find(items, hash(['dependency', id])).issues).toEqual([
      'MISMATCHED_DEPENDENCY_RETAINED',
    ]);
  expect(JSON.stringify(items)).not.toContain('private-');
  expect(await persistedState(f)).toEqual(before);
});

it('diagnoses a corrupt self edge even when the same asset matches source and file metadata', async () => {
  const f = await fixture(),
    source = await asset(f),
    current = await job(f, source),
    preview = current.files[0]!;
  const frozen = {
    assetId: preview.assetId,
    key: preview.key,
    sizeBytes: preview.sizeBytes,
    etag: preview.etag,
  };
  await f.pool.query('UPDATE mio_media_jobs SET inputs=$2 WHERE id=$1', [
    current.id,
    JSON.stringify([frozen]),
  ]);
  // Only this isolated fixture admits corrupt legacy data; the production CHECK normally prevents it.
  await f.pool.query(
    'ALTER TABLE mio_library_media_dependencies DROP CONSTRAINT mio_library_media_dependencies_check',
  );
  const self = await dependency(f, current, { source: preview.assetId, asset: preview.assetId });
  const { items } = await observe(f);
  expect(find(items, hash(['media-job', current.id]))).toMatchObject({
    sourceAssetId: preview.assetId,
    issues: [],
  });
  expect(find(items, fileKey(current, preview)).issues).toEqual(['FILE_INVALID']);
  expect(find(items, hash(['dependency', self])).issues).toEqual([
    'MISMATCHED_DEPENDENCY_RETAINED',
  ]);
});

it('preserves every ordered source phase and one snapshot despite committed observer changes', async () => {
  const f = await fixture();
  const ids = Array.from(
    { length: 101 },
    (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
  );
  const sources = await bulkSources(f, ids);
  await f.pool.query(
    "INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile) SELECT id,'owner','ordinary' FROM unnest($1::uuid[]) a(id)",
    [ids],
  );
  const refs = (
    await f.pool.query<{ id: string; asset_id: string }>(
      `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
     SELECT gen_random_uuid(),'owner',id,'asset-derivative-intent',id::text,'ordinary' FROM unnest($1::uuid[]) a(id) RETURNING id,asset_id`,
      [ids],
    )
  ).rows;
  const current = await job(f, sources[0]!);
  const deps: string[] = [];
  for (const file of current.files) deps.push(await dependency(f, current, { file }));
  let committed: Awaited<ReturnType<typeof persistedState>> | undefined;
  let added: Source | undefined;
  const { items, summary } = await observe(f, async () => {
    if (committed) return;
    expect(await sessions(f)).toEqual([expect.objectContaining({ state: 'idle in transaction' })]);
    await f.pool.query('UPDATE mio_asset_derivative_intents SET job_id=$2 WHERE asset_id=$1', [
      ids[100],
      randomUUID(),
    ]);
    await f.pool.query('DELETE FROM mio_library_references WHERE asset_id=$1', [ids[100]]);
    await f.pool.query('DELETE FROM mio_library_media_dependencies WHERE id=$1', [deps[0]]);
    await f.pool.query("UPDATE mio_media_jobs SET inputs='[]' WHERE id=$1", [current.id]);
    await f.pool.query("UPDATE mio_assets SET source_etag='changed-after-snapshot' WHERE id=$1", [
      current.files[0]!.assetId,
    ]);
    added = await asset(f);
    await intent(f, added);
    committed = await persistedState(f);
  });
  expect(summary.sourceCounts).toEqual({
    intent: 101,
    job: 1,
    file: 5,
    reference: 101,
    dependency: 5,
  });
  expect(summary.issues).toBe(0);
  expect(items.filter((item) => item.source === 'intent').map((item) => item.sourceKey)).toEqual(
    sources.map((source) => intentKey(source)),
  );
  expect(items.filter((item) => item.source === 'reference').map((item) => item.sourceKey)).toEqual(
    refs
      .map((ref) => ref.id)
      .sort()
      .map((id) => hash(['reference', id])),
  );
  expect(
    items.filter((item) => item.source === 'dependency').map((item) => item.sourceKey),
  ).toEqual(deps.sort().map((id) => hash(['dependency', id])));
  expect(committed).toBeDefined();
  expect(await persistedState(f)).toEqual(committed);
  const next = await observe(f);
  expect(next.items.some((item) => item.sourceKey === intentKey(sources[100]!))).toBe(false);
  expect(find(next.items, intentKey(added!)).issues).toEqual(['REFERENCE_MISSING']);
  expect(find(next.items, hash(['media-job', current.id]))).toMatchObject({
    sourceAssetId: null,
    issues: ['SOURCE_INVALID'],
  });
  expect(next.summary.sourceCounts.file).toBe(0);
  expect(next.summary.sourceCounts.dependency).toBe(4);
  expect(await persistedState(f)).toEqual(committed);
});

it('executes actual source queries in a repeatable-read read-only transaction', async () => {
  const f = await fixture(),
    source = await asset(f),
    current = await job(f, source);
  await intent(f, source);
  await reference(f, source);
  for (const file of current.files) await dependency(f, current, { file });
  await f.pool.query(`
    CREATE FUNCTION require_media_audit_snapshot() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
    BEGIN
      IF current_setting('transaction_isolation') <> 'repeatable read'
        OR current_setting('transaction_read_only') <> 'on'
        OR current_setting('default_transaction_read_only') <> 'on' THEN
        RAISE EXCEPTION 'media audit snapshot contract was not applied';
      END IF;
      RETURN true;
    END $$;
    ALTER TABLE mio_assets RENAME TO media_audit_snapshot_rows;
    CREATE VIEW mio_assets AS SELECT * FROM media_audit_snapshot_rows WHERE require_media_audit_snapshot();
  `);
  const before = await persistedState(f);
  const { summary } = await observe(f);
  expect(summary.sourceCounts).toEqual({ intent: 1, job: 1, file: 5, reference: 1, dependency: 5 });
  expect(summary.issues).toBe(0);
  expect(await persistedState(f)).toEqual(before);
});

it.each([
  'first-callback-failure',
  'second-callback-failure',
  'already-aborted',
  'abort-after-page',
] as const)(
  'counts only returned pages and closes the audit session after %s',
  async (scenario) => {
    const f = await fixture(),
      source = await asset(f);
    await job(f, source, { inventory: plans('ordinary', 120) });
    const controller = new AbortController();
    if (scenario === 'already-aborted') controller.abort();
    let calls = 0;
    const emitted: MediaDependencyAuditObservation[] = [];
    const before = await persistedState(f);
    const summary = await auditMediaDependencies(f.database.url, {
      signal: controller.signal,
      onPage: async (page) => {
        calls++;
        expect(page.items).toHaveLength(calls === 1 ? 100 : 25);
        if (
          scenario === 'first-callback-failure' ||
          (scenario === 'second-callback-failure' && calls === 2)
        )
          throw new Error('synthetic rejected media audit page');
        emitted.push(...page.items);
        if (scenario === 'abort-after-page') controller.abort();
      },
    });
    const failure = scenario.endsWith('callback-failure');
    expect(summary).toMatchObject({
      status: failure ? 'failed' : 'interrupted',
      poolClosed: true,
      errorCode: failure ? 'MEDIA_DEPENDENCY_AUDIT_FAILED' : 'MEDIA_DEPENDENCY_AUDIT_INTERRUPTED',
      positions: emitted.length,
      sourceCounts: sourceCounts(emitted),
      issues: emitted.reduce((count, item) => count + item.issues.length, 0),
      gcEnabled: false,
      deletionEligible: false,
      metadataOnly: true,
    });
    expect(calls).toBe(
      scenario === 'already-aborted' ? 0 : scenario === 'second-callback-failure' ? 2 : 1,
    );
    await sessionsClosed(f);
    expect(await persistedState(f)).toEqual(before);
  },
);

it.each([
  'mio_assets',
  'mio_library_references',
  'mio_library_media_dependencies',
  'mio_asset_derivative_intents',
  'mio_media_jobs',
  'mio_media_files',
])('requires schema %s before emitting any page and closes its pool', async (table) => {
  const f = await fixture();
  await intent(f, await asset(f));
  await f.pool.query(`ALTER TABLE "${table}" RENAME TO missing_media_audit_fixture`);
  const before = await persistedState(f);
  let calls = 0;
  const summary = await auditMediaDependencies(f.database.url, {
    onPage: async () => {
      calls++;
    },
  });
  expect(summary).toMatchObject({
    status: 'failed',
    phase: 'schema',
    errorCode: 'MEDIA_DEPENDENCY_AUDIT_SCHEMA_REQUIRED',
    poolClosed: true,
    positions: 0,
    sourceCounts: { intent: 0, job: 0, file: 0, reference: 0, dependency: 0 },
    gcEnabled: false,
    deletionEligible: false,
    metadataOnly: true,
  });
  expect(calls).toBe(0);
  await sessionsClosed(f);
  expect(await persistedState(f)).toEqual(before);
});

it('rejects non-PostgreSQL configuration before a callback is invoked', async () => {
  let calls = 0;
  await expect(
    auditMediaDependencies('file:///not-a-database', {
      onPage: async () => {
        calls++;
      },
    }),
  ).rejects.toThrow('REFERENCE_AUDIT_CONFIG_REQUIRED');
  expect(calls).toBe(0);
});

function startCLI(args: string[], url?: string, consume = true) {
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
  if (consume)
    child.stdout.on('data', (part: Buffer) => {
      stdout += part.toString();
    });
  child.stderr.on('data', (part: Buffer) => {
    stderr += part.toString();
  });
  type Exit = { code: number | null; signal: NodeJS.Signals | null };
  const exit = new Promise<Exit>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const closed = new Promise<Exit>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 8000);
  onTestFinished(async () => {
    clearTimeout(watchdog);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stdout.destroy();
    await closed;
  });
  return { child, exit, closed, stdout: () => stdout, stderr: () => stderr };
}

it('streams successful media CLI observations and a metadata-only summary without extra service configuration', async () => {
  const f = await fixture(),
    source = await asset(f),
    current = await job(f, source);
  await intent(f, source);
  await reference(f, source);
  for (const file of current.files) await dependency(f, current, { file });
  const before = await persistedState(f),
    run = startCLI(['--media-dependencies'], f.database.url);
  expect(await run.closed, run.stderr()).toEqual({ code: 0, signal: null });
  expect(run.stderr()).toBe('');
  const values = run
    .stdout()
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(values.at(-1)).toMatchObject({
    type: 'summary',
    mode: 'read-only',
    scope: 'media-dependencies',
    status: 'complete',
    phase: 'complete',
    positions: 13,
    sourceCounts: { intent: 1, job: 1, file: 5, reference: 1, dependency: 5 },
    issues: 0,
    poolClosed: true,
    gcEnabled: false,
    deletionEligible: false,
    metadataOnly: true,
    errorCode: null,
    unobservedSources: expect.arrayContaining(['cos-object-bytes', 'media-playlist-contents']),
  });
  const pages: MediaDependencyAuditPage[] = values.slice(0, -1);
  expect(pages.flatMap((page) => page.items)).toHaveLength(13);
  for (const page of pages) {
    expect(page).toMatchObject({
      type: 'media-dependency-positions',
      snapshotAt: values.at(-1).snapshotAt,
    });
    for (const item of page.items)
      expect(item).toMatchObject({ retained: true, deletionEligible: false, issues: [] });
  }
  expect(run.stdout()).not.toContain(source.key);
  expect(run.stdout()).not.toContain('preview.mp4');
  await sessionsClosed(f);
  expect(await persistedState(f)).toEqual(before);
});

it.each([
  ['--media-dependencies', '--external'],
  ['--media-dependencies', '--dependencies'],
  ['--dependencies', '--media-dependencies'],
  ['--media-dependencies', '--asset-id', randomUUID()],
  ['--asset-id', randomUUID(), '--media-dependencies'],
  ['--media-dependencies', '--apply'],
  ['--media-dependencies', '--media-dependencies'],
])('rejects mixed media CLI flags before database configuration: %j', async (...args) => {
  const run = startCLI(args);
  expect(await run.closed).toEqual({ code: 1, signal: null });
  expect(run.stderr()).toBe('');
  expect(JSON.parse(run.stdout())).toMatchObject({
    type: 'summary',
    status: 'failed',
    errorCode: 'REFERENCE_AUDIT_INPUT_INVALID',
    gcEnabled: false,
    deletionEligible: false,
  });
});

it('requires the explicit asset URL in media CLI mode', async () => {
  const run = startCLI(['--media-dependencies']);
  expect(await run.closed).toEqual({ code: 1, signal: null });
  expect(run.stderr()).toBe('');
  expect(JSON.parse(run.stdout())).toMatchObject({
    type: 'summary',
    status: 'failed',
    errorCode: 'REFERENCE_AUDIT_CONFIG_REQUIRED',
    gcEnabled: false,
    deletionEligible: false,
  });
});

it('closes the media CLI audit session when its stdout reader disappears', async () => {
  const f = await fixture();
  await intent(f, await asset(f));
  const before = await persistedState(f),
    run = startCLI(['--media-dependencies'], f.database.url, false);
  run.child.stdout.destroy();
  expect(
    await Promise.race([run.exit, delay(2500).then(() => 'exit-timeout')]),
    run.stderr(),
  ).toEqual({ code: 1, signal: null });
  expect(run.stderr()).not.toContain('Unhandled');
  await sessionsClosed(f);
  expect(await persistedState(f)).toEqual(before);
});

it('SIGTERM closes the exact media audit session while stdout is blocked by an unconsumed pipe', async () => {
  const f = await fixture(),
    ids = Array.from({ length: 4096 }, () => randomUUID());
  await bulkSources(f, ids);
  await f.pool.query(
    "INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile) SELECT id,'owner','ordinary' FROM unnest($1::uuid[]) a(id)",
    [ids],
  );
  const before = await persistedState(f),
    run = startCLI(['--media-dependencies'], f.database.url, false);
  run.child.stdout.on('readable', () => {});
  let previous = '',
    stableSince = 0,
    backend: number | undefined;
  await expect
    .poll(
      async () => {
        const rows = await sessions(f);
        expect(rows.length).toBeLessThanOrEqual(1);
        const row = rows[0];
        if (row?.state !== 'idle in transaction' || !run.child.stdout.readableLength) {
          previous = '';
          return false;
        }
        const identity = `${row.pid}:${row.started}`;
        if (identity !== previous) {
          previous = identity;
          stableSince = Date.now();
        }
        backend = row.pid;
        return Date.now() - stableSince >= 250;
      },
      { timeout: 5000, interval: 25 },
    )
    .toBe(true);
  expect(backend).toBeTypeOf('number');
  expect(run.child.exitCode).toBeNull();
  expect(run.child.stdout.readableFlowing).not.toBe(true);
  expect(run.child.kill('SIGTERM')).toBe(true);
  const outcome = await Promise.race([run.exit, delay(2500).then(() => 'exit-timeout')]);
  await sessionsClosed(f);
  expect(await persistedState(f)).toEqual(before);
  expect(outcome, run.stderr()).toEqual({ code: 1, signal: null });
  run.child.stdout.destroy();
  await run.closed;
});

it('CLI retains media interruption code', async () => {
  const f = await fixture();
  await intent(f, await asset(f));
  const before = await persistedState(f);
  const writer = await f.pool.connect();
  try {
    await writer.query('BEGIN');
    await writer.query('LOCK TABLE mio_media_jobs IN ACCESS EXCLUSIVE MODE');
    const blocker = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    const run = startCLI(['--media-dependencies'], f.database.url);
    await expect
      .poll(
        async () =>
          (
            await f.pool.query(
              `SELECT pid FROM pg_stat_activity WHERE application_name=$1
       AND $2=ANY(pg_blocking_pids(pid)) AND query LIKE 'SELECT % FROM mio_media_jobs LIMIT 0'`,
              [f.database.applicationName, blocker],
            )
          ).rows,
        { timeout: 4000, interval: 25 },
      )
      .toEqual([expect.objectContaining({ pid: expect.any(Number) })]);
    expect(run.child.kill('SIGTERM')).toBe(true);
    // Keep our lock until the running child can handle the delivered signal.
    await delay(50);
    await writer.query('COMMIT');
    expect(
      await Promise.race([run.closed, delay(2500).then(() => 'exit-timeout')]),
      run.stderr(),
    ).toEqual({ code: 1, signal: null });
    expect(run.stdout()).toBe('');
    const report = JSON.parse(run.stderr().trim());
    expect(report).toMatchObject({
      type: 'summary',
      scope: 'media-dependencies',
      status: 'interrupted',
      poolClosed: true,
      positions: 0,
      metadataOnly: true,
      gcEnabled: false,
      deletionEligible: false,
    });
    await sessionsClosed(f);
    expect(await persistedState(f)).toEqual(before);
    expect(report.errorCode).toBe('MEDIA_DEPENDENCY_AUDIT_INTERRUPTED');
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
});
