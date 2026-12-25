import { linkOfficialVoices } from '../../src/audio/voices/official.ts';
import { spawnSync } from 'node:child_process';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import { providerSchemaSQL, checkProviderSchema } from '../../src/providers/schema.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createAudioHandler } from '../../src/audio/http.ts';

let database: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
const services: ReturnType<typeof createProviderService>[] = [];
beforeAll(async () => {
  database = await authDatabase();
  pool = new Pool({ connectionString: database.url });
  await pool.query(providerSchemaSQL);
  await pool.query(providerSchemaSQL);
  await checkProviderSchema(pool);
}, 30000);
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  await pool.query('UPDATE mio_official_voices SET published=false WHERE published');
  vi.restoreAllMocks();
});
afterAll(async () => {
  await pool?.end();
  await database?.close();
});

async function fixture() {
  const config = {
    databaseURL: database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'voice-fixture',
  };
  const store = await createProviderStore(config);
  const actor = { userId: randomUUID(), sessionId: 'synthetic-session' };
  const modelId = `audio-fixture-${randomUUID()}`;
  let ids = [modelId];
  const calls = vi.fn(async () => Response.json({ data: ids.map((id) => ({ id })) }));
  const service = createProviderService(store, config, calls);
  services.push(service);
  await service.save(actor, 0, 'synthetic-voice-directory-key');
  await service.discover(actor);
  calls.mockClear();
  const route = makeAudioRouteFixture(modelId, 'audio.voices.list');
  const ttsRoute = makeAudioRouteFixture(modelId);
  await store.importRoutes([route, ttsRoute]);
  const providerId = (
    await pool.query<{ id: string }>('SELECT id FROM mio_provider_configs WHERE owner_id=$1', [
      actor.userId,
    ])
  ).rows[0]!.id;
  const seed = async (
    voices: {
      source: 'system' | 'voice_cloning' | 'voice_generation';
      upstreamId: string;
      name?: string;
    }[],
    replace = true,
  ) => {
    if (replace)
      await pool.query('DELETE FROM mio_provider_voices WHERE provider_id=$1', [providerId]);
    await pool.query(
      `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq)
       SELECT $1,x.source,x."upstreamId",COALESCE(x.name,x."upstreamId"),'["中文"]'::jsonb,1
       FROM jsonb_to_recordset($2::jsonb) x(source text,"upstreamId" text,name text)
       ON CONFLICT(provider_id,source,upstream_id) DO UPDATE SET
         name=EXCLUDED.name,descriptions=EXCLUDED.descriptions,present=true,updated_at=now()`,
      [providerId, JSON.stringify(voices)],
    );
  };
  await seed(
    ['voice-a', 'voice-b', 'voice-c'].map((upstreamId) => ({
      source: 'system' as const,
      upstreamId,
    })),
  );
  const models = await service.listVoiceModels(actor);
  const modelRef = models[0]!.modelRef;
  const list = (query = '') => service.voices.list(actor.userId, new URLSearchParams(query));
  const refresh = () => service.voices.refresh(actor.userId);
  return {
    actor,
    config,
    service,
    store,
    modelRef,
    route,
    ttsRoute,
    providerId,
    calls,
    list,
    refresh,
    seed,
    setModels(value: string[]) {
      ids = value;
    },
  };
}

it('never calls the supplier from reads and reports only discovered, declared, enabled models', async () => {
  const f = await fixture();
  expect(await f.list()).toMatchObject({
    catalog: { status: 'connected', current: true, stale: false, errorCode: null },
    total: 3,
  });
  expect((await f.service.listVoiceModels(f.actor))[0]!.voice).toMatchObject({
    runnable: true,
    generationAvailable: true,
    adaptation: { verification: { status: 'unverified' } },
  });
  expect(f.calls).not.toHaveBeenCalled();
  await pool.query("UPDATE mio_provider_catalog_models SET category='chat' WHERE raw_model_id=$1", [
    f.route.rawModelId,
  ]);
  expect(await f.service.listVoiceModels(f.actor)).toHaveLength(1);
  await f.store.importRoutes([{ ...f.route, enabled: false }]);
  expect(await f.service.listVoiceModels(f.actor)).toEqual([]);
  await expect(f.refresh()).resolves.toEqual({ status: 'connected', source: 'local', count: 3 });
  expect(f.calls).not.toHaveBeenCalled();
});

it('preserves stable references and favorites across complete refreshes and independent source IDs', async () => {
  const f = await fixture();
  await f.refresh();
  const voice = (await f.list()).items[0]!;
  await f.service.voices.favorite(f.actor.userId, voice.voiceRef, true);
  await f.service.voices.favorite(f.actor.userId, voice.voiceRef, true);
  await f.refresh();
  expect(await f.service.voices.get(f.actor.userId, voice.voiceRef)).toMatchObject({
    favorite: true,
    available: true,
    previewAssetId: null,
    language: null,
    generationAvailable: true,
  });
  await f.seed(
    [
      { source: 'system', upstreamId: 'same' },
      { source: 'voice_cloning', upstreamId: 'same' },
    ],
    false,
  );
  await f.refresh();
  const rows = (await f.list('search=same')).items;
  expect(rows).toHaveLength(2);
  expect(rows[0]!.voiceRef).not.toBe(rows[1]!.voiceRef);
  expect(await f.service.voices.get(f.actor.userId, voice.voiceRef)).toMatchObject({
    favorite: true,
    available: true,
  });
});

it('does not reveal or mutate another user voice, and blocks nonmember refreshes before outbound', async () => {
  const f = await fixture();
  await f.refresh();
  const voice = (await f.list()).items[0]!;
  const stranger = randomUUID();
  await expect(f.service.voices.get(stranger, voice.voiceRef)).rejects.toThrow('VOICE_NOT_FOUND');
  await expect(f.service.voices.favorite(stranger, voice.voiceRef, true)).rejects.toThrow(
    'VOICE_NOT_FOUND',
  );
  expect((await f.service.voices.list(stranger, new URLSearchParams())).items).toEqual([]);
  f.setModels([]);
  await f.service.discover(f.actor);
  f.calls.mockClear();
  await expect(f.refresh()).resolves.toEqual({ status: 'connected', source: 'local', count: 3 });
  expect((await f.list()).items.every((voice) => !voice.available)).toBe(true);
  expect(f.calls).not.toHaveBeenCalled();
});

it('keeps local system voices usable after key rotation without a supplier refresh', async () => {
  const f = await fixture();
  await f.seed([
    { source: 'system', upstreamId: 'system-voice', name: '系统音色' },
    { source: 'voice_cloning', upstreamId: 'cloned-voice', name: '克隆音色' },
    { source: 'voice_generation', upstreamId: 'generated-voice', name: '生成音色' },
  ]);
  await f.refresh();
  const initial = (await f.list()).items;
  const system = initial.find((voice) => voice.source === 'system')!;
  const cloning = initial.find((voice) => voice.source === 'voice_cloning')!;
  const generated = initial.find((voice) => voice.source === 'voice_generation')!;
  await f.service.voices.favorite(f.actor.userId, system.voiceRef, true);
  await f.service.save(
    f.actor,
    (await f.service.get(f.actor))!.revision,
    'synthetic-rotated-voice-key',
  );
  expect(await f.service.voices.get(f.actor.userId, system.voiceRef)).toMatchObject({
    favorite: true,
    available: false,
  });
  await expect(f.refresh()).resolves.toEqual({ status: 'connected', source: 'local', count: 3 });
  await f.service.discover(f.actor);
  f.calls.mockClear();
  await expect(f.refresh()).resolves.toEqual({ status: 'connected', source: 'local', count: 3 });
  expect((await f.list()).catalog).toMatchObject({
    status: 'connected',
    errorCode: null,
    current: true,
    stale: false,
  });
  expect(await f.service.voices.get(f.actor.userId, system.voiceRef)).toMatchObject({
    favorite: true,
    available: true,
    generationAvailable: true,
  });
  expect(await f.service.voices.get(f.actor.userId, cloning.voiceRef)).toMatchObject({
    available: false,
  });
  expect(await f.service.voices.get(f.actor.userId, generated.voiceRef)).toMatchObject({
    available: false,
  });
  const admission = await f.service.snapshotAudio(f.actor, f.modelRef, 'tts');
  await expect(
    f.service.resolveAudioVoice(f.actor.userId, system.voiceRef, admission),
  ).resolves.toMatchObject({ upstream_id: 'system-voice' });
  await expect(
    f.service.resolveAudioVoice(f.actor.userId, cloning.voiceRef, admission),
  ).rejects.toThrow('VOICE_NOT_FOUND');
  expect(f.calls).not.toHaveBeenCalled();
});

it('reads only local rows and ignores an old failed supplier catalog snapshot', async () => {
  const f = await fixture();
  await pool.query(
    `INSERT INTO mio_provider_voice_catalogs(provider_id,latest_seq,last_status,last_error,started_at,finished_at,lease_until)
     VALUES($1,1,'failed','VOICE_UPSTREAM_UNAVAILABLE',now(),now(),now())`,
    [f.providerId],
  );
  expect(await f.refresh()).toEqual({ status: 'connected', source: 'local', count: 3 });
  expect(await f.list()).toMatchObject({
    total: 3,
    catalog: { status: 'connected', current: true, stale: false, errorCode: null },
  });
  expect(f.calls).not.toHaveBeenCalled();
});

it('requires a current TTS route before a system voice can be selected', async () => {
  const f = await fixture();
  await f.refresh();
  const voice = (await f.list()).items[0]!;
  expect(voice).toMatchObject({ available: true, generationAvailable: true });
  await f.store.importRoutes([{ ...f.ttsRoute, enabled: false }]);
  expect(await f.service.voices.get(f.actor.userId, voice.voiceRef)).toMatchObject({
    available: false,
    generationAvailable: false,
  });
});

it('binds each exact admission dimension independently and rejects a changed route declaration', async () => {
  const f = await fixture();
  const voice = (await f.list()).items[0]!;
  const admission = await f.service.snapshotAudio(f.actor, f.modelRef, 'tts');
  if (admission.catalogVersion === null)
    throw new Error('OneLink admission requires a numeric catalog version');
  await expect(
    f.store.voices.owned(f.actor.userId, voice.voiceRef, admission),
  ).resolves.toMatchObject({
    available: true,
    generation_available: true,
  });
  for (const changed of [
    { modelKey: randomUUID() },
    { providerConfigId: randomUUID() },
    { credentialVersion: admission.credentialVersion + 1 },
    { catalogVersion: admission.catalogVersion + 1 },
    { adaptationVersion: admission.adaptationVersion + 1 },
  ]) {
    await expect(
      f.store.voices.owned(f.actor.userId, voice.voiceRef, { ...admission, ...changed }),
    ).rejects.toThrow('VOICE_NOT_FOUND');
  }
  await f.store.importRoutes({ ...f.ttsRoute, sourceVersion: 'changed-declaration' });
  await expect(f.store.voices.owned(f.actor.userId, voice.voiceRef, admission)).rejects.toThrow(
    'VOICE_NOT_FOUND',
  );
  expect((await f.list()).items[0]).toMatchObject({ available: true, generationAvailable: true });
  expect(f.calls).not.toHaveBeenCalled();
});

it('keeps clone evidence independent of a stale dynamic catalog and checks its ownership and credential', async () => {
  const f = await fixture();
  await f.seed([
    { source: 'system', upstreamId: 'system' },
    { source: 'voice_cloning', upstreamId: 'local-private' },
    { source: 'voice_generation', upstreamId: 'catalog-private' },
  ]);
  const admission = await f.service.snapshotAudio(f.actor, f.modelRef, 'tts');
  const jobId = randomUUID();
  const evidence = {
    providerConfigId: f.providerId,
    credentialVersion: admission.credentialVersion,
  };
  await pool.query(
    `INSERT INTO mio_audio_jobs(id,owner_id,request_id,digest,kind,status,input,admission,
       upstream_voice_id,output_asset_id,output_key)
     VALUES($1,$2,$3,'synthetic-clone','clone','ready','{}',$4::jsonb,'local-private',$5,'synthetic')`,
    [jobId, f.actor.userId, randomUUID(), JSON.stringify(evidence), randomUUID()],
  );
  await pool.query(
    `UPDATE mio_provider_voices SET local_clone_job_id=$2
     WHERE provider_id=$1 AND upstream_id='local-private'`,
    [f.providerId, jobId],
  );
  await pool.query(
    `INSERT INTO mio_provider_voice_catalogs(provider_id,latest_seq,last_status,started_at,finished_at,
       lease_until,succeeded_seq,succeeded_at,credential_version,catalog_version,model_key,raw_model_id,declaration_version)
     VALUES($1,1,'connected',now(),now(),now(),1,now(),$2,$3,$4,$5,1)`,
    [
      f.providerId,
      admission.credentialVersion,
      admission.catalogVersion,
      admission.modelKey,
      admission.modelId,
    ],
  );
  const voices = (await f.list()).items;
  expect(voices.every((voice) => voice.available)).toBe(true);
  const local = voices.find((voice) => voice.name === 'local-private')!;
  const catalog = voices.find((voice) => voice.name === 'catalog-private')!;
  await pool.query(
    'UPDATE mio_provider_voice_catalogs SET declaration_version=2 WHERE provider_id=$1',
    [f.providerId],
  );
  expect(await f.service.voices.get(f.actor.userId, catalog.voiceRef)).toMatchObject({
    available: false,
  });
  expect(await f.service.voices.get(f.actor.userId, local.voiceRef)).toMatchObject({
    available: true,
  });
  for (const [owner, upstream, proof] of [
    [randomUUID(), 'local-private', evidence],
    [f.actor.userId, 'another-voice', evidence],
    [f.actor.userId, 'local-private', { ...evidence, providerConfigId: randomUUID() }],
    [
      f.actor.userId,
      'local-private',
      { ...evidence, credentialVersion: admission.credentialVersion + 1 },
    ],
  ]) {
    await pool.query(
      'UPDATE mio_audio_jobs SET owner_id=$2,upstream_voice_id=$3,admission=$4::jsonb WHERE id=$1',
      [jobId, owner, upstream, JSON.stringify(proof)],
    );
    expect(await f.service.voices.get(f.actor.userId, local.voiceRef)).toMatchObject({
      available: false,
    });
  }
  await pool.query(
    'UPDATE mio_audio_jobs SET owner_id=$2,upstream_voice_id=$3,admission=$4::jsonb WHERE id=$1',
    [jobId, f.actor.userId, 'local-private', JSON.stringify(evidence)],
  );
  await f.store.importRoutes({ ...f.ttsRoute, enabled: false });
  expect(await f.service.voices.get(f.actor.userId, local.voiceRef)).toMatchObject({
    available: true,
    generationAvailable: false,
  });
  expect(f.calls).not.toHaveBeenCalled();
});

it('refreshes the local directory idempotently without outbound requests', async () => {
  const f = await fixture();
  await expect(Promise.all([f.refresh(), f.refresh()])).resolves.toEqual([
    { status: 'connected', source: 'local', count: 3 },
    { status: 'connected', source: 'local', count: 3 },
  ]);
  expect(f.calls).not.toHaveBeenCalled();
});

it('reflects local database mutations immediately', async () => {
  const f = await fixture();
  await f.seed([{ source: 'system', upstreamId: 'local-new', name: '本地新增音色' }]);
  expect(await f.refresh()).toEqual({ status: 'connected', source: 'local', count: 1 });
  expect(await f.list()).toMatchObject({ total: 1, items: [{ name: '本地新增音色' }] });
});

it('reports the complete local total independently of pages and empty search results', async () => {
  const f = await fixture();
  const outbound = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected outbound'));
  await f.seed(
    Array.from({ length: 592 }, (_, index) => ({
      source: 'system' as const,
      upstreamId: `system-${index}`,
      name: index === 591 ? 'Approachable Girl' : `Local voice ${index}`,
    })),
  );
  await f.store.importRoutes([{ ...f.route, enabled: false }]);
  expect(await f.refresh()).toEqual({ status: 'connected', source: 'local', count: 592 });
  const first = await f.list();
  expect(first.total).toBe(592);
  expect(first.items).toHaveLength(30);
  expect(first.items.every((voice) => voice.available)).toBe(true);
  expect(await f.list(`cursor=${first.nextCursor}`)).toMatchObject({ total: 592 });
  expect(await f.list('search=Approachable%20Girl')).toMatchObject({
    total: 1,
    items: [{ name: 'Approachable Girl', available: true }],
  });
  expect(await f.list('search=missing-voice')).toMatchObject({
    catalog: { status: 'connected', current: true, stale: false, errorCode: null },
    total: 0,
    items: [],
  });
  expect(f.calls).not.toHaveBeenCalled();
  expect(outbound).not.toHaveBeenCalled();
});

it('paginates tied microsecond timestamps exactly and treats wildcard/search text literally', async () => {
  const f = await fixture();
  await f.seed(
    ['literal%_', 'literalX', 'slash\\voice', '普通音色'].map((upstreamId) => ({
      source: 'system' as const,
      upstreamId,
    })),
  );
  await f.refresh();
  await pool.query(
    `UPDATE mio_provider_voices SET created_at='2026-11-18T00:00:00.123456Z' WHERE provider_id=(SELECT id FROM mio_provider_configs WHERE owner_id=$1)`,
    [f.actor.userId],
  );
  const all: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await f.list(`limit=1${cursor ? `&cursor=${cursor}` : ''}`);
    all.push(...page.items.map((voice) => voice.voiceRef));
    cursor = page.nextCursor;
  } while (cursor);
  expect(all).toHaveLength(4);
  expect(new Set(all).size).toBe(4);
  expect((await f.list('search=%25_')).items.map((voice) => voice.name)).toEqual(['literal%_']);
  expect((await f.list('search=%5C')).items.map((voice) => voice.name)).toEqual(['slash\\voice']);
  await f.service.voices.favorite(f.actor.userId, all[0]!, true);
  expect((await f.list('favorite=true')).items).toHaveLength(1);
});

it('rejects impossible dates and noncanonical cursors before they can reach PostgreSQL', async () => {
  const f = await fixture();
  for (const time of ['2026-02-31T00:00:00.123456Z', '0000-01-01T00:00:00.123456Z']) {
    const cursor = Buffer.from(JSON.stringify([time, randomUUID()])).toString('base64url');
    await expect(f.list(`cursor=${cursor}`)).rejects.toThrow('QUERY_INVALID');
  }
});

it.each([
  'limit=0',
  'limit=101',
  'limit=01',
  'source=unknown',
  'favorite=1',
  'limit=1&limit=2',
  'owner=x',
  'cursor=garbage',
  `search=${'字'.repeat(101)}`,
])('rejects invalid query %s before supplier or SQL writes', async (query) => {
  const f = await fixture();
  await expect(f.list(query)).rejects.toThrow('QUERY_INVALID');
  expect(f.calls).not.toHaveBeenCalled();
});

it('checks Origin, login, JSON, method and body fields and authenticates before writes', async () => {
  const f = await fixture();
  const identity = vi.fn(async (headers: Headers) =>
    headers.get('cookie') === 'synthetic=owner' ? f.actor : null,
  );
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  const origin = `http://127.0.0.1:${address.port}`;
  const handler = createAudioHandler(f.service, identity, [origin]);
  server.on('request', (request, response) => {
    void handler(request, response);
  });
  const call = (
    path: string,
    method = 'GET',
    value?: unknown,
    extra: Record<string, string> = {},
  ) =>
    fetch(`${origin}/api/v1/audio${path}`, {
      method,
      headers: { origin, cookie: 'synthetic=owner', 'content-type': 'application/json', ...extra },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
  try {
    expect((await call('/voices', 'GET', undefined, { cookie: '' })).status).toBe(401);
    expect(
      (await call('/voices', 'GET', undefined, { origin: 'https://untrusted.test' })).status,
    ).toBe(403);
    expect(
      (await call('/voices/refresh', 'POST', {}, { 'content-type': 'text/plain' })).status,
    ).toBe(415);
    expect(
      (await call('/voices/refresh', 'POST', { modelRef: f.modelRef, ownerId: f.actor.userId }))
        .status,
    ).toBe(400);
    expect((await call('/voices/refresh', 'DELETE')).status).toBe(405);
    expect(f.calls).not.toHaveBeenCalled();
    const preflight = await call('/voices/refresh', 'OPTIONS');
    expect(preflight.status).toBe(204);
    identity.mockClear();
    const refresh = await call('/voices/refresh', 'POST', {});
    expect(refresh.status).toBe(200);
    expect(identity).toHaveBeenCalledOnce();
    expect(await refresh.json()).toEqual({ status: 'connected', source: 'local', count: 3 });
    expect(refresh.headers.get('cache-control')).toBe('no-store');
    expect(refresh.headers.get('x-request-id')).toBeTruthy();
    const items = (await f.list()).items;
    expect((await call(`/voices/${items[0]!.voiceRef}`, 'PATCH', { favorite: true })).status).toBe(
      200,
    );
    const detail = await call(`/voices/${items[0]!.voiceRef}`);
    expect(await detail.json()).toMatchObject({ favorite: true });
    expect((await call('/models?extra=1')).status).toBe(400);
    identity.mockClear().mockResolvedValueOnce(null);
    expect((await call('/voices/refresh', 'POST', { modelRef: f.modelRef })).status).toBe(401);
    expect(identity).toHaveBeenCalledOnce();
    expect(f.calls).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('waits for local reads on shutdown and rejects further reads', async () => {
  const f = await fixture();
  const pending = f.refresh();
  await f.service.close();
  expect(await pending).toEqual({ status: 'connected', source: 'local', count: 3 });
  expect(f.calls).not.toHaveBeenCalled();
  expect(() => f.list()).toThrow('VOICE_UNAVAILABLE');
});

it('registers only one reviewed voice from CLI for the current owner and exact model', async () => {
  const f = await fixture();
  await f.seed([]);
  expect(await f.list()).toMatchObject({ total: 0, items: [], catalog: { status: 'empty' } });
  const input = [
    '--owner-id',
    f.actor.userId,
    '--model-ref',
    f.modelRef,
    '--voice-id',
    'reviewed-voice',
    '--name',
    '已核对的音色',
  ];
  const run = (...flags: string[]) =>
    spawnSync(process.execPath, ['scripts/service/import-system-voice.ts', ...input, ...flags], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        MIO_PROVIDERS_DATABASE_URL: f.config.databaseURL,
        MIO_PROVIDERS_MASTER_KEY: f.config.masterKey.toString('base64'),
        MIO_PROVIDERS_MASTER_KEY_ID: f.config.masterKeyId,
      },
    });
  expect(run().status).toBe(0);
  expect((await f.list()).total).toBe(0);
  const applied = run('--apply');
  expect(applied.status, applied.stderr).toBe(0);
  const first = JSON.parse(applied.stdout) as { voiceRef: string };
  await f.service.voices.favorite(f.actor.userId, first.voiceRef, true);
  const replay = run('--apply', '--evidence', 'regression synthetic known candidate');
  expect(replay.status, replay.stderr).toBe(0);
  expect(JSON.parse(replay.stdout)).toMatchObject({ voiceRef: first.voiceRef, exists: true });
  expect((await f.list()).items).toMatchObject([
    {
      voiceRef: first.voiceRef,
      registrationModelRef: f.modelRef,
      favorite: true,
      generationAvailable: true,
    },
  ]);
  expect((await f.service.voices.list(randomUUID(), new URLSearchParams())).items).toEqual([]);

  const secondModel = `audio-other-${randomUUID()}`;
  await f.store.importRoutes([makeAudioRouteFixture(secondModel)]);
  f.setModels([f.route.rawModelId, secondModel]);
  await f.service.discover(f.actor);
  f.calls.mockClear();
  const models = await f.service.listAudioModels(f.actor, 'tts');
  const secondRef = models.find((model) => model.modelId === secondModel)!.modelRef;
  const incorrect = await f.service.snapshotAudio(f.actor, secondRef, 'tts');
  await expect(
    f.service.resolveAudioVoice(f.actor.userId, first.voiceRef, incorrect),
  ).rejects.toThrow('VOICE_NOT_FOUND');
  const correct = await f.service.snapshotAudio(f.actor, f.modelRef, 'tts');
  await expect(
    f.service.resolveAudioVoice(f.actor.userId, first.voiceRef, correct),
  ).resolves.toMatchObject({ upstream_id: 'reviewed-voice' });
  await expect(
    f.store.registerSystemVoice(
      {
        ownerId: f.actor.userId,
        modelRef: secondRef,
        upstreamId: 'reviewed-voice',
        name: '系统音色',
        evidence: 'new reference',
      },
      true,
    ),
  ).rejects.toThrow('VOICE_REGISTRATION_MODEL_CONFLICT');
  await f.store.importRoutes({ ...f.ttsRoute, enabled: false });
  expect(await f.service.voices.get(f.actor.userId, first.voiceRef)).toMatchObject({
    generationAvailable: false,
    available: false,
  });
  expect(f.calls).not.toHaveBeenCalled();
});

it('uses the owner raw model key for voice preference without disabling the same model for another owner', async () => {
  const f = await fixture();
  const other = { userId: randomUUID(), sessionId: 'other-voice-owner' };
  await f.service.save(other, 0, 'synthetic-other-voice-key');
  expect(await f.service.listVoiceModels(other)).toEqual([]);
  await expect(
    f.service.snapshotAudio(other, `onelink:voice:${f.route.rawModelId}`, 'tts'),
  ).rejects.toMatchObject({ code: 'MODEL_CATALOG_NOT_DISCOVERED' });
  await f.service.discover(other);
  const otherModel = (await f.service.listVoiceModels(other))[0]!;
  expect(otherModel.modelId).toBe(f.route.rawModelId);
  expect(otherModel.modelRef).not.toBe(f.modelRef);
  expect((await f.list()).items[0]!.generationAvailable).toBe(true);
  await pool.query(
    `INSERT INTO mio_provider_model_preferences(provider_id,raw_model_id,usage,enabled,is_default)
     VALUES($1,$2,'voice',false,false)`,
    [f.providerId, f.route.rawModelId],
  );
  expect(await f.service.listVoiceModels(f.actor)).toEqual([]);
  expect(await f.service.listAudioModels(f.actor, 'tts')).toEqual([]);
  await expect(f.service.snapshotAudio(f.actor, f.modelRef, 'tts')).rejects.toMatchObject({
    code: 'MODEL_DISABLED',
  });
  expect((await f.list()).items[0]!.generationAvailable).toBe(false);
  await expect(f.service.snapshotAudio(other, otherModel.modelRef, 'tts')).resolves.toMatchObject({
    modelId: f.route.rawModelId,
  });
});

it('reports only current, exact operation verification and requires current discovery to admit speech', async () => {
  const f = await fixture();
  await f.store.importRoutes(makeAudioRouteFixture(f.route.rawModelId, 'audio.clone'));
  const tts = await f.service.snapshotAudio(f.actor, f.modelRef, 'tts');
  await f.service.recordAudioVerification(
    f.actor.userId,
    tts,
    'synthetic successful TTS observation',
  );
  expect((await f.service.listAudioModels(f.actor, 'tts'))[0]!.verification.status).toBe(
    'verified',
  );
  expect((await f.service.listAudioModels(f.actor, 'clone'))[0]!.verification.status).toBe(
    'unverified',
  );
  await f.store.importRoutes({ ...f.ttsRoute, sourceVersion: 'v2' });
  await f.service.recordAudioVerification(f.actor.userId, tts, 'synthetic late completion');
  expect((await f.service.listAudioModels(f.actor, 'tts'))[0]!.verification.status).toBe(
    'unverified',
  );
  f.setModels([]);
  await f.service.discover(f.actor);
  expect(await f.service.listAudioModels(f.actor, 'tts')).toEqual([]);
  await expect(f.service.snapshotAudio(f.actor, f.modelRef, 'tts')).rejects.toThrow(
    'MODEL_REMOVED',
  );
});

async function publishVoice(upstreamId: string, name = '新闻女声') {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const {
      rows: [row],
    } = await client.query<{ id: string }>(
      `INSERT INTO mio_official_voices (upstream_id,name,published,language,accent,gender,age)
      VALUES ($1,$2,true,'中文','普通话','女','青年') ON CONFLICT(upstream_id) DO UPDATE SET published=true,name=$2 RETURNING id`,
      [upstreamId, name],
    );
    await linkOfficialVoices(client, { voiceIds: [row!.id] });
    await client.query('COMMIT');
    return row!.id;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

it('adopts legacy refs and dynamically applies all current MiniMax TTS models per owner', async () => {
  const f = await fixture();
  const a = f.route.rawModelId,
    b = randomUUID(),
    c = randomUUID();
  await f.store.importRoutes([makeAudioRouteFixture(b), makeAudioRouteFixture(c)]);
  f.setModels([a, b]);
  await f.service.discover(f.actor);
  const before = (await f.list('search=voice-a')).items[0]!;
  await f.service.voices.favorite(f.actor.userId, before.voiceRef, true);
  const id = await publishVoice('voice-a');
  f.setModels([a]);
  await f.service.discover(f.actor);
  const voice = () => f.service.voices.get(f.actor.userId, before.voiceRef);
  expect(await voice()).toMatchObject({
    favorite: true,
    name: '新闻女声',
    modelRefs: [f.modelRef],
    generationAvailable: true,
  });
  f.setModels([a, b]);
  await f.service.discover(f.actor);
  const managed = await voice();
  expect(managed).toMatchObject({ name: '新闻女声', favorite: true, voiceRef: before.voiceRef });
  expect(managed.modelRefs).toHaveLength(2);
  const preview = {
    key: `mio/raw/${randomUUID()}/voice-preview.mp3`,
    etag: '"fixture"',
    sha256: 'a'.repeat(64),
    sizeBytes: 256,
  };
  await pool.query(
    `UPDATE mio_official_voices SET preview_key=$1,preview_etag=$2,preview_sha256=$3,preview_size=$4,
      preview_version=gen_random_uuid(),preview_duration_ms=1000 WHERE id=$5`,
    [preview.key, preview.etag, preview.sha256, preview.sizeBytes, id],
  );
  expect(await f.service.voices.preview(f.actor.userId, before.voiceRef)).toEqual(preview);
  const other = await fixture();
  await other.seed([]);
  other.setModels([b]);
  await other.service.discover(other.actor);
  const second = (await other.list()).items[0]!;
  expect(second).toMatchObject({ name: '新闻女声', favorite: false });
  expect(second.voiceRef).not.toBe(before.voiceRef);
  expect(second.modelRefs).toHaveLength(1);
  await expect(other.service.voices.preview(other.actor.userId, before.voiceRef)).rejects.toThrow(
    'VOICE_NOT_FOUND',
  );
  expect(managed.modelRefs).not.toContain(second.modelRefs![0]);
  await expect(other.service.voices.get(other.actor.userId, before.voiceRef)).rejects.toThrow(
    'VOICE_NOT_FOUND',
  );
  f.setModels([a, b, c]);
  await f.service.discover(f.actor);
  const models = await f.service.listAudioModels(f.actor, 'tts');
  const getRef = (modelId: string) => models.find((m) => m.modelId === modelId)!.modelRef;
  for (const raw of [a, b, c]) {
    const admission = await f.service.snapshotAudio(f.actor, getRef(raw), 'tts');
    const resolve = f.service.resolveAudioVoice(f.actor.userId, before.voiceRef, admission);
    await expect(resolve).resolves.toMatchObject({ name: '新闻女声' });
    const page = await f.list(
      'language=中文&accent=普通话&gender=女&age=青年&modelRef=' + getRef(raw),
    );
    expect(page.total).toBe(1);
    expect(page.items[0]?.modelRefs).toHaveLength(3);
  }
  await publishVoice('voice-a', '更名');
  await f.store.importRoutes({ ...f.ttsRoute, enabled: false });
  await pool.query(
    `INSERT INTO mio_provider_model_preferences(provider_id,raw_model_id,usage,enabled,is_default)
     VALUES($1,$2,'voice',false,false)`,
    [f.providerId, c],
  );
  expect(await voice()).toMatchObject({ name: '更名', modelRefs: [getRef(b)] });
  expect((await f.list('language=中文&modelRef=' + getRef(c))).total).toBe(0);
  expect((await f.list('language=中文&modelRef=' + getRef(a))).total).toBe(0);
  const admitted = await f.service.snapshotAudio(f.actor, getRef(b), 'tts');
  await pool.query('UPDATE mio_official_voices SET published=false WHERE id=$1', [id]);
  expect(await voice()).toMatchObject({
    generationAvailable: false,
    available: false,
    modelRefs: [],
  });
  expect((await f.list('favorite=true')).items).toEqual([]);
  await expect(f.service.voices.preview(f.actor.userId, before.voiceRef)).rejects.toThrow(
    'VOICE_NOT_FOUND',
  );
  const later = await fixture();
  await later.seed([]);
  later.setModels([b]);
  await later.service.discover(later.actor);
  const lateModel = (await later.service.listAudioModels(later.actor, 'tts'))[0]!;
  await expect(
    later.store.registerSystemVoice(
      {
        ownerId: later.actor.userId,
        modelRef: lateModel.modelRef,
        upstreamId: 'voice-a',
        name: 'stale import',
        evidence: 'stale registration',
      },
      true,
    ),
  ).rejects.toThrow('VOICE_REGISTRATION_MODEL_CONFLICT');
  expect((await later.list()).total).toBe(0);
  await expect(
    f.service.resolveAudioVoice(f.actor.userId, before.voiceRef, admitted),
  ).rejects.toThrow('VOICE_NOT_FOUND');
  await expect(
    f.service.resolveAudioVoice(f.actor.userId, before.voiceRef, admitted, 'admitted-shot'),
  ).resolves.toMatchObject({ upstream_id: 'voice-a' });
  await publishVoice('voice-a');
  expect(await voice()).toMatchObject({
    favorite: true,
    voiceRef: before.voiceRef,
    generationAvailable: true,
  });
});

it('applies facets before pagination, protects disabled rows and never adopts a private voice with the same ID', async () => {
  const f = await fixture();
  await f.seed([
    { source: 'system', upstreamId: 'disabled' },
    { source: 'voice_cloning', upstreamId: 'private' },
  ]);
  await pool.query(
    "UPDATE mio_provider_voices SET present=false WHERE provider_id=$1 AND upstream_id='disabled'",
    [f.providerId],
  );
  for (const id of ['disabled', 'private', 'new']) await publishVoice(id);
  const page = await f.list('source=system&language=中文&limit=1');
  expect(page).toMatchObject({
    filterOptions: { languages: ['中文'], accents: ['普通话'], ages: ['青年'], genders: ['女'] },
    total: 2,
  });
  const next = await f.list('source=system&language=中文&limit=1&cursor=' + page.nextCursor);
  expect(next.total).toBe(2);
  expect(next.items[0]!.voiceRef).not.toBe(page.items[0]!.voiceRef);
  expect(next.nextCursor).toBeNull();
  expect((await f.list('source=voice_cloning')).items[0]).toMatchObject({ name: 'private' });
  expect((await f.list('source=system&age=老年')).total).toBe(0);
  await expect(f.list('language=中文&language=英文')).rejects.toThrow('QUERY_INVALID');
});

it('fills a missed publication on the first page when onboarding overlaps the publishing transaction', async () => {
  const publishing = await pool.connect();
  const f = await fixture();
  await f.seed([]);
  f.setModels([]);
  await f.service.discover(f.actor);
  try {
    await publishing.query('BEGIN');
    const { rows } = await publishing.query<{ id: string }>(
      `INSERT INTO mio_official_voices(upstream_id,name,published,language)
       VALUES ('during-1','甲',true,'中文'),('during-2','乙',true,'中文') RETURNING id`,
    );
    await linkOfficialVoices(publishing, { voiceIds: rows.map((row) => row.id) });
    // Discovery cannot see the uncommitted voices; publication saw no TTS model.
    f.setModels([f.route.rawModelId]);
    await f.service.discover(f.actor);
    await publishing.query('COMMIT');
  } finally {
    publishing.release(true);
  }
  const links = async () =>
    (
      await pool.query(
        'SELECT id,xmin::text FROM mio_provider_voices WHERE provider_id=$1 ORDER BY id',
        [f.providerId],
      )
    ).rows;
  expect(await links()).toEqual([]);
  const first = await f.list('source=system&language=中文&limit=1');
  expect(first.total).toBe(2);
  const linked = await links();
  expect(linked).toHaveLength(2);
  const next = await f.list('source=system&language=中文&limit=1&cursor=' + first.nextCursor);
  expect(next.items[0]!.voiceRef).not.toBe(first.items[0]!.voiceRef);
  expect((await f.list()).total).toBe(2);
  await f.service.discover(f.actor);
  expect(await links()).toEqual(linked);
});

it('defers allocating references without an enabled TTS route and sees a late route without rediscovery', async () => {
  const f = await fixture();
  await f.seed([]);
  await f.store.importRoutes({ ...f.ttsRoute, enabled: false });
  await publishVoice('late-route');
  expect((await f.list()).total).toBe(0);
  await f.store.importRoutes(f.ttsRoute);
  f.calls.mockClear();
  expect((await f.list()).items).toMatchObject([{ name: '新闻女声', modelRefs: [f.modelRef] }]);
  expect(f.calls).not.toHaveBeenCalled();
});

it('orders a concurrent first-page repair and discovery before inserting the same provider reference', async () => {
  const f = await fixture();
  await f.seed([]);
  await pool.query(
    "INSERT INTO mio_official_voices(upstream_id,name,published) VALUES('concurrent','并发',true)",
  );
  const discovery = await pool.connect();
  const reader = await pool.connect();
  const scope = { providerId: f.providerId };
  try {
    const { pid } = (await reader.query('SELECT pg_backend_pid() AS pid')).rows[0];
    await discovery.query('BEGIN');
    await discovery.query('SELECT id FROM mio_provider_configs WHERE id=$1 FOR UPDATE', [
      f.providerId,
    ]);
    const repair = Promise.allSettled([linkOfficialVoices(reader, scope)]);
    try {
      await vi.waitFor(async () => {
        const state = await discovery.query(
          'SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS waiting',
          [pid],
        );
        expect(state.rows[0].waiting).toBe(true);
      });
      await linkOfficialVoices(discovery, scope);
      await discovery.query('COMMIT');
    } finally {
      await discovery.query('ROLLBACK');
      const [result] = await repair;
      if (result.status === 'rejected') throw result.reason;
    }
  } finally {
    discovery.release(true);
    reader.release(true);
  }
  expect((await f.list()).items).toMatchObject([{ name: '并发' }]);
});

it('paginates all 592 published voices and applies the selected model and facets before counting', async () => {
  const f = await fixture();
  await f.seed([]);
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO mio_official_voices(upstream_id,name,published,language,gender,age)
     SELECT 'official-'||i,'音色'||i,true,
       CASE WHEN i%2=0 THEN '中文' ELSE '英语' END,
       CASE WHEN i%3=0 THEN '女' ELSE '男' END,
       CASE WHEN i%4=0 THEN '青年' ELSE '中年' END
     FROM generate_series(1,592) i RETURNING id`,
  );
  await linkOfficialVoices(pool, { voiceIds: rows.map((row) => row.id) });
  for (const [filter, limit, total] of [
    ['', 100, 592],
    ['&language=中文&gender=女&age=青年', 13, 49],
  ] as const) {
    const seen = new Set<string>();
    let cursor = '';
    for (let offset = 0; offset < total; offset += limit) {
      const page = await f.list(
        `source=system&modelRef=${f.modelRef}&limit=${limit}${filter}${cursor}`,
      );
      expect(page.total).toBe(total);
      expect(page.items).toHaveLength(Math.min(limit, total - offset));
      for (const item of page.items) {
        if (filter) expect(item).toMatchObject({ language: '中文', gender: '女', age: '青年' });
        seen.add(item.voiceRef);
      }
      expect(Boolean(page.nextCursor)).toBe(offset + limit < total);
      cursor = '&cursor=' + page.nextCursor;
    }
    expect(seen.size).toBe(total);
  }
});

it('matches voice age aliases without using description text as age', async () => {
  const f = await fixture();
  await f.seed([]);
  const voices = [
    ['Spanish_SincereTeen', 'Sincere Teen', '男', '儿童', '青年男声，适合青少年冒险'],
    ['child-en', 'English Child', 'male', 'child', 'child voice'],
    ['child-label', '幼年音色', '男', '幼年', '幼年音色'],
    [
      'Spanish_HumorousElder',
      'Humorous Elder',
      '男',
      '老年',
      '适合卡通动画、搞笑广播剧或儿童有声书等场景',
    ],
    [
      'English_expressive_narrator',
      '活力旁白',
      '男',
      '青年',
      '非常适合用于冒险小说演播、儿童读物旁白或趣味科普视频等场景',
    ],
    ['Portuguese_Comedian', 'Comedian', '男', 'young', '儿童绘本和趣味广告类项目的理想选择'],
    ['custom-age', '自定义年龄', '男', '壮年', '自定义档'],
  ] as const;
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO mio_official_voices(upstream_id,name,published,language,gender,age,description)
     SELECT x.id,x.name,true,'西班牙语',x.gender,x.age,x.description
     FROM jsonb_to_recordset($1::jsonb) x(id text,name text,gender text,age text,description text)
     RETURNING id`,
    [
      JSON.stringify(
        voices.map(([id, name, gender, age, description]) => ({
          id,
          name,
          gender,
          age,
          description,
        })),
      ),
    ],
  );
  await linkOfficialVoices(pool, { voiceIds: rows.map((row) => row.id) });

  const childIds = async (query: string) =>
    (await f.list(query)).items.map((item) => item.name).sort();
  expect(await childIds('gender=男&age=幼年')).toEqual(['Sincere Teen', '幼年音色']);
  expect(await childIds('age=儿童')).toEqual(['English Child', 'Sincere Teen', '幼年音色']);
  expect(await childIds('age=child')).toEqual(['English Child', 'Sincere Teen', '幼年音色']);
  expect((await f.list('age=幼年')).items.map((item) => item.age).sort()).toEqual([
    'child',
    '儿童',
    '幼年',
  ]);
  expect((await f.list('age=壮年')).items).toMatchObject([{ name: '自定义年龄', age: '壮年' }]);
  expect((await f.list('age=老年')).total).toBe(1);
  expect((await f.list('search=儿童')).total).toBeGreaterThan(1);

  const page = await f.list('source=system');
  expect(page.filterOptions?.ages).toEqual(
    expect.arrayContaining(['幼年', '壮年', '青年', '老年']),
  );
  expect(page.filterOptions?.ages).toHaveLength(4);
  expect(page.items.find((item) => item.name === 'Sincere Teen')).toMatchObject({ age: '儿童' });
});
