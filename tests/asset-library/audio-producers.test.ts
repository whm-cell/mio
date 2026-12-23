import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { AudioInspection } from '@mio/compute-contracts';
import { authDatabase } from '../support/auth-database.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { createMediaAssetGc } from '../../src/assets/gc.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { createAudioJobService } from '../../src/audio/jobs/service.ts';
import type { ProviderService } from '../../src/providers/service.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { HistoryStore } from '../../src/asset-library/history-store.ts';
import { createAudioStore } from '../../src/audio/jobs/store.ts';
import type { AudioJobRow } from '../../src/audio/jobs/store.ts';
import type { AudioAssetEvent } from '../../src/audio/jobs/asset-outbox.ts';
import {
  createAudioAssetOutbox,
  enqueueAudioAssetEvent,
  enqueueAudioVoiceAssets,
  startAudioAssetDelivery,
} from '../../src/audio/jobs/asset-outbox.ts';
import { checkAudioSchema } from '../../src/audio/jobs/schema.ts';

let providersDB: Awaited<ReturnType<typeof authDatabase>>;
let mediaDB: Awaited<ReturnType<typeof authDatabase>>;
let providers: Pool;
let media: Pool;
let assets: AssetStore;
let audio: ReturnType<typeof createAudioStore>;
const providersTransaction: Parameters<typeof createAudioAssetOutbox>[1] = async (run) => {
  const client = await providers.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client.query.bind(client));
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

beforeAll(async () => {
  providersDB = await authDatabase();
  mediaDB = await authDatabase();
  providers = new Pool({ connectionString: providersDB.url });
  media = new Pool({ connectionString: mediaDB.url });
  await providers.query(providerSchemaSQL);
  await media.query(assetSchemaSQL);
  assets = new AssetStore(media);
  audio = createAudioStore(providers.query.bind(providers), providersTransaction);
}, 30000);
afterAll(async () => {
  await providers?.end();
  await media?.end();
  await providersDB?.close();
  await mediaDB?.close();
});

const inspection: AudioInspection = {
  durationMs: 1250,
  format: 'wav',
  mimeType: 'audio/wav',
  codec: 'pcm_s16le',
  sampleRate: 32000,
  channels: 1,
  sizeBytes: 6,
  sha256: 'b'.repeat(64),
};
const receive = (id: string, event: AudioAssetEvent) => assets.applyAudioAssetEvent(id, event);

async function asset(owner: string) {
  const id = randomUUID();
  await assets.publishAudio({
    assetId: id,
    ownerId: owner,
    filename: 'sample.wav',
    contentType: 'audio/wav',
    sizeBytes: 6,
    key: `mio/raw/${id}/${randomUUID()}`,
    etag: 'synthetic-etag',
  });
  return id;
}
async function job(kind: 'tts' | 'clone' = 'tts', owner = randomUUID(), uploaded?: string) {
  const id = randomUUID();
  const output = await asset(owner);
  const sample = kind === 'clone' ? (uploaded ?? (await asset(owner))) : undefined;
  const lease = randomUUID();
  const providerId = randomUUID();
  if (kind === 'clone') {
    await providers.query(
      `INSERT INTO mio_provider_configs(id,owner_id,revision,credential_version,cipher_format,master_key_id,nonce,ciphertext,auth_tag)
       VALUES($1,$2,1,1,1,'fixture',$3,$4,$5)`,
      [providerId, owner, Buffer.alloc(12), Buffer.from('fixture'), Buffer.alloc(16)],
    );
  }
  const input = {
    text: '用户可见试听正文',
    modelRef: 'fixture-model',
    voiceName: 'fixture-voice',
    ...(sample
      ? { sampleAssetId: sample, sampleAuthorization: true as const, name: '本地音色' }
      : {}),
  };
  await providers.query(
    `INSERT INTO mio_audio_jobs(id,owner_id,request_id,digest,kind,status,input,admission,output_asset_id,output_key,
     output_bytes,output_etag,output_sha256,lease_id,lease_until,upstream_voice_id,created_at,updated_at)
     VALUES($1,$2,$3,'fixture',$4,'materializing',$5,$6,$7,$8,$9,'synthetic-etag',$10,$11,
       now()+interval '1 hour',$12,now()-interval '20 days',now()-interval '20 days')`,
    [
      id,
      owner,
      randomUUID(),
      kind,
      input,
      { providerConfigId: providerId },
      output,
      `mio/raw/${output}/${randomUUID()}`,
      Buffer.from('output'),
      inspection.sha256,
      lease,
      kind === 'clone' ? `clone-${id}` : null,
    ],
  );
  const row: AudioJobRow = {
    segment_progress: null,
    id,
    owner_id: owner,
    kind,
    status: 'materializing',
    input,
    admission: { providerConfigId: providerId } as AudioJobRow['admission'],
    output_bytes: Buffer.from('output'),
    output_url: null,
    output_asset_id: output,
    output_key: `mio/raw/${output}/${randomUUID()}`,
    lease_id: lease,
    inspection: null,
  };
  return { row, sample: sample!, output, owner, providerId };
}
async function holders(owner: string) {
  return (
    await media.query(
      `SELECT asset_id,holder_type,holder_id FROM mio_asset_holders WHERE owner_id=$1
     ORDER BY holder_type,holder_id,asset_id`,
      [owner],
    )
  ).rows;
}
async function eventFor(owner: string) {
  return (
    await providers.query<{ event_id: string; payload: AudioAssetEvent }>(
      'SELECT event_id,payload FROM mio_audio_asset_outbox WHERE owner_id=$1 ORDER BY event_seq DESC LIMIT 1',
      [owner],
    )
  ).rows[0]!;
}

it('reuses all five transaction connections for concurrent terminal and repeated cancellation receipts', async () => {
  const cases = await Promise.all(
    ['ready', 'failed', 'cancelled', 'submitted', 'materializing'].map(async (status) => {
      const f = await job();
      await providers.query('UPDATE mio_audio_jobs SET status=$2,cancel_requested=$3 WHERE id=$1', [
        f.row.id,
        status,
        status === 'submitted' || status === 'materializing',
      ]);
      return { ...f, expected: await audio.owned(f.owner, f.row.id) };
    }),
  );
  const limited = new Pool({
    connectionString: providersDB.url,
    max: 5,
    connectionTimeoutMillis: 250,
  });
  const connections = await Promise.all(Array.from({ length: 5 }, () => limited.connect()));
  for (const client of connections) client.release();
  let poolReads = 0;
  const pooledQuery: Parameters<typeof createAudioStore>[0] = (sql, values) => {
    poolReads++;
    return limited.query(sql, values);
  };
  const occupied = Promise.withResolvers<void>();
  let acquired = 0;
  const limitedAudio = createAudioStore(pooledQuery, async (run) => {
    const client = await limited.connect();
    try {
      await client.query('BEGIN');
      if (++acquired === 5) occupied.resolve();
      await occupied.promise;
      const result = await run(client.query.bind(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
  try {
    const results = await Promise.allSettled(
      cases.map((f) => limitedAudio.cancel(f.owner, f.row.id)),
    );
    expect(results).toEqual(cases.map((f) => ({ status: 'fulfilled', value: f.expected })));
    expect(poolReads).toBe(0);
    expect(limited.totalCount).toBe(5);
    expect(limited.idleCount).toBe(5);
    expect(limited.waitingCount).toBe(0);
  } finally {
    await limited.end();
    await providers.query('DELETE FROM mio_audio_jobs WHERE id=ANY($1::uuid[])', [
      cases.map((f) => f.row.id),
    ]);
  }
});

it('commits a ready record and media event together, preserving real completion time and stable output identity', async () => {
  const f = await job();
  await providers.query(`CREATE FUNCTION reject_audio_asset_event() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'asset outbox fault'; END $$;
    CREATE TRIGGER reject_audio_asset_event BEFORE INSERT ON mio_audio_asset_outbox
    FOR EACH ROW EXECUTE FUNCTION reject_audio_asset_event()`);
  try {
    await expect(audio.publish(f.row, inspection)).rejects.toThrow('asset outbox fault');
    expect(
      (await providers.query('SELECT status FROM mio_audio_jobs WHERE id=$1', [f.row.id])).rows[0],
    ).toEqual({ status: 'materializing' });
    expect(
      (await providers.query('SELECT id FROM mio_audio_records WHERE job_id=$1', [f.row.id]))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await providers.query('SELECT event_id FROM mio_audio_creation_outbox WHERE job_id=$1', [
          f.row.id,
        ])
      ).rowCount,
    ).toBe(0);
  } finally {
    await providers.query(
      'DROP TRIGGER reject_audio_asset_event ON mio_audio_asset_outbox;DROP FUNCTION reject_audio_asset_event()',
    );
  }
  const began = Date.now();
  await audio.publish(f.row, inspection);
  const record = (
    await providers.query<{ id: string; completed_at: Date }>(
      'SELECT id,completed_at FROM mio_audio_records WHERE job_id=$1',
      [f.row.id],
    )
  ).rows[0]!;
  expect(record.completed_at.getTime()).toBeGreaterThanOrEqual(began - 1000);
  const event = await eventFor(f.owner);
  expect(event.payload.history).toMatchObject({
    ownerId: f.owner,
    producerKind: 'audio',
    businessTaskId: f.row.id,
    outputIndex: 0,
    mediaType: 'audio',
    assetId: f.output,
    transcript: f.row.input.text,
    displayPrompt: f.row.input.text,
    durationSeconds: 1.25,
    completedAt: record.completed_at.toISOString(),
  });
  expect(event.payload.history!.sourceSnapshot).not.toHaveProperty('parameters');
  await media.query(`CREATE FUNCTION reject_audio_history() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'media history fault'; END $$;
    CREATE TRIGGER reject_audio_history BEFORE INSERT ON mio_asset_history
    FOR EACH ROW EXECUTE FUNCTION reject_audio_history()`);
  try {
    await expect(receive(event.event_id, event.payload)).rejects.toThrow('media history fault');
    expect(
      (
        await media.query('SELECT event_id FROM mio_audio_asset_receipts WHERE owner_id=$1', [
          f.owner,
        ])
      ).rowCount,
    ).toBe(0);
    expect((await holders(f.owner)).map((holder) => holder.holder_type)).toEqual(['asset']);
  } finally {
    await media.query(
      'DROP TRIGGER reject_audio_history ON mio_asset_history;DROP FUNCTION reject_audio_history()',
    );
  }
  await audio.assetOutbox.deliver(receive);
  const history = (
    await media.query('SELECT * FROM mio_asset_history WHERE owner_id=$1', [f.owner])
  ).rows[0]!;
  expect(history).toMatchObject({
    asset_id: f.output,
    transcript: f.row.input.text,
    media_type: 'audio',
    output_index: 0,
  });
  expect(history.completed_at.getTime()).toBe(record.completed_at.getTime());
  expect(await holders(f.owner)).toEqual(
    expect.arrayContaining([
      { asset_id: f.output, holder_type: 'audio_record', holder_id: record.id },
      { asset_id: f.output, holder_type: 'history', holder_id: history.id },
    ]),
  );
  expect((await holders(f.owner)).some((holder) => holder.holder_type === 'asset')).toBe(false);
  await expect(audio.publish(f.row, inspection)).rejects.toMatchObject({
    code: 'AUDIO_CHECKPOINT_MISSING',
  });
  expect(
    (
      await providers.query('SELECT event_id FROM mio_audio_asset_outbox WHERE owner_id=$1', [
        f.owner,
      ])
    ).rowCount,
  ).toBe(1);
});

it('replays an ambiguous media commit once without changing completion time, counters, or a purged history tombstone', async () => {
  const f = await job();
  await audio.publish(f.row, inspection);
  const event = await eventFor(f.owner);
  await audio.assetOutbox.deliver(async (id, input) => {
    await receive(id, input);
    throw new Error('providers acknowledgement lost');
  });
  expect(
    (
      await media.query('SELECT event_id FROM mio_audio_asset_receipts WHERE owner_id=$1', [
        f.owner,
      ])
    ).rowCount,
  ).toBe(1);
  const original = (
    await media.query('SELECT * FROM mio_asset_history WHERE owner_id=$1', [f.owner])
  ).rows[0]!;
  await providers.query(
    'UPDATE mio_audio_asset_outbox SET next_attempt_at=now() WHERE owner_id=$1',
    [f.owner],
  );
  await createAudioAssetOutbox(providers.query.bind(providers), providersTransaction).deliver(
    receive,
  );
  expect(
    (await media.query('SELECT * FROM mio_asset_history WHERE owner_id=$1', [f.owner])).rows,
  ).toEqual([original]);
  await new HistoryStore(media).delete(f.owner, {
    requestId: randomUUID(),
    historyIds: [original.id],
  });
  expect((await holders(f.owner)).some((holder) => holder.holder_type === 'audio_record')).toBe(
    true,
  );
  await media.query("UPDATE mio_asset_history SET state='purged' WHERE id=$1", [original.id]);
  await media.query(
    "DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='recycle_batch'",
    [f.owner],
  );
  // A new reconciliation receipt still encounters the original production identity tombstone.
  await receive(randomUUID(), event.payload);
  expect(
    (await media.query('SELECT id,state FROM mio_asset_history WHERE owner_id=$1', [f.owner])).rows,
  ).toEqual([{ id: original.id, state: 'purged' }]);
  expect(
    (
      await media.query('SELECT last_value FROM mio_asset_name_counters WHERE owner_id=$1', [
        f.owner,
      ])
    ).rows,
  ).toEqual([{ last_value: '1' }]);
  expect((await holders(f.owner)).map((holder) => holder.holder_type)).toEqual(['audio_record']);
});

it.each([false, true])('hands off clone and preview (leased sample %s)', async (leased) => {
  const owner = randomUUID(),
    sample = randomUUID();
  if (leased) {
    const ticket = await assets.create(sample, owner, 'sample.wav', 'audio/wav', 6, 'upload');
    const claim = randomUUID();
    await assets.claim(sample, owner, 'etag', claim);
    await assets.commit(sample, owner, claim, ticket.staging_key!);
  }
  const f = await job('clone', owner, leased ? sample : undefined);
  await providers.query(
    `UPDATE mio_audio_jobs SET status='queued',output_bytes=NULL,upstream_voice_id=NULL,
      lease_id=NULL,lease_until=NULL WHERE id=$1`,
    [f.row.id],
  );
  await enqueueAudioAssetEvent(
    providers.query.bind(providers),
    {
      ownerId: f.owner,
      holders: [{ holderType: 'audio_job', holderId: f.row.id, assetIds: [f.sample] }],
    },
    f.row.id,
  );
  expect(await audio.claim()).toBeUndefined();
  await audio.assetOutbox.admit(f.row.id, receive);
  expect(await holders(f.owner)).toContainEqual({
    asset_id: f.sample,
    holder_type: 'audio_job',
    holder_id: f.row.id,
  });
  if (leased)
    await media.query(
      "UPDATE mio_assets SET created_at=now()-interval '25 hours',expires_at=now()-interval '1 hour' WHERE id=$1",
      [sample],
    );
  const claimed = (await audio.claim())!;
  expect(claimed.id).toBe(f.row.id);
  expect(claimed.input).not.toHaveProperty('cloneMetadata');
  expect(claimed.input).not.toHaveProperty('voiceRef');
  await audio.beginSubmission(claimed);
  const upstreamId = 'mio_' + f.row.id.replaceAll('-', '');
  await audio.checkpoint(claimed, { bytes: Buffer.from('output'), voiceId: upstreamId });
  await audio.publish({ ...f.row, lease_id: claimed.lease_id }, inspection);
  // Inspect each deletion inside the actual media transaction, not merely its final state.
  await media.query(`CREATE FUNCTION verify_clone_handoff() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF OLD.holder_type='audio_job' AND OLD.owner_id='${f.owner}' AND NOT EXISTS(
      SELECT 1 FROM mio_asset_holders WHERE owner_id=OLD.owner_id AND asset_id=OLD.asset_id AND holder_type='provider_voice'
    ) THEN RAISE EXCEPTION 'sample released before voice pin'; END IF; RETURN OLD; END $$;
    CREATE TRIGGER verify_clone_handoff BEFORE DELETE ON mio_asset_holders FOR EACH ROW EXECUTE FUNCTION verify_clone_handoff()`);
  try {
    await audio.assetOutbox.deliver(receive);
  } finally {
    await media.query(
      'DROP TRIGGER verify_clone_handoff ON mio_asset_holders;DROP FUNCTION verify_clone_handoff()',
    );
  }
  const voice = (
    await providers.query(
      'SELECT id,preview_asset_id,upstream_id,clone_status,tags,notes FROM mio_provider_voices WHERE local_clone_job_id=$1',
      [f.row.id],
    )
  ).rows[0]!;
  expect(voice).toMatchObject({
    preview_asset_id: f.output,
    upstream_id: upstreamId,
    clone_status: 'ready',
    tags: [],
    notes: null,
  });
  const pins = await holders(f.owner);
  expect(pins).toEqual(
    expect.arrayContaining([
      { asset_id: f.sample, holder_type: 'provider_voice', holder_id: voice.id },
      { asset_id: f.output, holder_type: 'provider_voice', holder_id: voice.id },
    ]),
  );
  expect((await holders(f.owner)).some((holder) => holder.holder_type === 'audio_job')).toBe(false);
  if (leased) expect(pins.map((p) => p.holder_type)).not.toContain('upload_lease');
  else
    expect(pins).toContainEqual({
      asset_id: f.sample,
      holder_type: 'asset',
      holder_id: f.sample,
    });
  const newJob = randomUUID();
  await receive(newJob, {
    ownerId: f.owner,
    holders: [{ holderType: 'audio_job', holderId: newJob, assetIds: [f.sample] }],
  });
  expect(await holders(f.owner)).toContainEqual({
    asset_id: f.sample,
    holder_type: 'audio_job',
    holder_id: newJob,
  });
  const replacement = await asset(f.owner);
  await providers.query('UPDATE mio_provider_voices SET preview_asset_id=$2 WHERE id=$1', [
    voice.id,
    replacement,
  ]);
  await enqueueAudioVoiceAssets(providers.query.bind(providers), voice.id);
  await audio.assetOutbox.deliver(receive);
  expect(
    (await holders(f.owner)).filter((holder) => holder.holder_type === 'provider_voice'),
  ).toEqual(
    [f.sample, replacement].sort().map((assetId) => ({
      asset_id: assetId,
      holder_type: 'provider_voice',
      holder_id: voice.id,
    })),
  );
  expect(
    (await media.query('SELECT id FROM mio_asset_history WHERE owner_id=$1', [f.owner])).rowCount,
  ).toBe(1);
});

it('keeps replacement delivery ordered per owner across failures and leases, with no seven-day expiry', async () => {
  const owner = randomUUID();
  const first = await asset(owner);
  const second = await asset(owner);
  const holderId = randomUUID();
  const older = await enqueueAudioAssetEvent(providers.query.bind(providers), {
    ownerId: owner,
    bootstrapAssetIds: [first],
    holders: [{ holderType: 'provider_voice', holderId, assetIds: [first] }],
  });
  const newer = await enqueueAudioAssetEvent(providers.query.bind(providers), {
    ownerId: owner,
    bootstrapAssetIds: [second],
    holders: [{ holderType: 'provider_voice', holderId, assetIds: [second] }],
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const seen: string[] = [];
  // A deferred predecessor blocks its owner's newer replacement; there is no age-based drop.
  await audio.assetOutbox.deliver(async (id, event) => {
    if (id === older) throw new Error('media temporarily unavailable');
    await receive(id, event);
  });
  const whileDeferred = vi.fn(receive);
  await audio.assetOutbox.deliver(whileDeferred);
  expect(whileDeferred.mock.calls.some(([id]) => id === older || id === newer)).toBe(false);
  await providers.query(
    `UPDATE mio_audio_asset_outbox SET next_attempt_at=now()-interval '20 days'
     WHERE event_id=$1`,
    [older],
  );
  const pending = audio.assetOutbox.deliver(async (id, event) => {
    seen.push(id);
    if (id === older) {
      entered.resolve();
      await release.promise;
    }
    await receive(id, event);
  });
  await entered.promise;
  const next = vi.fn(receive);
  await createAudioAssetOutbox(providers.query.bind(providers), providersTransaction).deliver(next);
  expect(next.mock.calls.some(([id]) => id === newer)).toBe(false);
  release.resolve();
  await pending;
  await audio.assetOutbox.deliver(receive);
  expect(await holders(owner)).toEqual([
    { asset_id: second, holder_type: 'provider_voice', holder_id: holderId },
  ]);
  await receive(older, {
    ownerId: owner,
    holders: [{ holderType: 'provider_voice', holderId, assetIds: [first] }],
  });
  expect(await holders(owner)).toEqual([
    { asset_id: second, holder_type: 'provider_voice', holder_id: holderId },
  ]);
  expect(seen.filter((id) => id === older)).toHaveLength(1);
});

it('releases cancelled and definitive failed clone pins, while an uncertain submitted clone retains its sample', async () => {
  for (const outcome of ['cancelled', 'failed', 'unknown'] as const) {
    const f = await job('clone');
    await providers.query(
      'UPDATE mio_audio_jobs SET upstream_voice_id=NULL,status=$2 WHERE id=$1',
      [f.row.id, outcome === 'cancelled' ? 'queued' : 'submitted'],
    );
    await enqueueAudioAssetEvent(
      providers.query.bind(providers),
      {
        ownerId: f.owner,
        holders: [{ holderType: 'audio_job', holderId: f.row.id, assetIds: [f.sample] }],
      },
      f.row.id,
    );
    await audio.assetOutbox.admit(f.row.id, receive);
    if (outcome === 'cancelled') await audio.cancel(f.owner, f.row.id);
    else
      await audio.defer(
        f.row,
        outcome,
        outcome === 'unknown' ? 'AUDIO_SUBMIT_UNKNOWN' : 'AUDIO_UPSTREAM_REJECTED',
        null,
      );
    await audio.assetOutbox.deliver(receive);
    expect((await holders(f.owner)).some((holder) => holder.holder_type === 'audio_job')).toBe(
      outcome === 'unknown',
    );
    expect(
      (await media.query('SELECT id FROM mio_asset_history WHERE owner_id=$1', [f.owner])).rowCount,
    ).toBe(0);
  }
});

it.each(['queued', 'cancelled'] as const)(
  'settles concurrent sample admission rejection once without changing a %s clone terminal decision',
  async (status) => {
    const f = await job('clone');
    await providers.query(
      `UPDATE mio_audio_jobs SET status='queued',upstream_voice_id=NULL,output_bytes=NULL,
       output_url=NULL,lease_id=NULL,lease_until=NULL WHERE id=$1`,
      [f.row.id],
    );
    await enqueueAudioAssetEvent(
      providers.query.bind(providers),
      {
        ownerId: f.owner,
        holders: [{ holderType: 'audio_job', holderId: f.row.id, assetIds: [f.sample] }],
      },
      f.row.id,
    );
    if (status === 'cancelled') await audio.cancel(f.owner, f.row.id);
    await media.query('UPDATE mio_assets SET owner_id=$2 WHERE id=$1', [f.sample, randomUUID()]);
    const both = Promise.withResolvers<void>();
    let calls = 0;
    const concurrentReceive = async (id: string, event: AudioAssetEvent) => {
      if (id === f.row.id) {
        if (++calls === 2) both.resolve();
        await both.promise;
      }
      await receive(id, event);
    };
    const settled = await Promise.allSettled([
      audio.assetOutbox.admit(f.row.id, concurrentReceive),
      audio.assetOutbox.deliver(concurrentReceive),
    ]);
    expect(settled[0]).toMatchObject({
      status: 'rejected',
      reason: { status: 404, code: 'ASSET_NOT_FOUND' },
    });
    expect(settled[1]).toEqual({ status: 'fulfilled', value: undefined });
    expect(await audio.owned(f.owner, f.row.id)).toMatchObject({
      status: status === 'queued' ? 'failed' : 'cancelled',
      error_code: status === 'queued' ? 'ASSET_NOT_FOUND' : null,
    });
    const original = (
      await providers.query(
        'SELECT delivered_at,lease_id,lease_until FROM mio_audio_asset_outbox WHERE event_id=$1',
        [f.row.id],
      )
    ).rows[0]!;
    expect(original).toEqual({ delivered_at: expect.any(Date), lease_id: null, lease_until: null });
    expect(
      (
        await providers.query('SELECT event_kind FROM mio_audio_creation_outbox WHERE job_id=$1', [
          f.row.id,
        ])
      ).rows,
    ).toEqual(status === 'queued' ? [{ event_kind: 'failed' }] : []);
    expect(
      (
        await providers.query(
          'SELECT payload FROM mio_audio_asset_outbox WHERE owner_id=$1 AND event_id<>$2',
          [f.owner, f.row.id],
        )
      ).rows,
    ).toEqual([
      {
        payload: {
          ownerId: f.owner,
          holders: [{ holderType: 'audio_job', holderId: f.row.id, assetIds: [] }],
        },
      },
    ]);
    const laterId = await enqueueAudioAssetEvent(providers.query.bind(providers), {
      ownerId: f.owner,
      bootstrapAssetIds: [f.output],
      holders: [{ holderType: 'provider_voice', holderId: f.providerId, assetIds: [f.output] }],
    });
    await audio.assetOutbox.deliver(receive);
    await audio.assetOutbox.deliver(receive);
    expect(
      (
        await providers.query('SELECT delivered_at FROM mio_audio_asset_outbox WHERE event_id=$1', [
          laterId,
        ])
      ).rows[0]!.delivered_at,
    ).toBeInstanceOf(Date);
    expect(await holders(f.owner)).toEqual([
      { asset_id: f.output, holder_type: 'provider_voice', holder_id: f.providerId },
    ]);
  },
);

it.each(['submitted', 'unknown', 'materializing'] as const)(
  'keeps %s clone admission delivery retryable rather than treating an inaccessible sample as a pre-submit rejection',
  async (status) => {
    const f = await job('clone');
    await providers.query(
      `UPDATE mio_audio_jobs SET status=$2,upstream_voice_id=NULL,output_bytes=NULL,output_url=NULL,
       lease_id=NULL,lease_until=NULL WHERE id=$1`,
      [f.row.id, status],
    );
    const payload: AudioAssetEvent = {
      ownerId: f.owner,
      holders: [{ holderType: 'audio_job', holderId: f.row.id, assetIds: [f.sample] }],
    };
    await enqueueAudioAssetEvent(providers.query.bind(providers), payload, f.row.id);
    await media.query('UPDATE mio_assets SET owner_id=$2 WHERE id=$1', [f.sample, randomUUID()]);
    try {
      await audio.assetOutbox.deliver(receive);
      expect(await audio.owned(f.owner, f.row.id)).toMatchObject({ status, error_code: null });
      const event = (
        await providers.query(
          'SELECT payload,delivered_at,lease_id,next_attempt_at>now() AS deferred FROM mio_audio_asset_outbox WHERE event_id=$1',
          [f.row.id],
        )
      ).rows[0]!;
      expect(event).toEqual({ payload, delivered_at: null, lease_id: null, deferred: true });
      expect(
        (
          await providers.query('SELECT event_id FROM mio_audio_creation_outbox WHERE job_id=$1', [
            f.row.id,
          ])
        ).rows,
      ).toEqual([]);
    } finally {
      await providers.query('DELETE FROM mio_audio_asset_outbox WHERE owner_id=$1', [f.owner]);
      await providers.query('DELETE FROM mio_audio_jobs WHERE id=$1', [f.row.id]);
    }
  },
);

it('blocks closed-account source delivery and acknowledges media closure without recreating receipts, holds, or history', async () => {
  const source = await job();
  await audio.publish(source.row, inspection);
  await providers.query('INSERT INTO mio_closed_accounts(user_id,finalized_at) VALUES($1,now())', [
    source.owner,
  ]);
  const callback = vi.fn(receive);
  await audio.assetOutbox.deliver(callback);
  expect(callback.mock.calls.some(([, event]) => event.ownerId === source.owner)).toBe(false);
  const target = await job();
  await audio.publish(target.row, inspection);
  await media.query('INSERT INTO mio_closed_accounts(user_id,finalized_at) VALUES($1,now())', [
    target.owner,
  ]);
  await audio.assetOutbox.deliver(receive);
  const delivered = (
    await providers.query('SELECT delivered_at FROM mio_audio_asset_outbox WHERE owner_id=$1', [
      target.owner,
    ])
  ).rows[0]!;
  expect(delivered.delivered_at).not.toBeNull();
  expect(
    (
      await media.query('SELECT event_id FROM mio_audio_asset_receipts WHERE owner_id=$1', [
        target.owner,
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (await media.query('SELECT id FROM mio_asset_history WHERE owner_id=$1', [target.owner]))
      .rowCount,
  ).toBe(0);
  await expect(
    enqueueAudioAssetEvent(providers.query.bind(providers), { ownerId: source.owner, holders: [] }),
  ).rejects.toThrow('ACCOUNT_DELETED');
});

it('migrates extant audio holds without creating legacy history or completion time and resumes a queued clone only after pin delivery', async () => {
  const queued = await job('clone');
  const inFlight = await job('clone');
  const legacy = await job('clone');
  const closed = await job('clone');
  await providers.query(
    `UPDATE mio_audio_jobs SET status=CASE WHEN id=$1 THEN 'queued' ELSE 'materializing' END,
     upstream_voice_id=CASE WHEN id=$1 THEN NULL ELSE upstream_voice_id END,
     lease_id=NULL,lease_until=NULL WHERE id=ANY($2::uuid[])`,
    [queued.row.id, [queued.row.id, inFlight.row.id, closed.row.id]],
  );
  await providers.query(
    `INSERT INTO mio_audio_records(id,job_id,owner_id,asset_id,kind,text,voice_snapshot,model_ref,duration_ms,format)
     VALUES($1,$2,$3,$4,'clone','legacy transcript','{}','legacy-model',1250,'wav')`,
    [randomUUID(), legacy.row.id, legacy.owner, legacy.output],
  );
  await providers.query("UPDATE mio_audio_jobs SET status='ready' WHERE id=$1", [legacy.row.id]);
  const voiceId = randomUUID();
  await providers.query(
    `INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,seen_seq,local_clone_job_id,preview_asset_id)
     VALUES($1,$2,'voice_cloning',$3,'legacy voice','[]',1,$4,$5)`,
    [voiceId, legacy.providerId, `voice-${voiceId}`, legacy.row.id, legacy.output],
  );
  await providers.query('INSERT INTO mio_closed_accounts(user_id,finalized_at) VALUES($1,now())', [
    closed.owner,
  ]);
  // A pre-outbox queued clone is deliberately not claimable until the migration creates its admission.
  expect(await audio.claim()).toBeUndefined();
  await providers.query(providerSchemaSQL);
  const original = (
    await providers.query(
      `SELECT event_id,event_seq,payload FROM mio_audio_asset_outbox WHERE owner_id=ANY($1::text[])
     ORDER BY event_seq`,
      [[queued.owner, inFlight.owner, legacy.owner]],
    )
  ).rows;
  expect(original).toHaveLength(4);
  expect(original.every((event) => event.payload.history === undefined)).toBe(true);
  expect(original.find((event) => event.event_id === queued.row.id)?.payload.holders).toEqual([
    { holderType: 'audio_job', holderId: queued.row.id, assetIds: [queued.sample] },
  ]);
  expect(
    (
      await providers.query('SELECT event_id FROM mio_audio_asset_outbox WHERE owner_id=$1', [
        closed.owner,
      ])
    ).rowCount,
  ).toBe(0);
  expect(await audio.claim()).toBeUndefined();
  await providers.query(providerSchemaSQL);
  expect(
    (
      await providers.query(
        `SELECT event_id,event_seq,payload FROM mio_audio_asset_outbox WHERE owner_id=ANY($1::text[])
     ORDER BY event_seq`,
        [[queued.owner, inFlight.owner, legacy.owner]],
      )
    ).rows,
  ).toEqual(original);
  await audio.assetOutbox.deliver(receive);
  await audio.assetOutbox.deliver(receive);
  expect(await holders(legacy.owner)).toEqual(
    expect.arrayContaining([
      { asset_id: legacy.output, holder_type: 'provider_voice', holder_id: voiceId },
      { asset_id: legacy.sample, holder_type: 'provider_voice', holder_id: voiceId },
    ]),
  );
  expect(
    (await holders(legacy.owner)).some((holder) => holder.holder_type === 'audio_record'),
  ).toBe(true);
  expect(
    (await holders(inFlight.owner)).some(
      (holder) => holder.holder_type === 'audio_job' && holder.asset_id === inFlight.sample,
    ),
  ).toBe(true);
  expect(
    (
      await providers.query('SELECT completed_at FROM mio_audio_records WHERE owner_id=$1', [
        legacy.owner,
      ])
    ).rows,
  ).toEqual([{ completed_at: null }]);
  expect(
    (
      await media.query('SELECT id FROM mio_asset_history WHERE owner_id=ANY($1::text[])', [
        [legacy.owner, queued.owner, inFlight.owner],
      ])
    ).rowCount,
  ).toBe(0);
  const resumed = await audio.claim();
  expect(resumed?.id).toBe(queued.row.id);
  expect(resumed?.status).toBe('queued');
  expect(await holders(queued.owner)).toContainEqual({
    asset_id: queued.sample,
    holder_type: 'audio_job',
    holder_id: queued.row.id,
  });
  await audio.cancel(queued.owner, queued.row.id);
  await audio.assetOutbox.deliver(receive);
  const pinsBeforeRerun = await holders(legacy.owner);
  await providers.query(providerSchemaSQL);
  expect(
    (
      await providers.query(
        'SELECT event_id FROM mio_audio_asset_outbox WHERE event_id=$1 AND delivered_at IS NOT NULL',
        [queued.row.id],
      )
    ).rowCount,
  ).toBe(1);
  await audio.assetOutbox.deliver(receive);
  expect(await holders(legacy.owner)).toEqual(pinsBeforeRerun);
  expect(
    (
      await providers.query(
        'SELECT id,upstream_id,clone_status,tags,notes FROM mio_provider_voices WHERE local_clone_job_id=$1',
        [legacy.row.id],
      )
    ).rows,
  ).toEqual([
    { id: voiceId, upstream_id: `voice-${voiceId}`, clone_status: 'ready', tags: [], notes: null },
  ]);
});

it('checks the asset outbox read-only, preserves receipts on migration, and drains delivery on shutdown', async () => {
  await checkAudioSchema(providers);
  const f = await job();
  await audio.publish(f.row, inspection);
  const original = await eventFor(f.owner);
  await providers.query(providerSchemaSQL);
  expect(await eventFor(f.owner)).toEqual(original);
  await providers.query('DROP INDEX mio_audio_asset_outbox_pending');
  await expect(checkAudioSchema(providers)).rejects.toThrow('audio asset outbox index');
  expect(
    (await providers.query("SELECT to_regclass('mio_audio_asset_outbox_pending') AS relation"))
      .rows[0].relation,
  ).toBeNull();
  await providers.query(providerSchemaSQL);
  await checkAudioSchema(providers);
  await providers.query(
    'ALTER TABLE mio_audio_asset_outbox DROP CONSTRAINT mio_audio_asset_outbox_event_seq_key',
  );
  try {
    await expect(checkAudioSchema(providers)).rejects.toThrow('audio asset event identity');
  } finally {
    await providers.query(
      'ALTER TABLE mio_audio_asset_outbox ADD CONSTRAINT mio_audio_asset_outbox_event_seq_key UNIQUE(event_seq)',
    );
  }
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delivery = startAudioAssetDelivery(audio.assetOutbox, async (id, event) => {
    if (event.ownerId === f.owner) {
      entered.resolve();
      await release.promise;
    }
    await receive(id, event);
  });
  await entered.promise;
  const closed = vi.fn();
  const closing = delivery.close().then(closed);
  await Promise.resolve();
  expect(closed).not.toHaveBeenCalled();
  release.resolve();
  await closing;
  expect(closed).toHaveBeenCalledOnce();
});

const testAudioObjects: AssetObjectStore = {
  uploadUrl() {
    throw new Error('unexpected upload');
  },
  downloadUrl() {
    throw new Error('unexpected download');
  },
  async head() {
    throw Object.assign(new Error('synthetic absent'), { statusCode: 404 });
  },
  async copy() {
    throw new Error('unexpected copy');
  },
  async delete() {
    throw new Error('unexpected deletion');
  },
};

function audioCollection() {
  return createMediaAssetGc(
    new AccountDomainStore(media),
    testAudioObjects,
    [
      {
        type: 'audio',
        async read(owner) {
          return [{ type: 'audio', id: owner, assetIds: await audio.gcAssetIds(owner) }];
        },
      },
    ],
    true,
  );
}

it('protects audio through the providers commit and outbox gap and releases a known final failed publication', async () => {
  const gc = audioCollection();
  const ok = await job('clone');
  const failed = await job('tts');
  expect(await gc.inspect(ok.owner, ok.output)).toBeNull();
  expect(await gc.inspect(failed.owner, failed.output)).toBeNull();
  await enqueueAudioAssetEvent(
    providers.query.bind(providers),
    {
      ownerId: ok.owner,
      holders: [{ holderType: 'audio_job', holderId: ok.row.id, assetIds: [ok.sample] }],
    },
    ok.row.id,
  );
  expect((await audio.gcAssetIds(ok.owner)).includes(ok.sample)).toBe(false);
  await audio.assetOutbox.admit(ok.row.id, receive);
  expect(await gc.inspect(ok.owner, ok.sample)).toBeNull();
  await audio.publish(ok.row, inspection);
  expect((await holders(ok.owner)).some(({ holder_type }) => holder_type === 'audio_record')).toBe(
    false,
  );
  expect(await audio.gcAssetIds(ok.owner)).toEqual(expect.arrayContaining([ok.output, ok.sample]));
  expect(await gc.inspect(ok.owner, ok.output)).toBeNull();
  await audio.defer(failed.row, 'failed', 'AUDIO_OUTPUT_INVALID', null);
  expect(await audio.gcAssetIds(failed.owner)).toEqual([]);
  expect(await gc.inspect(failed.owner, failed.output)).toMatchObject({ assetId: failed.output });
});

it('returns ASSET_NOT_FOUND when a clone sample is claimed between metadata read and object HEAD', async () => {
  const owner = randomUUID();
  const sample = await asset(owner);
  const gc = audioCollection();
  let allowClaim = false;
  const service = createAudioJobService(
    {
      ...audio,
      async claim() {
        return undefined;
      },
    },
    {
      async snapshotAudio() {
        return {
          modelRef: 'fixture-model',
          capabilities: { sampleMaxBytes: 4096, allowedSampleTypes: ['audio/wav'] },
        };
      },
    } as unknown as ProviderService,
    {
      ...testAudioObjects,
      async head() {
        if (allowClaim) expect(await gc.inspect(owner, sample)).toMatchObject({ assetId: sample });
        throw Object.assign(new Error('synthetic absent'), { statusCode: 404 });
      },
    },
    {
      async inspect() {
        throw new Error('sample freeze does not dispatch media');
      },
      async close() {},
    },
    assets,
  );
  try {
    const freeze = () =>
      service.freezeContext(
        { userId: owner },
        {
          modelRef: 'fixture-model',
          sample: { assetId: sample, authorized: true, name: '音色样本', auditionText: '你好' },
        },
      );
    await expect(freeze()).rejects.toMatchObject({ status: 409, code: 'AUDIO_SAMPLE_CHANGED' });
    allowClaim = true;
    await expect(freeze()).rejects.toMatchObject({ status: 404, code: 'ASSET_NOT_FOUND' });
  } finally {
    await service.close();
  }
});
