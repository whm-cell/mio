import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture() {
  const providerDatabase = await authDatabase();
  const assetDatabase = await authDatabase();
  const providers = new Pool({ connectionString: providerDatabase.url });
  const assets = new Pool({ connectionString: assetDatabase.url });
  onTestFinished(async () => {
    await Promise.all([providers.end(), assets.end()]);
    await Promise.all([providerDatabase.close(), assetDatabase.close()]);
  });
  await providers.query(providerSchemaSQL);
  await assets.query(assetSchemaSQL);
  await assets.query(assetLibrarySchemaSQL);
  const owner = randomUUID(),
    providerId = randomUUID();
  await providers.query(
    "INSERT INTO mio_provider_configs(id,owner_id,revision,credential_version,cipher_format,master_key_id,nonce,ciphertext,auth_tag) VALUES($1,$2,1,1,1,'synthetic',$3,$4,$5)",
    [providerId, owner, Buffer.alloc(12), Buffer.from('synthetic'), Buffer.alloc(16)],
  );
  const asset = async (assetOwner: string = owner, id: string = randomUUID()) => {
    const key = 'mio/raw/' + id + '/' + id;
    const etag = 'etag-' + id;
    await assets.query(
      "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at) VALUES($1,$2,'sample.wav','audio/wav',3,$3,$4,'ready',$5,now())",
      [id, assetOwner, 'stage/' + id, key, etag],
    );
    return {
      id,
      sample: { key, sizeBytes: 3, filename: 'sample.wav', contentType: 'audio/wav', etag },
    };
  };
  const job = async (kind = 'tts', status = 'queued', input: object = {}, published = false) => {
    const id = randomUUID(),
      requestId = randomUUID(),
      outputId = randomUUID();
    const digest = randomBytes(32).toString('hex');
    const key = 'mio/raw/' + outputId + '/' + outputId;
    if (published) await asset(owner, outputId);
    await providers.query(
      "INSERT INTO mio_audio_jobs(id,owner_id,request_id,digest,kind,status,input,admission,output_asset_id,output_key,output_etag) VALUES($1,$2,$3,$4,$5,$6,$7,'{}',$8,$9,$10)",
      [
        id,
        owner,
        requestId,
        digest,
        kind,
        status,
        JSON.stringify(input),
        outputId,
        key,
        published || status === 'ready' ? 'etag-' + outputId : null,
      ],
    );
    return { id, requestId, digest, outputId, kind };
  };
  const voice = async (assetId: string) => {
    const id = randomUUID();
    await providers.query(
      "INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,seen_seq,preview_asset_id) VALUES($1,$2,'system',$3,'synthetic','[]',1,$4)",
      [id, providerId, 'voice-' + id, assetId],
    );
    return id;
  };
  const env = {
    ...process.env,
    MIO_PROVIDERS_DATABASE_URL: providerDatabase.url,
    MIO_ASSETS_DATABASE_URL: assetDatabase.url,
    MIO_PROVIDERS_MASTER_KEY: 'not-a-master-key-should-not-be-read',
    MIO_PROVIDERS_MASTER_KEY_ID: 'synthetic',
  };
  const run = (apply: boolean, overrides: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(
      process.execPath,
      ['scripts/service/backfill-audio-references.ts', ...(apply ? ['--apply'] : [])],
      {
        env: { ...env, ...overrides },
        encoding: 'utf8',
        timeout: 30000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.stdout + result.stderr).not.toContain(env.MIO_PROVIDERS_MASTER_KEY);
    return { code: result.status, error: result.stderr, report: JSON.parse(result.stdout) };
  };
  return {
    providers,
    assets,
    owner,
    providerId,
    asset,
    job,
    voice,
    run,
    env,
    providerDatabase,
    assetDatabase,
  };
}
function readOnly(url: string): string {
  const target = new URL(url);
  target.searchParams.set(
    'options',
    (target.searchParams.get('options') ?? '') + ' -cdefault_transaction_read_only=on',
  );
  return target.toString();
}

it('previews with read-only databases and idempotently repairs actual audio positions without rewriting anomalies', async () => {
  const f = await fixture();
  const sample = await f.asset();
  const foreign = await f.asset('other-owner');
  const input = { sampleAssetId: sample.id, sampleAuthorization: true, sample: sample.sample };
  const ready = await f.job('clone', 'ready', input, true);
  const recordId = randomUUID();
  await f.providers.query(
    "INSERT INTO mio_audio_records(id,job_id,owner_id,asset_id,kind,text,voice_snapshot,model_ref,duration_ms,format) VALUES($1,$2,$3,$4,'clone','synthetic','{}','synthetic',1000,'wav')",
    [recordId, ready.id, f.owner, ready.outputId],
  );
  await f.providers.query('UPDATE mio_audio_jobs SET record_id=$2 WHERE id=$1', [
    ready.id,
    recordId,
  ]);
  const uncertain = await f.job('clone', 'unknown', input);
  const partial = await f.job('tts', 'materializing', {}, true);
  await f.job('clone', 'cancelled', {
    sampleAssetId: foreign.id,
    sampleAuthorization: true,
    sample: foreign.sample,
  });
  await f.job('clone', 'failed', { sampleAssetId: 'invalid', sampleAuthorization: true });
  await f.job('tts', 'ready');
  const voice = await f.voice(ready.outputId);
  const conflictId = randomUUID(),
    orphanId = randomUUID(),
    malformedId = randomUUID();
  await f.assets.query(
    "INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,$2,$3,'audio-output',$4,'output'),($5,$2,$6,'audio-output',$7,'output'),($8,$2,$6,'audio-clone-input','not-json','sample'),($9,$2,$6,'compute-task','unrelated','input')",
    [
      conflictId,
      f.owner,
      foreign.id,
      partial.id,
      orphanId,
      sample.id,
      randomUUID(),
      malformedId,
      randomUUID(),
    ],
  );
  const rows = () => f.assets.query('SELECT * FROM mio_library_references ORDER BY id');
  const before = (await rows()).rows;
  const preview = f.run(false, {
    MIO_PROVIDERS_DATABASE_URL: readOnly(f.providerDatabase.url),
    MIO_ASSETS_DATABASE_URL: readOnly(f.assetDatabase.url),
  });
  expect(preview.code, preview.error).toBe(0);
  expect(preview.report).toMatchObject({
    mode: 'preview',
    status: 'observed',
    jobs: 6,
    clone_inputs: 3,
    output_positions: 3,
    unpublished_outputs: 3,
    voice_previews: 1,
    malformed_source: 1,
    invalid_asset: 2,
    missing_reference: 6,
    conflicting_reference: 1,
    bound: 0,
    references_scanned: 3,
    malformed_reference: 1,
    unmatched_reference: 3,
  });
  expect((await rows()).rows).toEqual(before);
  const first = f.run(true);
  expect(first.code, first.error).toBe(0);
  expect(first.report).toMatchObject({
    status: 'observed',
    bound: 4,
    conflicting_reference: 1,
    invalid_asset: 2,
    unmatched_reference: 3,
  });
  const again = f.run(true);
  expect(again.code, again.error).toBe(0);
  expect(again.report).toMatchObject({
    bound: 0,
    missing_reference: 2,
    conflicting_reference: 1,
    unmatched_reference: 3,
  });
  const after = (await rows()).rows;
  expect(after).toEqual(expect.arrayContaining(before));
  expect(after).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        consumer_kind: 'audio-clone-input',
        asset_id: sample.id,
        resource_id: JSON.stringify([ready.requestId, ready.digest]),
        position_key: 'sample',
      }),
      expect.objectContaining({
        consumer_kind: 'audio-clone-input',
        asset_id: sample.id,
        resource_id: JSON.stringify([uncertain.requestId, uncertain.digest]),
        position_key: 'sample',
      }),
      expect.objectContaining({
        consumer_kind: 'audio-output',
        asset_id: ready.outputId,
        resource_id: ready.id,
      }),
      expect.objectContaining({
        consumer_kind: 'voice-preview',
        asset_id: ready.outputId,
        resource_id: voice,
      }),
    ]),
  );
  expect((await f.assets.query('SELECT id FROM mio_library_history')).rowCount).toBe(0);
  expect((await f.providers.query('SELECT id FROM mio_audio_jobs')).rowCount).toBe(6);
  expect(first.report.details).toEqual(
    expect.arrayContaining([
      { source: 'reference', id: conflictId, code: 'SOURCE_NOT_CONFIRMED' },
      { source: 'reference', id: orphanId, code: 'SOURCE_NOT_CONFIRMED' },
      { source: 'reference', id: malformedId, code: 'REFERENCE_IDENTITY_INVALID' },
    ]),
  );
});

it('scans across page boundaries, preserves hidden voice previews and bounds diagnostic details', async () => {
  const f = await fixture();
  const shared = await f.asset();
  await f.providers.query('UPDATE mio_provider_configs SET enabled=false WHERE id=$1', [
    f.providerId,
  ]);
  await f.providers.query(
    "INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,present,seen_seq,preview_asset_id) SELECT gen_random_uuid(),$1,'system','voice-'||n,'synthetic','[]',false,1,$2 FROM generate_series(1,105) n",
    [f.providerId, shared.id],
  );
  await f.assets.query(
    "INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) SELECT gen_random_uuid(),$1,$2,'audio-clone-input','malformed-'||n,'sample' FROM generate_series(1,105) n",
    [f.owner, shared.id],
  );
  const result = f.run(true);
  expect(result.code, result.error).toBe(0);
  expect(result.report).toMatchObject({
    jobs: 0,
    voice_previews: 105,
    bound: 105,
    references_scanned: 210,
    malformed_reference: 105,
    unmatched_reference: 105,
    omitted_details: 5,
  });
  expect(result.report.details).toHaveLength(100);
  expect(result.report.unmatched_by_kind).toEqual({
    'audio-clone-input': 105,
    'audio-output': 0,
    'voice-preview': 0,
  });
  const repeat = f.run(true);
  expect(repeat.code, repeat.error).toBe(0);
  expect(repeat.report).toMatchObject({ bound: 0, missing_reference: 0, unmatched_reference: 105 });
  expect(
    (
      await f.assets.query(
        "SELECT id FROM mio_library_references WHERE consumer_kind='voice-preview'",
      )
    ).rowCount,
  ).toBe(105);
});

it('rereads a source after waiting on its provider row before binding across databases', async () => {
  const f = await fixture();
  const original = await f.asset(),
    replacement = await f.asset();
  const job = await f.job('clone', 'unknown', {
    sampleAssetId: original.id,
    sampleAuthorization: true,
    sample: original.sample,
  });
  const writer = await f.providers.connect();
  const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await writer.query('BEGIN');
  await writer.query('UPDATE mio_audio_jobs SET input=$2 WHERE id=$1', [
    job.id,
    JSON.stringify({
      sampleAssetId: replacement.id,
      sampleAuthorization: true,
      sample: replacement.sample,
    }),
  ]);
  const child = spawn(
    process.execPath,
    ['scripts/service/backfill-audio-references.ts', '--apply'],
    { env: f.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '',
    errors = '';
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    errors += chunk.toString();
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  try {
    await vi.waitFor(
      async () => {
        const waiting = await f.providers.query(
          "SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query LIKE 'SELECT j.id,j.owner_id%'",
          [pid],
        );
        expect(waiting.rowCount).toBeGreaterThan(0);
      },
      { timeout: 4000 },
    );
    await writer.query('COMMIT');
    expect(await exited, errors).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ bound: 1, clone_inputs: 1, invalid_asset: 0 });
    expect(
      (
        await f.assets.query(
          "SELECT asset_id FROM mio_library_references WHERE consumer_kind='audio-clone-input' AND resource_id=$1",
          [JSON.stringify([job.requestId, job.digest])],
        )
      ).rows,
    ).toEqual([{ asset_id: replacement.id }]);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
    if (child.exitCode === null) child.kill();
    await exited;
  }
});

it('stops after an in-flight source read on SIGTERM and reports incomplete without a new hold', async () => {
  const f = await fixture();
  const sample = await f.asset();
  const job = await f.job('clone', 'unknown', {
    sampleAssetId: sample.id,
    sampleAuthorization: true,
    sample: sample.sample,
  });
  const writer = await f.providers.connect();
  const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await writer.query('BEGIN');
  await writer.query('SELECT id FROM mio_audio_jobs WHERE id=$1 FOR UPDATE', [job.id]);
  const child = spawn(
    process.execPath,
    ['scripts/service/backfill-audio-references.ts', '--apply'],
    {
      env: f.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '',
    errors = '';
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    errors += chunk.toString();
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  try {
    await vi.waitFor(
      async () => {
        expect(
          (
            await f.providers.query(
              "SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query LIKE 'SELECT j.id,j.owner_id%'",
              [pid],
            )
          ).rowCount,
        ).toBeGreaterThan(0);
      },
      { timeout: 4000 },
    );
    expect(child.kill('SIGTERM')).toBe(true);
    await vi.waitFor(() => expect(errors).toContain('AUDIO_REFERENCE_BACKFILL_INTERRUPTING'));
    await writer.query('COMMIT');
    expect(await exited, errors).toBe(1);
    expect(JSON.parse(output)).toMatchObject({
      status: 'incomplete',
      phase: 'jobs',
      signal: 'SIGTERM',
      bound: 0,
    });
    expect((await f.assets.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
    if (child.exitCode === null) child.kill();
    await exited;
  }
});

it('reports interrupted apply as incomplete, retains committed positions and resumes idempotently', async () => {
  const f = await fixture();
  const sample = await f.asset();
  const job = await f.job(
    'clone',
    'ready',
    { sampleAssetId: sample.id, sampleAuthorization: true, sample: sample.sample },
    true,
  );
  await f.assets.query(
    "CREATE FUNCTION reject_backfill_output() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$; CREATE TRIGGER reject_backfill_output BEFORE INSERT ON mio_library_references FOR EACH ROW WHEN (NEW.consumer_kind='audio-output') EXECUTE FUNCTION reject_backfill_output()",
  );
  try {
    const failed = f.run(true);
    expect(failed.code).toBe(1);
    expect(failed.error).toContain('AUDIO_REFERENCE_BACKFILL_FAILED');
    expect(failed.report).toMatchObject({
      status: 'incomplete',
      phase: 'jobs',
      errorCode: 'P0001',
      bound: 1,
    });
    expect(
      (await f.assets.query('SELECT consumer_kind,asset_id FROM mio_library_references')).rows,
    ).toEqual([{ consumer_kind: 'audio-clone-input', asset_id: sample.id }]);
  } finally {
    await f.assets.query(
      'DROP TRIGGER reject_backfill_output ON mio_library_references; DROP FUNCTION reject_backfill_output()',
    );
  }
  const resumed = f.run(true);
  expect(resumed.code, resumed.error).toBe(0);
  expect(resumed.report).toMatchObject({ status: 'observed', bound: 1, missing_reference: 1 });
  expect(
    (
      await f.assets.query(
        "SELECT asset_id FROM mio_library_references WHERE consumer_kind='audio-output' AND resource_id=$1",
        [job.id],
      )
    ).rows,
  ).toEqual([{ asset_id: job.outputId }]);
  expect(f.run(true).report.bound).toBe(0);
});

it('reports a missing provider migration before binding any position', async () => {
  const f = await fixture();
  await f.providers.query('DROP TABLE mio_audio_history_outbox');
  const result = f.run(true);
  expect(result.code).toBe(1);
  expect(result.report).toMatchObject({
    status: 'incomplete',
    phase: 'audio-schema',
    errorCode: '42P01',
    bound: 0,
  });
  expect((await f.assets.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
});

it.each(['MIO_ASSETS_DATABASE_URL', 'MIO_PROVIDERS_DATABASE_URL'])(
  'requires explicit %s without credential or default URL fallback',
  (missing) => {
    const secret = 'synthetic-password-must-not-appear';
    const target = 'postgresql://synthetic:' + secret + '@invalid.example/unused';
    const result = spawnSync(process.execPath, ['scripts/service/backfill-audio-references.ts'], {
      env: {
        ...process.env,
        MIO_ASSETS_DATABASE_URL: target,
        MIO_PROVIDERS_DATABASE_URL: target,
        DATABASE_URL: target,
        [missing]: undefined,
      },
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('explicit');
    expect(result.stderr).not.toContain(secret);
  },
);
