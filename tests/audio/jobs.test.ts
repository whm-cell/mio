import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { authDatabase } from '../support/auth-database.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { createOwnerWork } from '../../src/account-deletion/owner-work.ts';
import { audioSchemaSQL, checkAudioSchema } from '../../src/audio/jobs/schema.ts';
import { checkProviderSchema, providerSchemaSQL } from '../../src/providers/schema.ts';
import {
  deleteProviderAccount,
  revokeDeletedAccount,
} from '../../src/providers/account-deletion.ts';
import { createAssetGc } from '../../src/assets/gc.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { createProviderService } from '../../src/providers/service.ts';
import * as execution from '../../src/audio/jobs/execution.ts';
import { createAudioJobService, decodeAudioCreate } from '../../src/audio/jobs/service.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { submitAudio } from '../../src/integrations/onelink/audio.ts';
import type { downloadAudio } from '../../src/integrations/onelink/audio.ts';
import type { AudioJobRow } from '../../src/audio/jobs/store.ts';
import { AudioError, audioText } from '../../src/audio/contracts.ts';
import { VoiceError } from '../../src/audio/voices/contracts.ts';
import { ProviderError } from '../../src/providers/contracts.ts';
import { AUDIO_INSPECT_PROFILE } from '@mio/compute-contracts';
import type { AudioInspectionInput, AudioInspection } from '@mio/compute-contracts';
import { AudioMediaError, createAudioMediaClient } from '../../src/audio/media.ts';
import { enqueueAudioAssetEvent } from '../../src/audio/jobs/asset-outbox.ts';
import { createAudioHandler } from '../../src/audio/http.ts';
import { VOICE_PREVIEW_TEXT } from '../../src/audio/workbench.ts';
import { inspectAudio, paths } from '../../compute/src/adapters/media.ts';
import { listenLoopback } from '../support/http-server.ts';
import { withLocalTestBroker } from '../support/local-broker-fixture.ts';

const parameters = { speed: 1, volume: 1, pitch: 0, format: 'wav' as const };
const capabilities = {
  speed: { min: 0.5, max: 2, default: 1 },
  volume: { min: 0.01, max: 10, default: 1 },
  pitch: { min: -12, max: 12, default: 0 },
  formats: ['wav', 'mp3'],
  defaultFormat: 'wav',
  textMaxCodePoints: 10000,
  textMaxBytes: 81920,
  sampleMaxBytes: 20971520,
  sampleMinSeconds: 10,
  sampleMaxSeconds: 300,
};
let database: Awaited<ReturnType<typeof authDatabase>>,
  assetDatabase: Awaited<ReturnType<typeof authDatabase>>,
  pool: Pool,
  assetPool: Pool;
const cleanup: (() => Promise<void>)[] = [];
beforeAll(async () => {
  database = await authDatabase();
  assetDatabase = await authDatabase();
  pool = new Pool({ connectionString: database.url });
  assetPool = new Pool({ connectionString: assetDatabase.url });
  await assetPool.query(assetSchemaSQL);
  await pool.query(providerSchemaSQL);
  await pool.query(providerSchemaSQL);
}, 30000);
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
afterAll(async () => {
  await pool?.end();
  await assetPool?.end();
  await database?.close();
  await assetDatabase?.close();
});
it('requires the audio error column and its text OID before accepting the provider schema', async () => {
  await pool.query('ALTER TABLE mio_audio_jobs DROP COLUMN error_message');
  await expect(checkAudioSchema(pool)).rejects.toThrow('error_message');
  await pool.query(audioSchemaSQL);
  await checkAudioSchema(pool);
  await pool.query('ALTER TABLE mio_audio_jobs ALTER COLUMN error_message TYPE varchar');
  await expect(checkAudioSchema(pool)).rejects.toThrow('incompatible audio task columns');
  await pool.query('ALTER TABLE mio_audio_jobs ALTER COLUMN error_message TYPE text');
  await checkAudioSchema(pool);
});

async function providerFixture(
  modelId: string,
  allowedSampleTypes = ['audio/mpeg', 'audio/wav', 'audio/mp4'],
) {
  const otherModelId = 'audio-other-' + randomUUID(),
    config = { databaseURL: database.url, masterKey: randomBytes(32), masterKeyId: 'audio-test' };
  const store = await createProviderStore(config),
    actor = { userId: randomUUID(), sessionId: 'synthetic-session' };
  const providers = createProviderService(store, config, async () =>
    Response.json({ data: [{ id: modelId }, { id: otherModelId }] }),
  );
  await providers.save(actor, 0, 'synthetic-audio-key');
  await providers.discover(actor);
  const common = {
    rawModelId: modelId,
    vendor: 'minimax',
    classification: 'voice',
    sourceKind: 'protocol-reference',
    source: 'deterministic gateway fixture',
    sourceVersion: '2026-11-19',
  };
  await store.importRoutes([
    {
      ...common,
      operation: 'audio.voices.list',
      driver: 'minimax-voices',
      submitPath: '/minimax/v1/get_voice',
    },
    {
      ...common,
      operation: 'audio.tts',
      driver: 'minimax-tts',
      submitPath: '/minimax/v1/t2a_v2',
      paramSpec: capabilities,
    },
    {
      ...common,
      rawModelId: otherModelId,
      operation: 'audio.tts',
      driver: 'minimax-tts',
      submitPath: '/minimax/v1/t2a_v2',
      paramSpec: capabilities,
    },
    {
      ...common,
      operation: 'audio.clone',
      driver: 'minimax-clone',
      submitPath: '/minimax/v1/t2a_pro/voice_clone',
      paramSpec: { ...capabilities, allowedSampleTypes },
    },
  ]);
  const models = await providers.listAudioModels(actor, 'tts');
  const modelRef = models.find((model) => model.modelId === modelId)!.modelRef;
  const otherModelRef = models.find((model) => model.modelId === otherModelId)!.modelRef;
  await pool.query(
    `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq,registration_model_key,registration_evidence)
     SELECT c.id,'system','fixture-voice','测试音色','[]'::jsonb,1,m.model_key,'test fixture'
     FROM mio_provider_configs c JOIN mio_provider_models m ON m.provider_id=c.id
     WHERE c.owner_id=$1 AND m.raw_model_id=$2`,
    [actor.userId, modelId],
  );
  const voiceRef = (await providers.voices.list(actor.userId, new URLSearchParams())).items[0]!
    .voiceRef;
  return { actor, providers, modelRef, otherModelRef, voiceRef, config };
}

async function expireAudioLease(job: AudioJobRow) {
  const expired = await pool.query(
    "UPDATE mio_audio_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1 AND lease_id=$2",
    [job.id, job.lease_id],
  );
  expect(expired.rowCount).toBe(1);
}

it('migrates a queued d0e344b0 workbench job twice without rewriting it or authorizing segments', async () => {
  const { actor, providers, modelRef, voiceRef, config } = await providerFixture(
    'audio-legacy-' + randomUUID(),
  );
  cleanup.push(() => providers.close());
  const store = providers.audioStore;
  const admission = await providers.snapshotAudio(actor, modelRef, 'tts');
  expect(admission.capabilities).toEqual({
    ...capabilities,
    voiceModify: null,
    emotions: [],
    textMarkers: { pause: false, interjections: [], segmentedEmotion: false },
  });
  const id = randomUUID(),
    requestId = randomUUID(),
    assetId = randomUUID(),
    text = '旧版整段。';
  // d0e344b0 createTts froze the defaults but hashed the caller's sorted, parameterless body.
  const digest = createHash('sha256')
    .update(JSON.stringify(['tts', { mode: 'standard', modelRef, requestId, text, voiceRef }]))
    .digest('hex');
  const input = {
    modelRef,
    voiceRef,
    upstreamVoiceId: 'fixture-voice',
    voiceName: '测试音色',
    voiceSource: 'system',
    text,
    mode: 'standard',
    parameters,
    source: 'workbench',
  };
  await pool.query('ALTER TABLE mio_audio_jobs DROP COLUMN segment_progress');
  const {
    rows: [old],
  } = await pool.query<{ version: string }>(
    `INSERT INTO mio_audio_jobs(id,owner_id,request_id,digest,kind,status,input,admission,output_asset_id,output_key,voice_ref)
     VALUES($1,$2,$3,$4,'tts','queued',$5,$6,$7,$8,NULL) RETURNING xmin::text AS version`,
    [
      id,
      actor.userId,
      requestId,
      digest,
      input,
      admission,
      assetId,
      `mio/raw/${assetId}/${randomUUID()}`,
    ],
  );
  await expect(createProviderStore(config).then((candidate) => candidate.close())).rejects.toThrow(
    'PROVIDER_SCHEMA: run providers:migrate',
  );
  await expect(checkProviderSchema(pool)).rejects.toThrow('segment_progress');
  for (let pass = 0; pass < 2; pass++) {
    await pool.query(providerSchemaSQL);
    await checkProviderSchema(pool);
    expect(
      (
        await pool.query(
          'SELECT xmin::text AS version,segment_progress IS NULL AS untouched FROM mio_audio_jobs WHERE id=$1',
          [id],
        )
      ).rows,
    ).toEqual([{ version: old!.version, untouched: true }]);
  }
  expect(
    (
      await pool.query(
        `SELECT data_type,is_nullable,column_default FROM information_schema.columns
       WHERE table_schema=current_schema() AND table_name='mio_audio_jobs' AND column_name='segment_progress'`,
      )
    ).rows,
  ).toEqual([{ data_type: 'jsonb', is_nullable: 'YES', column_default: null }]);
  const receipt = await store.request(actor.userId, requestId);
  expect(receipt).toMatchObject({ id, digest, status: 'queued', input: { text, parameters } });
  expect(receipt!.capabilities).not.toHaveProperty('supportsSegmentedSynthesis');
  const job = (await store.claim())!;
  expect(job.id).toBe(id);
  expect(job.input).toEqual(input);
  expect(job.segment_progress).toBeNull();
  await store.beginSubmission(job);
  await expireAudioLease(job);
  expect(await store.claim()).toBeUndefined();
  expect(await store.owned(actor.userId, id)).toMatchObject({
    status: 'unknown',
    error_code: 'AUDIO_SUBMIT_UNKNOWN',
    has_output: false,
  });
});

it('rejects a segment progress column with the wrong JSON OID', async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'ALTER TABLE mio_audio_jobs ALTER COLUMN segment_progress TYPE json USING segment_progress::json',
    );
    await expect(checkProviderSchema(client)).rejects.toThrow('incompatible audio task columns');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

function segmentedInput(modelRef: string, voiceRef: string) {
  return {
    requestId: randomUUID(),
    modelRef,
    voiceRef,
    mode: 'standard' as const,
    segments: [
      { text: '你好', emotion: 'happy' },
      { text: '再见', emotion: 'sad' },
    ],
    parameters: { ...parameters, format: 'mp3' as const },
  };
}

it('rejects segments from the legacy tool and an unsupported workbench model before admission', async () => {
  await withLocalTestBroker(async ({ appBrokerUrl, userA, userB }) => {
    for (const [modelId, origin, code] of [
      ['speech-2.8-turbo', undefined, 'BODY_INVALID'],
      ['audio-basic-' + randomUUID(), { source: 'workbench' }, 'AUDIO_PARAMETERS_INVALID'],
    ] as const) {
      const { actor, providers, modelRef, voiceRef } = await providerFixture(modelId);
      cleanup.push(() => providers.close());
      const gateway = vi.fn<typeof fetch>(async () => new Response(null, { status: 400 }));
      const unexpected = () => {
        throw new Error('Unexpected storage I/O before admission');
      };
      const jobs = createAudioJobService(
        providers.audioStore,
        providers,
        {
          uploadUrl: unexpected,
          downloadUrl: unexpected,
          copy: unexpected,
          delete: unexpected,
          head: unexpected,
          readAudio: unexpected,
          putAudio: unexpected,
        },
        createAudioMediaClient({
          brokerURL: appBrokerUrl,
          brokerUser: userA,
          expectedResultUser: userB,
        }),
        new AssetStore(assetPool),
        {
          submit: (admission, key, input, signal) =>
            submitAudio(admission, key, input, signal, gateway),
        },
      );
      try {
        const body = segmentedInput(modelRef, voiceRef);
        await expect(jobs.create(actor, body, origin)).rejects.toMatchObject({ status: 400, code });
        expect(
          (await pool.query('SELECT 1 FROM mio_audio_jobs WHERE owner_id=$1', [actor.userId]))
            .rowCount,
        ).toBe(0);
        expect(gateway).not.toHaveBeenCalled();
      } finally {
        await jobs.close();
      }
    }
  });
}, 90_000);

async function claimSegmentedJob(confirmed = 0, count = 2) {
  const { actor, providers, modelRef, voiceRef } = await providerFixture('speech-2.8-turbo');
  cleanup.push(() => providers.close());
  const store = providers.audioStore;
  const admission = await providers.snapshotAudio(actor, modelRef, 'tts');
  expect(admission.capabilities.supportsSegmentedSynthesis).toBe(true);
  const voice = await providers.resolveAudioVoice(actor.userId, voiceRef, admission);
  const body = segmentedInput(modelRef, voiceRef);
  body.segments = Array.from({ length: count }, (_, i) => body.segments[i % 2]!);
  const { requestId, ...input } = body;
  const { hash, text } = decodeAudioCreate(body, 'workbench');
  const receipt = await store.create(
    actor.userId,
    requestId,
    hash,
    'tts',
    {
      ...input,
      source: 'workbench',
      text,
      upstreamVoiceId: voice.upstream_id!,
      voiceName: voice.name,
      voiceSource: voice.source,
    },
    admission,
  );
  expect(receipt.created).toBe(true);
  expect(receipt.job).not.toHaveProperty('segment_progress');
  const job = (await store.claim())!;
  expect(job.id).toBe(receipt.job.id);
  expect(job.input).toMatchObject({
    ...input,
    text: body.segments.map((entry) => entry.text).join(''),
  });
  expect(job.segment_progress).toEqual({
    intent: null,
    confirmed: 0,
    parts: body.segments.map(() => ({ assetId: expect.any(String), key: expect.any(String) })),
    outputKey: expect.any(String),
    manifestKey: expect.any(String),
  });
  const keys = [
    ...job.segment_progress!.parts.map((part) => part.key),
    job.segment_progress!.outputKey!,
    job.segment_progress!.manifestKey!,
  ];
  expect(new Set([...keys, job.output_key]).size).toBe(count + 3);
  for (let index = 0; index < confirmed; index++) {
    await store.beginSegment(job, index);
    expect(await store.confirmSegment(job, index)).toBe(false);
  }
  return { store, job, keys };
}

async function segmentState(job: AudioJobRow) {
  return (
    await pool.query(
      `SELECT status,segment_progress,cancel_requested,lease_id,error_code,record_id,
       output_bytes IS NULL AND output_url IS NULL AS no_output FROM mio_audio_jobs WHERE id=$1`,
      [job.id],
    )
  ).rows[0];
}

it('assigns a private manifest once when claiming a queued legacy segment plan', async () => {
  const { store, job } = await claimSegmentedJob();
  await pool.query(
    "UPDATE mio_audio_jobs SET segment_progress=segment_progress-'manifestKey',lease_until=NULL,lease_id=NULL WHERE id=$1",
    [job.id],
  );
  const claimed = (await store.claim())!;
  const key = claimed.segment_progress!.manifestKey;
  expect(key).toMatch(/^mio\/raw\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/);
  expect(claimed.segment_progress).toEqual({ ...job.segment_progress, manifestKey: key });
  await expireAudioLease(claimed);
  const next = (await store.claim())!;
  expect(next.segment_progress).toEqual(claimed.segment_progress);
  await store.cancel(job.owner_id, job.id);
});

const leaseLost = { status: 409, code: 'AUDIO_LEASE_LOST' };
it.each([0, 1])('blocks intent %i when cancellation commits first', async (index) => {
  const { store, job } = await claimSegmentedJob(index);
  await store.cancel(job.owner_id, job.id);
  await expect(store.beginSegment(job, index)).rejects.toMatchObject(leaseLost);
  if (index === 1) await expireAudioLease(job);
  expect(await store.claim()).toBeUndefined();
  expect(await segmentState(job)).toMatchObject({
    status: 'cancelled',
    cancel_requested: true,
    lease_id: null,
    no_output: true,
    record_id: null,
    segment_progress: { ...job.segment_progress, confirmed: index, intent: null },
  });
});

it('accounts for a late success after cancellation without granting another intent', async () => {
  const { store, job } = await claimSegmentedJob();
  await store.beginSegment(job, 0);
  await store.cancel(job.owner_id, job.id);
  expect(await store.confirmSegment(job, 0)).toBe(true);
  await expect(store.beginSegment(job, 1)).rejects.toMatchObject(leaseLost);
  await store.defer({ ...job, status: 'submitted' }, 'failed', 'AUDIO_CANCELLED', null);
  expect(await segmentState(job)).toMatchObject({
    status: 'cancelled',
    no_output: true,
    lease_id: null,
    segment_progress: { confirmed: 1, intent: null },
  });
  expect(await store.claim()).toBeUndefined();
});

it('grants one concurrent intent, requires its matching acknowledgement and stops at the plan boundary', async () => {
  const { store, job } = await claimSegmentedJob();
  await expect(store.beginSubmission(job)).rejects.toMatchObject(leaseLost);
  await expect(store.beginSegment(job, 1)).rejects.toMatchObject(leaseLost);
  await expect(store.confirmSegment(job, 0)).rejects.toMatchObject(leaseLost);
  const race = async (index: number) => {
    const attempts = await Promise.allSettled([
      store.beginSegment(job, index),
      store.beginSegment(job, index),
    ]);
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    expect(attempts).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining(leaseLost),
    });
  };
  await race(0);
  await expect(store.confirmSegment(job, 1)).rejects.toMatchObject(leaseLost);
  await expect(store.beginSegment(job, 1)).rejects.toMatchObject(leaseLost);
  expect(await segmentState(job)).toMatchObject({
    status: 'submitted',
    segment_progress: { intent: 0, confirmed: 0 },
    no_output: true,
  });
  await store.confirmSegment(job, 0);
  await expect(store.confirmSegment(job, 0)).rejects.toMatchObject(leaseLost);
  await expect(store.beginSegment(job, 0)).rejects.toMatchObject(leaseLost);
  await expect(store.checkpoint(job, { bytes: Buffer.from('partial') })).rejects.toMatchObject(
    leaseLost,
  );
  await race(1);
  await store.confirmSegment(job, 1);
  await expect(store.beginSegment(job, 2)).rejects.toMatchObject(leaseLost);
  await store.defer(
    { ...job, status: 'submitted' },
    'failed',
    'AUDIO_COMPOSITION_UNAVAILABLE',
    null,
  );
  expect(await segmentState(job)).toMatchObject({
    status: 'failed',
    error_code: 'AUDIO_COMPOSITION_UNAVAILABLE',
    segment_progress: { ...job.segment_progress, confirmed: 2, intent: null },
    no_output: true,
  });
  expect(await store.claim()).toBeUndefined();
});

it('rejects a late checkpoint even with every segment confirmed', async () => {
  const { store, job } = await claimSegmentedJob(2);
  await expireAudioLease(job);
  await expect(store.checkpoint(job, { bytes: Buffer.from('late') })).rejects.toMatchObject(
    leaseLost,
  );
  expect(await store.claim()).toBeUndefined();
  expect(await segmentState(job)).toMatchObject({
    status: 'failed',
    no_output: true,
    record_id: null,
    lease_id: null,
    segment_progress: { confirmed: 2, intent: null },
  });
});

it.each([0, 1])(
  'keeps unacknowledged intent %i unknown after lease expiry and repeated recovery',
  async (index) => {
    const { store, job } = await claimSegmentedJob(index);
    await store.beginSegment(job, index);
    if (index === 1) await store.cancel(job.owner_id, job.id);
    await expireAudioLease(job);
    await expect(store.confirmSegment(job, index)).rejects.toMatchObject(leaseLost);
    expect(await store.claim()).toBeUndefined();
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(store.recover(job.owner_id, job.id)).rejects.toMatchObject({
        status: 409,
        code: 'AUDIO_SUBMIT_UNKNOWN',
      });
      await expect(store.beginSegment(job, index)).rejects.toMatchObject(leaseLost);
      expect(await store.claim()).toBeUndefined();
    }
    expect(await segmentState(job)).toMatchObject({
      status: 'unknown',
      error_code: 'AUDIO_SUBMIT_UNKNOWN',
      record_id: null,
      no_output: true,
      lease_id: null,
      segment_progress: { ...job.segment_progress, confirmed: index, intent: index },
    });
    expect(
      (await pool.query('SELECT 1 FROM mio_audio_creation_outbox WHERE job_id=$1', [job.id]))
        .rowCount,
    ).toBe(0);
  },
);

it('fences a replaced lease, then expires a confirmed segment without retrying or publishing it', async () => {
  const { store, job: old } = await claimSegmentedJob();
  await expireAudioLease(old);
  const job = (await store.claim())!;
  expect(job.id).toBe(old.id);
  expect(job.lease_id).not.toBe(old.lease_id);
  await expect(store.beginSegment(old, 0)).rejects.toMatchObject(leaseLost);
  await store.beginSegment(job, 0);
  await expect(store.confirmSegment(old, 0)).rejects.toMatchObject(leaseLost);
  await store.confirmSegment(job, 0);
  await expireAudioLease(job);
  await expect(store.beginSegment(job, 1)).rejects.toMatchObject(leaseLost);
  await store.defer({ ...job, status: 'submitted' }, 'unknown', 'AUDIO_SUBMIT_UNKNOWN', null);
  expect(await segmentState(job)).toMatchObject({
    status: 'submitted',
    lease_id: job.lease_id,
    segment_progress: { intent: null, confirmed: 1 },
  });
  expect(await store.claim()).toBeUndefined();
  expect(await segmentState(job)).toMatchObject({
    status: 'failed',
    error_code: 'AUDIO_PROCESSING_UNAVAILABLE',
    lease_id: null,
    no_output: true,
    segment_progress: { ...job.segment_progress, confirmed: 1, intent: null },
  });
  expect((await store.recover(job.owner_id, job.id)).status).toBe('failed');
  expect(await store.claim()).toBeUndefined();
});

it('renews each live intent and confirmation across more than one lease without shortening it', async () => {
  const { store, job } = await claimSegmentedJob();
  const age = async () => {
    // Advance two controlled 20 minute windows while the lease is still valid.
    const elapsed = await pool.query(
      "UPDATE mio_audio_jobs SET lease_until=lease_until-interval '20 minutes' WHERE id=$1 AND lease_id=$2",
      [job.id, job.lease_id],
    );
    expect(elapsed.rowCount).toBe(1);
  };
  const lease = async () =>
    (
      await pool.query(
        "SELECT lease_until, lease_until >= clock_timestamp()+interval '29 minutes 55 seconds' AS renewed FROM mio_audio_jobs WHERE id=$1",
        [job.id],
      )
    ).rows[0];
  await age();
  await store.beginSegment(job, 0);
  expect((await lease()).renewed).toBe(true);
  await age();
  expect(await store.confirmSegment(job, 0)).toBe(false);
  expect((await lease()).renewed).toBe(true);
  await pool.query(
    "UPDATE mio_audio_jobs SET lease_until=clock_timestamp()+interval '45 minutes' WHERE id=$1",
    [job.id],
  );
  const extended = (await lease()).lease_until;
  await store.beginSegment(job, 1);
  expect((await lease()).lease_until).toEqual(extended);
  expect(await store.confirmSegment(job, 1)).toBe(false);
  expect((await lease()).lease_until).toEqual(extended);
  expect(await segmentState(job)).toMatchObject({
    status: 'submitted',
    segment_progress: { confirmed: 2, intent: null },
  });
  await store.defer(
    { ...job, status: 'submitted' },
    'failed',
    'AUDIO_PROCESSING_UNAVAILABLE',
    null,
  );
  expect(await store.claim()).toBeUndefined();
});

it('keeps 4101 segment keys until every account GC chunk is durable and replays a partial enqueue', async () => {
  const { job, keys } = await claimSegmentedJob(0, 4101);
  const owner = job.owner_id;
  const provider = new AccountDomainStore(pool);
  const media = new AccountDomainStore(assetPool);
  const gc = createAssetGc(
    media,
    {
      uploadUrl: () => '',
      downloadUrl: () => '',
      copy: async () => {},
      delete: async () => {},
      head: async () => {
        throw new Error('no physical reads during enqueue');
      },
    },
    true,
  );
  const finalizedAt = new Date();
  await revokeDeletedAccount(provider, owner, finalizedAt);
  await media.closeAccount(owner, finalizedAt);
  const enqueue = gc.enqueue;
  const batches = vi
    .spyOn(gc, 'enqueue')
    .mockImplementationOnce(enqueue)
    .mockRejectedValueOnce(new Error('second chunk unavailable'));
  const remove = () => deleteProviderAccount(provider, owner, gc, async () => {});
  const receipts = async () =>
    (
      await assetPool.query<{ object_key: string }>(
        'SELECT object_key FROM mio_asset_gc_requests WHERE owner_id=$1 ORDER BY object_key',
        [owner],
      )
    ).rows.map((row) => row.object_key);
  await expect(remove()).rejects.toThrow('second chunk unavailable');
  expect((await segmentState(job)).segment_progress).toEqual(job.segment_progress);
  expect(await receipts()).toHaveLength(4000);
  await remove();
  expect(batches.mock.calls.map(([user, chunk]) => [user, chunk.length])).toEqual([
    [owner, 4000],
    [owner, 104],
    [owner, 4000],
    [owner, 104],
  ]);
  expect(await receipts()).toEqual([...keys, job.output_key].sort());
  expect(await segmentState(job)).toBeUndefined();
}, 30_000);

it('stops a closed account between segments and reclaims an in-flight private write by exact key', async () => {
  const { store, job, keys } = await claimSegmentedJob(1);
  const owner = job.owner_id;
  const providerDomain = new AccountDomainStore(pool);
  const mediaDomain = new AccountDomainStore(assetPool);
  const assets = new AssetStore(assetPool);
  const work = createOwnerWork(store.accountClosed);
  const unrelated = `mio/raw/${job.output_asset_id}/${randomUUID()}`;
  const objects = new Set([unrelated]);
  const deleted: string[] = [];
  const gc = createAssetGc(
    mediaDomain,
    {
      uploadUrl: () => '',
      downloadUrl: () => '',
      copy: async () => {},
      hasPendingWrites: () => false,
      head: async (key) => {
        if (!objects.has(key)) throw Object.assign(new Error('NOT_FOUND'), { statusCode: 404 });
        return { size: 1, etag: 'tiny' };
      },
      delete: async (key) => {
        deleted.push(key);
        objects.delete(key);
      },
    },
    true,
  );
  const first = keys[0]!;
  const before = (await assetPool.query('SELECT clock_timestamp() AS started')).rows[0].started;
  await work.run(owner, () => assets.rememberObject(owner, first, { temporaryForMs: 1_800_000 }));
  const finalizedAt = new Date();
  await revokeDeletedAccount(providerDomain, owner, finalizedAt);
  await mediaDomain.closeAccount(owner, finalizedAt);
  await expect(store.beginSegment(job, 1)).rejects.toMatchObject(leaseLost);
  expect(await segmentState(job)).toMatchObject({
    segment_progress: { confirmed: 1, intent: null },
  });
  await deleteProviderAccount(providerDomain, owner, gc, () => work.drain(owner));
  expect(await segmentState(job)).toBeUndefined();
  const expected = [...keys, job.output_key].sort();
  const queued = await assetPool.query<{ object_key: string }>(
    'SELECT object_key FROM mio_asset_gc_requests WHERE owner_id=$1 ORDER BY object_key',
    [owner],
  );
  expect(queued.rows.map((row) => row.object_key)).toEqual(expected);
  expect(
    (
      await assetPool.query(
        `SELECT state,next_attempt_at >= $2::timestamptz + interval '35 minutes' AS protected
       FROM mio_asset_gc_objects WHERE object_key=$1`,
        [first, before],
      )
    ).rows,
  ).toEqual([{ state: 'pending', protected: true }]);

  await gc.collect(owner, AbortSignal.timeout(5000));
  expect(deleted).not.toContain(first);
  objects.add(first); // The remote PUT completes after the provider row has already gone.
  await assetPool.query(
    "UPDATE mio_asset_gc_objects SET next_attempt_at=clock_timestamp() WHERE owner_id=$1 AND state='pending'",
    [owner],
  );
  await expect(gc.collect(owner, AbortSignal.timeout(5000))).resolves.toEqual({
    done: true,
    remaining: 0,
  });
  expect(deleted.sort()).toEqual(expected);
  expect(objects).toEqual(new Set([unrelated]));
});

async function fixture(modelId = 'audio-job-' + randomUUID(), allowedSampleTypes?: string[]) {
  const { actor, providers, modelRef, otherModelRef, voiceRef } = await providerFixture(
    modelId,
    allowedSampleTypes,
  );
  const output = Buffer.from('checkpoint-audio-fixture');
  const objects = new Map<string, { bytes: Buffer; etag: string; sha256: string }>();
  let failUpload = false,
    failPublish = false,
    failInspection = false;
  const headObject = async (key: string) => {
    const item = objects.get(key);
    if (!item) throw Object.assign(new Error('NOT_FOUND'), { statusCode: 404 });
    return { size: item.bytes.length, etag: item.etag, sha256: item.sha256 };
  };
  const head = vi.fn(headObject);
  const ensureAudioPrivate = vi.fn<NonNullable<AssetObjectStore['ensureAudioPrivate']>>(
    async (key, expected) => {
      const checked = await headObject(key);
      expect(checked).toMatchObject({
        size: expected.sizeBytes,
        etag: expected.etag,
        ...(expected.sha256 === undefined ? {} : { sha256: expected.sha256 }),
      });
    },
  );
  const putAudio = vi.fn<NonNullable<AssetObjectStore['putAudio']>>(
    async (key, bytes, format, sha256) => {
      if (failUpload) throw new Error('COS_OFFLINE');
      const item = { bytes: Buffer.from(bytes), etag: 'etag-' + randomUUID(), sha256 };
      objects.set(key, item);
      return {
        key,
        sizeBytes: bytes.length,
        sha256,
        etag: item.etag,
        contentType: 'audio/' + format,
      };
    },
  );
  const storage: AssetObjectStore = {
    uploadUrl: () => '',
    downloadUrl: () => '',
    copy: async () => {},
    delete: async () => {},
    head,
    ensureAudioPrivate,
    readAudio: async (key, etag, size) => {
      const item = objects.get(key)!;
      if (item.etag !== etag) throw Object.assign(new Error('ETAG_CHANGED'), { statusCode: 412 });
      expect(item.bytes.length).toBe(size);
      return item.bytes;
    },
    putAudio,
  };
  const submit = vi.fn<typeof submitAudio>(async () => ({ bytes: output }));
  const download = vi.fn<typeof downloadAudio>(async () => output);
  const inspectObject = async (input: AudioInspectionInput): Promise<AudioInspection> => {
    if (failInspection) throw new Error('B_OFFLINE');
    const bytes = objects.get(input.key)!.bytes;
    return {
      ...(input.videoReferenceAssetId
        ? ({ durationMs: 3200, format: 'mp3', mimeType: 'audio/mpeg', codec: 'mp3' } as const)
        : ({
            durationMs: input.purpose === 'sample' ? 20_000 : 1500,
            format: 'wav',
            mimeType: 'audio/wav',
            codec: 'pcm_s16le',
          } as const)),
      sampleRate: 32000,
      channels: 1,
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  };
  const inspect =
    vi.fn<(input: AudioInspectionInput, signal?: AbortSignal) => Promise<AudioInspection>>(
      inspectObject,
    );
  const baseStore = providers.audioStore;
  const findRequest = vi.fn(baseStore.request);
  const assets = new AssetStore(assetPool);
  const publishAudio = vi.fn((input: Parameters<AssetStore['publishAudio']>[0]) =>
    assets.publishAudio(input),
  );
  const startJobs = () =>
    createAudioJobService(
      {
        ...baseStore,
        request: findRequest,
        publish: async (...args) => {
          if (failPublish) throw new Error('PG_PUBLISH_FAILED');
          return baseStore.publish(...args);
        },
      },
      providers,
      storage,
      { inspect, close: async () => {} },
      {
        rememberObject: (owner, key, options) => assets.rememberObject(owner, key, options),
        extendTemporaryObjects: (owner, keys, ms) => assets.extendTemporaryObjects(owner, keys, ms),
        owned: (id, owner) => assets.owned(id, owner),
        checkAudioPublicationIdentity: (input) => assets.checkAudioPublicationIdentity(input),
        publishAudio,
        applyAudioAssetEvent: (id, event) => assets.applyAudioAssetEvent(id, event),
      },
      { submit, download, pollMs: 5 },
    );
  const jobs = startJobs();
  let replacement: ReturnType<typeof startJobs> | undefined;
  cleanup.push(async () => {
    await jobs.close();
    await replacement?.close();
    await providers.close();
  });
  const body = {
    requestId: randomUUID(),
    modelRef,
    voiceRef,
    text: '你好，世界。',
    mode: 'standard',
    parameters,
  };
  const settled = async (jobId: string, status: string) => {
    await vi.waitFor(async () => expect((await jobs.get(actor, jobId)).status).toBe(status), {
      timeout: 4000,
      interval: 10,
    });
    return jobs.get(actor, jobId);
  };
  const sample = async (bytes = output) => {
    const id = randomUUID(),
      key = `mio/raw/${id}/${randomUUID()}`,
      sha256 = createHash('sha256').update(bytes).digest('hex');
    objects.set(key, { bytes, etag: 'sample-etag', sha256 });
    await assetPool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at) VALUES($1,$2,'sample.wav','audio/wav',$3,$4,$4,'ready','sample-etag',now())`,
      [id, actor.userId, bytes.length, key],
    );
    return id;
  };
  return {
    actor,
    providers,
    jobs,
    modelId,
    head,
    headObject,
    putAudio,
    readSampleBytes: (key: string) => objects.get(key)!.bytes,
    ensureAudioPrivate,
    submit,
    download,
    output,
    baseStore,
    findRequest,
    inspect,
    inspectObject,
    assets,
    publishAudio,
    modelRef,
    otherModelRef,
    voiceRef,
    body,
    cloneBody: (sampleAssetId: string) => ({
      requestId: randomUUID(),
      modelRef,
      sampleAssetId,
      name: '我的音色',
      auditionText: '这是试听。',
      sampleAuthorization: true,
    }),
    settled,
    sample,
    startPeer() {
      return (replacement ??= startJobs());
    },
    async restart() {
      await jobs.close();
      return (replacement ??= startJobs());
    },
    replaceSample(id: string) {
      const key = [...objects.keys()].find((key) => key.startsWith(`mio/raw/${id}/`))!;
      const existing = objects.get(key)!;
      objects.set(key, {
        ...existing,
        bytes: Buffer.from(existing.bytes).fill(0),
        etag: 'sample-changed',
      });
    },
    failUpload: (v: boolean) => {
      failUpload = v;
    },
    failPublish: (v: boolean) => {
      failPublish = v;
    },
    failInspection: (v: boolean) => {
      failInspection = v;
    },
  };
}
function cloneWithAudition(f: Awaited<ReturnType<typeof fixture>>, sampleAssetId: string) {
  f.submit.mockImplementationOnce(async (_admission, _key, input) => ({
    bytes: Buffer.from('checkpoint-audio-fixture'),
    voiceId: input.voiceId!,
  }));
  return f.jobs.cloneFromTool(f.actor, {
    requestId: randomUUID(),
    modelRef: f.modelRef,
    sampleAssetId,
    name: '我的音色',
    auditionText: '这是试听。',
    sampleAuthorization: true,
  });
}

it('accepts short and 10000-codepoint text, freezes parameters, publishes separate job/record/asset IDs', async () => {
  const f = await fixture();
  const { job } = await f.jobs.create(f.actor, { ...f.body, text: '字'.repeat(10000) });
  const ready = await f.settled(job.jobId, 'ready');
  expect(
    (
      await pool.query('SELECT event_kind,payload FROM mio_audio_creation_outbox WHERE job_id=$1', [
        job.jobId,
      ])
    ).rows,
  ).toMatchObject([
    {
      event_kind: 'completed',
      payload: {
        ownerId: f.actor.userId,
        mediaType: 'audio',
        jobId: job.jobId,
        eventKind: 'completed',
      },
    },
  ]);
  expect(ready.parameters).toEqual(parameters);
  expect(ready.outputs[0]?.durationMs).toBe(1500);
  expect(new Set([ready.jobId, ready.recordId, ready.assetIds[0]]).size).toBe(3);
  const record = await f.jobs.record(f.actor, ready.recordId!);
  expect(record.text).toBe('字'.repeat(10000));
  expect(f.submit).toHaveBeenCalledTimes(1);
  expect(f.submit.mock.calls[0]?.[2]).toMatchObject({ parameters, text: '字'.repeat(10000) });
  expect(
    (await pool.query("SELECT to_regclass('mio_assets') AS assets")).rows[0].assets,
  ).toBeNull();
  expect(
    (await assetPool.query("SELECT to_regclass('mio_audio_jobs') AS jobs")).rows[0].jobs,
  ).toBeNull();
  expect(await f.assets.owned(ready.assetIds[0]!, f.actor.userId)).toMatchObject({
    state: 'ready',
    content_type: 'audio/wav',
    filename: `audio-${job.jobId}.wav`,
  });
});
it('replays identical request before mutable lookups; changed input conflicts without another POST', async () => {
  const f = await fixture();
  const first = await f.jobs.create(f.actor, f.body);
  await f.settled(first.job.jobId, 'ready');
  const replay = await f.jobs.create(f.actor, f.body);
  expect(replay.created).toBe(false);
  expect(replay.job.jobId).toBe(first.job.jobId);
  await expect(f.jobs.create(f.actor, { ...f.body, text: 'different' })).rejects.toMatchObject({
    code: 'REQUEST_CONFLICT',
  });
  expect(f.submit).toHaveBeenCalledTimes(1);
});

it('distinguishes a different OneLink registration model from absent or unavailable voices without admission', async () => {
  const f = await fixture();
  const check = (model: string, voice = f.voiceRef) =>
    f.jobs.findIncompatibleVoice(f.actor, model, [voice]);
  const lookup = vi.spyOn(f.providers.voices, 'get');
  expect(await check(f.modelRef)).toBeNull();
  expect(lookup).not.toHaveBeenCalled();
  expect(await check(f.otherModelRef)).toBe(f.voiceRef);
  expect(lookup).toHaveBeenCalledExactlyOnceWith(f.actor.userId, f.voiceRef);
  await expect(check(f.modelRef, randomUUID())).rejects.toMatchObject({
    status: 404,
    code: 'VOICE_NOT_FOUND',
  });
  vi.spyOn(f.providers, 'resolveAudioVoice').mockRejectedValueOnce(
    new VoiceError(409, 'VOICE_UNAVAILABLE'),
  );
  await expect(check(f.modelRef)).rejects.toMatchObject({ status: 409, code: 'VOICE_UNAVAILABLE' });
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(f.submit).not.toHaveBeenCalled();
  expect(
    (await pool.query('SELECT id FROM mio_audio_jobs WHERE owner_id=$1', [f.actor.userId])).rows,
  ).toEqual([]);
});

it('checks canvas markers and resolves a canvas voice strictly even with business history', async () => {
  const f = await fixture();
  const origin = {
    source: 'canvas' as const,
    history: {
      context: { projectId: randomUUID(), contextType: 'canvas', contextId: randomUUID() },
      sourceLabel: '画布配音',
      sourceSnapshot: { nodeId: 'voice' },
    },
  };
  const resolve = vi.spyOn(f.providers, 'resolveAudioVoice');
  await expect(
    f.jobs.create(f.actor, { ...f.body, text: '甲<#0#>乙' }, origin),
  ).rejects.toMatchObject({
    code: 'AUDIO_TEXT_MARKER_INVALID',
  });
  expect(resolve).not.toHaveBeenCalled();
  expect(f.submit).not.toHaveBeenCalled();
  const { job } = await f.jobs.create(f.actor, f.body, origin);
  expect(resolve).toHaveBeenCalledExactlyOnceWith(
    f.actor.userId,
    f.voiceRef,
    expect.objectContaining({ modelRef: f.modelRef }),
  );
  await f.settled(job.jobId, 'ready');
  await expect(f.jobs.create(f.actor, f.body, origin)).resolves.toMatchObject({ created: false });
  await expect(f.jobs.create(f.actor, f.body, { source: 'canvas' })).rejects.toMatchObject({
    code: 'REQUEST_CONFLICT',
  });
  expect(f.submit).toHaveBeenCalledOnce();
});

it('rejects a canvas voice unpublished between resolution and the admission transaction', async () => {
  const f = await fixture();
  const official = randomUUID();
  await pool.query(
    `WITH catalog AS (
       INSERT INTO mio_official_voices(id,upstream_id,name,published)
       SELECT $1,upstream_id,name,true FROM mio_provider_voices WHERE id=$2 RETURNING id
     ) UPDATE mio_provider_voices SET official_voice_id=(SELECT id FROM catalog) WHERE id=$2`,
    [official, f.voiceRef],
  );
  const resolve = f.providers.resolveAudioVoice;
  vi.spyOn(f.providers, 'resolveAudioVoice').mockImplementationOnce(async (...args) => {
    const voice = await resolve(...args);
    await pool.query('UPDATE mio_official_voices SET published=false WHERE id=$1', [official]);
    return voice;
  });
  await expect(
    f.jobs.create(f.actor, f.body, {
      source: 'canvas',
      history: {
        context: { projectId: randomUUID(), contextType: 'canvas', contextId: randomUUID() },
        sourceLabel: '画布配音',
        sourceSnapshot: { nodeId: 'voice' },
      },
    }),
  ).rejects.toMatchObject({ status: 409, code: 'VOICE_UNAVAILABLE' });
  expect(
    (await pool.query('SELECT id FROM mio_audio_jobs WHERE owner_id=$1', [f.actor.userId])).rows,
  ).toEqual([]);
  expect(f.submit).not.toHaveBeenCalled();
});

it('publishes one native TTS history with the frozen shot context and waits for its delivery', async () => {
  const f = await fixture();
  const resolve = vi.spyOn(f.providers, 'resolveAudioVoice');
  const history = {
    context: { projectId: randomUUID(), contextType: 'drama_shot', contextId: randomUUID() },
    sourceLabel: '镜头对白配音',
    sourceSnapshot: { dialogueIndex: 0, speaker: '阿平' },
  };
  const receipt = await f.jobs.createBusinessAudio(f.actor, f.body, history);
  expect(resolve).toHaveBeenCalledExactlyOnceWith(
    f.actor.userId,
    f.voiceRef,
    expect.objectContaining({ modelRef: f.modelRef }),
    'admitted-shot',
  );
  const ready = await f.settled(receipt.jobId, 'ready');
  expect(await f.jobs.findBusinessAudio(f.actor, f.body.requestId)).toMatchObject({
    jobId: receipt.jobId,
    status: 'ready',
    historyPublished: false,
  });
  expect(await f.jobs.findBusinessAudio({ userId: randomUUID() }, f.body.requestId)).toBeNull();
  await expect(f.jobs.create(f.actor, f.body)).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
  await expect(
    f.jobs.createBusinessAudio(f.actor, f.body, {
      ...history,
      context: { ...history.context, contextId: randomUUID() },
    }),
  ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });

  const deliver = () =>
    f.baseStore.assetOutbox.deliver(f.assets.applyAudioAssetEvent.bind(f.assets));
  await vi.waitFor(async () => {
    await deliver();
    expect(await f.jobs.getBusinessAudio(f.actor, receipt.jobId)).toMatchObject({
      historyPublished: true,
    });
  });
  expect(await f.jobs.createBusinessAudio(f.actor, f.body, history)).toMatchObject({
    jobId: receipt.jobId,
    historyPublished: true,
  });
  await deliver();
  expect(
    (
      await assetPool.query(
        `SELECT producer_kind,business_task_id,output_index,asset_id,display_prompt,transcript,
        project_id,context_type,context_id,source_snapshot FROM mio_asset_history WHERE owner_id=$1`,
        [f.actor.userId],
      )
    ).rows,
  ).toEqual([
    {
      producer_kind: 'audio',
      business_task_id: receipt.jobId,
      output_index: 0,
      asset_id: ready.assetIds[0],
      display_prompt: f.body.text,
      transcript: f.body.text,
      project_id: history.context.projectId,
      context_type: 'drama_shot',
      context_id: history.context.contextId,
      source_snapshot: {
        ...history.sourceSnapshot,
        parameters,
        kind: 'tts',
        modelRef: f.modelRef,
        voiceRef: f.voiceRef,
        voiceSnapshot: { name: '测试音色', source: 'system' },
      },
    },
  ]);
  expect(f.submit).toHaveBeenCalledTimes(1);
});

it('submits the chosen voice upstream ID and keeps the record snapshot immutable', async () => {
  const f = await fixture();
  const voiceRef = randomUUID();
  await pool.query(
    `INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,seen_seq,registration_model_key,registration_evidence)
     SELECT $2,provider_id,'system','fixture-voice-b','音色 B','[]'::jsonb,1,registration_model_key,'test fixture'
     FROM mio_provider_voices WHERE id=$1`,
    [f.voiceRef, voiceRef],
  );
  const { job } = await f.jobs.create(f.actor, { ...f.body, voiceRef });
  const ready = await f.settled(job.jobId, 'ready');
  expect(f.submit).toHaveBeenCalledTimes(1);
  expect(f.head).not.toHaveBeenCalled();
  expect(f.putAudio).toHaveBeenCalledOnce();
  expect(f.ensureAudioPrivate).not.toHaveBeenCalled();
  expect(f.submit.mock.calls[0]?.[2]).toMatchObject({ upstreamVoiceId: 'fixture-voice-b' });
  await pool.query('UPDATE mio_provider_voices SET name=$2 WHERE id=$1', [voiceRef, '改名']);
  expect(await f.jobs.record(f.actor, ready.recordId!)).toMatchObject({
    voiceRef,
    voiceSnapshot: { name: '音色 B' },
  });
});
it('verifies the exact object and its ACL on a fresh audio write collision', async () => {
  const f = await fixture();
  const put = f.putAudio.getMockImplementation()!;
  f.putAudio.mockImplementationOnce(async (...args) => {
    await put(...args);
    throw Object.assign(new Error('fixture collision'), { statusCode: 409 });
  });
  const { job } = await f.jobs.create(f.actor, f.body);
  await f.settled(job.jobId, 'ready');
  const [key] = f.putAudio.mock.calls[0]!;
  expect(f.putAudio).toHaveBeenCalledOnce();
  expect(f.head).toHaveBeenCalledExactlyOnceWith(key);
  expect(f.ensureAudioPrivate).toHaveBeenCalledExactlyOnceWith(
    key,
    expect.objectContaining({ etag: expect.any(String), sizeBytes: f.output.length }),
    expect.any(AbortSignal),
  );
  expect(f.submit).toHaveBeenCalledOnce();
});
it('recovers upload and publication failure using the saved output without another supplier call', async () => {
  const f = await fixture();
  f.failUpload(true);
  const { job } = await f.jobs.create(f.actor, f.body);
  await vi.waitFor(async () =>
    expect((await f.jobs.get(f.actor, job.jobId)).recoverable).toBe(true),
  );
  expect(
    (await pool.query('SELECT * FROM mio_audio_creation_outbox WHERE job_id=$1', [job.jobId]))
      .rowCount,
  ).toBe(0);
  await pool.query("UPDATE mio_audio_jobs SET error_message='stale' WHERE id=$1", [job.jobId]);
  f.failUpload(false);
  f.failPublish(true);
  await f.jobs.recover(f.actor, job.jobId);
  await vi.waitFor(async () =>
    expect((await f.jobs.get(f.actor, job.jobId)).recoverable).toBe(true),
  );
  expect((await f.jobs.get(f.actor, job.jobId)).errorMessage).toBeNull();
  const registered = f.publishAudio.mock.calls[0]![0];
  expect(await f.assets.owned(registered.assetId, f.actor.userId)).toMatchObject({
    state: 'ready',
  });
  expect((await f.jobs.get(f.actor, job.jobId)).outputs).toEqual([]);
  f.failPublish(false);
  await f.jobs.recover(f.actor, job.jobId);
  await f.settled(job.jobId, 'ready');
  expect(f.submit).toHaveBeenCalledTimes(1);
  expect(f.head.mock.calls.map(([key]) => key)).toEqual([
    registered.key,
    registered.key,
    registered.key,
  ]);
  expect(f.ensureAudioPrivate).toHaveBeenCalledWith(
    registered.key,
    expect.objectContaining({
      sizeBytes: registered.sizeBytes,
      etag: registered.etag,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    }),
    expect.any(AbortSignal),
  );
  expect(
    (await assetPool.query('SELECT id FROM mio_assets WHERE id=$1', [registered.assetId])).rowCount,
  ).toBe(1);
});
it('retains the supplier checkpoint when asset registration fails and resumes into the asset database', async () => {
  const f = await fixture();
  f.publishAudio.mockRejectedValueOnce(new Error('ASSET_DATABASE_OFFLINE'));
  const { job } = await f.jobs.create(f.actor, f.body);
  await vi.waitFor(async () =>
    expect(await f.jobs.get(f.actor, job.jobId)).toMatchObject({
      errorCode: 'AUDIO_STORAGE_UNAVAILABLE',
      recoverable: true,
      outputs: [],
    }),
  );
  expect(
    (await pool.query('SELECT output_bytes FROM mio_audio_jobs WHERE id=$1', [job.jobId])).rows[0]
      .output_bytes,
  ).toBeTruthy();
  await f.jobs.recover(f.actor, job.jobId);
  const ready = await f.settled(job.jobId, 'ready');
  expect(await f.assets.owned(ready.assetIds[0]!, f.actor.userId)).toMatchObject({
    state: 'ready',
  });
  expect(f.submit).toHaveBeenCalledOnce();
});
it('rejects a conflicting ready asset instead of replacing its identity or file', async () => {
  const f = await fixture();
  const { job } = await f.jobs.create(f.actor, f.body);
  await f.settled(job.jobId, 'ready');
  const original = f.publishAudio.mock.calls[0]![0];
  for (const change of [
    { ownerId: randomUUID() },
    { key: `mio/raw/${randomUUID()}/${randomUUID()}` },
    { etag: 'different-etag' },
    { sizeBytes: original.sizeBytes + 1 },
    { contentType: 'audio/mpeg' },
    { filename: 'different.wav' },
  ])
    await expect(f.assets.publishAudio({ ...original, ...change })).rejects.toMatchObject({
      code: 'ASSET_SOURCE_CHANGED',
    });
  expect(await f.assets.owned(original.assetId, original.ownerId)).toMatchObject({
    raw_key: original.key,
    source_etag: original.etag,
    filename: original.filename,
  });
});
it('preserves inspection errors and recovers saved audio without another supplier call', async () => {
  const f = await fixture();
  f.inspect.mockRejectedValueOnce(new AudioMediaError('AUDIO_STORAGE_UNAVAILABLE'));
  const { job } = await f.jobs.create(f.actor, f.body);
  await vi.waitFor(async () =>
    expect(await f.jobs.get(f.actor, job.jobId)).toMatchObject({
      status: 'materializing',
      errorCode: 'AUDIO_STORAGE_UNAVAILABLE',
      recoverable: true,
    }),
  );
  await f.jobs.recover(f.actor, job.jobId);
  await f.settled(job.jobId, 'ready');
  expect(f.submit).toHaveBeenCalledTimes(1);
});
it.each(['inspection', 'download', 'object identity'])(
  'terminates deterministic %s output failures and replays the same request without another POST',
  async (failure) => {
    const f = await fixture();
    if (failure === 'inspection')
      f.inspect.mockImplementationOnce(async (input) => ({
        ...(await f.inspectObject(input)),
        sha256: '0'.repeat(64),
      }));
    else if (failure === 'download') {
      f.submit.mockResolvedValueOnce({ url: 'https://audio-fixture.invalid/output.wav' });
      f.download.mockResolvedValueOnce(new Uint8Array());
    } else {
      f.putAudio.mockRejectedValueOnce(
        Object.assign(new Error('fixture collision'), { statusCode: 409 }),
      );
      f.head.mockResolvedValueOnce({
        size: f.output.length,
        etag: 'other-etag',
        sha256: '0'.repeat(64),
      });
    }
    const { job } = await f.jobs.create(f.actor, f.body);
    const failed = await f.settled(job.jobId, 'failed');
    expect(failed).toMatchObject({
      errorCode: failure === 'object identity' ? 'AUDIO_OUTPUT_MISMATCH' : 'AUDIO_OUTPUT_INVALID',
      recoverable: false,
      recordId: null,
      outputs: [],
    });
    expect(
      (
        await pool.query(
          'SELECT output_bytes,output_url,lease_id,lease_until FROM mio_audio_jobs WHERE id=$1',
          [job.jobId],
        )
      ).rows[0],
    ).toEqual({ output_bytes: null, output_url: null, lease_id: null, lease_until: null });
    expect(await f.jobs.recover(f.actor, job.jobId)).toEqual(failed);
    expect(await f.jobs.recover(f.actor, job.jobId)).toEqual(failed);
    expect(await f.jobs.cancel(f.actor, job.jobId)).toEqual(failed);
    expect(await f.jobs.create(f.actor, f.body)).toEqual({ created: false, job: failed });
    await expect(
      f.jobs.create(f.actor, { ...f.body, text: 'changed input' }),
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    expect(f.publishAudio).not.toHaveBeenCalled();
    expect(
      (await assetPool.query('SELECT id FROM mio_assets WHERE owner_id=$1', [f.actor.userId]))
        .rowCount,
    ).toBe(0);
    expect(
      (await pool.query('SELECT id FROM mio_audio_records WHERE job_id=$1', [job.jobId])).rowCount,
    ).toBe(0);
    expect(f.submit).toHaveBeenCalledOnce();
  },
);

it('keeps a failed clone voice conflict terminal after clearing its audition checkpoint', async () => {
  const f = await fixture(),
    sampleAssetId = await f.sample();
  const upstreamVoiceId = 'conflicting-clone-' + randomUUID();
  await pool.query(
    `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq,local_clone_job_id)
    SELECT provider_id,'voice_cloning',$2,'Prior clone','[]',1,$3 FROM mio_provider_voices WHERE id=$1`,
    [f.voiceRef, upstreamVoiceId, randomUUID()],
  );
  f.submit.mockResolvedValueOnce({ voiceId: upstreamVoiceId, bytes: f.output });
  const body = {
    requestId: randomUUID(),
    modelRef: f.modelRef,
    sampleAssetId,
    name: 'My clone',
    auditionText: 'Synthetic audition',
    sampleAuthorization: true,
  };
  const { job } = await f.jobs.cloneFromTool(f.actor, body);
  const failed = await f.settled(job.jobId, 'failed');
  expect(failed).toMatchObject({
    errorCode: 'AUDIO_VOICE_CONFLICT',
    upstreamConfirmed: true,
    recoverable: false,
    recordId: null,
  });
  expect(
    (
      await pool.query(
        'SELECT output_bytes,output_url,upstream_voice_id FROM mio_audio_jobs WHERE id=$1',
        [job.jobId],
      )
    ).rows[0],
  ).toEqual({ output_bytes: null, output_url: null, upstream_voice_id: upstreamVoiceId });
  expect(await f.jobs.recover(f.actor, job.jobId)).toEqual(failed);
  expect(await f.jobs.recover(f.actor, job.jobId)).toEqual(failed);
  expect(await f.jobs.cancel(f.actor, job.jobId)).toEqual(failed);
  expect(await f.jobs.cloneFromTool(f.actor, body)).toEqual({ created: false, job: failed });
  expect(f.submit).toHaveBeenCalledOnce();
  expect(f.publishAudio).toHaveBeenCalledOnce();
  expect(
    (await pool.query('SELECT id FROM mio_audio_records WHERE job_id=$1', [job.jobId])).rowCount,
  ).toBe(0);
});

it.each([
  [409, 'AUDIO_LEASE_LOST'],
  [409, 'AUDIO_CHECKPOINT_CHANGED'],
  [503, 'AUDIO_OUTPUT_INVALID'],
])(
  'preserves recovery for %i %s instead of treating every output error as terminal',
  async (status, code) => {
    const f = await fixture();
    f.inspect.mockRejectedValueOnce(new AudioError(status, code));
    const { job } = await f.jobs.create(f.actor, f.body);
    await vi.waitFor(async () =>
      expect(await f.jobs.get(f.actor, job.jobId)).toMatchObject({
        status: 'materializing',
        errorCode: code,
        recoverable: true,
      }),
    );
    expect(
      (await pool.query('SELECT output_bytes FROM mio_audio_jobs WHERE id=$1', [job.jobId])).rows[0]
        .output_bytes,
    ).toEqual(f.output);
    await f.jobs.recover(f.actor, job.jobId);
    await f.settled(job.jobId, 'ready');
    expect(f.submit).toHaveBeenCalledOnce();
  },
);

it('refills a finished audio slot immediately but waits for the timer after a failed claim', async () => {
  const f = await fixture();
  await f.jobs.close();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const run = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const execute = vi.spyOn(execution, 'createAudioExecution').mockReturnValue(run);
  const closed = vi.spyOn(f.baseStore, 'accountClosed').mockResolvedValue(false);
  const claimed = () => ({ id: randomUUID(), owner_id: f.actor.userId }) as AudioJobRow;
  const claim = vi
    .spyOn(f.baseStore, 'claim')
    .mockResolvedValueOnce(claimed())
    .mockResolvedValueOnce(claimed())
    .mockRejectedValueOnce(new Error('claim failed'))
    .mockResolvedValue(undefined);
  vi.useFakeTimers();
  const peer = f.startPeer();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    first.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(claim).toHaveBeenCalledTimes(3);
    // This fixture uses a 5 ms interval. No recursive claim is scheduled on failure.
    await vi.advanceTimersByTimeAsync(4);
    expect(claim).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(claim).toHaveBeenCalledTimes(4);
    const closing = peer.close();
    second.resolve();
    await closing;
    expect(claim).toHaveBeenCalledTimes(4);
  } finally {
    first.resolve();
    second.resolve();
    await peer.close();
    vi.useRealTimers();
    claim.mockRestore();
    closed.mockRestore();
    execute.mockRestore();
  }
});

it('releases both owner slots after deterministic output failures', async () => {
  const f = await fixture();
  for (let i = 0; i < 2; i++) {
    f.inspect.mockImplementationOnce(async (input) => ({
      ...(await f.inspectObject(input)),
      sha256: '0'.repeat(64),
    }));
    const { job } = await f.jobs.create(f.actor, { ...f.body, requestId: randomUUID() });
    await f.settled(job.jobId, 'failed');
  }
  const { job } = await f.jobs.create(f.actor, { ...f.body, requestId: randomUUID() });
  await f.settled(job.jobId, 'ready');
  expect(f.submit).toHaveBeenCalledTimes(3);
});

it('retains a deterministic failure code when shutdown begins during output inspection', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.inspect.mockImplementationOnce(async (input) => {
    entered.resolve();
    await release.promise;
    return { ...(await f.inspectObject(input)), sha256: '0'.repeat(64) };
  });
  const { job } = await f.jobs.create(f.actor, f.body);
  await entered.promise;
  const closing = f.jobs.close();
  release.resolve();
  await closing;
  expect(await f.baseStore.owned(f.actor.userId, job.jobId)).toMatchObject({
    status: 'failed',
    error_code: 'AUDIO_OUTPUT_INVALID',
    has_output: false,
    lease_id: null,
  });
  expect(f.submit).toHaveBeenCalledOnce();
});

async function stalledFixture() {
  const f = await fixture();
  f.failUpload(true);
  const { job } = await f.jobs.create(f.actor, f.body);
  await vi.waitFor(async () =>
    expect((await f.jobs.get(f.actor, job.jobId)).recoverable).toBe(true),
  );
  await f.jobs.close();
  cleanup.push(async () => {
    await pool.query(
      "UPDATE mio_audio_jobs SET status='failed',lease_id=NULL,lease_until=NULL WHERE id=$1 AND status IN ('queued','submitted','materializing')",
      [job.jobId],
    );
  });
  return { ...f, job };
}

it.each([
  ['stalled bytes', 'materializing', null, 'AUDIO_STORAGE_UNAVAILABLE', false, false, 'cancelled'],
  [
    'stalled URL with prior intent',
    'materializing',
    null,
    'AUDIO_STORAGE_UNAVAILABLE',
    true,
    true,
    'cancelled',
  ],
  [
    'active lease',
    'materializing',
    'active',
    'AUDIO_STORAGE_UNAVAILABLE',
    false,
    false,
    'materializing',
  ],
  [
    'expired lease',
    'materializing',
    'expired',
    'AUDIO_STORAGE_UNAVAILABLE',
    false,
    false,
    'materializing',
  ],
  ['unleased no error', 'materializing', null, null, false, false, 'materializing'],
  ['submitted', 'submitted', 'active', null, false, false, 'submitted'],
  ['unknown', 'unknown', null, 'AUDIO_SUBMIT_UNKNOWN', false, false, 'unknown'],
  ['queued', 'queued', 'active', null, false, false, 'cancelled'],
  ['ready', 'ready', null, null, false, false, 'ready'],
  ['failed', 'failed', null, 'AUDIO_OUTPUT_INVALID', false, false, 'failed'],
  ['cancelled', 'cancelled', null, 'AUDIO_STORAGE_UNAVAILABLE', true, false, 'cancelled'],
])(
  'cancels %s with its original lease and terminal boundaries',
  async (_name, status, lease, error, prior, url, expected) => {
    const f = await stalledFixture();
    const leaseId = lease ? randomUUID() : null,
      until = lease ? new Date(Date.now() + (lease === 'expired' ? -60000 : 60000)) : null;
    await pool.query(
      'UPDATE mio_audio_jobs SET status=$2,lease_id=$3,lease_until=$4,error_code=$5,cancel_requested=$6,output_bytes=$7,output_url=$8 WHERE id=$1',
      [
        f.job.jobId,
        status,
        leaseId,
        until,
        error,
        prior,
        url ? null : f.output,
        url ? 'https://audio-fixture.invalid/output.wav' : null,
      ],
    );
    const before = await f.baseStore.owned(f.actor.userId, f.job.jobId);
    const result = await f.baseStore.cancel(f.actor.userId, f.job.jobId);
    expect(result.status).toBe(expected);
    const terminal = ['ready', 'failed', 'cancelled'].includes(status as string);
    const ended = expected === 'cancelled' && !terminal;
    expect(result).toMatchObject({
      lease_id: ended ? null : leaseId,
      has_output: !ended,
      cancel_requested: terminal ? prior : true,
      error_code: error,
    });
    if (terminal) expect(result).toEqual(before);
    expect(await f.baseStore.cancel(f.actor.userId, f.job.jobId)).toEqual(result);
    const row = (
      await pool.query(
        'SELECT output_bytes,output_url,lease_until FROM mio_audio_jobs WHERE id=$1',
        [f.job.jobId],
      )
    ).rows[0];
    expect(row).toEqual({
      output_bytes: ended || url ? null : f.output,
      output_url: !ended && url ? 'https://audio-fixture.invalid/output.wav' : null,
      lease_until: ended ? null : until,
    });
    if (ended) expect(await f.baseStore.recover(f.actor.userId, f.job.jobId)).toEqual(result);
    expect(f.submit).toHaveBeenCalledOnce();
  },
);

it('keeps recovery idempotent and guards ownership, leased rows, and terminal state', async () => {
  const f = await stalledFixture();
  for (const operation of ['recover', 'cancel'] as const) {
    await expect(f.baseStore[operation](randomUUID(), f.job.jobId)).rejects.toMatchObject({
      status: 404,
      code: 'AUDIO_JOB_NOT_FOUND',
    });
    await expect(f.baseStore[operation](f.actor.userId, randomUUID())).rejects.toMatchObject({
      status: 404,
      code: 'AUDIO_JOB_NOT_FOUND',
    });
  }
  for (const offset of [60000, -60000]) {
    const lease = randomUUID();
    await pool.query('UPDATE mio_audio_jobs SET lease_id=$2,lease_until=$3 WHERE id=$1', [
      f.job.jobId,
      lease,
      new Date(Date.now() + offset),
    ]);
    const before = await f.baseStore.owned(f.actor.userId, f.job.jobId);
    expect(await f.baseStore.recover(f.actor.userId, f.job.jobId)).toEqual(before);
  }
  await pool.query('UPDATE mio_audio_jobs SET lease_id=NULL,lease_until=NULL WHERE id=$1', [
    f.job.jobId,
  ]);
  const recovered = await f.baseStore.recover(f.actor.userId, f.job.jobId);
  expect(recovered).toMatchObject({ status: 'materializing', error_code: null, has_output: true });
  expect(await f.baseStore.recover(f.actor.userId, f.job.jobId)).toEqual(recovered);
  await pool.query(
    "UPDATE mio_audio_jobs SET status='unknown',error_code='AUDIO_SUBMIT_UNKNOWN' WHERE id=$1",
    [f.job.jobId],
  );
  await expect(f.baseStore.recover(f.actor.userId, f.job.jobId)).rejects.toMatchObject({
    code: 'AUDIO_SUBMIT_UNKNOWN',
  });
  expect(f.submit).toHaveBeenCalledOnce();
});

it('keeps committed output on lost checkpoint acknowledgement and rejects a stale worker cleanup', async () => {
  const f = await stalledFixture(),
    lease = randomUUID();
  await pool.query(
    "UPDATE mio_audio_jobs SET status='submitted',error_code=NULL,lease_id=$2,lease_until=now()+interval '30 minutes',output_bytes=NULL WHERE id=$1",
    [f.job.jobId, lease],
  );
  const job = (
    await pool.query<AudioJobRow>('SELECT * FROM mio_audio_jobs WHERE id=$1', [f.job.jobId])
  ).rows[0]!;
  await f.baseStore.checkpoint(job, { bytes: f.output });
  await f.baseStore.defer(job, 'unknown', 'AUDIO_SUBMIT_UNKNOWN', null);
  expect(await f.baseStore.owned(f.actor.userId, job.id)).toMatchObject({
    status: 'materializing',
    error_code: 'AUDIO_CHECKPOINT_UNAVAILABLE',
    has_output: true,
    lease_id: null,
  });
  await pool.query(
    "UPDATE mio_audio_jobs SET lease_id=$2,lease_until=now()+interval '30 minutes' WHERE id=$1",
    [job.id, randomUUID()],
  );
  const before = (await pool.query('SELECT * FROM mio_audio_jobs WHERE id=$1', [job.id])).rows[0];
  await f.baseStore.defer(job, 'failed', 'AUDIO_OUTPUT_INVALID', null);
  expect((await pool.query('SELECT * FROM mio_audio_jobs WHERE id=$1', [job.id])).rows[0]).toEqual(
    before,
  );
  expect(f.submit).toHaveBeenCalledOnce();
});
it('uses the advertised clone formats for conversation samples and direct jobs before storage I/O', async () => {
  const f = await fixture(undefined, ['audio/mp4']);
  const [clone] = await f.jobs.listModels(f.actor, 'clone');
  expect(clone?.parameters.allowedSampleTypes).toEqual(['audio/mp4']);
  for (const tts of await f.jobs.listModels(f.actor, 'tts'))
    expect(tts.parameters).not.toHaveProperty('allowedSampleTypes');
  const sampleAssetId = await f.sample();
  const sample = { assetId: sampleAssetId, authorized: true, name: '声音', auditionText: '试听' };
  const invalid = {
    status: 400,
    code: 'AUDIO_SAMPLE_FORMAT_INVALID',
    publicMessage: '参考音频格式不受当前模型支持，请更换合规音频文件',
  };
  await expect(
    f.jobs.freezeContext(f.actor, { modelRef: f.modelRef, sample }),
  ).rejects.toMatchObject(invalid);
  const body = f.cloneBody(sampleAssetId);
  await expect(f.jobs.cloneFromTool(f.actor, body)).rejects.toMatchObject(invalid);
  expect(await f.baseStore.request(f.actor.userId, body.requestId)).toBeFalsy();
  expect(f.head).not.toHaveBeenCalled();
  expect(f.inspect).not.toHaveBeenCalled();
  expect(f.submit).not.toHaveBeenCalled();
});
it("rejects another owner's sample in the separate asset database before supplier submission", async () => {
  const f = await fixture(),
    sampleAssetId = await f.sample();
  await assetPool.query('UPDATE mio_assets SET owner_id=$2 WHERE id=$1', [
    sampleAssetId,
    randomUUID(),
  ]);
  const sample = { assetId: sampleAssetId, authorized: true, name: '声音', auditionText: '试听' };
  await expect(
    f.jobs.freezeContext(f.actor, { modelRef: f.modelRef, sample }),
  ).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND', status: 404 });
  await expect(
    f.jobs.cloneFromTool(f.actor, {
      requestId: randomUUID(),
      modelRef: f.modelRef,
      sampleAssetId,
      name: '声音',
      auditionText: '试听',
      sampleAuthorization: true,
    }),
  ).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND', status: 404 });
  expect(f.submit).not.toHaveBeenCalled();
  expect(f.inspect).not.toHaveBeenCalled();
  expect(f.ensureAudioPrivate).not.toHaveBeenCalled();
});
it('preserves unknown upstream result and never re-POSTs it', async () => {
  const f = await fixture();
  f.submit.mockRejectedValueOnce(new Error('CONNECTION_LOST'));
  const { job } = await f.jobs.create(f.actor, f.body);
  await f.settled(job.jobId, 'unknown');
  expect(
    (await pool.query('SELECT * FROM mio_audio_creation_outbox WHERE job_id=$1', [job.jobId]))
      .rowCount,
  ).toBe(0);
  await expect(f.jobs.recover(f.actor, job.jobId)).rejects.toMatchObject({
    code: 'AUDIO_SUBMIT_UNKNOWN',
  });
  await f.jobs.create(f.actor, f.body);
  expect(f.submit).toHaveBeenCalledTimes(1);
});
it('checks ownership and rejects undeclared parameters, oversized text and missing sample authorization', async () => {
  const f = await fixture();
  await expect(
    f.jobs.create(f.actor, { ...f.body, parameters: { ...parameters, emotion: 'happy' } }),
  ).rejects.toBeInstanceOf(AudioError);
  await expect(
    f.jobs.create(f.actor, { ...f.body, text: '字'.repeat(10001) }),
  ).rejects.toMatchObject({
    code: 'AUDIO_TEXT_INVALID',
    publicMessage: '配音文案共 10001 字，超出当前模型 10000 字上限，请精简后重试',
  });
  await expect(
    f.jobs.cloneFromTool(f.actor, {
      ...f.cloneBody(randomUUID()),
      auditionText: '🎧'.repeat(1001),
    }),
  ).rejects.toMatchObject({
    code: 'AUDIO_TEXT_INVALID',
    publicMessage: '试听文本共 1001 字，超出当前模型 1000 字上限，请精简后重试',
  });
  await expect(
    f.jobs.cloneFromTool(f.actor, {
      requestId: randomUUID(),
      modelRef: f.modelRef,
      sampleAssetId: randomUUID(),
      name: '我的声音',
      auditionText: '试听',
    }),
  ).rejects.toMatchObject({ code: 'AUDIO_SAMPLE_AUTHORIZATION_REQUIRED' });
  const { job } = await f.jobs.create(f.actor, f.body);
  await expect(f.jobs.get({ userId: randomUUID() }, job.jobId)).rejects.toMatchObject({
    code: 'AUDIO_JOB_NOT_FOUND',
  });
});
it.each(['owner', 'pending', 'deleting', 'deleted'] as const)(
  'settles a deterministic %s sample admission refusal and replays the same failed clone without blocking later asset delivery',
  async (failure) => {
    const f = await fixture();
    const sampleAssetId = await f.sample();
    const body = f.cloneBody(sampleAssetId);
    const before = f.headObject;
    let changed = false;
    f.head.mockImplementation(async (key) => {
      const result = await before(key);
      if (!changed) {
        changed = true;
        if (failure === 'owner')
          await assetPool.query('UPDATE mio_assets SET owner_id=$2 WHERE id=$1', [
            sampleAssetId,
            randomUUID(),
          ]);
        else
          await assetPool.query(
            'INSERT INTO mio_asset_gc_objects(object_key,owner_id,state) VALUES($1,$2,$3)',
            [key, f.actor.userId, failure],
          );
      }
      return result;
    });
    await expect(f.jobs.cloneFromTool(f.actor, body)).rejects.toMatchObject({
      status: 404,
      code: 'ASSET_NOT_FOUND',
    });
    const persisted = (
      await pool.query<{ id: string }>(
        'SELECT id FROM mio_audio_jobs WHERE owner_id=$1 AND request_id=$2',
        [f.actor.userId, body.requestId],
      )
    ).rows[0]!;
    const failed = await f.jobs.get(f.actor, persisted.id);
    expect(failed).toMatchObject({
      status: 'failed',
      errorCode: 'ASSET_NOT_FOUND',
      upstreamConfirmed: false,
    });
    const replay = vi.fn((id: string, event: Parameters<AssetStore['applyAudioAssetEvent']>[1]) =>
      f.assets.applyAudioAssetEvent(id, event),
    );
    await expect(f.baseStore.assetOutbox.admit(persisted.id, replay)).rejects.toMatchObject({
      status: 404,
      code: 'ASSET_NOT_FOUND',
    });
    expect(replay).not.toHaveBeenCalled();
    expect(await f.jobs.cloneFromTool(f.actor, body)).toEqual({ created: false, job: failed });
    await expect(f.jobs.cloneFromTool(f.actor, { ...body, name: 'changed' })).rejects.toMatchObject(
      {
        status: 409,
        code: 'REQUEST_CONFLICT',
      },
    );
    expect(f.head).toHaveBeenCalledTimes(1);
    expect(f.submit).not.toHaveBeenCalled();
    expect(
      (
        await pool.query(
          'SELECT event_id FROM mio_audio_asset_outbox WHERE event_id=$1 AND delivered_at IS NULL',
          [persisted.id],
        )
      ).rows,
    ).toEqual([]);
    const laterAssetId = await f.sample();
    const later = await enqueueAudioAssetEvent(pool.query.bind(pool), {
      ownerId: f.actor.userId,
      holders: [{ holderType: 'provider_voice', holderId: f.voiceRef, assetIds: [laterAssetId] }],
    });
    // Rejection also queues the normal empty job holder replacement before the later voice event.
    await f.baseStore.assetOutbox.deliver((id, event) => f.assets.applyAudioAssetEvent(id, event));
    await f.baseStore.assetOutbox.deliver((id, event) => f.assets.applyAudioAssetEvent(id, event));
    expect(
      (
        await pool.query(
          'SELECT event_id FROM mio_audio_asset_outbox WHERE event_id=$1 AND delivered_at IS NOT NULL',
          [later],
        )
      ).rows,
    ).toEqual([{ event_id: later }]);
    expect(
      (
        await assetPool.query(
          "SELECT * FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='audio_job'",
          [f.actor.userId],
        )
      ).rows,
    ).toEqual([]);
  },
);

it.each(['owner', 'pending', 'deleting', 'deleted'] as const)(
  'settles background %s sample rejection after a transient synchronous admission failure and unblocks later history',
  async (failure) => {
    const f = await fixture();
    const sampleAssetId = await f.sample();
    const body = f.cloneBody(sampleAssetId);
    const apply = vi
      .spyOn(f.assets, 'applyAudioAssetEvent')
      .mockRejectedValueOnce(new Error('media unavailable'));
    await expect(f.jobs.cloneFromTool(f.actor, body)).rejects.toMatchObject({
      status: 503,
      code: 'AUDIO_STORAGE_UNAVAILABLE',
    });
    const persisted = (
      await pool.query<{ id: string }>(
        'SELECT id FROM mio_audio_jobs WHERE owner_id=$1 AND request_id=$2',
        [f.actor.userId, body.requestId],
      )
    ).rows[0]!;
    expect(await f.jobs.get(f.actor, persisted.id)).toMatchObject({ status: 'queued' });
    const source = (
      await assetPool.query<{ raw_key: string }>('SELECT raw_key FROM mio_assets WHERE id=$1', [
        sampleAssetId,
      ])
    ).rows[0]!;
    if (failure === 'owner')
      await assetPool.query('UPDATE mio_assets SET owner_id=$2 WHERE id=$1', [
        sampleAssetId,
        randomUUID(),
      ]);
    else
      await assetPool.query(
        'INSERT INTO mio_asset_gc_objects(object_key,owner_id,state) VALUES($1,$2,$3)',
        [source.raw_key, f.actor.userId, failure],
      );
    const laterJob = await f.jobs.create(f.actor, f.body);
    await f.settled(laterJob.job.jobId, 'ready');
    await f.baseStore.assetOutbox.deliver((id, event) => f.assets.applyAudioAssetEvent(id, event));
    const failed = await f.jobs.get(f.actor, persisted.id);
    expect(failed).toMatchObject({
      status: 'failed',
      errorCode: 'ASSET_NOT_FOUND',
      upstreamConfirmed: false,
    });
    expect(await f.jobs.cloneFromTool(f.actor, body)).toEqual({ created: false, job: failed });
    await f.baseStore.assetOutbox.deliver((id, event) => f.assets.applyAudioAssetEvent(id, event));
    expect(
      (
        await assetPool.query(
          'SELECT business_task_id,transcript FROM mio_asset_history WHERE owner_id=$1',
          [f.actor.userId],
        )
      ).rows,
    ).toEqual([{ business_task_id: laterJob.job.jobId, transcript: f.body.text }]);
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls.filter(([id]) => id === persisted.id)).toHaveLength(2);
    expect(
      (
        await pool.query(
          'SELECT event_id FROM mio_audio_asset_outbox WHERE event_id=$1 AND delivered_at IS NULL',
          [persisted.id],
        )
      ).rows,
    ).toEqual([]);
  },
);

it('retries a transient sample admission failure under the same request identity and submits the clone only once', async () => {
  const f = await fixture();
  const sampleAssetId = await f.sample();
  const body = f.cloneBody(sampleAssetId);
  f.submit.mockImplementation(async (_admission, _key, input) => ({
    bytes: f.output,
    voiceId: input.voiceId!,
  }));
  const apply = vi
    .spyOn(f.assets, 'applyAudioAssetEvent')
    .mockRejectedValueOnce(new Error('media unavailable'));
  const snapshot = vi.spyOn(f.providers, 'snapshotAudio');
  await expect(f.jobs.cloneFromTool(f.actor, body)).rejects.toMatchObject({
    status: 503,
    code: 'AUDIO_STORAGE_UNAVAILABLE',
  });
  const queued = (
    await pool.query<{ id: string }>(
      'SELECT id FROM mio_audio_jobs WHERE owner_id=$1 AND request_id=$2',
      [f.actor.userId, body.requestId],
    )
  ).rows[0]!;
  expect(await f.jobs.get(f.actor, queued.id)).toMatchObject({ status: 'queued', errorCode: null });
  const retry = await f.jobs.cloneFromTool(f.actor, body);
  expect(retry).toMatchObject({ created: false, job: { jobId: queued.id } });
  const ready = await f.settled(queued.id, 'ready');
  expect(await f.jobs.cloneFromTool(f.actor, body)).toEqual({ created: false, job: ready });
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(f.submit).toHaveBeenCalledTimes(1);
  expect(apply.mock.calls.filter(([id]) => id === queued.id)).toHaveLength(2);
  expect(
    (
      await pool.query('SELECT id FROM mio_audio_jobs WHERE owner_id=$1 AND request_id=$2', [
        f.actor.userId,
        body.requestId,
      ])
    ).rows,
  ).toEqual([{ id: queued.id }]);
});

it('rolls back a rejected sample admission if its failure record cannot be committed and settles it on retry', async () => {
  const f = await fixture();
  const sampleAssetId = await f.sample();
  const body = f.cloneBody(sampleAssetId);
  f.head.mockImplementation(async (key) => {
    const head = await f.headObject(key);
    await assetPool.query(
      "INSERT INTO mio_asset_gc_objects(object_key,owner_id,state) VALUES($1,$2,'pending') ON CONFLICT DO NOTHING",
      [key, f.actor.userId],
    );
    return head;
  });
  await pool.query(`CREATE FUNCTION reject_sample_admission_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'failure record unavailable'; END $$;
    CREATE TRIGGER reject_sample_admission_failure BEFORE INSERT ON mio_audio_creation_outbox
    FOR EACH ROW WHEN (NEW.owner_id='${f.actor.userId}') EXECUTE FUNCTION reject_sample_admission_failure()`);
  try {
    await expect(f.jobs.cloneFromTool(f.actor, body)).rejects.toMatchObject({
      status: 503,
      code: 'AUDIO_STORAGE_UNAVAILABLE',
    });
    expect(
      (
        await pool.query(
          'SELECT status,error_code FROM mio_audio_jobs WHERE owner_id=$1 AND request_id=$2',
          [f.actor.userId, body.requestId],
        )
      ).rows,
    ).toEqual([{ status: 'queued', error_code: null }]);
    expect(
      (
        await pool.query('SELECT delivered_at FROM mio_audio_asset_outbox WHERE owner_id=$1', [
          f.actor.userId,
        ])
      ).rows,
    ).toEqual([{ delivered_at: null }]);
  } finally {
    await pool.query(
      'DROP TRIGGER reject_sample_admission_failure ON mio_audio_creation_outbox; DROP FUNCTION reject_sample_admission_failure()',
    );
  }
  await expect(f.jobs.cloneFromTool(f.actor, body)).rejects.toMatchObject({
    status: 404,
    code: 'ASSET_NOT_FOUND',
  });
  const failed = await f.baseStore.request(f.actor.userId, body.requestId);
  expect(failed).toMatchObject({ status: 'failed', error_code: 'ASSET_NOT_FOUND' });
  expect(
    (
      await pool.query('SELECT event_kind FROM mio_audio_creation_outbox WHERE owner_id=$1', [
        f.actor.userId,
      ])
    ).rows,
  ).toEqual([{ event_kind: 'failed' }]);
  expect(f.submit).not.toHaveBeenCalled();
});

it('clones an authorized ready sample then reuses its stable voice reference for TTS', async () => {
  const f = await fixture(),
    sampleAssetId = await f.sample();
  const { job } = await cloneWithAudition(f, sampleAssetId);
  const ready = await f.settled(job.jobId, 'ready');
  expect(ready.voiceRef).toBeTruthy();
  expect(f.inspect).toHaveBeenCalledWith(
    expect.objectContaining({ purpose: 'sample', assetId: sampleAssetId }),
    expect.any(AbortSignal),
  );
  expect(f.ensureAudioPrivate).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(new RegExp(`^mio/raw/${sampleAssetId}/[a-f0-9-]{36}$`)),
    { sizeBytes: Buffer.byteLength('checkpoint-audio-fixture'), etag: 'sample-etag' },
    expect.any(AbortSignal),
  );
  const tts = await f.jobs.create(f.actor, { ...f.body, voiceRef: ready.voiceRef });
  const synthesized = await f.settled(tts.job.jobId, 'ready');
  const ids = [job.jobId, tts.job.jobId];
  const voiceSnapshot = { name: '我的音色', source: 'voice_cloning' };
  expect(await f.baseStore.voiceSnapshotsByJobIds(f.actor.userId, ids)).toEqual(
    new Map([
      [job.jobId, { assetId: ready.assetIds[0], voiceSnapshot }],
      [tts.job.jobId, { assetId: synthesized.assetIds[0], voiceSnapshot }],
    ]),
  );
  expect(await f.baseStore.voiceSnapshotsByJobIds(randomUUID(), ids)).toEqual(new Map());
  expect(
    (
      await pool.query(
        'SELECT kind,segment_progress IS NULL AS untouched FROM mio_audio_jobs WHERE id=ANY($1::uuid[]) ORDER BY kind',
        [[job.jobId, tts.job.jobId]],
      )
    ).rows,
  ).toEqual([
    { kind: 'clone', untouched: true },
    { kind: 'tts', untouched: true },
  ]);
  expect(f.submit).toHaveBeenCalledTimes(2);
});

it('replays same UUID, defaults and text concurrently, and checks the exact model for a new request', async () => {
  const f = await fixture();
  const { requestId, modelRef, voiceRef, text, mode } = f.body;
  const withDefaults = { requestId, modelRef, voiceRef, text, mode };
  const receipts = await Promise.all([
    f.jobs.create(f.actor, f.body),
    f.jobs.create(f.actor, withDefaults),
  ]);
  expect(receipts.map(({ created }) => created).sort()).toEqual([false, true]);
  expect(receipts[0]!.job.jobId).toBe(receipts[1]!.job.jobId);
  await f.settled(receipts[0]!.job.jobId, 'ready');
  await expect(
    f.jobs.create(f.actor, {
      ...f.body,
      requestId: randomUUID(),
      modelRef: f.otherModelRef,
    }),
  ).rejects.toMatchObject({ code: 'VOICE_NOT_FOUND' });
  expect(f.submit).toHaveBeenCalledOnce();
});

it('cancels a clone during sample inspection before any supplier POST', async () => {
  const f = await fixture();
  const sampleAssetId = await f.sample();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.inspect.mockImplementationOnce(async (input) => {
    entered.resolve();
    await resume.promise;
    return f.inspectObject(input);
  });
  const { job } = await f.jobs.cloneFromTool(f.actor, f.cloneBody(sampleAssetId));
  await entered.promise;
  try {
    expect(await f.jobs.cancel(f.actor, job.jobId)).toMatchObject({
      status: 'cancelled',
      cancelRequested: true,
    });
  } finally {
    resume.resolve();
  }
  const replacement = await f.restart();
  expect((await replacement.get(f.actor, job.jobId)).status).toBe('cancelled');
  expect(f.submit).not.toHaveBeenCalled();
});

it('recovers a pre-submit clone after shutdown without repeating its supplier POST', async () => {
  const f = await fixture();
  const sampleAssetId = await f.sample();
  const entered = Promise.withResolvers<void>();
  f.inspect.mockImplementationOnce(async (_, signal) => {
    entered.resolve();
    return new Promise((_, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
    });
  });
  const { job } = await cloneWithAudition(f, sampleAssetId);
  await entered.promise;
  expect((await f.jobs.get(f.actor, job.jobId)).status).toBe('queued');
  expect(f.submit).not.toHaveBeenCalled();
  const replacement = await f.restart();
  await vi.waitFor(async () => {
    expect((await replacement.get(f.actor, job.jobId)).status).toBe('ready');
  });
  expect(f.submit).toHaveBeenCalledOnce();
});

it('rejects a changed sample after a completed inspection and keeps the supplier boundary closed', async () => {
  const f = await fixture();
  const sampleAssetId = await f.sample();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.inspect.mockImplementationOnce(async (input) => {
    const inspected = await f.inspectObject(input);
    entered.resolve();
    await resume.promise;
    return inspected;
  });
  const { job } = await f.jobs.cloneFromTool(f.actor, f.cloneBody(sampleAssetId));
  await entered.promise;
  f.replaceSample(sampleAssetId);
  resume.resolve();
  expect(await f.settled(job.jobId, 'failed')).toMatchObject({
    errorCode: 'AUDIO_SAMPLE_CHANGED',
    errorMessage: '录音样本已变更，请重新上传并确认样本',
    recordId: null,
  });
  expect(f.submit).not.toHaveBeenCalled();
  expect(f.ensureAudioPrivate).not.toHaveBeenCalled();
});

it('preserves a confirmed clone without an audition as terminal, without publishing or retrying', async () => {
  const f = await fixture();
  const sampleAssetId = await f.sample();
  f.submit.mockImplementationOnce((admission, key, input, signal) =>
    submitAudio(admission, key, input, signal, async () =>
      Response.json({ base_resp: { status_code: 0 } }),
    ),
  );
  const { job } = await f.jobs.cloneFromTool(f.actor, f.cloneBody(sampleAssetId));
  expect(await f.settled(job.jobId, 'failed')).toMatchObject({
    upstreamConfirmed: true,
    errorCode: 'AUDIO_AUDITION_MISSING',
    recordId: null,
    voiceRef: job.voiceRef,
    recoverable: false,
  });
  await expect(f.jobs.recover(f.actor, job.jobId)).rejects.toMatchObject({
    code: 'AUDIO_AUDITION_MISSING',
  });
  expect(f.publishAudio).not.toHaveBeenCalled();
  expect(f.submit).toHaveBeenCalledOnce();
});

it.each([
  [200, '  声音\n不可用 ', '声音 不可用'],
  [200, 'Bearer credential', null],
  [202, 'not a final acknowledgement', null],
  [401, 'synthetic-audio-key', null],
  [400, '配音内容不符合规范', '配音内容不符合规范'],
  [422, '?token=private', null],
] as const)(
  'persists only the public reason for a confirmed audio rejection %s %#',
  async (status, message, expected) => {
    const f = await fixture();
    const once = vi.fn(async () =>
      Response.json(
        status < 300
          ? { base_resp: { status_code: 1001, status_msg: message } }
          : { error: { message } },
        { status },
      ),
    );
    f.submit.mockImplementationOnce((admission, key, input, signal) =>
      submitAudio(admission, key, input, signal, once),
    );
    const { job } = await f.jobs.create(f.actor, f.body);
    expect(await f.settled(job.jobId, 'failed')).toMatchObject({
      errorCode: 'AUDIO_UPSTREAM_REJECTED',
      errorMessage: expected,
      recordId: null,
      recoverable: false,
    });
    expect(
      (
        await pool.query('SELECT event_kind FROM mio_audio_creation_outbox WHERE job_id=$1', [
          job.jobId,
        ])
      ).rows,
    ).toEqual([{ event_kind: 'failed' }]);
    expect((await f.baseStore.owned(f.actor.userId, job.jobId)).error_message).toBe(expected);
    expect(once).toHaveBeenCalledOnce();
    expect(f.publishAudio).not.toHaveBeenCalled();
  },
);

it('closes fresh clone admission when the exact route is disabled during asset HEAD', async () => {
  const f = await fixture();
  const sampleAssetId = await f.sample();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.head.mockImplementationOnce(async (key) => {
    entered.resolve();
    await resume.promise;
    return f.headObject(key);
  });
  const pending = f.jobs.cloneFromTool(f.actor, f.cloneBody(sampleAssetId));
  const rejected = expect(pending).rejects.toMatchObject({ code: 'AUDIO_OPERATION_UNAVAILABLE' });
  await entered.promise;
  try {
    await pool.query(
      `UPDATE mio_provider_model_routes SET enabled=false,declaration_version=declaration_version+1
       WHERE raw_model_id=$1 AND operation='audio.clone'`,
      [f.modelId],
    );
  } finally {
    resume.resolve();
  }
  await rejected;
  expect(
    (await pool.query('SELECT id FROM mio_audio_jobs WHERE owner_id=$1', [f.actor.userId]))
      .rowCount,
  ).toBe(0);
  expect(f.submit).not.toHaveBeenCalled();
});

function useLongCloneAudition(f: Awaited<ReturnType<typeof fixture>>) {
  const referenceHash = 'b'.repeat(64);
  f.inspect.mockImplementation(async (input) => {
    const original = await f.inspectObject(input);
    if (!input.videoReferenceAssetId) return original;
    return {
      ...original,
      durationMs: 13_000,
      format: 'wav',
      mimeType: 'audio/wav',
      codec: 'pcm_s16le',
      videoReference: {
        assetId: input.videoReferenceAssetId,
        durationMs: 4000,
        sizeBytes: 7500,
        sha256: referenceHash,
        etag: 'voice-reference-etag',
      },
    };
  });
}

it('settles a confirmed but too-short clone audition without exposing a ready voice or sending again', async () => {
  const f = await fixture();
  const sampleId = await f.sample();
  f.inspect.mockImplementation(async (input) => {
    const inspected = await f.inspectObject(input);
    return input.videoReferenceAssetId ? { ...inspected, durationMs: 1999 } : inspected;
  });
  const { job } = await cloneWithAudition(f, sampleId);
  const failed = await f.settled(job.jobId, 'failed');
  expect(failed).toMatchObject({
    errorCode: 'AUDIO_OUTPUT_INVALID',
    upstreamConfirmed: true,
    recoverable: false,
    recordId: null,
    outputs: [],
  });
  expect(await f.providers.voices.get(f.actor.userId, failed.voiceRef!)).toMatchObject({
    cloneStatus: 'failed',
    previewAssetId: null,
    generationAvailable: false,
  });
  expect(await f.jobs.recover(f.actor, job.jobId)).toEqual(failed);
  expect(f.submit).toHaveBeenCalledOnce();
  expect(f.publishAudio).not.toHaveBeenCalled();
});

it('preserves the full clone audition and resumes the same private reference checkpoint after publication failure', async () => {
  const f = await fixture();
  const sampleId = await f.sample();
  useLongCloneAudition(f);
  f.failPublish(true);
  const { job } = await cloneWithAudition(f, sampleId);
  await vi.waitFor(async () =>
    expect((await f.jobs.get(f.actor, job.jobId)).recoverable).toBe(true),
  );
  const privateAsset = f.publishAudio.mock.calls.find(
    ([published]) => published.storageClass === 'internal',
  )?.[0];
  expect(privateAsset).toMatchObject({
    contentType: 'audio/mpeg',
    filename: 'voice-reference.mp3',
    assetKind: 'derived',
    storageClass: 'internal',
    ownerId: f.actor.userId,
  });
  expect(await f.baseStore.gcAssetIds(f.actor.userId)).toContain(privateAsset!.assetId);
  f.failPublish(false);
  await f.jobs.recover(f.actor, job.jobId);
  const ready = await f.settled(job.jobId, 'ready');
  expect(f.submit).toHaveBeenCalledOnce();
  expect(f.inspect.mock.calls.filter(([input]) => input.purpose === 'output')).toHaveLength(1);
  const [output] = ready.outputs;
  expect(output).toMatchObject({ durationMs: 13_000, format: 'wav' });
  expect(output!.assetId).not.toBe(privateAsset!.assetId);
  const voice = await f.providers.voices.get(f.actor.userId, ready.voiceRef!);
  expect(voice).toMatchObject({ previewAssetId: output!.assetId });
  expect(voice).not.toHaveProperty('videoReferenceAssetId');
  expect(
    (
      await pool.query(
        'SELECT video_reference_asset_id,video_reference_duration_ms FROM mio_provider_voices WHERE id=$1',
        [ready.voiceRef],
      )
    ).rows,
  ).toEqual([
    { video_reference_asset_id: privateAsset!.assetId, video_reference_duration_ms: 4000 },
  ]);
  expect(
    (
      await assetPool.query(
        'SELECT a.asset_kind,a.storage_class,EXISTS(SELECT 1 FROM mio_storage_objects s WHERE s.owner_id=a.owner_id AND s.object_key=a.raw_key) AS charged FROM mio_assets a WHERE a.id=$1',
        [privateAsset!.assetId],
      )
    ).rows,
  ).toEqual([{ asset_kind: 'derived', storage_class: 'internal', charged: false }]);
  const receive = (id: string, event: Parameters<AssetStore['applyAudioAssetEvent']>[1]) =>
    f.assets.applyAudioAssetEvent(id, event);
  const drain = async () => {
    for (let index = 0; index < 4; index++) await f.baseStore.assetOutbox.deliver(receive);
  };
  await drain();
  const held = () =>
    assetPool
      .query(
        "SELECT asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='provider_voice' AND holder_id=$2",
        [f.actor.userId, ready.voiceRef],
      )
      .then(({ rows }) => rows.map((row) => row.asset_id).sort());
  expect(await held()).toEqual([sampleId, output!.assetId, privateAsset!.assetId].sort());
  // The legacy holder migration must carry today's anchor, including when its stable
  // event ID has not yet been allocated for a voice first published by current A.
  await f.jobs.close();
  await pool.query(providerSchemaSQL);
  await pool.query(providerSchemaSQL);
  await drain();
  expect(await held()).toEqual([sampleId, output!.assetId, privateAsset!.assetId].sort());
  const { call } = await workbenchHttp(f);
  expect((await call('/voices/' + ready.voiceRef, 'DELETE')).status).toBe(204);
  await drain();
  expect(await held()).toEqual([]);
  expect(await f.baseStore.gcAssetIds(f.actor.userId)).not.toContain(privateAsset!.assetId);
  expect(await f.baseStore.gcAssetIds(f.actor.userId)).toContain(output!.assetId);
});

it('retires a failed publication locator after cancelling a recoverable clone, with the original sample still held', async () => {
  const f = await fixture();
  const sampleId = await f.sample();
  useLongCloneAudition(f);
  f.publishAudio.mockImplementation(async (input) => {
    if (input.storageClass === 'internal') throw new Error('FIXTURE_ANCHOR_PUBLICATION_FAILED');
    return f.assets.publishAudio(input);
  });
  const { job } = await cloneWithAudition(f, sampleId);
  await vi.waitFor(async () =>
    expect((await f.jobs.get(f.actor, job.jobId)).recoverable).toBe(true),
  );
  const recorded = f.publishAudio.mock.calls.find(
    ([published]) => published.storageClass === 'internal',
  );
  expect(recorded).toBeDefined();
  const [reference] = recorded!;
  const cancelled = await f.jobs.cancel(f.actor, job.jobId);
  expect(cancelled).toMatchObject({
    status: 'cancelled',
    upstreamConfirmed: true,
    recoverable: false,
  });
  const receive = (id: string, event: Parameters<AssetStore['applyAudioAssetEvent']>[1]) =>
    f.assets.applyAudioAssetEvent(id, event);
  for (let round = 0; round < 3; round++) await f.baseStore.assetOutbox.deliver(receive);
  expect(
    (
      await assetPool.query(
        'SELECT state,owner_id,next_attempt_at>now() AS deferred FROM mio_asset_gc_objects WHERE object_key=$1',
        [reference.key],
      )
    ).rows,
  ).toEqual([{ state: 'pending', owner_id: f.actor.userId, deferred: true }]);
  expect(
    (await assetPool.query('SELECT 1 FROM mio_assets WHERE id=$1', [reference.assetId])).rowCount,
  ).toBe(0);
  expect(
    (
      await assetPool.query(
        "SELECT 1 FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2 AND holder_type='audio_job'",
        [f.actor.userId, sampleId],
      )
    ).rowCount,
  ).toBe(1);
  expect(await f.jobs.recover(f.actor, job.jobId)).toEqual(cancelled);
  expect(f.submit).toHaveBeenCalledOnce();
});

it('keeps an accepted clone on the frozen route after the route closes', async () => {
  const f = await fixture();
  const sampleAssetId = await f.sample();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.inspect.mockImplementationOnce(async (input) => {
    entered.resolve();
    await resume.promise;
    return f.inspectObject(input);
  });
  f.submit.mockImplementationOnce(async (_admission, _key, input) => ({
    bytes: Buffer.from('checkpoint-audio-fixture'),
    voiceId: input.voiceId!,
  }));
  const body = f.cloneBody(sampleAssetId);
  const { job } = await f.jobs.cloneFromTool(f.actor, body);
  await entered.promise;
  try {
    await pool.query(
      `UPDATE mio_provider_model_routes SET enabled=false,declaration_version=declaration_version+1
       WHERE raw_model_id=$1 AND operation='audio.clone'`,
      [f.modelId],
    );
    expect(await f.jobs.cloneFromTool(f.actor, body)).toMatchObject({
      created: false,
      job: { jobId: job.jobId },
    });
  } finally {
    resume.resolve();
  }
  expect(await f.settled(job.jobId, 'ready')).toMatchObject({ upstreamConfirmed: true });
  expect(f.submit).toHaveBeenCalledOnce();
});

it('never changes the ACL of an already stored output if the asset identity belongs to a different owner', async () => {
  const f = await fixture();
  f.failPublish(true);
  const { job } = await f.jobs.create(f.actor, f.body);
  await vi.waitFor(async () =>
    expect((await f.jobs.get(f.actor, job.jobId)).recoverable).toBe(true),
  );
  const original = f.publishAudio.mock.calls[0]![0];
  const otherOwner = randomUUID();
  await assetPool.query('UPDATE mio_assets SET owner_id=$2 WHERE id=$1', [
    original.assetId,
    otherOwner,
  ]);
  f.failPublish(false);
  await f.jobs.recover(f.actor, job.jobId);
  await vi.waitFor(async () =>
    expect(await f.jobs.get(f.actor, job.jobId)).toMatchObject({
      status: 'materializing',
      errorCode: 'AUDIO_STORAGE_UNAVAILABLE',
      recoverable: true,
    }),
  );
  expect(f.ensureAudioPrivate).not.toHaveBeenCalled();
  expect(f.submit).toHaveBeenCalledOnce();
  expect(await f.assets.owned(original.assetId, otherOwner)).toMatchObject({
    raw_key: original.key,
  });
});

it.each([
  [403, 'AUDIO_STORAGE_UNAVAILABLE'],
  [412, 'AUDIO_SAMPLE_CHANGED'],
])(
  'stops before the first clone POST when the verified sample private ACL fails with HTTP %s',
  async (statusCode, code) => {
    const f = await fixture();
    const sampleAssetId = await f.sample();
    f.ensureAudioPrivate.mockRejectedValueOnce(
      Object.assign(new Error('ACL_FIXTURE_FAILURE'), { statusCode }),
    );
    const { job } = await f.jobs.cloneFromTool(f.actor, {
      requestId: randomUUID(),
      modelRef: f.modelRef,
      sampleAssetId,
      name: '授权样本',
      auditionText: '请试听这段文字。',
      sampleAuthorization: true,
    });
    expect(await f.settled(job.jobId, 'failed')).toMatchObject({
      errorCode: code,
      upstreamConfirmed: false,
      recordId: null,
    });
    expect(f.inspect).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ purpose: 'sample', assetId: sampleAssetId }),
      expect.any(AbortSignal),
    );
    expect(f.ensureAudioPrivate).toHaveBeenCalledOnce();
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.publishAudio).not.toHaveBeenCalled();
  },
);

async function workbenchHttp(f: Awaited<ReturnType<typeof fixture>>, jobs = f.jobs) {
  const origin = 'https://workbench-audio.fixture';
  const other = { userId: randomUUID(), sessionId: 'other-audio-owner' };
  const auth = async (headers: Headers) =>
    headers.get('cookie') === 'session=owner' ? f.actor : other;
  const server = createServer(createAudioHandler(f.providers, auth, [origin], jobs));
  const address = await listenLoopback(server);
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const base = `http://127.0.0.1:${address.port}/api/v1/audio`;
  const call = (path: string, method = 'GET', body?: unknown, cookie = 'owner') =>
    fetch(base + path, {
      method,
      signal: AbortSignal.timeout(8000),
      headers: {
        cookie: 'session=' + cookie,
        origin,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const cloneInput = (sampleAssetId: string) => ({
    requestId: randomUUID(),
    modelRef: f.modelRef,
    sampleAssetId,
    name: '工作台音色',
    sampleAuthorization: true,
    scriptId: 'S06',
    scriptVersion: 'recording_zh_v1',
    previewTextVersion: 'voice_preview_zh_v1',
    tags: ['影视配音', '配音练习', ' 影视配音 '],
    notes: '授权样本',
  });
  return { call, cloneInput };
}

it('distinguishes text, parameter and protocol errors at the authenticated audio endpoint', async () => {
  const f = await fixture();
  const { call } = await workbenchHttp(f);
  for (const [patch, code, message] of [
    [{ text: '  ' }, 'AUDIO_TEXT_INVALID', '请输入配音文案'],
    [{ text: '语\u0001音' }, 'AUDIO_TEXT_INVALID', '配音文案包含不支持的控制字符，请清理后重试'],
    [
      { parameters: { speed: 3 } },
      'AUDIO_PARAMETERS_INVALID',
      '语速超出当前模型允许范围（0.5 ~ 2）',
    ],
    [
      { parameters: { volume: 0 } },
      'AUDIO_PARAMETERS_INVALID',
      '音量超出当前模型允许范围（0.01 ~ 10）',
    ],
    [
      { parameters: { pitch: 13 } },
      'AUDIO_PARAMETERS_INVALID',
      '音调超出当前模型允许范围（-12 ~ 12）',
    ],
    [
      { parameters: { pitch: 0.5 } },
      'AUDIO_PARAMETERS_INVALID',
      '音调需为当前模型允许范围内的整数（-12 ~ 12）',
    ],
    [
      { parameters: { format: 'ogg' } },
      'AUDIO_FORMAT_INVALID',
      '当前配音模型不支持输出格式 ogg（可选：wav、mp3）',
    ],
    [
      { parameters: { voiceModify: { pitch: 0 } } },
      'AUDIO_PARAMETERS_INVALID',
      '当前配音模型或输出格式不支持音色调节',
    ],
    [{ text: true }, 'AUDIO_TEXT_INVALID'],
    [{ text: '\ud800' }, 'AUDIO_TEXT_INVALID'],
    [{ parameters: { speed: '3' } }, 'AUDIO_PARAMETERS_INVALID', '语速需要填写有效数字'],
    [
      { parameters: { voiceModify: {} } },
      'AUDIO_PARAMETERS_INVALID',
      '请至少设置一项音色调节参数或关闭音色调节',
    ],
    [
      { parameters: { voiceModify: { soundEffects: 3 } } },
      'AUDIO_PARAMETERS_INVALID',
      '请重新选择音效',
    ],
    [{ parameters: { format: 1 } }, 'AUDIO_FORMAT_INVALID'],
    [{ parameters: { voiceModify: { unknown: 1 } } }, 'AUDIO_PARAMETERS_INVALID'],
    [{ parameters: { unknown: true } }, 'BODY_INVALID'],
    [{ voiceRef: 'bad' }, 'AUDIO_ID_INVALID'],
  ] as const) {
    const denied = await call('/jobs', 'POST', { ...f.body, ...patch });
    expect(denied.status).toBe(400);
    expect(await denied.json()).toEqual({
      error: { code, message: message ?? code, requestId: denied.headers.get('x-request-id') },
    });
  }
  expect(() => audioText('中文', 2, 5)).toThrow(
    expect.objectContaining({
      code: 'AUDIO_TEXT_INVALID',
      publicMessage: '配音文案体积超出当前模型上限，请精简后重试',
    }),
  );
  expect(f.submit).not.toHaveBeenCalled();
});

it('retains the clone sample duration error on a queued job without submitting it', async () => {
  const f = await fixture();
  const id = await f.sample();
  f.inspect.mockRejectedValueOnce(new AudioMediaError('AUDIO_DURATION_INVALID'));
  const { job } = await f.jobs.cloneFromTool(f.actor, f.cloneBody(id));
  expect(await f.settled(job.jobId, 'failed')).toMatchObject({
    errorCode: 'AUDIO_SAMPLE_DURATION_INVALID',
    errorMessage: '参考音频时长需在 10 至 300 秒之间',
  });
  expect(f.submit).not.toHaveBeenCalled();
});

it('rejects unversioned clone text, metadata bounds and spoofed or oversized samples through HTTP', async () => {
  const f = await fixture();
  const { call, cloneInput } = await workbenchHttp(f);
  const id = await f.sample(Buffer.from('RIFFnot-a-verified-WAV'));
  const request = cloneInput(id);
  const longName = await call('/voices/clone', 'POST', { ...request, name: '😀'.repeat(101) });
  expect(longName.status).toBe(400);
  expect(await longName.json()).toMatchObject({
    error: {
      code: 'AUDIO_TEXT_INVALID',
      message: '音色名称共 101 字，超出当前模型 100 字上限，请精简后重试',
    },
  });
  for (const [patch, code, message] of [
    [
      { sampleAuthorization: false },
      'AUDIO_SAMPLE_AUTHORIZATION_REQUIRED',
      '请确认已获得录音样本的使用授权',
    ],
    [
      { scriptId: 'S11' },
      'AUDIO_CLONE_SCRIPT_INVALID',
      '录音脚本或版本无效，请刷新后重新选择录音脚本',
    ],
    [
      { sampleAuthorization: 'true' },
      'AUDIO_SAMPLE_AUTHORIZATION_REQUIRED',
      'AUDIO_SAMPLE_AUTHORIZATION_REQUIRED',
    ],
    [{ scriptVersion: 2 }, 'AUDIO_CLONE_SCRIPT_INVALID', 'AUDIO_CLONE_SCRIPT_INVALID'],
    [
      { scriptVersion: 'recording_zh_v2' },
      'AUDIO_CLONE_SCRIPT_INVALID',
      '录音脚本或版本无效，请刷新后重新选择录音脚本',
    ],
    [{ previewTextVersion: 'voice_preview_zh_v2' }, 'AUDIO_CLONE_SCRIPT_INVALID'],
    [
      { tags: Array.from({ length: 9 }, (_, index) => '标签' + index) },
      'AUDIO_CLONE_TAGS_INVALID',
      '自定义音色标签不能超过 8 个',
    ],
    [{ tags: ['😀'.repeat(13)] }, 'AUDIO_CLONE_TAGS_INVALID', '每个音色标签不能超过 12 字'],
    [{ tags: [' '] }, 'AUDIO_CLONE_TAGS_INVALID'],
    [{ notes: '😀'.repeat(201) }, 'AUDIO_CLONE_NOTES_INVALID', '音色备注不能超过 200 字'],
    [{ recordingText: '替换正文' }, 'BODY_INVALID'],
    [{ auditionText: '替换试听' }, 'BODY_INVALID'],
  ] as const) {
    const rejected = await call('/voices/clone', 'POST', { ...request, ...patch });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({
      error: { code, ...(message ? { message } : {}) },
    });
  }
  expect(f.inspect).not.toHaveBeenCalled();
  const directory = await mkdtemp(join(tmpdir(), 'mio-workbench-clone-sample-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  f.inspect.mockImplementationOnce(async (input, signal) => {
    const { jobId, purpose, ...object } = input;
    const command = {
      version: 1,
      type: 'audio.inspect.request',
      profile: AUDIO_INSPECT_PROFILE,
      messageId: randomUUID(),
      inspectionId: randomUUID(),
      jobId,
      purpose,
      input: object,
    } as const;
    await writeFile(paths(directory, command.inspectionId).input, f.readSampleBytes(input.key));
    try {
      return await inspectAudio(directory, command, null, signal!);
    } catch (error) {
      expect(error).toMatchObject({ code: 'INPUT_INVALID' });
      throw new AudioMediaError('AUDIO_INPUT_INVALID');
    }
  });
  const spoofed = await call('/voices/clone', 'POST', request);
  expect(spoofed.status).toBe(400);
  expect(await spoofed.json()).toMatchObject({
    error: {
      code: 'AUDIO_SAMPLE_FORMAT_INVALID',
      message: '参考音频格式不受当前模型支持，请更换合规音频文件',
    },
  });

  for (const durationMs of [9999, 300001]) {
    f.inspect.mockImplementationOnce(async (input) => ({
      ...(await f.inspectObject(input)),
      durationMs,
    }));
    const rejected = await call('/voices/clone', 'POST', request);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({
      error: {
        code: 'AUDIO_SAMPLE_DURATION_INVALID',
        message: '参考音频时长需在 10 至 300 秒之间',
      },
    });
  }
  await assetPool.query('UPDATE mio_assets SET size_bytes=$2 WHERE id=$1', [
    id,
    20 * 1024 * 1024 + 1,
  ]);
  const oversized = await call('/voices/clone', 'POST', request);
  expect(oversized.status).toBe(400);
  expect(await oversized.json()).toMatchObject({
    error: { code: 'AUDIO_SAMPLE_INVALID', message: '参考音频文件过大，请控制在 20MB 以内' },
  });
  expect(f.submit).not.toHaveBeenCalled();
  expect(
    (await pool.query('SELECT 1 FROM mio_audio_jobs WHERE owner_id=$1', [f.actor.userId])).rowCount,
  ).toBe(0);
});

it('shares same-input clone admission, rejects conflicting input and preserves the stable pending voice', async () => {
  const f = await fixture();
  const { call, cloneInput } = await workbenchHttp(f);
  const input = cloneInput(await f.sample());
  const firstEntered = Promise.withResolvers<void>();
  const available = Promise.withResolvers<void>();
  const finishSubmit = Promise.withResolvers<void>();
  f.inspect.mockImplementationOnce(async (request) => {
    firstEntered.resolve();
    await available.promise;
    return f.inspectObject(request);
  });
  const clone = vi.spyOn(f.jobs, 'clone');
  f.submit.mockImplementationOnce(async (_admission, _key, request) => {
    await finishSubmit.promise;
    return { bytes: f.output, voiceId: request.voiceId! };
  });
  const first = call('/voices/clone', 'POST', input);
  let second: Promise<Response> | undefined;
  try {
    await Promise.race([
      firstEntered.promise,
      first.then(() => {
        throw new Error('first inspection did not start');
      }),
    ]);
    second = call('/voices/clone', 'POST', input);
    await vi.waitFor(() => expect(clone).toHaveBeenCalledTimes(2));
    expect(f.findRequest).toHaveBeenCalledTimes(2);
    const conflict = await call('/voices/clone', 'POST', { ...input, name: '另一个名字' });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
    expect(f.findRequest).toHaveBeenCalledTimes(3);
    expect(f.inspect).toHaveBeenCalledOnce();
    available.resolve();
    const accepted = await first;
    expect(accepted.status).toBe(202);
    const job = await accepted.json();
    const voiceRef = job.voiceRef as string;
    expect(voiceRef).toMatch(/^[a-f0-9-]{36}$/);
    expect(voiceRef).not.toBe(job.jobId);
    const pending = {
      voiceRef,
      cloneStatus: 'pending',
      generationAvailable: false,
      previewAssetId: null,
      tags: ['影视配音', '配音练习'],
      notes: '授权样本',
      errorCode: null,
    };
    expect(await (await call('/voices/' + voiceRef)).json()).toMatchObject(pending);
    expect(await (await call('/voices?source=voice_cloning')).json()).toMatchObject({
      items: [pending],
    });
    const blocked = await call('/jobs', 'POST', { ...f.body, voiceRef });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: 'VOICE_UNAVAILABLE' } });
    const concurrent = await second;
    expect(concurrent.status).toBe(200);
    expect(await concurrent.json()).toMatchObject({ jobId: job.jobId, voiceRef });

    finishSubmit.resolve();
    const ready = await f.settled(job.jobId, 'ready');
    expect(ready).toMatchObject({ voiceRef, text: VOICE_PREVIEW_TEXT });
    expect(await (await call('/voices/' + voiceRef)).json()).toMatchObject({
      ...pending,
      cloneStatus: 'ready',
      generationAvailable: true,
      previewAssetId: ready.assetIds[0],
    });
    expect((await call('/voices/' + voiceRef, 'GET', undefined, 'other')).status).toBe(404);
    const replayed = await call('/voices/clone', 'POST', input);
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toEqual(ready);
    expect(f.inspect.mock.calls.filter(([request]) => request.purpose === 'sample')).toHaveLength(
      1,
    );
    expect(f.submit).toHaveBeenCalledOnce();
    expect(f.submit.mock.calls[0]![2]).toMatchObject({ text: VOICE_PREVIEW_TEXT });
    const saved = (await pool.query('SELECT input FROM mio_audio_jobs WHERE id=$1', [job.jobId]))
      .rows[0]!.input;
    expect(saved.cloneMetadata).toEqual({
      scriptId: 'S06',
      scriptVersion: 'recording_zh_v1',
      previewTextVersion: 'voice_preview_zh_v1',
      tags: pending.tags,
      notes: pending.notes,
    });
  } finally {
    available.resolve();
    finishSubmit.resolve();
    await Promise.allSettled([first, second]);
  }
});

it('joins the same local clone when its earlier receipt miss is returned after admission completes', async () => {
  const f = await fixture();
  const { call, cloneInput } = await workbenchHttp(f);
  const input = cloneInput(await f.sample());
  const receiptMiss = Promise.withResolvers<void>();
  const releaseReceipt = Promise.withResolvers<void>();
  f.findRequest.mockImplementationOnce(async (...args) => {
    const row = await f.baseStore.request(...args);
    expect(row).toBeUndefined();
    receiptMiss.resolve();
    await releaseReceipt.promise;
    return row;
  });
  f.submit.mockImplementationOnce(async (_admission, _key, request) => ({
    bytes: f.output,
    voiceId: request.voiceId!,
  }));
  const first = call('/voices/clone', 'POST', input);
  try {
    await Promise.race([
      receiptMiss.promise,
      first.then(() => {
        throw new Error('initial receipt miss did not reach the test');
      }),
    ]);
    const accepted = await call('/voices/clone', 'POST', input);
    expect(accepted.status).toBe(202);
    const { jobId, voiceRef } = await accepted.json();
    releaseReceipt.resolve();
    const reply = await first;
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ jobId, voiceRef });
    await f.settled(jobId, 'ready');
    expect(f.findRequest).toHaveBeenCalledTimes(2);
    expect(f.inspect.mock.calls.filter(([request]) => request.purpose === 'sample')).toHaveLength(
      1,
    );
    expect(f.submit).toHaveBeenCalledOnce();
  } finally {
    releaseReceipt.resolve();
    await Promise.allSettled([first]);
  }
});

it('replays another service receipt before rejecting a conflicting local clone admission', async () => {
  const f = await fixture();
  const local = await workbenchHttp(f);
  const remote = await workbenchHttp(f, f.startPeer());
  const input = local.cloneInput(await f.sample());
  const remoteInput = { ...input, name: '另一服务先受理' };
  const inspecting = Promise.withResolvers<void>();
  const releaseInspection = Promise.withResolvers<void>();
  f.inspect.mockImplementationOnce(async (request) => {
    inspecting.resolve();
    await releaseInspection.promise;
    return f.inspectObject(request);
  });
  f.submit.mockImplementationOnce(async (_admission, _key, request) => ({
    bytes: f.output,
    voiceId: request.voiceId!,
  }));
  const first = local.call('/voices/clone', 'POST', input);
  try {
    await Promise.race([
      inspecting.promise,
      first.then(() => {
        throw new Error('local sample inspection did not start');
      }),
    ]);
    const winning = await remote.call('/voices/clone', 'POST', remoteInput);
    expect(winning.status).toBe(202);
    const { jobId, voiceRef } = await winning.json();
    const replay = await local.call('/voices/clone', 'POST', remoteInput);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ jobId, voiceRef });
    expect(f.findRequest).toHaveBeenCalledTimes(3);
    releaseInspection.resolve();
    const conflicting = await first;
    expect(conflicting.status).toBe(409);
    expect(await conflicting.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
    await f.settled(jobId, 'ready');
    expect(f.submit).toHaveBeenCalledOnce();
    expect(
      (await pool.query('SELECT id FROM mio_audio_jobs WHERE owner_id=$1', [f.actor.userId])).rows,
    ).toEqual([{ id: jobId }]);
  } finally {
    releaseInspection.resolve();
    await Promise.allSettled([first]);
  }
});

it('checks existing clone receipts before refusing over-capacity admission without sample work', async () => {
  const f = await fixture();
  const { call, cloneInput } = await workbenchHttp(f);
  const input = cloneInput(await f.sample());
  const release = Promise.withResolvers<void>();
  f.submit.mockImplementation(async (_admission, _key, request) => {
    await release.promise;
    return { bytes: f.output, ...(request.voiceId ? { voiceId: request.voiceId } : {}) };
  });
  try {
    const clone = await call('/voices/clone', 'POST', input);
    expect(clone.status).toBe(202);
    const { jobId, voiceRef } = await clone.json();
    expect((await call('/jobs', 'POST', f.body)).status).toBe(202);
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledTimes(2));
    f.inspect.mockClear();
    f.head.mockClear();
    f.ensureAudioPrivate.mockClear();

    const duplicate = await call('/voices/clone', 'POST', input);
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ jobId, voiceRef, status: 'submitted' });
    const result = await call('/voices/clone', 'POST', { ...input, requestId: randomUUID() });
    expect(result.status).toBe(429);
    expect(await result.json()).toMatchObject({ error: { code: 'AUDIO_CONCURRENCY_LIMIT' } });
    expect(f.inspect).not.toHaveBeenCalled();
    expect(f.head).not.toHaveBeenCalled();
    expect(f.ensureAudioPrivate).not.toHaveBeenCalled();
    expect(f.submit).toHaveBeenCalledTimes(2);
  } finally {
    release.resolve();
  }
});

it('keeps failure metadata and exposes a non-generating failed clone after a provider rejection', async () => {
  const f = await fixture();
  const { call, cloneInput } = await workbenchHttp(f);
  f.submit.mockRejectedValueOnce(
    new AudioError(503, 'AUDIO_UPSTREAM_REJECTED', undefined, { publicMessage: '请更换录音样本' }),
  );
  const response = await call('/voices/clone', 'POST', cloneInput(await f.sample()));
  expect(response.status).toBe(202);
  const accepted = await response.json();
  await f.settled(accepted.jobId, 'failed');
  const expected = {
    voiceRef: accepted.voiceRef,
    cloneStatus: 'failed',
    generationAvailable: false,
    tags: ['影视配音', '配音练习'],
    notes: '授权样本',
    errorCode: 'AUDIO_UPSTREAM_REJECTED',
    errorMessage: '请更换录音样本',
  };
  const tool = await f.jobs.listVoices(f.actor, new URLSearchParams('source=voice_cloning'));
  expect(tool.items[0]).not.toHaveProperty('errorMessage');
  expect(await (await call('/voices/' + accepted.voiceRef)).json()).toMatchObject(expected);
  expect(await (await call('/voices?source=voice_cloning')).json()).toMatchObject({
    items: [expected],
  });
  const tts = await call('/jobs', 'POST', { ...f.body, voiceRef: accepted.voiceRef });
  expect(tts.status).toBe(409);
  expect(await tts.json()).toMatchObject({ error: { code: 'VOICE_UNAVAILABLE' } });
  expect(f.submit).toHaveBeenCalledOnce();
});

it.each(['before-settlement', 'after-tts'] as const)(
  'keeps a clone tombstoned when deleted %s and releases only voice-related holders',
  async (when) => {
    const f = await fixture();
    if (when === 'before-settlement') useLongCloneAudition(f);
    const { call, cloneInput } = await workbenchHttp(f);
    const sampleId = await f.sample();
    const offered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    f.submit.mockImplementationOnce(async (_admission, _key, request) => {
      offered.resolve();
      await finish.promise;
      return { bytes: f.output, voiceId: request.voiceId! };
    });
    const submit = await call('/voices/clone', 'POST', cloneInput(sampleId));
    expect(submit.status).toBe(202);
    const { jobId, voiceRef } = await submit.json();
    const receive = (id: string, event: Parameters<AssetStore['applyAudioAssetEvent']>[1]) =>
      f.assets.applyAudioAssetEvent(id, event);
    const drain = async () => {
      for (let i = 0; i < 5; i++) await f.baseStore.assetOutbox.deliver(receive);
    };
    let ttsId: string | undefined;
    try {
      await offered.promise;
      const options = await call('/voices/' + voiceRef, 'OPTIONS');
      expect(options.status).toBe(204);
      expect(options.headers.get('access-control-allow-methods')).toContain('DELETE');
      expect((await call('/voices/' + voiceRef, 'DELETE', undefined, 'other')).status).toBe(404);
      expect((await call('/voices/' + f.voiceRef, 'DELETE')).status).toBe(404);
      if (when === 'after-tts') {
        finish.resolve();
        await f.settled(jobId, 'ready');
        const tts = await call('/jobs', 'POST', { ...f.body, voiceRef });
        expect(tts.status).toBe(202);
        ttsId = (await tts.json()).jobId as string;
        await f.settled(ttsId, 'ready');
        await drain();
        expect(
          (
            await assetPool.query(
              "SELECT 1 FROM mio_asset_holders WHERE holder_type='provider_voice' AND holder_id=$1",
              [voiceRef],
            )
          ).rowCount,
        ).toBe(2);
      } else {
        expect(
          (await pool.query('SELECT upstream_id FROM mio_provider_voices WHERE id=$1', [voiceRef]))
            .rows,
        ).toEqual([{ upstream_id: null }]);
      }
      const unexpected = await call('/voices/' + voiceRef, 'DELETE', {});
      expect(unexpected.status).toBe(400);
      expect(await unexpected.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
      expect((await call('/voices/' + voiceRef, 'DELETE')).status).toBe(204);
      expect((await call('/voices/refresh', 'POST', {})).status).toBe(200);
      expect((await call('/voices/' + voiceRef)).status).toBe(404);
      finish.resolve();
      await f.settled(jobId, 'ready');
      // Wait for the fixture's final writes and stop polling before taking DDL locks.
      await f.jobs.close();
      await drain();
      await pool.query(providerSchemaSQL);
      await drain();
      expect((await call('/voices/refresh', 'POST', {})).status).toBe(200);
      expect(await (await call('/voices?source=voice_cloning')).json()).toMatchObject({
        items: [],
        total: 0,
      });
      expect(
        (
          await assetPool.query(
            "SELECT 1 FROM mio_asset_holders WHERE (holder_type='provider_voice' AND holder_id=$1) OR (holder_type='audio_job' AND holder_id=$2)",
            [voiceRef, jobId],
          )
        ).rowCount,
      ).toBe(0);
      expect(await f.baseStore.gcAssetIds(f.actor.userId)).not.toContain(sampleId);
      if (when === 'before-settlement') {
        const privateAsset = f.publishAudio.mock.calls.find(
          ([published]) => published.storageClass === 'internal',
        )?.[0];
        expect(privateAsset).toMatchObject({ assetKind: 'derived', storageClass: 'internal' });
        expect(
          (
            await assetPool.query('SELECT 1 FROM mio_asset_holders WHERE asset_id=$1', [
              privateAsset!.assetId,
            ])
          ).rowCount,
        ).toBe(0);
        expect(
          (
            await pool.query(
              'SELECT video_reference_asset_id FROM mio_provider_voices WHERE id=$1',
              [voiceRef],
            )
          ).rows,
        ).toEqual([{ video_reference_asset_id: null }]);
      }
      const histories = (
        await assetPool.query(
          `SELECT business_task_id,context_type,source_snapshot->'voiceSnapshot' AS voice
           FROM mio_asset_history WHERE owner_id=$1 ORDER BY context_type NULLS FIRST`,
          [f.actor.userId],
        )
      ).rows;
      const voice = { name: '工作台音色', source: 'voice_cloning' };
      expect(histories).toEqual([
        { business_task_id: jobId, context_type: null, voice },
        ...(ttsId ? [{ business_task_id: ttsId, context_type: 'workbench', voice }] : []),
      ]);
    } finally {
      finish.resolve();
    }
  },
);

it('rejects disabled segmented markers before public TTS reads a model or replays a receipt', async () => {
  const f = await fixture();
  const { call } = await workbenchHttp(f);
  const text = '{happy}你好{/happy}';
  const snapshot = vi.spyOn(f.providers, 'snapshotAudio');
  const unknown = await call('/jobs', 'POST', {
    ...f.body,
    modelRef: 'onelink:model:' + randomUUID(),
    text,
  });
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toMatchObject({ error: { code: 'AUDIO_TEXT_MARKER_INVALID' } });
  expect(snapshot).not.toHaveBeenCalled();
  expect(f.submit).not.toHaveBeenCalled();

  const previous = { ...f.body, text };
  const { job } = await f.jobs.create(f.actor, previous);
  await f.settled(job.jobId, 'ready');
  await pool.query("UPDATE mio_audio_jobs SET input=input-'source' WHERE id=$1", [job.jobId]);
  const historical = await call('/jobs', 'POST', previous);
  expect(historical.status).toBe(400);
  expect(await historical.json()).toMatchObject({ error: { code: 'AUDIO_TEXT_MARKER_INVALID' } });
  expect(snapshot).toHaveBeenCalledOnce();
  expect(f.submit).toHaveBeenCalledOnce();
});

it.each([
  { failure: 'model', changed: false, code: 'AUDIO_PROVIDER_CHANGED' },
  { failure: 'voice', changed: false, code: 'VOICE_UNAVAILABLE' },
  { failure: 'model', changed: true, code: 'AUDIO_PROVIDER_CHANGED' },
])(
  'reconciles simultaneous HTTP TTS after $failure preflight fails (changed=$changed)',
  async ({ failure, changed, code }) => {
    const f = await fixture();
    const { call } = await workbenchHttp(f);
    const inFirst = Promise.withResolvers<void>();
    const inSecond = Promise.withResolvers<void>();
    const reject = Promise.withResolvers<void>();
    let calls = 0;
    const preflight = async () => {
      if (++calls === 1) {
        inFirst.resolve();
        await inSecond.promise;
        return;
      }
      inSecond.resolve();
      await reject.promise;
      throw failure === 'model' ? new ProviderError(409, code) : new VoiceError(409, code);
    };
    if (failure === 'model') {
      const snapshot = f.providers.snapshotAudio;
      vi.spyOn(f.providers, 'snapshotAudio').mockImplementation(async (...args) => {
        await preflight();
        return snapshot(...args);
      });
    } else {
      const resolve = f.providers.resolveAudioVoice;
      vi.spyOn(f.providers, 'resolveAudioVoice').mockImplementation(async (...args) => {
        await preflight();
        return resolve(...args);
      });
    }
    const first = call('/jobs', 'POST', f.body);
    let second: ReturnType<typeof call> | undefined;
    try {
      await Promise.race([
        inFirst.promise,
        first.then(() => {
          throw new Error('Missing preflight');
        }),
      ]);
      second = call('/jobs', 'POST', changed ? { ...f.body, text: '同键不同正文' } : f.body);
      const accepted = await first;
      expect(accepted.status).toBe(202);
      const { jobId } = await accepted.json();
      reject.resolve();
      const after = await second;
      expect(after.status).toBe(changed ? 409 : 200);
      expect(await after.json()).toMatchObject(
        changed ? { error: { code: 'REQUEST_CONFLICT' } } : { jobId },
      );
      const unmatched = await call('/jobs', 'POST', { ...f.body, requestId: randomUUID() });
      expect(unmatched.status).toBe(409);
      expect(await unmatched.json()).toMatchObject({ error: { code } });
      expect((await call('/jobs', 'POST', f.body)).status).toBe(200);
      await f.settled(jobId, 'ready');
      expect(calls).toBe(3);
      expect(f.submit).toHaveBeenCalledOnce();
    } finally {
      inSecond.resolve();
      reject.resolve();
      await Promise.allSettled([first, second]);
    }
  },
);

it('returns the effective TTS default from the same model list and keeps clone and directory response shapes', async () => {
  const f = await fixture();
  const { call } = await workbenchHttp(f);
  const read = async (query = '?operation=tts') => {
    const response = await call('/models' + query);
    expect(response.status).toBe(200);
    return response.json();
  };
  const readTtsDefault = async (expectedRef: string) => {
    const result = await read();
    expect(result.defaultModelRef).toBe(expectedRef);
    expect(result.items).toContainEqual(expect.objectContaining({ modelRef: expectedRef }));
  };
  const readVoiceDefault = async () =>
    (await f.providers.catalog(f.actor, 'voice')).defaults.find(({ usage }) => usage === 'voice');
  const clone = await read('?operation=clone');
  const directory = await read('');
  expect(clone).toEqual({ items: [expect.objectContaining({ modelRef: f.modelRef })] });
  expect(directory).toEqual({ items: [expect.objectContaining({ modelRef: f.modelRef })] });
  expect(await read()).toMatchObject({
    defaultModelRef: null,
    items: expect.arrayContaining([
      expect.objectContaining({ modelRef: f.modelRef }),
      expect.objectContaining({ modelRef: f.otherModelRef }),
    ]),
  });
  await pool.query(
    "INSERT INTO mio_provider_platform_defaults(usage,raw_model_id) VALUES('voice',$1)",
    [f.modelId],
  );
  try {
    await readTtsDefault(f.modelRef);
    expect(await readVoiceDefault()).toMatchObject({
      modelRef: f.modelRef,
      platformModelRef: f.modelRef,
      source: 'platform',
      effective: true,
    });
    const account = await f.providers.get(f.actor);
    const saved = await f.providers.preference(f.actor, account!.revision, f.otherModelRef, {
      usage: 'voice',
      isDefault: true,
    });
    await readTtsDefault(f.otherModelRef);
    expect(await read('?operation=clone')).toEqual(clone);
    expect(await read('')).toEqual(directory);

    const disabled = await f.providers.preference(f.actor, saved.revision, f.otherModelRef, {
      usage: 'voice',
      enabled: false,
    });
    await readTtsDefault(f.modelRef);
    expect(await readVoiceDefault()).toMatchObject({
      modelRef: f.modelRef,
      platformModelRef: f.modelRef,
      source: 'platform',
      effective: true,
      personalFallback: { modelRef: f.otherModelRef, unavailableReason: 'MODEL_DISABLED' },
    });
    await f.providers.preference(f.actor, disabled.revision, f.modelRef, {
      usage: 'voice',
      enabled: false,
    });
    expect(await read()).toEqual({ items: [], defaultModelRef: null });
    expect(await readVoiceDefault()).toMatchObject({
      modelRef: f.otherModelRef,
      source: 'user',
      effective: false,
      unavailableReason: 'MODEL_DISABLED',
      personalFallback: null,
    });
    expect(await f.providers.listAudioModels(f.actor, 'tts')).toEqual([]);
    expect(f.submit).not.toHaveBeenCalled();
  } finally {
    await pool.query(
      "DELETE FROM mio_provider_platform_defaults WHERE usage='voice' AND raw_model_id=$1",
      [f.modelId],
    );
  }
});

it('rejects unsupported text markers and effect combinations without altering ordinary text', async () => {
  const f = await fixture('speech-2.8-turbo');
  const { call } = await workbenchHttp(f);
  const { items } = await (await call('/models?operation=tts')).json();
  expect(items.find((item: { modelRef: string }) => item.modelRef === f.modelRef)).toMatchObject({
    parameters: {
      voiceModify: { formats: ['mp3'] },
      emotions: ['calm', 'fearful', 'happy', 'sad', 'fluent', 'angry', 'surprised', 'disgusted'],
      textMarkers: {
        pause: true,
        interjections: [
          'laughs',
          'chuckle',
          'coughs',
          'clear-throat',
          'groans',
          'breath',
          'pant',
          'inhale',
          'exhale',
          'gasps',
          'sniffs',
          'sighs',
          'snorts',
          'burps',
          'lip-smacking',
          'hissing',
        ],
        segmentedEmotion: false,
      },
    },
  });
  expect(
    items.find((item: { modelRef: string }) => item.modelRef === f.otherModelRef),
  ).toMatchObject({
    parameters: { voiceModify: null, emotions: [], textMarkers: { pause: false } },
  });
  for (const text of [
    '{happy}你好{/happy}',
    '<#1#>你好',
    '你好<#1#>',
    '你好<#0#>再见',
    '你好<#1.001#>再见',
    '你好<#1#><#2#>再见',
    '你好(humming)再见',
    '你好(emm)再见',
    '你好(sneezes)再见',
  ]) {
    const denied = await call('/jobs', 'POST', { ...f.body, text });
    expect(denied.status).toBe(400);
    expect(await denied.json()).toMatchObject({
      error: {
        code: 'AUDIO_TEXT_MARKER_INVALID',
        message: '配音文案包含当前模型不支持的标记语法（花括号、停顿或语气词标记），请检查后重试',
      },
    });
  }
  for (const [parameters, message] of [
    [{ format: 'wav', voiceModify: { pitch: 0 } }, '当前配音模型或输出格式不支持音色调节'],
    [{ format: 'mp3', voiceModify: { pitch: 101 } }, '音色调节参数超出当前模型允许范围'],
    [{ format: 'mp3', voiceModify: { pitch: 0.5 } }, '音色调节参数超出当前模型允许范围'],
    [
      { format: 'mp3', voiceModify: { soundEffects: 'unverified' } },
      '音色调节参数超出当前模型允许范围',
    ],
    [{ format: 'mp3', emotion: 'unverified' }, '当前配音模型不支持所选情绪'],
  ] as const) {
    const denied = await call('/jobs', 'POST', { ...f.body, parameters });
    expect(denied.status).toBe(400);
    expect(await denied.json()).toMatchObject({
      error: { code: 'AUDIO_PARAMETERS_INVALID', message },
    });
  }
  expect(f.submit).not.toHaveBeenCalled();
  f.inspect.mockImplementationOnce(async (input) => ({
    ...(await f.inspectObject(input)),
    format: 'mp3',
    mimeType: 'audio/mpeg',
    codec: 'mp3',
  }));
  const text = '你好(lip-smacking)<#0.10#>她说(he2)平。';
  const payload = {
    ...f.body,
    text,
    parameters: {
      format: 'mp3',
      emotion: 'fluent',
      pitch: 0,
      voiceModify: { pitch: 0, intensity: 0, timbre: 0, soundEffects: 'robotic' },
    },
  };
  const accepted = await call('/jobs', 'POST', payload);
  expect(accepted.status).toBe(202);
  const ready = await f.settled((await accepted.json()).jobId, 'ready');
  expect(ready).toMatchObject({ text, parameters: { speed: 1, volume: 1, ...payload.parameters } });
  const wire = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ base_resp: { status_code: 0 } }));
  const [admission, key, input, signal] = f.submit.mock.calls[0]!;
  await submitAudio(admission, key, input, signal, wire);
  expect(JSON.parse(String(wire.mock.calls[0]![1]?.body))).toMatchObject({
    text,
    voice_setting: { speed: 1, vol: 1, pitch: 0, emotion: 'fluent' },
    voice_modify: { pitch: 0, intensity: 0, timbre: 0, sound_effects: 'robotic' },
  });
  const replayed = await call('/jobs', 'POST', payload);
  expect(replayed.status).toBe(200);
  expect(await replayed.json()).toEqual(ready);
  expect(f.submit).toHaveBeenCalledOnce();
  const fromTool = { ...f.body, requestId: randomUUID() };
  const tool = await f.jobs.create(f.actor, fromTool);
  const otherOrigin = await call('/jobs', 'POST', fromTool);
  expect(otherOrigin.status).toBe(409);
  expect(await otherOrigin.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
  await f.settled(tool.job.jobId, 'ready');
  expect(f.submit).toHaveBeenCalledTimes(2);
});
