import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { auditExternalAssetReferences } from '../../src/asset-library/external-reference-audit.ts';
import type {
  ExternalReferenceAuditPage,
  ExternalReferenceObservation,
} from '../../src/asset-library/external-reference-audit.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

async function database(schema: string) {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.observerURL, statement_timeout: 5000 });
  onTestFinished(async () => {
    await pool.end();
    await db.close();
  });
  if (schema) await pool.query(schema);
  return { ...db, pool };
}

async function fixture(providers = false) {
  const assets = await database(assetSchemaSQL + assetLibrarySchemaSQL);
  const auth = await database(
    'CREATE TABLE "user" (id text PRIMARY KEY,"avatarAssetId" text,disabled boolean NOT NULL DEFAULT false)',
  );
  const audio = providers ? await database(providerSchemaSQL) : undefined;
  return { assets, auth, audio };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Database = Awaited<ReturnType<typeof database>>;

const hash = (identity: unknown[]) =>
  createHash('sha256').update(JSON.stringify(identity)).digest('hex');
const sourceKey = (kind: string, owner: string, resource: string, position: string) =>
  hash([kind, owner, resource, position]);

async function asset(
  f: Fixture,
  owner: string,
  options: { type?: string; etag?: string | null; filename?: string } = {},
) {
  const id = randomUUID();
  const sample = {
    key: `mio/raw/${id}/${id}`,
    etag: `frozen-${id}`,
    sizeBytes: 3,
    filename: options.filename ?? 'fixture.png',
    contentType: options.type ?? 'image/png',
  };
  await f.assets.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at)
     VALUES($1,$2,$3,$4,3,$5,$6,'ready',$7,now())`,
    [
      id,
      owner,
      sample.filename,
      sample.contentType,
      `staging/${id}`,
      sample.key,
      options.etag === undefined ? sample.etag : options.etag,
    ],
  );
  return { id, sample };
}

async function user(f: Fixture, id: string, avatar: string | null, disabled = false) {
  await f.auth.pool.query('INSERT INTO "user"(id,"avatarAssetId",disabled) VALUES($1,$2,$3)', [
    id,
    avatar,
    disabled,
  ]);
}

async function reference(
  f: Fixture,
  owner: string,
  assetId: string,
  kind: string,
  resource: string,
  position: string,
) {
  const id = randomUUID();
  await f.assets.pool.query(
    'INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,$2,$3,$4,$5,$6)',
    [id, owner, assetId, kind, resource, position],
  );
  return id;
}

type Asset = Awaited<ReturnType<typeof asset>>;

const cloneInput = (sample: Asset) => ({
  sampleAssetId: sample.id,
  sampleAuthorization: true,
  sample: sample.sample,
});

async function job(
  f: Fixture,
  owner: string,
  options: {
    kind?: 'tts' | 'clone';
    status?: string;
    input?: unknown;
    requestId?: string;
    digest?: string;
    output?: Asset;
    outputKey?: string;
    etag?: string | null;
  } = {},
) {
  const id = randomUUID(),
    requestId = options.requestId ?? randomUUID(),
    digest = options.digest ?? hash([id]),
    outputId = options.output?.id ?? randomUUID(),
    outputKey =
      options.outputKey ?? options.output?.sample.key ?? `mio/raw/${outputId}/${randomUUID()}`;
  await f.audio!.pool.query(
    `INSERT INTO mio_audio_jobs(id,owner_id,request_id,digest,kind,status,input,admission,output_asset_id,output_key,output_etag)
     VALUES($1,$2,$3,$4,$5,$6,$7,'{}',$8,$9,$10)`,
    [
      id,
      owner,
      requestId,
      digest,
      options.kind ?? 'tts',
      options.status ?? 'queued',
      JSON.stringify(options.input ?? {}),
      outputId,
      outputKey,
      options.etag === undefined ? (options.output?.sample.etag ?? null) : options.etag,
    ],
  );
  return { id, owner, requestId, digest, outputId, outputKey };
}
type Job = Awaited<ReturnType<typeof job>>;

async function record(f: Fixture, current: Job, owner = current.owner, assetId = current.outputId) {
  const id = randomUUID();
  await f.audio!.pool.query(
    `INSERT INTO mio_audio_records(id,job_id,owner_id,asset_id,kind,text,voice_snapshot,model_ref,duration_ms,format)
     VALUES($1,$2,$3,$4,'tts','synthetic','{}','synthetic',1000,'wav')`,
    [id, current.id, owner, assetId],
  );
  return id;
}

async function provider(f: Fixture, owner: string, enabled = true) {
  const id = randomUUID();
  await f.audio!.pool.query(
    `INSERT INTO mio_provider_configs(id,owner_id,enabled,revision,credential_version,cipher_format,master_key_id,nonce,ciphertext,auth_tag)
     VALUES($1,$2,$3,1,1,1,'synthetic',$4,$5,$6)`,
    [id, owner, enabled, Buffer.alloc(12), Buffer.from('synthetic'), Buffer.alloc(16)],
  );
  return id;
}

async function voice(f: Fixture, providerId: string, assetId: string | null, present = true) {
  const id = randomUUID();
  await f.audio!.pool.query(
    `INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,present,seen_seq,preview_asset_id)
     VALUES($1,$2,'system',$3,'synthetic','[]',$4,1,$5)`,
    [id, providerId, 'voice-' + id, present, assetId],
  );
  return id;
}

async function persistedState(...databases: (Database | undefined)[]) {
  const snapshot = [];
  for (const db of databases) {
    if (!db) continue;
    const tables = (
      await db.pool.query<{ name: string }>(
        'SELECT tablename AS name FROM pg_tables WHERE schemaname=current_schema() ORDER BY tablename',
      )
    ).rows;
    for (const { name } of tables) {
      const rows = await db.pool.query(
        `SELECT count(*)::text AS count,md5(string_agg(row_to_json(t)::text,E'\\n' ORDER BY row_to_json(t)::text)) AS digest FROM "${name.replaceAll('"', '""')}" t`,
      );
      snapshot.push({ database: db.applicationName, table: name, ...rows.rows[0] });
    }
  }
  return snapshot;
}

async function sessionsClosed(...databases: (Database | undefined)[]) {
  for (const db of databases) {
    if (!db) continue;
    await expect
      .poll(
        async () =>
          (
            await db.pool.query(
              'SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1',
              [db.applicationName],
            )
          ).rows,
        { timeout: 1000 },
      )
      .toEqual([]);
  }
}

async function observe(
  f: Fixture,
  options: {
    auth?: boolean;
    onPage?: (page: ExternalReferenceAuditPage) => Promise<void>;
  } = {},
) {
  const pages: ExternalReferenceAuditPage[] = [];
  const summary = await auditExternalAssetReferences(f.assets.url, {
    ...(options.auth === false ? {} : { authDatabaseURL: f.auth.url }),
    ...(f.audio ? { providerDatabaseURL: f.audio.url } : {}),
    onPage: async (page) => {
      pages.push(page);
      await options.onPage?.(page);
    },
  });
  const items = pages.flatMap((page) => page.items);
  expect(summary).toMatchObject({
    type: 'summary',
    mode: 'read-only',
    scope: 'external',
    status: 'complete',
    poolsClosed: true,
    gcEnabled: false,
    deletionEligible: false,
    crossDatabaseAtomic: false,
    errorCode: null,
    positions: items.filter((item) => item.source !== 'reverse').length,
    references: items.filter((item) => item.source === 'reverse').length,
    issues: items.reduce((count, item) => count + item.issues.length, 0),
    reservedOutputs: items.filter((item) => item.reserved).length,
  });
  expect(summary.unobservedSources).toEqual([
    'native-conversation-logs',
    'drama-domain',
    'personal-folder-recycle',
    ...(options.auth === false ? ['external-auth'] : []),
    ...(f.audio ? [] : ['external-provider-audio']),
  ]);
  expect(Object.keys(summary.snapshots).sort()).toEqual(
    [
      'assets',
      ...(options.auth === false ? [] : ['auth']),
      ...(f.audio ? ['providers'] : []),
    ].sort(),
  );
  for (const page of pages) {
    expect(page.type).toBe('external-positions');
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.length).toBeLessThanOrEqual(100);
    expect(page.snapshots).toEqual(summary.snapshots);
    for (const value of Object.values(page.snapshots))
      expect(new Date(value).toISOString()).toBe(value);
    for (const item of page.items) {
      expect(item.sourceKey).toMatch(/^[0-9a-f]{64}$/);
      expect(item).toMatchObject({ retained: true, deletionEligible: false });
    }
  }
  await sessionsClosed(f.assets, f.auth, f.audio);
  return { items, summary, pages };
}

function find(items: ExternalReferenceObservation[], key: string) {
  const matches = items.filter((item) => item.sourceKey === key);
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

it('covers disabled avatars and empty/text user IDs while retaining replaced, cleared and absent-source holds', async () => {
  const f = await fixture();
  for (const owner of ['', '!before-zero', 'text/owner']) {
    const current = await asset(f, owner);
    await user(f, owner, current.id, true);
    await reference(f, owner, current.id, 'profile-avatar', owner, current.id);
  }
  const previous = await asset(f, 'text/owner');
  const old = await reference(
    f,
    'text/owner',
    previous.id,
    'profile-avatar',
    'text/owner',
    previous.id,
  );
  const cleared = await asset(f, 'cleared');
  await user(f, 'cleared', null);
  const clearedRef = await reference(
    f,
    'cleared',
    cleared.id,
    'profile-avatar',
    'cleared',
    cleared.id,
  );
  const absent = await asset(f, 'absent');
  const absentRef = await reference(f, 'absent', absent.id, 'profile-avatar', 'absent', absent.id);
  const before = (await f.assets.pool.query('SELECT * FROM mio_library_references ORDER BY id'))
    .rows;
  const { summary, items } = await observe(f);
  expect(summary).toMatchObject({ positions: 3, references: 6, issues: 3, reservedOutputs: 0 });
  expect(summary.unobservedSources).toContain('external-provider-audio');
  expect(
    items.filter((item) => item.source === 'avatar').every((item) => !item.issues.length),
  ).toBe(true);
  for (const id of [old, clearedRef, absentRef])
    expect(find(items, hash(['reference', id])).issues).toEqual(['NONCURRENT_REFERENCE']);
  expect(
    (await f.assets.pool.query('SELECT * FROM mio_library_references ORDER BY id')).rows,
  ).toEqual(before);
});

it('reports missing/conflicting holds, foreign assets and malformed current avatar IDs independently', async () => {
  const f = await fixture();
  const missing = await asset(f, 'missing');
  await user(f, 'missing', missing.id);
  const current = await asset(f, 'conflict');
  const other = await asset(f, 'conflict');
  await user(f, 'conflict', current.id);
  await reference(f, 'conflict', other.id, 'profile-avatar', 'conflict', current.id);
  const foreign = await asset(f, 'foreign-owner');
  await user(f, 'foreign-selection', foreign.id);
  await user(f, 'invalid', 'invalid-asset-id');
  await user(f, 'empty', '');
  const absentId = randomUUID();
  await user(f, 'missing-asset', absentId);
  const { items, summary } = await observe(f);
  expect(summary).toMatchObject({ positions: 6, references: 1, issues: 9 });
  expect(find(items, sourceKey('profile-avatar', 'missing', 'missing', missing.id)).issues).toEqual(
    ['REFERENCE_MISSING'],
  );
  expect(
    find(items, sourceKey('profile-avatar', 'conflict', 'conflict', current.id)).issues,
  ).toEqual(['REFERENCE_CONFLICT']);
  expect(
    find(items, sourceKey('profile-avatar', 'foreign-selection', 'foreign-selection', foreign.id))
      .issues,
  ).toEqual(['ASSET_NOT_CONFIRMED', 'REFERENCE_MISSING']);
  for (const id of ['invalid', 'empty'])
    expect(find(items, hash(['avatar', id]))).toMatchObject({
      source: 'avatar',
      assetId: null,
      issues: ['SOURCE_IDENTITY_INVALID'],
      reserved: false,
    });
  expect(
    find(items, sourceKey('profile-avatar', 'missing-asset', 'missing-asset', absentId)).issues,
  ).toEqual(['ASSET_NOT_CONFIRMED', 'REFERENCE_MISSING']);
  expect(items.find((item) => item.source === 'reverse')?.issues).toEqual([
    'REFERENCE_IDENTITY_INVALID',
  ]);
});

it('fails a missing external schema and closes every opened audit session', async () => {
  const f = await fixture();
  await f.auth.pool.query('ALTER TABLE "user" DROP COLUMN "avatarAssetId"');
  const pages: ExternalReferenceAuditPage[] = [];
  const report = await auditExternalAssetReferences(f.assets.url, {
    authDatabaseURL: f.auth.url,
    onPage: async (page) => {
      pages.push(page);
    },
  });
  expect(report).toMatchObject({
    status: 'failed',
    errorCode: 'REFERENCE_AUDIT_FAILED',
    poolsClosed: true,
    gcEnabled: false,
    deletionEligible: false,
    crossDatabaseAtomic: false,
  });
  expect(pages).toEqual([]);
  await sessionsClosed(f.assets, f.auth);
});

it('matches canonical clone request tuples and frozen metadata, including a null asset ETag', async () => {
  const f = await fixture(true),
    owner = 'clone-owner';
  const sample = await asset(f, owner, { type: 'audio/wav', filename: 'sample.WAV', etag: null });
  const input = cloneInput(sample);
  const current = await job(f, owner, {
    kind: 'clone',
    status: 'cancelled',
    digest: 'a'.repeat(64),
    input: {
      ...input,
      sample: { ...input.sample, contentType: 'AuDiO/WaV', ignored: 'extra metadata' },
    },
  });
  const tuple = JSON.stringify([current.requestId, current.digest]);
  const held = await reference(f, owner, sample.id, 'audio-clone-input', tuple, 'sample');
  // The parser accepts a nonempty whitespace ETag; it must not acquire trimming semantics.
  const spaced = await asset(f, owner, { type: 'audio/x-wav', filename: 'space.wav', etag: ' ' });
  const second = await job(f, owner, {
    kind: 'clone',
    input: { ...cloneInput(spaced), sample: { ...spaced.sample, etag: ' ' } },
  });
  await reference(
    f,
    owner,
    spaced.id,
    'audio-clone-input',
    JSON.stringify([second.requestId, second.digest]),
    'sample',
  );
  const malformed = [
    JSON.stringify([current.requestId, current.digest], null, 2),
    JSON.stringify([current.requestId, current.digest, 'extra']),
    JSON.stringify([current.requestId, current.digest.toUpperCase()]),
    JSON.stringify([current.requestId, 'a'.repeat(63)]),
    JSON.stringify(['00000000-0000-1000-8000-000000000001', current.digest]),
    JSON.stringify({ request: current.requestId, digest: current.digest }),
    'not-json',
  ];
  const invalid = [];
  for (const resource of malformed)
    invalid.push(await reference(f, owner, sample.id, 'audio-clone-input', resource, 'sample'));
  invalid.push(await reference(f, owner, sample.id, 'audio-clone-input', tuple, 'input'));
  const unmatched = [
    await reference(
      f,
      owner,
      sample.id,
      'audio-clone-input',
      JSON.stringify([current.requestId, 'b'.repeat(64)]),
      'sample',
    ),
    await reference(
      f,
      owner,
      sample.id,
      'audio-clone-input',
      JSON.stringify([randomUUID(), current.digest]),
      'sample',
    ),
    await reference(f, 'different-owner', sample.id, 'audio-clone-input', tuple, 'sample'),
  ];
  const before = await persistedState(f.assets, f.auth, f.audio);
  const { items, summary } = await observe(f);
  expect(summary).toMatchObject({ positions: 4, references: 13, issues: 11, reservedOutputs: 2 });
  expect(find(items, sourceKey('audio-clone-input', owner, tuple, 'sample'))).toMatchObject({
    assetId: sample.id,
    issues: [],
    reserved: false,
  });
  expect(find(items, hash(['reference', held])).issues).toEqual([]);
  for (const id of invalid)
    expect(find(items, hash(['reference', id])).issues).toEqual(['REFERENCE_IDENTITY_INVALID']);
  for (const id of unmatched)
    expect(find(items, hash(['reference', id])).issues).toEqual(['SOURCE_NOT_CONFIRMED']);
  expect(await persistedState(f.assets, f.auth, f.audio)).toEqual(before);
});

it('compares every frozen clone metadata field even when its exact reverse hold exists', async () => {
  const f = await fixture(true),
    owner = 'clone-owner';
  const sample = await asset(f, owner, { type: 'audio/wav', filename: 'sample.wav' });
  const mutations = [
    { key: `mio/raw/${sample.id}/${randomUUID()}` },
    { etag: 'different-etag' },
    { sizeBytes: 4 },
    { filename: 'renamed.wav' },
    { contentType: 'audio/x-wav' },
  ];
  const jobs = [];
  for (const mutation of mutations) {
    const current = await job(f, owner, {
      kind: 'clone',
      input: { ...cloneInput(sample), sample: { ...sample.sample, ...mutation } },
    });
    const tuple = JSON.stringify([current.requestId, current.digest]);
    const held = await reference(f, owner, sample.id, 'audio-clone-input', tuple, 'sample');
    jobs.push({ tuple, held });
  }
  const { items, summary } = await observe(f);
  expect(summary).toMatchObject({ positions: 10, references: 5, issues: 5, reservedOutputs: 5 });
  for (const { tuple, held } of jobs) {
    expect(find(items, sourceKey('audio-clone-input', owner, tuple, 'sample')).issues).toEqual([
      'ASSET_NOT_CONFIRMED',
    ]);
    expect(find(items, hash(['reference', held])).issues).toEqual([]);
  }
});

it('rejects malformed clone snapshots without relaxing the shared source parser', async () => {
  const f = await fixture(true),
    owner = 'clone-owner';
  const sample = await asset(f, owner, { type: 'audio/wav', filename: 'sample.wav' });
  const input = cloneInput(sample);
  const change = (values: object) => ({ ...input, sample: { ...input.sample, ...values } });
  const cases: { input: unknown; requestId?: string; digest?: string }[] = [
    { input: { ...input, sampleAuthorization: false } },
    { input: { ...input, sampleAuthorization: 'true' } },
    { input: { ...input, sampleAssetId: '' } },
    { input: { ...input, sampleAssetId: 'not-a-uuid' } },
    { input: { ...input, sample: null } },
    { input: { ...input, sample: [] } },
    { input: change({ key: `mio/raw/${randomUUID()}/${randomUUID()}` }) },
    { input: change({ key: `mio/raw/${sample.id}/not-a-uuid` }) },
    { input: change({ key: `mio/raw/${sample.id}/00000000-0000-1000-8000-000000000001` }) },
    { input: change({ etag: '' }) },
    { input: change({ etag: null }) },
    { input: change({ etag: 'x'.repeat(257) }) },
    { input: change({ etag: 'control\ncharacter' }) },
    { input: change({ etag: 'control\u007fcharacter' }) },
    { input: change({ sizeBytes: 0 }) },
    { input: change({ sizeBytes: 1.5 }) },
    { input: change({ sizeBytes: '3' }) },
    { input: change({ sizeBytes: 20 * 1024 * 1024 + 1 }) },
    { input: change({ filename: 'sample.mp3' }) },
    { input: change({ contentType: 'application/octet-stream' }) },
    { input: change({ filename: null }) },
    { input, requestId: '00000000-0000-1000-8000-000000000001' },
    { input, digest: 'A'.repeat(64) },
    { input, digest: 'a'.repeat(63) },
  ];
  const jobs = [];
  for (const options of cases) jobs.push(await job(f, owner, { kind: 'clone', ...options }));
  const { items, summary } = await observe(f);
  expect(summary).toMatchObject({
    positions: cases.length * 2,
    references: 0,
    issues: cases.length,
    reservedOutputs: cases.length,
  });
  for (const current of jobs)
    expect(find(items, hash(['audio-clone-input', current.id]))).toMatchObject({
      assetId: null,
      issues: ['SOURCE_IDENTITY_INVALID'],
      reserved: false,
    });
});

it('distinguishes reserved outputs from ready, materialized and record-published positions', async () => {
  const f = await fixture(true),
    owner = 'output-owner';
  const reserved = [];
  for (const status of ['queued', 'submitted', 'unknown', 'materializing', 'failed', 'cancelled'])
    reserved.push(await job(f, owner, { status }));
  const cases: { current: Job; issues: string[] }[] = [];
  const readyMissing = await job(f, owner, { status: 'ready', etag: 'etag' });
  cases.push({ current: readyMissing, issues: ['ASSET_NOT_CONFIRMED', 'REFERENCE_MISSING'] });
  const publishedMissing = await job(f, owner, { status: 'unknown', etag: 'etag' });
  // The record's job_id is authoritative even while the job's record_id is still null.
  await record(f, publishedMissing);
  cases.push({ current: publishedMissing, issues: ['ASSET_NOT_CONFIRMED', 'REFERENCE_MISSING'] });
  for (const status of ['ready', 'materializing']) {
    const output = await asset(f, owner, { type: 'audio/wav', filename: 'output.wav' });
    const current = await job(f, owner, { status, output });
    if (status === 'ready') {
      const id = await record(f, current);
      await f.audio!.pool.query('UPDATE mio_audio_jobs SET record_id=$2 WHERE id=$1', [
        current.id,
        id,
      ]);
    }
    await reference(f, owner, output.id, 'audio-output', current.id, 'output');
    cases.push({ current, issues: [] });
  }
  for (const conflict of ['owner', 'asset'] as const) {
    const output = await asset(f, owner, { type: 'audio/wav', filename: 'output.wav' });
    const current = await job(f, owner, { status: 'unknown', output });
    await record(
      f,
      current,
      conflict === 'owner' ? 'foreign-owner' : owner,
      conflict === 'asset' ? randomUUID() : output.id,
    );
    await reference(f, owner, output.id, 'audio-output', current.id, 'output');
    cases.push({ current, issues: ['RECORD_IDENTITY_CONFLICT'] });
  }
  const before = await persistedState(f.assets, f.audio);
  const { items, summary } = await observe(f);
  expect(summary).toMatchObject({ positions: 12, references: 4, issues: 6, reservedOutputs: 6 });
  for (const current of reserved)
    expect(find(items, sourceKey('audio-output', owner, current.id, 'output'))).toMatchObject({
      assetId: current.outputId,
      reserved: true,
      issues: [],
    });
  for (const { current, issues } of cases)
    expect(find(items, sourceKey('audio-output', owner, current.id, 'output'))).toMatchObject({
      assetId: current.outputId,
      reserved: false,
      issues,
    });
  expect(await persistedState(f.assets, f.audio)).toEqual(before);
});

it('rejects empty or unconfirmed published ETags and reports missing, conflicting and foreign audio holds', async () => {
  const f = await fixture(true),
    owner = 'output-owner';
  const cases: { current: Job; issues: string[] }[] = [];
  for (const etag of ['', null, 'different-etag']) {
    const output = await asset(f, owner, { type: 'audio/wav', filename: 'output.wav' });
    const current = await job(f, owner, { status: 'ready', output, etag });
    await reference(f, owner, output.id, 'audio-output', current.id, 'output');
    cases.push({ current, issues: ['ASSET_NOT_CONFIRMED'] });
  }
  const noStoredETag = await asset(f, owner, {
    type: 'audio/wav',
    filename: 'output.wav',
    etag: null,
  });
  const noETag = await job(f, owner, { status: 'ready', output: noStoredETag });
  await reference(f, owner, noStoredETag.id, 'audio-output', noETag.id, 'output');
  cases.push({ current: noETag, issues: ['ASSET_NOT_CONFIRMED'] });
  const missing = await job(f, owner, { status: 'ready', output: await asset(f, owner) });
  cases.push({ current: missing, issues: ['REFERENCE_MISSING'] });
  const conflict = await job(f, owner, { status: 'ready', output: await asset(f, owner) });
  const wrongAsset = await asset(f, owner);
  const conflictRef = await reference(
    f,
    owner,
    wrongAsset.id,
    'audio-output',
    conflict.id,
    'output',
  );
  cases.push({ current: conflict, issues: ['REFERENCE_CONFLICT'] });
  const foreign = await job(f, owner, { status: 'ready', output: await asset(f, 'foreign-owner') });
  await reference(f, owner, foreign.outputId, 'audio-output', foreign.id, 'output');
  cases.push({ current: foreign, issues: ['ASSET_NOT_CONFIRMED'] });
  const invalid = await job(f, owner, {
    status: 'ready',
    outputKey: 'mio/raw/not-an-exact-output-key',
  });
  const absentRef = await reference(
    f,
    owner,
    wrongAsset.id,
    'audio-output',
    randomUUID(),
    'output',
  );
  const { items, summary } = await observe(f);
  expect(summary).toMatchObject({ positions: 8, references: 7, issues: 10, reservedOutputs: 0 });
  for (const { current, issues } of cases)
    expect(find(items, sourceKey('audio-output', owner, current.id, 'output')).issues).toEqual(
      issues,
    );
  expect(find(items, hash(['audio-output', invalid.id]))).toMatchObject({
    assetId: null,
    issues: ['SOURCE_IDENTITY_INVALID'],
  });
  for (const id of [conflictRef, absentRef])
    expect(find(items, hash(['reference', id])).issues).toEqual(['SOURCE_NOT_CONFIRMED']);
});

it('retains hidden previews from disabled providers and diagnoses exact voice identities', async () => {
  const f = await fixture(true),
    owner = 'voice-owner';
  const config = await provider(f, owner, false);
  const sample = await asset(f, owner, { type: 'audio/wav', filename: 'preview.wav' });
  const hidden = await voice(f, config, sample.id, false);
  const held = await reference(f, owner, sample.id, 'voice-preview', hidden, 'preview');
  const missing = await voice(f, config, sample.id, false);
  const conflicting = await voice(f, config, sample.id);
  const other = await asset(f, owner);
  const conflictRef = await reference(f, owner, other.id, 'voice-preview', conflicting, 'preview');
  const foreignAsset = await asset(f, 'foreign-owner');
  const foreign = await voice(f, config, foreignAsset.id);
  const absentAsset = await voice(f, config, randomUUID());
  const cleared = await voice(f, config, null, false);
  const stale = [
    await reference(f, owner, sample.id, 'voice-preview', cleared, 'preview'),
    await reference(f, owner, sample.id, 'voice-preview', randomUUID(), 'preview'),
    await reference(f, 'different-owner', sample.id, 'voice-preview', hidden, 'preview'),
  ];
  const malformed = await reference(f, owner, sample.id, 'voice-preview', hidden, 'wrong-position');
  const before = await persistedState(f.assets, f.audio);
  const { items, summary } = await observe(f, { auth: false });
  expect(summary).toMatchObject({ positions: 5, references: 6, issues: 11, reservedOutputs: 0 });
  expect(find(items, sourceKey('voice-preview', owner, hidden, 'preview')).issues).toEqual([]);
  expect(find(items, hash(['reference', held])).issues).toEqual([]);
  expect(find(items, sourceKey('voice-preview', owner, missing, 'preview')).issues).toEqual([
    'REFERENCE_MISSING',
  ]);
  expect(find(items, sourceKey('voice-preview', owner, conflicting, 'preview')).issues).toEqual([
    'REFERENCE_CONFLICT',
  ]);
  for (const id of [foreign, absentAsset])
    expect(find(items, sourceKey('voice-preview', owner, id, 'preview')).issues).toEqual([
      'ASSET_NOT_CONFIRMED',
      'REFERENCE_MISSING',
    ]);
  for (const id of [conflictRef, ...stale])
    expect(find(items, hash(['reference', id])).issues).toEqual(['SOURCE_NOT_CONFIRMED']);
  expect(find(items, hash(['reference', malformed])).issues).toEqual([
    'REFERENCE_IDENTITY_INVALID',
  ]);
  expect(await persistedState(f.assets, f.audio)).toEqual(before);
});

it('overrides inherited idle transaction timeouts while waiting for an external page consumer', async () => {
  const f = await fixture(true),
    owner = 'idle-timeout-owner';
  const config = await provider(f, owner);
  const sample = await asset(f, owner, { type: 'audio/wav', filename: 'preview.wav' });
  await f.audio!.pool.query(
    `INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,present,seen_seq,preview_asset_id)
     SELECT gen_random_uuid(),$1,'system','voice-'||n,'synthetic','[]',false,1,$2 FROM generate_series(1,101) n`,
    [config, sample.id],
  );
  const inherited = (value: string) => {
    const url = new URL(value);
    url.searchParams.set('idle_in_transaction_session_timeout', '100');
    url.searchParams.set(
      'options',
      (url.searchParams.get('options') ?? '') + ' -c idle_in_transaction_session_timeout=100',
    );
    return url.href;
  };
  const pages: ExternalReferenceAuditPage[] = [];
  const summary = await auditExternalAssetReferences(inherited(f.assets.url), {
    authDatabaseURL: inherited(f.auth.url),
    providerDatabaseURL: inherited(f.audio!.url),
    onPage: async (page) => {
      pages.push(page);
      await new Promise((resolve) => setTimeout(resolve, 250));
    },
  });
  expect(summary).toMatchObject({
    status: 'complete',
    poolsClosed: true,
    positions: 101,
    references: 0,
    issues: 101,
    gcEnabled: false,
    deletionEligible: false,
    crossDatabaseAtomic: false,
    errorCode: null,
  });
  expect(pages.map((page) => page.items.length)).toEqual([100, 1]);
  await sessionsClosed(f.assets, f.auth, f.audio);
});

it('counts only successfully emitted positions when the second clone page callback rejects', async () => {
  const f = await fixture(true),
    owner = 'emitted-page-owner';
  const sample = await asset(f, owner, { type: 'audio/wav', filename: 'sample.wav' });
  for (let index = 0; index < 51; index++)
    await job(f, owner, { kind: 'clone', input: cloneInput(sample) });
  const emitted: ExternalReferenceObservation[] = [];
  let calls = 0;
  const summary = await auditExternalAssetReferences(f.assets.url, {
    authDatabaseURL: f.auth.url,
    providerDatabaseURL: f.audio!.url,
    onPage: async (page) => {
      calls++;
      if (calls === 2) throw new Error('second page was not successfully emitted');
      expect(page.items).toHaveLength(100);
      emitted.push(...page.items);
    },
  });
  expect(calls).toBe(2);
  expect(summary).toMatchObject({
    status: 'failed',
    errorCode: 'REFERENCE_AUDIT_FAILED',
    poolsClosed: true,
  });
  expect(summary).toMatchObject({
    positions: emitted.filter((item) => item.source !== 'reverse').length,
    references: emitted.filter((item) => item.source === 'reverse').length,
    issues: emitted.reduce((count, item) => count + item.issues.length, 0),
    reservedOutputs: emitted.filter((item) => item.reserved).length,
    gcEnabled: false,
    deletionEligible: false,
    crossDatabaseAtomic: false,
  });
  await sessionsClosed(f.assets, f.auth, f.audio);
});

it('streams every source and reverse page from independent snapshots despite committed changes', async () => {
  const f = await fixture(true),
    owner = 'snapshot-audio-owner';
  const sample = await asset(f, owner, { type: 'audio/wav', filename: 'sample.wav' });
  const config = await provider(f, owner, false);
  const expectedKeys: string[] = [],
    heldIds: string[] = [];
  const avatars: { owner: string; id: string }[] = [],
    jobs: Job[] = [],
    voices: string[] = [];
  for (let index = 0; index < 101; index++) {
    const avatarOwner = `page-${String(index).padStart(3, '0')}`;
    const current = await asset(f, avatarOwner);
    await user(f, avatarOwner, current.id, true);
    heldIds.push(
      await reference(f, avatarOwner, current.id, 'profile-avatar', avatarOwner, current.id),
    );
    avatars.push({ owner: avatarOwner, id: current.id });
    expectedKeys.push(sourceKey('profile-avatar', avatarOwner, avatarOwner, current.id));
    const clone = await job(f, owner, { kind: 'clone', input: cloneInput(sample) });
    jobs.push(clone);
    const tuple = JSON.stringify([clone.requestId, clone.digest]);
    heldIds.push(await reference(f, owner, sample.id, 'audio-clone-input', tuple, 'sample'));
    expectedKeys.push(
      sourceKey('audio-clone-input', owner, tuple, 'sample'),
      sourceKey('audio-output', owner, clone.id, 'output'),
    );
    const preview = await voice(f, config, sample.id, false);
    voices.push(preview);
    heldIds.push(await reference(f, owner, sample.id, 'voice-preview', preview, 'preview'));
    expectedKeys.push(sourceKey('voice-preview', owner, preview, 'preview'));
  }
  expectedKeys.push(...heldIds.map((id) => hash(['reference', id])));
  const lastAvatar = avatars.at(-1)!,
    lastJob = jobs.at(-1)!,
    lastVoice = voices.at(-1)!;
  let committed: Awaited<ReturnType<typeof persistedState>> | undefined;
  let newAvatar: Asset | undefined, newVoice: string | undefined;
  const { items, pages, summary } = await observe(f, {
    onPage: async () => {
      if (committed) return;
      for (const db of [f.assets, f.auth, f.audio!]) {
        const transactions = await db.pool.query(
          "SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND state='idle in transaction' AND xact_start IS NOT NULL",
          [db.applicationName],
        );
        expect(transactions.rows).toHaveLength(1);
      }
      await f.auth.pool.query('UPDATE "user" SET "avatarAssetId"=NULL WHERE id=$1', [
        lastAvatar.owner,
      ]);
      await f.assets.pool.query('DELETE FROM mio_library_references WHERE id=$1', [heldIds[300]]);
      await f.assets.pool.query(
        "UPDATE mio_assets SET state='pending',source_etag='changed-after-snapshot' WHERE id=$1",
        [sample.id],
      );
      await f.audio!.pool.query("UPDATE mio_audio_jobs SET input='{}' WHERE id=$1", [lastJob.id]);
      await f.audio!.pool.query(
        'UPDATE mio_provider_voices SET preview_asset_id=NULL WHERE id=$1',
        [lastVoice],
      );
      newAvatar = await asset(f, 'zz-after-snapshot');
      await user(f, 'zz-after-snapshot', newAvatar.id);
      newVoice = await voice(f, config, sample.id);
      committed = await persistedState(f.assets, f.auth, f.audio);
    },
  });
  expect(summary).toMatchObject({
    positions: 404,
    references: 303,
    issues: 0,
    reservedOutputs: 101,
  });
  expect(pages.map((page) => page.items.length)).toEqual([
    100, 1, 100, 100, 2, 100, 1, 100, 100, 100, 3,
  ]);
  expect(items.map((item) => item.sourceKey).sort()).toEqual(expectedKeys.sort());
  expect(new Set(items.map((item) => item.sourceKey)).size).toBe(707);
  expect(committed).toBeDefined();
  expect(await persistedState(f.assets, f.auth, f.audio)).toEqual(committed);
  const next = await observe(f);
  expect(
    next.items.some(
      (item) =>
        item.sourceKey ===
        sourceKey('profile-avatar', lastAvatar.owner, lastAvatar.owner, lastAvatar.id),
    ),
  ).toBe(false);
  expect(next.items.some((item) => item.sourceKey === hash(['reference', heldIds[300]]))).toBe(
    false,
  );
  expect(
    next.items.some(
      (item) => item.sourceKey === sourceKey('voice-preview', owner, lastVoice, 'preview'),
    ),
  ).toBe(false);
  expect(find(next.items, hash(['audio-clone-input', lastJob.id])).issues).toEqual([
    'SOURCE_IDENTITY_INVALID',
  ]);
  expect(
    find(
      next.items,
      sourceKey('profile-avatar', 'zz-after-snapshot', 'zz-after-snapshot', newAvatar!.id),
    ).issues,
  ).toEqual(['REFERENCE_MISSING']);
  expect(find(next.items, sourceKey('voice-preview', owner, newVoice!, 'preview')).issues).toEqual([
    'ASSET_NOT_CONFIRMED',
    'REFERENCE_MISSING',
  ]);
  expect(await persistedState(f.assets, f.auth, f.audio)).toEqual(committed);
});

it('executes source reads in repeatable-read read-only transactions in all three databases', async () => {
  const f = await fixture(true),
    owner = 'transaction-owner';
  const avatar = await asset(f, owner);
  await user(f, owner, avatar.id);
  const sample = await asset(f, owner, { type: 'audio/wav', filename: 'sample.wav' });
  await job(f, owner, { kind: 'clone', input: cloneInput(sample) });
  // The guard runs inside each audit connection, rather than inspecting observer settings.
  for (const [db, table] of [
    [f.assets, 'mio_assets'],
    [f.auth, 'user'],
    [f.audio!, 'mio_audio_jobs'],
  ] as const) {
    await db.pool.query(`
      CREATE FUNCTION require_audit_snapshot() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
      BEGIN
        IF current_setting('transaction_isolation') <> 'repeatable read'
          OR current_setting('transaction_read_only') <> 'on'
          OR current_setting('default_transaction_read_only') <> 'on' THEN
          RAISE EXCEPTION 'audit transaction contract was not applied';
        END IF;
        RETURN true;
      END $$;
      ALTER TABLE "${table}" RENAME TO "audit_snapshot_rows";
      CREATE VIEW "${table}" AS SELECT * FROM audit_snapshot_rows WHERE require_audit_snapshot();
    `);
  }
  const before = await persistedState(f.assets, f.auth, f.audio);
  const { summary } = await observe(f);
  expect(summary.positions).toBe(3);
  expect(await persistedState(f.assets, f.auth, f.audio)).toEqual(before);
});

it.each(['callback-failure', 'already-aborted', 'abort-after-page'] as const)(
  'closes all external sessions and retains data after %s',
  async (scenario) => {
    const f = await fixture(true),
      owner = 'cleanup-owner';
    const config = await provider(f, owner);
    const sample = await asset(f, owner, { type: 'audio/wav', filename: 'preview.wav' });
    await f.audio!.pool.query(
      `INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,present,seen_seq,preview_asset_id)
       SELECT gen_random_uuid(),$1,'system','voice-'||n,'synthetic','[]',false,1,$2 FROM generate_series(1,101) n`,
      [config, sample.id],
    );
    const controller = new AbortController();
    if (scenario === 'already-aborted') controller.abort();
    const before = await persistedState(f.assets, f.auth, f.audio);
    let calls = 0;
    const summary = await auditExternalAssetReferences(f.assets.url, {
      authDatabaseURL: f.auth.url,
      providerDatabaseURL: f.audio!.url,
      signal: controller.signal,
      onPage: async (page) => {
        calls++;
        expect(page.items).toHaveLength(100);
        expect(Object.keys(page.snapshots).sort()).toEqual(['assets', 'auth', 'providers']);
        if (scenario === 'callback-failure') throw new Error('synthetic callback failure');
        controller.abort();
      },
    });
    expect(summary).toMatchObject({
      status: scenario === 'callback-failure' ? 'failed' : 'interrupted',
      poolsClosed: true,
      gcEnabled: false,
      deletionEligible: false,
      crossDatabaseAtomic: false,
      errorCode:
        scenario === 'callback-failure' ? 'REFERENCE_AUDIT_FAILED' : 'REFERENCE_AUDIT_INTERRUPTED',
    });
    expect(calls).toBe(scenario === 'already-aborted' ? 0 : 1);
    await sessionsClosed(f.assets, f.auth, f.audio);
    expect(await persistedState(f.assets, f.auth, f.audio)).toEqual(before);
  },
);

it('requires explicit external configuration before opening the asset database', async () => {
  let called = false;
  await expect(
    auditExternalAssetReferences('must-not-be-parsed', {
      onPage: async () => {
        called = true;
      },
    }),
  ).rejects.toThrow('REFERENCE_AUDIT_CONFIG_REQUIRED');
  expect(called).toBe(false);
});

it.each([
  { source: 'assets', sql: 'ALTER TABLE mio_assets RENAME TO retained_asset_fixture' },
  { source: 'assets', sql: 'ALTER TABLE mio_library_references RENAME TO retained_hold_fixture' },
  { source: 'audio', sql: 'ALTER TABLE mio_audio_jobs DROP COLUMN output_etag' },
  { source: 'audio', sql: 'ALTER TABLE mio_provider_voices DROP COLUMN preview_asset_id' },
] as const)(
  'fails before emitting pages when required $source schema is missing: $sql',
  async ({ source, sql }) => {
    const f = await fixture(true);
    await user(f, 'schema-owner', (await asset(f, 'schema-owner')).id);
    await f[source]!.pool.query(sql);
    const before = await persistedState(f.assets, f.auth, f.audio);
    const pages: ExternalReferenceAuditPage[] = [];
    const summary = await auditExternalAssetReferences(f.assets.url, {
      authDatabaseURL: f.auth.url,
      providerDatabaseURL: f.audio!.url,
      onPage: async (page) => {
        pages.push(page);
      },
    });
    expect(summary).toMatchObject({
      status: 'failed',
      errorCode: 'REFERENCE_AUDIT_FAILED',
      poolsClosed: true,
      gcEnabled: false,
      deletionEligible: false,
      crossDatabaseAtomic: false,
    });
    expect(pages).toEqual([]);
    await sessionsClosed(f.assets, f.auth, f.audio);
    expect(await persistedState(f.assets, f.auth, f.audio)).toEqual(before);
  },
);

it('streams a successful external CLI audit before its conservative summary', async () => {
  const f = await fixture(true),
    owner = 'external-cli-owner';
  const avatar = await asset(f, owner);
  await user(f, owner, avatar.id, true);
  await reference(f, owner, avatar.id, 'profile-avatar', owner, avatar.id);
  const sample = await asset(f, owner, { type: 'audio/wav', filename: 'sample.wav' });
  const clone = await job(f, owner, { kind: 'clone', input: cloneInput(sample) });
  await reference(
    f,
    owner,
    sample.id,
    'audio-clone-input',
    JSON.stringify([clone.requestId, clone.digest]),
    'sample',
  );
  const preview = await voice(f, await provider(f, owner, false), sample.id, false);
  await reference(f, owner, sample.id, 'voice-preview', preview, 'preview');
  const before = await persistedState(f.assets, f.auth, f.audio);
  const child = spawn(
    process.execPath,
    ['scripts/service/audit-asset-references.ts', '--external'],
    {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'test',
        MIO_ASSETS_DATABASE_URL: f.assets.url,
        MIO_AUTH_DATABASE_URL: f.auth.url,
        MIO_PROVIDERS_DATABASE_URL: f.audio!.url,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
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
  onTestFinished(async () => {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  });
  const outcome = await exit;
  clearTimeout(timeout);
  expect(outcome, stderr).toEqual({ code: 0, signal: null });
  expect(stderr).toBe('');
  const values = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(values.map((value) => value.type)).toEqual([
    'external-positions',
    'external-positions',
    'external-positions',
    'external-positions',
    'summary',
  ]);
  const summary = values.at(-1);
  expect(summary).toMatchObject({
    mode: 'read-only',
    scope: 'external',
    status: 'complete',
    poolsClosed: true,
    positions: 4,
    references: 3,
    reservedOutputs: 1,
    issues: 0,
    errorCode: null,
    gcEnabled: false,
    deletionEligible: false,
    crossDatabaseAtomic: false,
    unobservedSources: ['native-conversation-logs', 'drama-domain', 'personal-folder-recycle'],
  });
  const pages: ExternalReferenceAuditPage[] = values.slice(0, -1);
  expect(pages.map((page) => page.items.length)).toEqual([1, 2, 1, 3]);
  for (const page of pages) {
    expect(page.snapshots).toEqual(summary.snapshots);
    for (const item of page.items)
      expect(item).toMatchObject({ retained: true, deletionEligible: false, issues: [] });
  }
  await sessionsClosed(f.assets, f.auth, f.audio);
  expect(await persistedState(f.assets, f.auth, f.audio)).toEqual(before);
});
