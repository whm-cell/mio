import { execFileSync } from 'node:child_process';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import {
  AUDIO_INSPECT_PROFILE,
  audioVideoReferenceKey,
  parseAudioInspectCommandV1,
} from '@mio/compute-contracts';
import type { AudioInspectionInput } from '@mio/compute-contracts';
import {
  inspectAudio,
  inspectAudioFile,
  makeVoiceReference,
  paths,
} from '../../compute/src/adapters/media.ts';
import {
  officialVoiceReferences,
  prepareOfficialPreview,
  readOfficialAudio,
} from '../../src/audio/voices/official-preview.ts';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { createAudioStore } from '../../src/audio/jobs/store.ts';
import { AssetError } from '../../src/assets/contracts.ts';
import { createMediaAssetGc } from '../../src/assets/gc.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { runVoicePreviewImport } from '../../scripts/service/import-voice-previews.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import {
  applyVoicePreviewMigration,
  backfillClonedVoiceReferences,
  deliverVoiceImportHolders,
  planAllVoicePreviewMigrations,
  loadStagedVoicePreviews,
  planVoicePreviewMigration,
  stageVoicePreviews,
} from '../../scripts/service/voice-preview-migration.ts';
import type { PreviewObjectStore } from '../../scripts/service/voice-preview-migration.ts';
import { authDatabase } from '../support/auth-database.ts';

let database: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
let assetDatabase: Awaited<ReturnType<typeof authDatabase>>;
let assets: Pool;
const temporaryDirectories: string[] = [];

beforeAll(async () => {
  database = await authDatabase();
  pool = new Pool({ connectionString: database.url });
  assetDatabase = await authDatabase();
  assets = new Pool({ connectionString: assetDatabase.url });
  await assets.query(assetSchemaSQL);
  await pool.query(providerSchemaSQL);
}, 30_000);

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true })));
});

afterAll(async () => {
  await Promise.all([pool?.end(), assets?.end()]);
  await Promise.all([database?.close(), assetDatabase?.close()]);
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mio-voice-previews-'));
  temporaryDirectories.push(root);
  return root;
}

async function stageFixture(entries: Record<string, string>) {
  const root = await temporaryRoot();
  const source = join(root, 'source');
  const staging = join(root, 'staging');
  await mkdir(source);
  const manifest = join(root, 'source.json');
  await writeFile(manifest, JSON.stringify(entries));
  for (const file of Object.values(entries))
    if (!file.includes('/') && !file.includes('\\'))
      await writeFile(join(source, file), Buffer.from(`synthetic-mp3:${file}`));
  return {
    root,
    source,
    staging,
    manifest,
    async stage() {
      return stageVoicePreviews({
        sourceManifest: manifest,
        sourceDirectory: source,
        stagingDirectory: staging,
        inspect: async () => 1250,
      });
    },
  };
}

async function createTarget(ownerId: string, modelId: string, upstreamIds: string[]) {
  const providerId = randomUUID();
  const modelKey = randomUUID();
  await pool.query(
    `INSERT INTO mio_provider_configs(
      id,owner_id,enabled,revision,credential_version,cipher_format,master_key_id,nonce,ciphertext,auth_tag,
      catalog_version,catalog_credential_version,catalog_succeeded_at,credential_auth_state
    ) VALUES($1,$2,true,1,1,1,'fixture',$3,$4,$5,1,1,now(),'valid')`,
    [providerId, ownerId, randomBytes(12), randomBytes(16), randomBytes(16)],
  );
  await pool.query(
    `INSERT INTO mio_provider_models(
      model_key,provider_id,raw_model_id,metadata_source,
      credential_version,catalog_version,first_seen_at,last_seen_at,membership_state
    ) VALUES($1,$2,$3,'fixture',1,1,now(),now(),'current')`,
    [modelKey, providerId, modelId],
  );
  await pool.query(
    `INSERT INTO mio_provider_model_routes(
      provider_type,raw_model_id,operation,vendor,driver,classification,submit_path,
      source_kind,source,source_version,param_spec
    ) VALUES('onelink',$1,'audio.tts','minimax','minimax-tts','voice','/minimax/v1/t2a_v2',
      'protocol-reference','test fixture','v1',$2::jsonb) ON CONFLICT DO NOTHING`,
    [modelId, JSON.stringify(makeAudioRouteFixture(modelId).paramSpec)],
  );
  await pool.query(
    `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq,registration_model_key)
     SELECT $1,'system',value,value,'[]'::jsonb,1,$3 FROM unnest($2::text[]) value`,
    [providerId, upstreamIds, modelKey],
  );
  return providerId;
}

class MissingObjectError extends Error {
  readonly statusCode = 404;
}

class FakeObjects implements PreviewObjectStore {
  readonly objects = new Map<string, { bytes: Buffer; sha256: string; etag: string }>();
  readonly uploads: string[] = [];
  readonly aclCalls: string[] = [];
  readonly aclWrites: string[] = [];
  readonly privateKeys = new Set<string>();
  readonly failAclOnce = new Set<string>();
  readonly failOnce = new Set<string>();

  async head(key: string) {
    const object = this.objects.get(key);
    if (!object) throw new MissingObjectError('missing');
    return { size: object.bytes.length, sha256: object.sha256, etag: object.etag };
  }

  async putAudio(
    key: string,
    bytes: Uint8Array,
    _format: string,
    digest: string,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if (this.failOnce.delete(key)) throw new Error('synthetic upload failure');
    const body = Buffer.from(bytes);
    const etag = `etag-${digest.slice(0, 12)}`;
    this.objects.set(key, { bytes: body, sha256: digest, etag });
    this.uploads.push(key);
    this.privateKeys.add(key);
    return { key, sizeBytes: body.length, sha256: digest, etag, contentType: 'audio/mpeg' };
  }
  async delete(key: string) {
    this.objects.delete(key);
    this.privateKeys.delete(key);
  }
  async readAudio(key: string, etag: string, sizeBytes: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const object = this.objects.get(key);
    if (!object || object.etag !== etag || object.bytes.length !== sizeBytes)
      throw new Error('FIXTURE_AUDIO_IDENTITY');
    return object.bytes;
  }

  async ensureAudioPrivate(
    key: string,
    expected: { sizeBytes: number; sha256?: string; etag: string },
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    this.aclCalls.push(key);
    const head = await this.head(key);
    expect(head).toEqual({
      size: expected.sizeBytes,
      sha256: expected.sha256,
      etag: expected.etag,
    });
    if (this.privateKeys.has(key)) return;
    if (this.failAclOnce.delete(key)) throw new Error('synthetic ACL failure');
    this.privateKeys.add(key);
    this.aclWrites.push(key);
  }
}

it('stages only manifest files and rejects path traversal or unexpected staging files', async () => {
  const fixture = await stageFixture({ voiceA: 'voice-a.mp3', voiceB: 'voice-b.mp3' });
  await writeFile(join(fixture.source, 'not-in-manifest.mp3'), 'ignored');
  const manifest = await fixture.stage();
  expect(manifest.entries).toHaveLength(2);
  expect(await readdir(join(fixture.staging, 'files'))).toEqual(['voice-a.mp3', 'voice-b.mp3']);
  await writeFile(join(fixture.staging, 'files', 'unexpected.mp3'), 'unexpected');
  await expect(loadStagedVoicePreviews(fixture.staging)).rejects.toThrow(
    'VOICE_PREVIEW_STAGING_EXTRA_FILE',
  );

  const unsafe = await stageFixture({ voiceA: '../escape.mp3' });
  await expect(unsafe.stage()).rejects.toThrow('VOICE_PREVIEW_FILE_INVALID');
});

it('detects a staged file changed after preparation', async () => {
  const fixture = await stageFixture({ voiceA: 'voice-a.mp3' });
  await fixture.stage();
  await writeFile(join(fixture.staging, 'files', 'voice-a.mp3'), 'changed');
  await expect(loadStagedVoicePreviews(fixture.staging)).rejects.toThrow(
    'VOICE_PREVIEW_STAGING_CHANGED',
  );
});

it('keeps preview mode read-only, applies ready assets for the owner, and reruns idempotently', async () => {
  const fixture = await stageFixture({ voiceA: 'voice-a.mp3', voiceB: 'voice-b.mp3' });
  await fixture.stage();
  const ownerId = randomUUID();
  const strangerId = randomUUID();
  const modelId = `speech-preview-${randomUUID()}`;
  await createTarget(ownerId, modelId, ['voiceA', 'voiceB']);
  const strangerProvider = await createTarget(strangerId, modelId, ['voiceA', 'voiceB']);
  const plan = await planVoicePreviewMigration(pool, {
    ownerId,
    modelId,
    stagingDirectory: fixture.staging,
  });
  expect(plan.entries).toHaveLength(2);
  expect((await assets.query('SELECT * FROM mio_assets')).rowCount).toBe(0);
  expect(
    (
      await pool.query<{ count: string }>(
        'SELECT count(*) FROM mio_provider_voices WHERE provider_id=$1 AND preview_asset_id IS NOT NULL',
        [strangerProvider],
      )
    ).rows[0]!.count,
  ).toBe('0');

  const objects = new FakeObjects();
  await expect(
    applyVoicePreviewMigration(pool, assets, objects, plan, {
      stagingDirectory: fixture.staging,
      concurrency: 2,
    }),
  ).resolves.toEqual({ bound: 2, existing: 0, uploaded: 2, reconciled: 0, failed: 0 });
  expect((await assets.query("SELECT * FROM mio_assets WHERE state='ready'")).rowCount).toBe(2);
  expect(
    (
      await pool.query<{ count: string }>(
        'SELECT count(*) FROM mio_provider_voices WHERE provider_id=$1 AND preview_asset_id IS NOT NULL',
        [strangerProvider],
      )
    ).rows[0]!.count,
  ).toBe('0');

  const rerun = await planVoicePreviewMigration(pool, {
    ownerId,
    modelId,
    stagingDirectory: fixture.staging,
  });
  expect(rerun.entries.every((entry) => entry.alreadyBound)).toBe(true);
  await expect(
    applyVoicePreviewMigration(pool, assets, objects, rerun, {
      stagingDirectory: fixture.staging,
    }),
  ).resolves.toEqual({ bound: 0, existing: 2, uploaded: 0, reconciled: 0, failed: 0 });
  expect(objects.uploads).toHaveLength(2);
});

it('reconciles an existing matching object and resumes only failed entries', async () => {
  const fixture = await stageFixture({ voiceA: 'voice-a.mp3', voiceB: 'voice-b.mp3' });
  await fixture.stage();
  const ownerId = randomUUID();
  const modelId = `speech-resume-${randomUUID()}`;
  await createTarget(ownerId, modelId, ['voiceA', 'voiceB']);
  const plan = await planVoicePreviewMigration(pool, {
    ownerId,
    modelId,
    stagingDirectory: fixture.staging,
  });
  const objects = new FakeObjects();
  const first = plan.entries[0]!;
  const bytes = await readFile(join(fixture.staging, 'files', first.file));
  objects.objects.set(first.objectKey, {
    bytes,
    sha256: first.sha256,
    etag: 'preexisting-etag',
  });
  objects.failOnce.add(plan.entries[1]!.objectKey);
  await expect(
    applyVoicePreviewMigration(pool, assets, objects, plan, {
      stagingDirectory: fixture.staging,
      concurrency: 1,
    }),
  ).resolves.toEqual({ bound: 1, existing: 0, uploaded: 0, reconciled: 1, failed: 1 });

  const retry = await planVoicePreviewMigration(pool, {
    ownerId,
    modelId,
    stagingDirectory: fixture.staging,
  });
  await expect(
    applyVoicePreviewMigration(pool, assets, objects, retry, {
      stagingDirectory: fixture.staging,
      concurrency: 1,
    }),
  ).resolves.toEqual({ bound: 1, existing: 1, uploaded: 1, reconciled: 0, failed: 0 });
});

it('refuses to bind a COS object whose length or digest conflicts with staging', async () => {
  const fixture = await stageFixture({ voiceA: 'voice-a.mp3' });
  await fixture.stage();
  const ownerId = randomUUID();
  const modelId = `speech-conflict-${randomUUID()}`;
  await createTarget(ownerId, modelId, ['voiceA']);
  const plan = await planVoicePreviewMigration(pool, {
    ownerId,
    modelId,
    stagingDirectory: fixture.staging,
  });
  const objects = new FakeObjects();
  objects.objects.set(plan.entries[0]!.objectKey, {
    bytes: Buffer.from('wrong'),
    sha256: '0'.repeat(64),
    etag: 'wrong-etag',
  });
  await expect(
    applyVoicePreviewMigration(pool, assets, objects, plan, {
      stagingDirectory: fixture.staging,
    }),
  ).resolves.toEqual({ bound: 0, existing: 0, uploaded: 0, reconciled: 0, failed: 1 });
  expect(
    (await assets.query('SELECT * FROM mio_assets WHERE owner_id=$1', [ownerId])).rowCount,
  ).toBe(0);
});

it('resumes provider binding after the ready Asset checkpoint committed', async () => {
  const fixture = await stageFixture({ voiceA: 'voice-a.mp3' });
  await fixture.stage();
  const ownerId = randomUUID();
  const modelId = `speech-checkpoint-${randomUUID()}`;
  const providerId = await createTarget(ownerId, modelId, ['voiceA']);
  const plan = await planVoicePreviewMigration(pool, {
    ownerId,
    modelId,
    stagingDirectory: fixture.staging,
  });
  const entry = plan.entries[0]!;
  await pool.query('DELETE FROM mio_provider_voices WHERE id=$1', [entry.voiceRef]);
  const objects = new FakeObjects();
  await expect(
    applyVoicePreviewMigration(pool, assets, objects, plan, {
      stagingDirectory: fixture.staging,
    }),
  ).resolves.toEqual({ bound: 0, existing: 0, uploaded: 1, reconciled: 0, failed: 1 });
  expect(
    (await assets.query('SELECT * FROM mio_assets WHERE id=$1', [entry.assetId])).rowCount,
  ).toBe(1);
  expect(objects.uploads).toEqual([entry.objectKey]);

  await pool.query(
    `INSERT INTO mio_provider_voices(
      id,provider_id,source,upstream_id,name,descriptions,seen_seq
    ) VALUES($1,$2,'system',$3,$3,'[]'::jsonb,1)`,
    [entry.voiceRef, providerId, entry.upstreamId],
  );
  await expect(
    applyVoicePreviewMigration(pool, assets, objects, plan, {
      stagingDirectory: fixture.staging,
    }),
  ).resolves.toEqual({ bound: 1, existing: 0, uploaded: 0, reconciled: 1, failed: 0 });
  expect(objects.uploads).toEqual([entry.objectKey]);
});

it('shares a deterministic ready preview for identical MP3 bytes under distinct source names', async () => {
  const fixture = await stageFixture({ voiceA: 'original-a.mp3', voiceB: 'original-b.mp3' });
  await writeFile(
    join(fixture.source, 'original-b.mp3'),
    await readFile(join(fixture.source, 'original-a.mp3')),
  );
  await fixture.stage();
  const ownerId = randomUUID();
  const modelId = `speech-shared-preview-${randomUUID()}`;
  const providerId = await createTarget(ownerId, modelId, ['voiceA', 'voiceB']);
  const plan = await planVoicePreviewMigration(pool, {
    ownerId,
    modelId,
    stagingDirectory: fixture.staging,
  });
  const [first, second] = plan.entries;
  expect(first!.assetId).toBe(second!.assetId);
  const objects = new FakeObjects();
  await expect(
    applyVoicePreviewMigration(pool, assets, objects, plan, {
      stagingDirectory: fixture.staging,
      concurrency: 1,
    }),
  ).resolves.toEqual({ bound: 2, existing: 0, uploaded: 1, reconciled: 1, failed: 0 });
  const asset = await assets.query('SELECT owner_id,filename,state FROM mio_assets WHERE id=$1', [
    first!.assetId,
  ]);
  expect(asset.rows).toEqual([
    { owner_id: ownerId, filename: 'voice-preview.mp3', state: 'ready' },
  ]);
  const voices = await pool.query(
    'SELECT preview_asset_id FROM mio_provider_voices WHERE provider_id=$1',
    [providerId],
  );
  expect(voices.rows).toEqual([
    { preview_asset_id: first!.assetId },
    { preview_asset_id: first!.assetId },
  ]);
  const rerun = await planVoicePreviewMigration(pool, {
    ownerId,
    modelId,
    stagingDirectory: fixture.staging,
  });
  await expect(
    applyVoicePreviewMigration(pool, assets, objects, rerun, { stagingDirectory: fixture.staging }),
  ).resolves.toEqual({ bound: 0, existing: 2, uploaded: 0, reconciled: 0, failed: 0 });
});

it('recovers a legacy filename only after confirming owner, ready asset identity and COS digest', async () => {
  const fixture = await stageFixture({ voiceA: 'new-source.mp3' });
  await fixture.stage();
  const ownerId = randomUUID();
  const modelId = `speech-legacy-preview-${randomUUID()}`;
  await createTarget(ownerId, modelId, ['voiceA']);
  const plan = await planVoicePreviewMigration(pool, {
    ownerId,
    modelId,
    stagingDirectory: fixture.staging,
  });
  const entry = plan.entries[0]!;
  const objects = new FakeObjects();
  const bytes = await readFile(join(fixture.staging, 'files', entry.file));
  const etag = 'legacy-preview-etag';
  objects.objects.set(entry.objectKey, { bytes, sha256: entry.sha256, etag });
  await assets.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at,staging_deleted_at)
    VALUES($1,$2,'old-source.mp3','audio/mpeg',$3,$4,$4,'ready',$5,now(),now())`,
    [entry.assetId, randomUUID(), entry.sizeBytes, entry.objectKey, etag],
  );
  const apply = () =>
    applyVoicePreviewMigration(pool, assets, objects, plan, { stagingDirectory: fixture.staging });
  await expect(apply()).resolves.toMatchObject({ failed: 1, bound: 0 });
  await assets.query('UPDATE mio_assets SET owner_id=$2 WHERE id=$1', [entry.assetId, ownerId]);
  objects.objects.set(entry.objectKey, { bytes, sha256: '0'.repeat(64), etag });
  await expect(apply()).resolves.toMatchObject({ failed: 1, bound: 0 });
  expect(
    (
      await pool.query('SELECT preview_asset_id FROM mio_provider_voices WHERE id=$1', [
        entry.voiceRef,
      ])
    ).rows,
  ).toEqual([{ preview_asset_id: null }]);
  expect(objects.aclCalls).toEqual([]);
  objects.objects.set(entry.objectKey, { bytes, sha256: entry.sha256, etag });
  await expect(apply()).resolves.toEqual({
    failed: 0,
    bound: 1,
    existing: 0,
    uploaded: 0,
    reconciled: 1,
  });
  expect(
    (await assets.query('SELECT filename,source_etag FROM mio_assets WHERE id=$1', [entry.assetId]))
      .rows,
  ).toEqual([{ filename: 'old-source.mp3', source_etag: etag }]);
  expect(objects.aclWrites).toEqual([entry.objectKey]);
});

it('repairs the ACL of an old bound preview only after rechecking its current binding and identity', async () => {
  const fixture = await stageFixture({ voiceA: 'old-bound.mp3' });
  await fixture.stage();
  const ownerId = randomUUID();
  const modelId = `speech-bound-acl-${randomUUID()}`;
  await createTarget(ownerId, modelId, ['voiceA']);
  const planOptions = { ownerId, modelId, stagingDirectory: fixture.staging };
  const entry = (await planVoicePreviewMigration(pool, planOptions)).entries[0]!;
  const objects = new FakeObjects();
  const bytes = await readFile(join(fixture.staging, 'files', entry.file));
  const etag = 'prior-preview-etag';
  objects.objects.set(entry.objectKey, { bytes, sha256: entry.sha256, etag });
  await assets.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at,staging_deleted_at)
    VALUES($1,$2,'old-bound.mp3','audio/mpeg',$3,$4,$4,'ready',$5,now(),now())`,
    [entry.assetId, ownerId, entry.sizeBytes, entry.objectKey, etag],
  );
  await pool.query('UPDATE mio_provider_voices SET preview_asset_id=$2 WHERE id=$1', [
    entry.voiceRef,
    entry.assetId,
  ]);
  const planned = await planVoicePreviewMigration(pool, planOptions);
  expect(planned.entries[0]!.alreadyBound).toBe(true);
  const apply = () =>
    applyVoicePreviewMigration(pool, assets, objects, planned, {
      stagingDirectory: fixture.staging,
    });
  const binding = async () =>
    (
      await pool.query('SELECT preview_asset_id FROM mio_provider_voices WHERE id=$1', [
        entry.voiceRef,
      ])
    ).rows;

  objects.objects.set(entry.objectKey, { bytes, sha256: entry.sha256, etag: 'other-object' });
  await expect(apply()).resolves.toMatchObject({ failed: 1, existing: 0 });
  expect(objects.aclCalls).toEqual([]);
  objects.objects.set(entry.objectKey, { bytes, sha256: entry.sha256, etag });
  await pool.query('UPDATE mio_provider_voices SET preview_asset_id=NULL WHERE id=$1', [
    entry.voiceRef,
  ]);
  await expect(apply()).resolves.toMatchObject({ failed: 1, existing: 0 });
  expect(objects.aclCalls).toEqual([]);

  await pool.query('UPDATE mio_provider_voices SET preview_asset_id=$2 WHERE id=$1', [
    entry.voiceRef,
    entry.assetId,
  ]);
  objects.failAclOnce.add(entry.objectKey);
  await expect(apply()).resolves.toMatchObject({ failed: 1, existing: 0 });
  expect(objects.aclWrites).toEqual([]);
  expect(await binding()).toEqual([{ preview_asset_id: entry.assetId }]);
  await expect(apply()).resolves.toMatchObject({ failed: 0, existing: 1 });
  await expect(apply()).resolves.toMatchObject({ failed: 0, existing: 1 });
  expect(objects.aclWrites).toEqual([entry.objectKey]);
  expect(objects.uploads).toEqual([]);
  expect(await binding()).toEqual([{ preview_asset_id: entry.assetId }]);
});

it('keeps a recovered old object unbound until its private ACL has been verified', async () => {
  const fixture = await stageFixture({ voiceA: 'orphaned-preview.mp3' });
  await fixture.stage();
  const ownerId = randomUUID();
  const modelId = `speech-orphaned-preview-${randomUUID()}`;
  await createTarget(ownerId, modelId, ['voiceA']);
  const planned = await planVoicePreviewMigration(pool, {
    ownerId,
    modelId,
    stagingDirectory: fixture.staging,
  });
  const entry = planned.entries[0]!;
  const objects = new FakeObjects();
  const bytes = await readFile(join(fixture.staging, 'files', entry.file));
  objects.objects.set(entry.objectKey, { bytes, sha256: entry.sha256, etag: 'orphaned-preview' });
  objects.failAclOnce.add(entry.objectKey);
  const apply = () =>
    applyVoicePreviewMigration(pool, assets, objects, planned, {
      stagingDirectory: fixture.staging,
    });
  await expect(apply()).resolves.toEqual({
    failed: 1,
    bound: 0,
    existing: 0,
    uploaded: 0,
    reconciled: 0,
  });
  expect(
    (await assets.query('SELECT owner_id,state FROM mio_assets WHERE id=$1', [entry.assetId])).rows,
  ).toEqual([{ owner_id: ownerId, state: 'ready' }]);
  expect(
    (
      await pool.query('SELECT preview_asset_id FROM mio_provider_voices WHERE id=$1', [
        entry.voiceRef,
      ])
    ).rows,
  ).toEqual([{ preview_asset_id: null }]);
  await expect(apply()).resolves.toEqual({
    failed: 0,
    bound: 1,
    existing: 0,
    uploaded: 0,
    reconciled: 1,
  });
  expect(objects.aclWrites).toEqual([entry.objectKey]);
  expect(objects.uploads).toEqual([]);
});

it('binds different voices concurrently under config SHARE while rotation and same-voice writes wait', async () => {
  const fixture = await stageFixture({ voiceA: 'share-a.mp3', voiceB: 'share-b.mp3' });
  await fixture.stage();
  const ownerId = randomUUID(),
    modelId = 'speech-share-' + randomUUID();
  const providerId = await createTarget(ownerId, modelId, ['voiceA', 'voiceB']);
  const plan = await planVoicePreviewMigration(pool, {
    ownerId,
    modelId,
    stagingDirectory: fixture.staging,
  });
  const gate = await pool.connect();
  const key = randomBytes(6).readUIntBE(0, 6);
  const pid = (await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await gate.query('SELECT pg_advisory_lock($1)', [key]);
  await pool.query(`CREATE FUNCTION wait_preview_binding() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
    IF NEW.provider_id::text=TG_ARGV[1] THEN PERFORM pg_advisory_xact_lock_shared(TG_ARGV[0]::bigint); END IF;
    RETURN NEW; END$$;
    CREATE TRIGGER wait_preview_binding BEFORE UPDATE ON mio_provider_voices FOR EACH ROW
      WHEN (OLD.preview_asset_id IS NULL) EXECUTE FUNCTION wait_preview_binding('${key}','${providerId}')`);
  const migration = applyVoicePreviewMigration(pool, assets, new FakeObjects(), plan, {
    stagingDirectory: fixture.staging,
    concurrency: 2,
  });
  let rotation: Promise<unknown> | undefined, voiceWrite: Promise<unknown> | undefined;
  try {
    await vi.waitFor(async () =>
      expect(
        (
          await pool.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [
            pid,
          ])
        ).rows,
      ).toHaveLength(2),
    );
    rotation = pool.query(
      'UPDATE mio_provider_configs SET credential_version=credential_version+1 WHERE id=$1',
      [providerId],
    );
    voiceWrite = pool.query('UPDATE mio_provider_voices SET name=$2 WHERE id=$1', [
      plan.entries[0]!.voiceRef,
      'concurrent name',
    ]);
    await vi.waitFor(async () => {
      const rows = (
        await pool.query(
          "SELECT query FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0 AND (query LIKE 'UPDATE mio_provider_configs SET credential_version=%' OR query LIKE 'UPDATE mio_provider_voices SET name=%')",
        )
      ).rows;
      expect(rows).toHaveLength(2);
    });
  } finally {
    await gate.query('SELECT pg_advisory_unlock($1)', [key]);
    gate.release();
    await Promise.all([migration, rotation, voiceWrite]);
    await pool.query(
      'DROP TRIGGER wait_preview_binding ON mio_provider_voices; DROP FUNCTION wait_preview_binding()',
    );
  }
  expect(await migration).toMatchObject({ bound: 2, failed: 0 });
  expect(
    (
      await pool.query(
        'SELECT count(*)::int AS n FROM mio_provider_voices WHERE provider_id=$1 AND preview_asset_id IS NOT NULL',
        [providerId],
      )
    ).rows[0].n,
  ).toBe(2);
});

function writeMp3(file: string, duration: number) {
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=300:sample_rate=32000',
      '-t',
      String(duration),
      '-c:a',
      'libmp3lame',
      file,
    ],
    { timeout: 10_000, stdio: 'ignore' },
  );
}

function audioProtection(objects: FakeObjects) {
  const domain = new AccountDomainStore(pool);
  const audio = createAudioStore(pool.query.bind(pool), (run) =>
    domain.transaction('voice-test', (client) => run(client.query.bind(client))),
  );
  const gc = createMediaAssetGc(
    new AccountDomainStore(assets),
    {
      head: objects.head.bind(objects),
      copy: async () => {},
      delete: async () => {},
      uploadUrl: () => '',
      downloadUrl: () => '',
    },
    [
      {
        type: 'audio',
        read: async (owner) => [
          { type: 'audio', id: owner, assetIds: await audio.gcAssetIds(owner) },
        ],
      },
    ],
    false,
  );
  return { audio, gc };
}

it('stages an actual long MP3, preserves the preview, and transfers the independent anchor after a provider bind interruption', async () => {
  const fixture = await stageFixture({ voiceA: 'voice-a.mp3' });
  writeMp3(join(fixture.source, 'voice-a.mp3'), 7);
  const options = { stagingDirectory: fixture.staging };
  const staged = await stageVoicePreviews({
    ...options,
    sourceManifest: fixture.manifest,
    sourceDirectory: fixture.source,
  });
  expect(staged.entries[0]?.durationMs).toBe(7000);
  expect(staged.entries[0]?.shortReference?.durationMs).toBe(4000);

  const ownerId = randomUUID(),
    secondOwnerId = randomUUID(),
    unregistered = randomUUID();
  const modelId = 'speech-voice-anchors-' + randomUUID();
  const provider = await createTarget(ownerId, modelId, ['voiceA']);
  await createTarget(secondOwnerId, modelId, ['voiceA', 'other']);
  await createTarget(unregistered, modelId, ['different']);
  const plans = await planAllVoicePreviewMigrations(pool, {
    ...options,
    modelId,
    whitelist: false,
  });
  expect(plans.map((plan) => plan.ownerId).sort()).toEqual([ownerId, secondOwnerId].sort());
  const plan = plans.find((target) => target.ownerId === ownerId)!;
  const [entry] = plan.entries;
  expect(entry!.reference?.assetId).not.toBe(entry!.assetId);
  const referenceId = entry!.reference!.assetId;
  const other = plans.find((target) => target.ownerId === secondOwnerId)!;
  expect(other.entries[0]!.reference!.assetId).not.toBe(referenceId);

  const objects = new FakeObjects();
  const { gc } = audioProtection(objects);
  const apply = () => applyVoicePreviewMigration(pool, assets, objects, plan, options);
  await pool.query('DELETE FROM mio_provider_voices WHERE id=$1', [entry!.voiceRef]);
  await expect(apply()).resolves.toEqual({
    bound: 0,
    existing: 0,
    uploaded: 2,
    reconciled: 0,
    failed: 1,
  });
  expect(await gc.inspect(ownerId, referenceId)).toBeNull();
  expect(
    (
      await assets.query('SELECT holder_type FROM mio_asset_holders WHERE asset_id=$1', [
        referenceId,
      ])
    ).rows,
  ).toEqual([{ holder_type: 'asset' }]);

  await pool.query(
    "INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,seen_seq) VALUES($1,$2,'system','voiceA','voiceA','[]',1)",
    [entry!.voiceRef, provider],
  );
  await expect(apply()).resolves.toEqual({
    bound: 1,
    existing: 0,
    uploaded: 0,
    reconciled: 1,
    failed: 0,
  });
  await expect(
    applyVoicePreviewMigration(pool, assets, objects, other, options),
  ).resolves.toMatchObject({ bound: 1, uploaded: 2 });
  await expect(
    deliverVoiceImportHolders(
      pool,
      assets,
      plans.flatMap((target) => target.entries.map((v) => v.voiceRef)),
    ),
  ).resolves.toEqual({ delivered: 2, pending: 0 });
  expect(
    (
      await assets.query(
        `SELECT a.owner_id,a.asset_kind,a.storage_class,a.content_type,h.holder_type,
      EXISTS(SELECT 1 FROM mio_storage_objects s WHERE s.object_key=a.raw_key AND s.owner_id=a.owner_id) AS charged
     FROM mio_assets a JOIN mio_asset_holders h ON h.owner_id=a.owner_id AND h.asset_id=a.id WHERE a.id=$1`,
        [referenceId],
      )
    ).rows,
  ).toEqual([
    {
      owner_id: ownerId,
      asset_kind: 'derived',
      storage_class: 'internal',
      content_type: 'audio/mpeg',
      holder_type: 'provider_voice',
      charged: false,
    },
  ]);
  expect(await gc.inspect(ownerId, referenceId)).toBeNull();
  await expect(apply()).resolves.toEqual({
    bound: 0,
    existing: 1,
    uploaded: 0,
    reconciled: 0,
    failed: 0,
  });
});

it('backfills a historical cloned audition without another supplier invocation and releases its anchor on voice deletion', async () => {
  const root = await temporaryRoot();
  const file = join(root, 'audition.mp3');
  writeMp3(file, 8);
  const bytes = await readFile(file);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const owner = randomUUID(),
    voiceRef = randomUUID(),
    preview = randomUUID();
  const provider = await createTarget(owner, 'historical-model-' + randomUUID(), []);
  const objects = new FakeObjects();
  const key = 'mio/raw/' + preview + '/voice-preview.mp3';
  const saved = await objects.putAudio(key, bytes, 'mp3', digest, new AbortController().signal);
  await new AssetStore(assets).publishAudio({
    assetId: preview,
    ownerId: owner,
    filename: 'voice-preview.mp3',
    contentType: 'audio/mpeg',
    sizeBytes: bytes.length,
    key,
    etag: saved.etag,
  });
  await pool.query(
    "INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,seen_seq,preview_asset_id) VALUES($1,$2,'voice_cloning','historical','historical','[]',1,$3)",
    [voiceRef, provider, preview],
  );
  const backfill = () => backfillClonedVoiceReferences(pool, assets, objects, owner);
  expect(await backfill()).toMatchObject({
    matched: 1,
    missing: 1,
    bound: 1,
    failed: 0,
    delivered: 1,
    pending: 0,
  });
  expect(await backfill()).toMatchObject({
    matched: 1,
    missing: 0,
    bound: 0,
    failed: 0,
    delivered: 0,
    pending: 0,
  });
  const [row] = (
    await pool.query(
      'SELECT preview_asset_id,video_reference_asset_id,video_reference_duration_ms FROM mio_provider_voices WHERE id=$1',
      [voiceRef],
    )
  ).rows;
  expect(row).toMatchObject({ preview_asset_id: preview, video_reference_duration_ms: 4000 });
  const referenceId = row.video_reference_asset_id;
  expect(referenceId).not.toBe(preview);
  expect(objects.uploads).toHaveLength(2);
  const { audio, gc } = audioProtection(objects);
  expect(await gc.inspect(owner, referenceId)).toBeNull();
  await audio.deleteVoice(owner, voiceRef);
  await audio.assetOutbox.deliver(
    new AssetStore(assets).applyAudioAssetEvent.bind(new AssetStore(assets)),
  );
  expect(await gc.inspect(owner, referenceId)).toMatchObject({
    assetId: referenceId,
    ownerId: owner,
  });
});

it('plans and supplies a verified system identity to a new account without reviving an inactive identity', async () => {
  const fixture = await stageFixture({ verified: 'verified.mp3' });
  writeMp3(join(fixture.source, 'verified.mp3'), 3.5);
  const modelId = 'shared-system-audio-' + randomUUID();
  const [source, newcomer, inactive, wrongModel] = Array.from({ length: 4 }, () =>
    randomUUID(),
  ) as [string, string, string, string];
  const sourceProvider = await createTarget(source, modelId, ['verified']);
  await pool.query(
    "UPDATE mio_provider_voices SET registration_evidence='observed fixture sound' WHERE provider_id=$1",
    [sourceProvider],
  );
  await createTarget(newcomer, modelId, []);
  const inactiveProvider = await createTarget(inactive, modelId, ['verified']);
  await pool.query('UPDATE mio_provider_voices SET present=false WHERE provider_id=$1', [
    inactiveProvider,
  ]);
  await createTarget(wrongModel, modelId + '-different', []);
  const options = { modelId, stagingDirectory: fixture.staging, whitelist: false };
  await stageVoicePreviews({
    ...options,
    sourceManifest: fixture.manifest,
    sourceDirectory: fixture.source,
  });
  const plans = await planAllVoicePreviewMigrations(pool, options);
  expect(plans.map((plan) => plan.ownerId).sort()).toEqual([source, newcomer].sort());
  const newPlan = plans.find((plan) => plan.ownerId === newcomer)!;
  const [identity] = newPlan.registrations;
  expect(identity).toMatchObject({ upstreamId: 'verified' });
  expect(newPlan.entries).toEqual([]);
  const config = {
    databaseURL: database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'preview-fixture',
  };
  const provider = await createProviderStore(config);
  try {
    await expect(
      provider.registerSystemVoice(
        {
          ownerId: newcomer,
          modelRef: 'onelink:model:' + newPlan.modelKey,
          upstreamId: identity!.upstreamId,
          name: identity!.name,
        },
        true,
        true,
      ),
    ).resolves.toMatchObject({ exists: false, voiceRef: expect.any(String) });
    const bound = await planAllVoicePreviewMigrations(pool, options);
    const objects = new FakeObjects();
    for (const plan of bound)
      await expect(
        applyVoicePreviewMigration(pool, assets, objects, plan, options),
      ).resolves.toMatchObject({ bound: 1, uploaded: 1, failed: 0 });
    const voiceRefs = bound.flatMap((plan) => plan.entries.map((entry) => entry.voiceRef));
    await expect(deliverVoiceImportHolders(pool, assets, voiceRefs)).resolves.toMatchObject({
      delivered: 2,
      pending: 0,
    });
    expect(new Set(bound.flatMap((plan) => plan.entries.map((entry) => entry.assetId))).size).toBe(
      2,
    );
    expect(
      (
        await pool.query('SELECT present FROM mio_provider_voices WHERE provider_id=$1', [
          inactiveProvider,
        ])
      ).rows,
    ).toEqual([{ present: false }]);
    expect(
      (
        await pool.query(
          'SELECT count(*)::integer AS count FROM mio_provider_model_verifications WHERE provider_id=$1',
          [newPlan.providerId],
        )
      ).rows[0]?.count,
    ).toBe(0);
    const rerun = await planAllVoicePreviewMigrations(pool, options);
    expect(
      rerun.every(
        (plan) => plan.registrations.length === 0 && plan.entries[0]?.referenceAlreadyBound,
      ),
    ).toBe(true);
  } finally {
    await provider.close();
  }
});

it('reports work still needed for a bound preview without its short reference in both CLI previews', async () => {
  const fixture = await stageFixture({ source: 'bound-preview.mp3' });
  writeMp3(join(fixture.source, 'bound-preview.mp3'), 3);
  const stagingDirectory = fixture.staging;
  await stageVoicePreviews({
    stagingDirectory,
    sourceManifest: fixture.manifest,
    sourceDirectory: fixture.source,
  });
  const ownerId = randomUUID(),
    modelId = 'upgrade-preview-' + randomUUID();
  const providerId = await createTarget(ownerId, modelId, ['source']);
  await pool.query('UPDATE mio_provider_voices SET preview_asset_id=$2 WHERE provider_id=$1', [
    providerId,
    randomUUID(),
  ]);
  vi.stubEnv('MIO_PROVIDERS_DATABASE_URL', database.url);
  vi.stubEnv('MIO_PROVIDERS_MASTER_KEY', randomBytes(32).toString('base64'));
  vi.stubEnv('MIO_PROVIDERS_MASTER_KEY_ID', 'fixture');
  vi.stubEnv('MIO_ASSETS_DATABASE_URL', assetDatabase.url);
  vi.stubEnv('MIO_PROVIDERS_CATALOG_WHITELIST', 'false');
  vi.stubEnv('MIO_ADMIN_ENABLED', 'false');
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const args = ['--model-id', modelId, '--staging-directory', stagingDirectory];
  try {
    await expect(runVoicePreviewImport([...args, '--owner-id', ownerId])).resolves.toBe(0);
    await expect(runVoicePreviewImport([...args, '--all-owners'])).resolves.toBe(0);
    expect(output.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        alreadyBound: 1,
        pending: 1,
        pendingShortReferences: 1,
        writes: 0,
      }),
      expect.objectContaining({
        alreadyBound: 1,
        pending: 1,
        pendingShortReferences: 1,
        writes: 0,
      }),
    ]);
  } finally {
    output.mockRestore();
    vi.unstubAllEnvs();
  }
});

it('rejects a version 1 stage and loads the same files with a version 2 manifest', async () => {
  const fixture = await stageFixture({ source: 'old.mp3' });
  const manifest = await fixture.stage();
  const path = join(fixture.staging, 'manifest.json');
  await writeFile(path, JSON.stringify({ ...manifest, version: 1 }));
  await expect(loadStagedVoicePreviews(fixture.staging)).rejects.toThrow(
    'VOICE_PREVIEW_MANIFEST_INVALID',
  );
  await expect(fixture.stage()).resolves.toEqual(manifest);
  await expect(loadStagedVoicePreviews(fixture.staging)).resolves.toEqual(manifest);
});

it('drops the new anchor when a saved clone is deleted between upload and binding', async () => {
  const root = await temporaryRoot();
  const audition = join(root, 'source.mp3');
  writeMp3(audition, 8);
  const bytes = await readFile(audition),
    digest = createHash('sha256').update(bytes).digest('hex');
  const owner = randomUUID(),
    voiceRef = randomUUID(),
    preview = randomUUID();
  const provider = await createTarget(owner, 'concurrent-clone-' + randomUUID(), []);
  const objects = new FakeObjects(),
    store = new AssetStore(assets);
  const key = 'mio/raw/' + preview + '/voice-preview.mp3';
  const saved = await objects.putAudio(key, bytes, 'mp3', digest, new AbortController().signal);
  await store.publishAudio({
    assetId: preview,
    ownerId: owner,
    filename: 'voice-preview.mp3',
    contentType: 'audio/mpeg',
    sizeBytes: bytes.length,
    key,
    etag: saved.etag,
  });
  await store.applyAudioAssetEvent(randomUUID(), {
    ownerId: owner,
    holders: [{ holderType: 'audio_record', holderId: randomUUID(), assetIds: [preview] }],
    bootstrapAssetIds: [preview],
  });
  await pool.query(
    "INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,seen_seq,preview_asset_id) VALUES($1,$2,'voice_cloning','old-concurrent','old-concurrent','[]',1,$3)",
    [voiceRef, provider, preview],
  );
  const { audio, gc } = audioProtection(objects);
  const put = objects.putAudio.bind(objects);
  vi.spyOn(objects, 'putAudio').mockImplementationOnce(async (...args) => {
    const uploaded = await put(...args);
    await audio.deleteVoice(owner, voiceRef);
    return uploaded;
  });
  const report = await backfillClonedVoiceReferences(pool, assets, objects, owner);
  expect(report).toMatchObject({ bound: 0, obsolete: 1, failed: 0, pending: 0 });
  const anchor = objects.uploads[1]!.split('/')[2]!;
  expect(await gc.inspect(owner, anchor)).toMatchObject({ assetId: anchor, ownerId: owner });
  expect(await gc.inspect(owner, preview)).toBeNull();
  expect(
    (
      await pool.query('SELECT video_reference_asset_id FROM mio_provider_voices WHERE id=$1', [
        voiceRef,
      ])
    ).rows,
  ).toEqual([{ video_reference_asset_id: null }]);
});

it('distinguishes changed official COS objects from storage failures on read', async () => {
  const file = { key: 'preview.mp3', etag: 'original', sizeBytes: 3, sha256: 'unused' };
  const readAudio = vi.fn<FakeObjects['readAudio']>();
  for (const error of [{ statusCode: 412 }, new AssetError(409, 'ASSET_SIZE_MISMATCH')]) {
    readAudio.mockRejectedValueOnce(error);
    await expect(readOfficialAudio({ readAudio }, file)).rejects.toMatchObject({
      status: 503,
      code: 'AUDIO_INPUT_CHANGED',
    });
  }
  readAudio.mockRejectedValueOnce(new MissingObjectError());
  await expect(readOfficialAudio({ readAudio }, file)).rejects.toMatchObject({
    status: 503,
    code: 'AUDIO_STORAGE_UNAVAILABLE',
  });
});

it('keeps official recordings in private storage and materializes a versioned private sample only for the requesting owner', async () => {
  const root = await temporaryRoot();
  const objects = new FakeObjects();
  const { audio } = audioProtection(objects);
  const store = new AssetStore(assets);
  const inspect = async (
    { jobId, purpose, ...object }: AudioInspectionInput,
    signal = AbortSignal.timeout(30000),
  ) => {
    const command = parseAudioInspectCommandV1({
      version: 1,
      type: 'audio.inspect.request',
      profile: AUDIO_INSPECT_PROFILE,
      messageId: randomUUID(),
      inspectionId: randomUUID(),
      jobId,
      purpose,
      input: object,
    });
    const input = paths(root, command.inspectionId).input;
    await writeFile(input, objects.objects.get(object.key)!.bytes);
    const result = await inspectAudio(root, command, null, signal);
    const assetId = object.videoReferenceAssetId;
    if (!assetId || result.durationMs <= 5000) return result;
    const output = join(root, randomUUID() + '.mp3');
    const cut = await makeVoiceReference(input, output, result.durationMs, signal);
    const { etag } = await objects.putAudio(
      audioVideoReferenceKey(assetId),
      await readFile(output),
      'mp3',
      cut.sha256,
      signal,
    );
    return {
      ...result,
      videoReference: {
        assetId,
        durationMs: cut.durationMs,
        etag,
        sha256: cut.sha256,
        sizeBytes: cut.size,
      },
    };
  };
  const path = join(root, 'test.mp3');
  writeMp3(path, 7);
  const mp3 = await readFile(path);
  const cut = await prepareOfficialPreview(objects, { inspect }, mp3);
  expect(cut.sample?.durationMs).toBe(4000);
  expect(cut.preview.key).not.toBe(cut.sample!.key);
  expect(objects.objects.get(cut.preview.key)!.bytes).toEqual(mp3);
  const rendered = join(root, 'cut.mp3');
  await writeFile(rendered, objects.objects.get(cut.sample!.key)!.bytes);
  expect(await inspectAudioFile(rendered, 'output', AbortSignal.timeout(10000))).toMatchObject({
    format: 'mp3',
    durationMs: 4000,
  });
  writeMp3(path, 1);
  const tiny = await prepareOfficialPreview(objects, { inspect }, await readFile(path));
  expect(tiny.sample).toBeNull();
  writeMp3(path, 3);
  const short = await prepareOfficialPreview(objects, { inspect }, await readFile(path));
  expect(short.sample).toEqual(short.preview);
  expect(objects.objects.size).toBe(4);
  const originalCount = objects.objects.size;
  const owners = [randomUUID(), randomUUID()];
  const voice = randomUUID(),
    model = randomUUID();
  const providers = await Promise.all(owners.map((owner) => createTarget(owner, model, [voice])));
  const {
    rows: [official],
  } = await pool.query<{ id: string }>(
    `INSERT INTO mio_official_voices(upstream_id,name,published,preview_version,
      preview_key,preview_sha256,preview_etag,preview_size,preview_duration_ms,
      sample_key,sample_sha256,sample_etag,sample_size,sample_duration_ms)
       VALUES($1,'样本',true,gen_random_uuid(),$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [
      voice,
      ...[cut.preview, cut.sample!].flatMap((x) => [
        x.key,
        x.sha256,
        x.etag,
        x.sizeBytes,
        x.durationMs,
      ]),
    ],
  );
  const ids = await Promise.all(
    providers.map(
      async (provider) =>
        (
          await pool.query<{ id: string }>(
            'UPDATE mio_provider_voices SET official_voice_id=$1 WHERE provider_id=$2 RETURNING id',
            [official!.id, provider],
          )
        ).rows[0]!.id,
    ),
  );
  const read = async (index: number) =>
    officialVoiceReferences(audio, store, objects, owners[index]!, ids, AbortSignal.timeout(10000));
  const first = await read(0);
  expect(first.size).toBe(1);
  expect(first.get(ids[0]!)).toMatchObject({ state: 'ready', durationMs: 4000 });
  expect(await read(0)).toEqual(first);
  expect(objects.objects.size).toBe(originalCount + 1);
  const second = await read(1);
  expect(second.size).toBe(1);
  expect(second.get(ids[1]!)).not.toEqual(first.get(ids[0]!));
  expect(objects.privateKeys.size).toBe(originalCount + 2);
  await pool.query(
    `UPDATE mio_official_voices SET preview_key=$2,preview_etag=$3,preview_sha256=$4,preview_size=$5,preview_duration_ms=$6,
      preview_version=gen_random_uuid(),sample_key=NULL,sample_etag=NULL,sample_sha256=NULL,sample_size=NULL,sample_duration_ms=NULL WHERE id=$1`,
    [
      official!.id,
      tiny.preview.key,
      tiny.preview.etag,
      tiny.preview.sha256,
      tiny.preview.sizeBytes,
      tiny.preview.durationMs,
    ],
  );
  expect((await read(0)).get(ids[0]!)).toEqual({ state: 'missing_sample' });
  await pool.query('UPDATE mio_official_voices SET published=false WHERE id=$1', [official!.id]);
  expect((await read(1)).size).toBe(0);
  expect(objects.privateKeys.size).toBe(originalCount + 2);
}, 30000);
