import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createAudioHandler } from '../../src/audio/http.ts';
import { createAdminHandler } from '../../src/admin/http.ts';
import { createAdminService } from '../../src/admin/service.ts';
import { createAdminStore } from '../../src/admin/store.ts';
import type { PreparePreview } from '../../src/admin/voice-library.ts';
import { VoiceError } from '../../src/audio/voices/contracts.ts';
import { hashAdminPassword } from '../../src/auth/admin-password.ts';
import type { ModelTransport } from '../../src/integrations/onelink/models.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import { providerSqlFixture } from '../providers/fixtures/provider-sql-fixture.ts';
import { listenLoopback } from '../support/http-server.ts';

const origin = 'https://console.invalid';
const base = '/api/v1/admin/voice-library';
const firstId = 'speech-01';
const secondId = 'speech-02';
const input = { upstreamId: 'Official.News', name: '新闻女声', language: '普通话', tags: ['新闻'] };

function stopFixtureRefreshes(
  ...instances: Pick<Awaited<ReturnType<typeof providerSqlFixture>>, 'admin' | 'adminService'>[]
) {
  onTestFinished(async () => {
    // The SQL fixture owns the shared pools. Stop the service timers before its pool teardown.
    for (const { admin, adminService } of instances) {
      const close = vi.spyOn(admin, 'close').mockResolvedValueOnce(undefined);
      try {
        await adminService.close();
      } finally {
        close.mockRestore();
      }
    }
  });
}

async function reviewedModels(f: Awaited<ReturnType<typeof providerSqlFixture>>) {
  const { rows } = await f.pool.query<{ raw_model_id: string; model_key: string }>(
    "SELECT raw_model_id,model_key FROM mio_provider_catalog_models WHERE provider_type='onelink'",
  );
  const keys = new Map(rows.map((row) => [row.raw_model_id, row.model_key]));
  return {
    first: { modelId: firstId, catalogModelKey: keys.get(firstId)!, evidence: 'reviewed pair A' },
    second: {
      modelId: secondId,
      catalogModelKey: keys.get(secondId)!,
      evidence: 'reviewed pair B',
    },
    keys,
  };
}

async function fixture(prepare?: PreparePreview) {
  const f = await providerSqlFixture([firstId, secondId, 'chat-only']);
  stopFixtureRefreshes(f);
  await f.store.importRoutes([
    makeAudioRouteFixture(firstId),
    makeAudioRouteFixture(secondId),
    makeAudioRouteFixture('clone-only', 'audio.clone'),
  ]);
  const password = 'fixture-password';
  await f.admin.bootstrapSuperAdmin(f.account.username, await hashAdminPassword(password), true);
  const transport = vi.fn<ModelTransport>();
  const store = await createAdminStore({ databaseURL: f.database.url, allowedOrigins: [origin] });
  const service = createAdminService(
    store,
    f.service,
    f.config,
    transport,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    prepare,
  );
  const handler = createAdminHandler(service, [origin]);
  const server = createServer((req, res) => void handler(req, res));
  onTestFinished(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await service.close();
    expect(transport).not.toHaveBeenCalled();
  });
  const { port } = await listenLoopback(server);
  const host = 'http://127.0.0.1:' + port;
  let cookie = '';
  const api = (path = '', method = 'GET', body?: unknown, headers: Record<string, string> = {}) =>
    fetch(host + base + path, {
      method,
      headers: { origin, cookie, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const login = await fetch(host + '/api/v1/admin/auth/login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username: f.account.username, password }),
  });
  expect(login.status).toBe(200);
  cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  await login.body?.cancel();
  const create = async (data: unknown = input) => {
    const response = await api('', 'POST', data);
    expect(response.status).toBe(201);
    return (await response.json()) as { id: string };
  };
  return { f, api, create, host, cookie };
}

async function failure(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body).toMatchObject({ error: { code, requestId: expect.any(String) } });
  return body;
}

it('uses only the admin session and exact write Origin, including for imports, audits and MP3 bytes', async () => {
  const { api, host, cookie, create } = await fixture();
  const voice = await create();
  const id = '/' + voice.id;
  const user = { cookie: 'mio.session=ordinary', authorization: 'Bearer ordinary' };
  for (const path of ['', id + '/audit', id + '/preview'])
    await failure(await api(path, 'GET', undefined, user), 401, 'ADMIN_UNAUTHORIZED');
  await failure(await api(id, 'PATCH', { name: 'forbidden' }, user), 401, 'ADMIN_UNAUTHORIZED');
  await failure(
    await api('/import', 'POST', { items: ['x'.repeat(1024 * 1024)] }, user),
    401,
    'ADMIN_UNAUTHORIZED',
  );
  await failure(await api(id + '/preview', 'POST', {}, user), 401, 'ADMIN_UNAUTHORIZED');
  await failure(
    await api('', 'POST', input, { origin: 'https://other.invalid' }),
    403,
    'ORIGIN_DENIED',
  );
  await failure(
    await fetch(host + base, { method: 'POST', headers: { cookie } }),
    403,
    'ORIGIN_REQUIRED',
  );
  const preflight = await api(id + '/preview', 'OPTIONS', undefined, { cookie: '' });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS');
  await failure(await api(id, 'DELETE'), 405, 'METHOD_NOT_ALLOWED');
  await failure(await api('?owner=other'), 400, 'QUERY_INVALID');
  await failure(await api('', 'POST', {}, { 'content-type': 'text/plain' }), 415, 'JSON_REQUIRED');
  await failure(
    await api('', 'POST', { ...input, description: 'x'.repeat(16400) }),
    413,
    'BODY_TOO_LARGE',
  );
  await failure(await api('/' + randomUUID() + '/audit'), 404, 'VOICE_NOT_FOUND');
  await failure(await api(id + '/preview'), 404, 'VOICE_PREVIEW_NOT_FOUND');
  await failure(
    await api(id + '/preview', 'POST', {
      mp3Base64: 'SUQz',
      playbackAuthorized: true,
      generationAuthorized: false,
    }),
    503,
    'ADMIN_UNAVAILABLE',
  );
});

it('imports at most 1000 drafts within 1 MiB and reports invalid rows and duplicates without overwriting', async () => {
  const { f, api, create } = await fixture();
  await create();
  await failure(await api('', 'POST', input), 409, 'VOICE_ALREADY_EXISTS');
  const rows = [
    { ...input, name: 'do not overwrite' },
    null,
    { ...input, upstreamId: 'valid' },
    { ...input, upstreamId: 'valid', name: 'repeated' },
    { ...input, upstreamId: 'draft', published: true },
    { ...input, upstreamId: 'case', name: '  ' },
    { ...input, upstreamId: 'invalid\u0000' },
    { ...input, upstreamId: 'invalid', tags: ['\ud800'] },
    { ...input, upstreamId: '音'.repeat(86) },
    { ...input, upstreamId: 'official.news', language: null },
  ];
  const result = (await (await api('/import', 'POST', { items: rows })).json()) as {
    items: { index: number; status: string; reason?: string }[];
  };
  expect(result.items.map((row) => row.index)).toEqual(rows.map((_, i) => i));
  expect(result.items.map((row) => row.status)).toEqual([
    'duplicate',
    'failed',
    'created',
    'duplicate',
    'failed',
    'failed',
    'failed',
    'failed',
    'failed',
    'created',
  ]);
  for (const row of result.items) if (row.status !== 'created') expect(row.reason).toBeTruthy();
  expect((await api()).headers.get('cache-control')).toBe('no-store');
  const data = (await (await api()).json()) as { items: { upstreamId: string; name: string }[] };
  expect(data.items).toHaveLength(3);
  expect(data.items.every((row) => row.name === input.name)).toBe(true);
  expect(data.items[0]).toMatchObject({
    published: false,
    models: [],
    hasPreview: false,
    hasSample: false,
  });
  const batch = Array.from({ length: 1000 }, (_, i) => ({
    upstreamId: 'import-' + i,
    name: '音色 ' + i,
    description: '授权资料'.repeat(33),
  }));
  const imported = (await (await api('/import', 'POST', { items: batch })).json()) as {
    items: { status: string }[];
  };
  expect(imported.items).toHaveLength(1000);
  expect(imported.items.every((row) => row.status === 'created')).toBe(true);
  const repeated = (await (await api('/import', 'POST', { items: batch })).json()) as {
    items: { status: string }[];
  };
  expect(repeated.items.every((row) => row.status === 'duplicate')).toBe(true);
  await failure(
    await api('/import', 'POST', { items: [...batch, input] }),
    400,
    'ADMIN_INPUT_INVALID',
  );
  await failure(
    await api('/import', 'POST', { items: ['x'.repeat(1024 * 1024)] }),
    413,
    'BODY_TOO_LARGE',
  );
  await failure(await api('/import', 'POST', { items: [] }), 400, 'ADMIN_INPUT_INVALID');
  expect(
    await f.count(
      "SELECT count(*)::int AS n FROM mio_admin_audit_logs WHERE action='voice.create'",
    ),
  ).toBe(1003);
  expect(await f.count('SELECT count(*)::int AS n FROM mio_provider_voices')).toBe(0);
});

it('publishes only verified TTS pairs and exposes anonymous counts without copying same-ID private voices or account data', async () => {
  const { f, api, create } = await fixture();
  const { first, second, keys } = await reviewedModels(f);
  const previous = f.models.find((model) => model.raw_model_id === secondId)!;
  await f.pool.query(
    `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq,
       favorite,registration_model_key,registration_evidence)
     VALUES ($1,'system',$2,'private label','[]',1,true,$3,'private evidence'),
            ($1,'voice_cloning',$2,'private clone','[]',1,true,NULL,NULL),
            ($1,'voice_generation',$2,'private generated','[]',1,true,NULL,NULL)`,
    [f.providerId, input.upstreamId, previous.model_key],
  );
  await f.store.save('other-owner', 0, 'synthetic-fixture-key');
  await f.pool.query(
    `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq,present)
     SELECT id,'system',$1,'private inactive','[]',1,false FROM mio_provider_configs WHERE owner_id='other-owner'`,
    [input.upstreamId],
  );
  const initial = await (await api()).json();
  expect(initial).toEqual({
    items: [],
    models: [first, second].map(({ modelId, catalogModelKey }) => ({
      modelId,
      catalogModelKey,
      name: modelId,
      enabled: true,
    })),
  });
  const voice = await create();
  const id = '/' + voice.id;
  expect(voice).toMatchObject({
    linkedCount: 0,
    unlinkedCount: 2,
    unlinkedReasons: [{ reason: '未发布', count: 2 }],
  });
  const patch = (body: unknown) => api(id, 'PATCH', body);
  for (const data of [
    {},
    { upstreamId: 'replace' },
    { name: null },
    { tags: null },
    { models: null },
    { models: [first, first] },
    { models: [{ ...first, catalogModelKey: undefined }] },
    { models: [{ ...first, catalogModelKey: 'invalid' }] },
    { models: [{ ...first, evidence: '  ' }] },
    { published: 'true' },
    { models: [{ ...first, providerId: f.providerId }] },
  ])
    await failure(await patch(data), 400, 'ADMIN_INPUT_INVALID');
  for (const modelId of ['missing', 'clone-only', 'chat-only'])
    await failure(
      await patch({
        models: [{ ...first, modelId, catalogModelKey: keys.get(modelId) ?? randomUUID() }],
      }),
      409,
      'VOICE_MODEL_UNAVAILABLE',
    );
  await failure(
    await patch({ models: [{ ...first, catalogModelKey: second.catalogModelKey }] }),
    409,
    'VOICE_MODEL_UNAVAILABLE',
  );
  await failure(await patch({ published: true }), 409, 'VOICE_MODEL_REQUIRED');
  await f.store.importRoutes([{ ...makeAudioRouteFixture(secondId), enabled: false }]);
  await failure(await patch({ models: [second] }), 409, 'VOICE_MODEL_UNAVAILABLE');
  expect(await (await api()).json()).toMatchObject({
    models: [
      { modelId: firstId, enabled: true },
      { modelId: secondId, enabled: false },
    ],
  });
  await f.store.importRoutes([makeAudioRouteFixture(secondId)]);
  await f.adminService.updateModel(f.principal, { rawModelId: secondId, userVisible: false });
  await failure(await patch({ models: [second] }), 409, 'VOICE_MODEL_UNAVAILABLE');
  const published = await (await patch({ published: true, models: [first] })).json();
  expect(published).toMatchObject({
    published: true,
    models: [first],
    hasPreview: false,
    linkedCount: 0,
    unlinkedCount: 2,
    unlinkedReasons: expect.arrayContaining([
      { reason: '停用 / 已删除', count: 1 },
      { reason: '原型号尚未核清', count: 1 },
    ]),
  });
  await failure(await patch({ models: [] }), 409, 'VOICE_MODEL_REQUIRED');
  await f.adminService.updateModel(f.principal, { rawModelId: secondId, userVisible: true });
  const linked = await (
    await patch({ models: [second, first], name: '新名称', tags: [], language: null })
  ).json();
  expect(linked).toMatchObject({
    name: '新名称',
    upstreamId: input.upstreamId,
    language: null,
    tags: [],
    published: true,
    models: [first, second],
    linkedCount: 1,
    unlinkedCount: 1,
  });
  expect(await (await patch({ models: [second, first] })).json()).toEqual(linked);
  await f.adminService.updateModel(f.principal, { rawModelId: secondId, userVisible: false });
  expect((await patch({ models: [first, second], style: '新闻' })).status).toBe(200);
  const local = await f.pool.query(
    `SELECT source,favorite,name,official_voice_id FROM mio_provider_voices WHERE provider_id=$1 ORDER BY source`,
    [f.providerId],
  );
  expect(local.rows).toEqual([
    { source: 'system', name: 'private label', favorite: true, official_voice_id: voice.id },
    { source: 'voice_cloning', name: 'private clone', favorite: true, official_voice_id: null },
    {
      source: 'voice_generation',
      name: 'private generated',
      favorite: true,
      official_voice_id: null,
    },
  ]);
  expect((await patch({ published: false })).status).toBe(200);
  expect(await (await patch({ models: [] })).json()).toMatchObject({
    published: false,
    models: [],
    linkedCount: 1,
  });
  await f.pool.query(
    `INSERT INTO mio_admin_audit_logs(id,actor_name,action,target_id,after_state)
     VALUES(gen_random_uuid(),'another','user.rename',$1,'{"name":"private detail"}')`,
    [voice.id],
  );
  const audit = (await (await api(id + '/audit')).json()) as {
    items: { action: string; actorName: string }[];
  };
  expect(audit.items.map((e) => e.action)).toEqual([
    'voice.update',
    'voice.unpublish',
    'voice.update',
    'voice.update',
    'voice.publish',
    'voice.create',
  ]);
  expect(audit.items.every((e) => e.actorName === f.account.username)).toBe(true);
  expect(audit.items[3]).toMatchObject({
    before: { models: [first] },
    after: { models: [first, second] },
  });
  for (const result of [audit, linked, await (await api()).json()]) {
    const json = JSON.stringify(result);
    for (const secret of [f.providerId, f.actor.userId, 'other-owner', 'private'])
      expect(json).not.toContain(secret);
  }
});

it('validates MP3 input and authorization before processing, preserves an old preview on error and revokes samples on replacement', async () => {
  const sample = Buffer.from('test audio sample');
  const prepare = vi.fn<PreparePreview>(async (mp3, authorized) => {
    if (mp3.toString('utf8', 0, 3) !== 'ID3')
      throw new VoiceError(400, 'VOICE_PREVIEW_AUDIO_INVALID', 'secret decoder error', {
        publicMessage: 'MP3 无效',
      });
    return authorized ? { sample, durationMs: 3200 } : { sample: null, durationMs: null };
  });
  const { f, api, create } = await fixture(prepare);
  const id = (await create()).id;
  const path = '/' + id + '/preview';
  const mp3 = Buffer.from('ID3test preview data');
  const upload = {
    mp3Base64: mp3.toString('base64'),
    playbackAuthorized: true,
    generationAuthorized: true,
  };
  for (const bad of [
    { playbackAuthorized: false },
    { generationAuthorized: undefined },
    { generationAuthorized: 'true' },
    { mp3Base64: 'data:audio/mpeg;base64,SUQz' },
    { mp3Base64: 'SUQz\n' },
    { mp3Base64: '***' },
    { tag: 'extra' },
  ])
    await failure(await api(path, 'POST', { ...upload, ...bad }), 400, 'ADMIN_INPUT_INVALID');
  const oversized = Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64');
  await failure(
    await api(path, 'POST', { ...upload, mp3Base64: oversized }),
    413,
    'BODY_TOO_LARGE',
  );
  await failure(await api('/' + randomUUID() + '/preview', 'POST', upload), 404, 'VOICE_NOT_FOUND');
  expect(prepare).not.toHaveBeenCalled();
  expect(await (await api(path, 'POST', upload)).json()).toMatchObject({
    hasPreview: true,
    hasSample: true,
  });
  expect(prepare).toHaveBeenCalledWith(mp3, true);
  const read = () =>
    f.pool
      .query(
        'SELECT preview_version,sample_data,sample_duration_ms FROM mio_official_voices WHERE id=$1',
        [id],
      )
      .then((result) => result.rows[0]);
  const previous = await read();
  expect(previous).toMatchObject({ sample_data: sample, sample_duration_ms: 3200 });
  const invalid = await failure(
    await api(path, 'POST', { ...upload, mp3Base64: 'QUJD' }),
    400,
    'VOICE_PREVIEW_AUDIO_INVALID',
  );
  expect(invalid).toMatchObject({ error: { message: 'MP3 无效' } });
  prepare.mockRejectedValueOnce(
    new VoiceError(503, 'AUDIO_PROCESSING_UNAVAILABLE', 'secret infrastructure'),
  );
  const unavailable = await failure(
    await api(path, 'POST', upload),
    503,
    'AUDIO_PROCESSING_UNAVAILABLE',
  );
  expect(JSON.stringify(unavailable)).not.toContain('secret');
  expect(await read()).toEqual(previous);
  const preview = await api(path);
  expect(preview.status).toBe(200);
  expect(preview.headers.get('content-type')).toBe('audio/mpeg');
  expect(preview.headers.get('cache-control')).toBe('no-store');
  expect(Buffer.from(await preview.arrayBuffer())).toEqual(mp3);

  const replacement = Buffer.alloc(5 * 1024 * 1024);
  replacement.write('ID3replacement');
  const onlyPlay = {
    ...upload,
    generationAuthorized: false,
    mp3Base64: replacement.toString('base64'),
  };
  // The HTTP authorization governs persistence even if an inspector sends an extra sample.
  prepare.mockResolvedValueOnce({ sample, durationMs: 3200 });
  expect(await (await api(path, 'POST', onlyPlay)).json()).toMatchObject({
    hasPreview: true,
    hasSample: false,
  });
  expect(prepare.mock.lastCall?.[1]).toBe(false);
  const current = await read();
  expect(current.sample_data).toBeNull();
  expect(current.sample_duration_ms).toBeNull();
  expect(current.preview_version).not.toBe(previous.preview_version);
  expect(Buffer.from(await (await api(path)).arrayBuffer()).equals(replacement)).toBe(true);
  const logs = (await (await api('/' + id + '/audit')).json()) as { items: { action: string }[] };
  expect(logs.items.map((entry) => entry.action)).toEqual([
    'voice.preview',
    'voice.preview',
    'voice.create',
  ]);
  expect(logs.items[0]).toMatchObject({
    before: { previewVersion: previous.preview_version, hasSample: true },
    after: {
      previewVersion: current.preview_version,
      hasSample: false,
      playbackAuthorized: true,
      generationAuthorized: false,
    },
  });
  const json = JSON.stringify(logs);
  expect(json.length).toBeLessThan(2000);
  for (const secret of [
    mp3.toString(),
    sample.toString(),
    upload.mp3Base64,
    'mp3Base64',
    'sample_data',
  ])
    expect(json).not.toContain(secret);
});

it('rolls back import, publication, user links and audio when the administrator audit insert fails', async () => {
  const { f, api, create } = await fixture(async () => ({ sample: null, durationMs: null }));
  const { first } = await reviewedModels(f);
  const id = (await create()).id;
  await f.pool.query(`CREATE FUNCTION fail_official_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action LIKE 'voice.%' THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END$$;
    CREATE TRIGGER fail_official_audit BEFORE INSERT ON mio_admin_audit_logs
      FOR EACH ROW EXECUTE FUNCTION fail_official_audit()`);
  await failure(
    await api('/import', 'POST', { items: [{ ...input, upstreamId: 'rollback' }] }),
    503,
    'ADMIN_UNAVAILABLE',
  );
  await failure(
    await api('/' + id, 'PATCH', { published: true, models: [first], name: 'rolled back' }),
    503,
    'ADMIN_UNAVAILABLE',
  );
  await failure(
    await api('/' + id + '/preview', 'POST', {
      mp3Base64: 'SUQz',
      playbackAuthorized: true,
      generationAuthorized: false,
    }),
    503,
    'ADMIN_UNAVAILABLE',
  );
  const saved = (await (await api()).json()) as { items: unknown[] };
  expect(saved.items).toHaveLength(1);
  expect(saved.items[0]).toMatchObject({
    ...input,
    published: false,
    models: [],
    hasPreview: false,
    linkedCount: 0,
  });
  expect(await f.count('SELECT count(*)::int AS n FROM mio_provider_voices')).toBe(0);
});

it('serializes deletion of two models on the same published voice and does not reapply evidence to a recreated ID', async () => {
  const f = await providerSqlFixture([firstId, secondId]);
  await f.store.importRoutes([makeAudioRouteFixture(firstId), makeAudioRouteFixture(secondId)]);
  const { first, second } = await reviewedModels(f);
  const voice = await f.adminService.createVoice(f.principal, input);
  await f.adminService.updateVoice(f.principal, voice.id, {
    models: [first, second],
    published: true,
  });
  const locked = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const a = f.peer(async (sql) => {
    if (sql.includes('FOR NO KEY UPDATE OF v')) {
      locked.resolve();
      await proceed.promise;
    }
  });
  const b = f.peer();
  stopFixtureRefreshes(f, a, b);
  const remove = (peer: typeof a, rawModelId: string) =>
    peer.adminService.deleteModel(f.principal, { rawModelId });
  const one = remove(a, firstId);
  await locked.promise;
  const two = remove(b, secondId).catch((error: unknown) => error);
  try {
    await f.waitBlocked(b.name);
  } finally {
    proceed.resolve();
  }
  await expect(one).resolves.toMatchObject({ ok: true });
  expect(await two).toMatchObject({ status: 409, code: 'VOICE_MODEL_REQUIRED' });
  expect((await f.adminService.readVoiceAudit(voice.id)).items[0]).toMatchObject({
    action: 'voice.update',
    before: { models: [first, second] },
    after: { models: [second] },
  });
  await f.store.importRoutes([makeAudioRouteFixture(firstId)]);
  expect((await f.adminService.readVoiceLibrary()).items[0]).toMatchObject({
    published: true,
    models: [second],
  });
  await f.adminService.updateVoice(f.principal, voice.id, { published: false });
  await f.adminService.deleteModel(f.principal, { rawModelId: secondId });
  expect((await f.adminService.readVoiceLibrary()).items[0]).toMatchObject({
    published: false,
    models: [],
  });
});

it('handles competing imports in opposite order in one batch statement and logs only successful rows', async () => {
  const f = await providerSqlFixture([]);
  const items = Array.from({ length: 100 }, (_, i) => ({ ...input, upstreamId: 'id-' + i }));
  const left = f.peer();
  const right = f.peer();
  stopFixtureRefreshes(f, left, right);
  const results = await Promise.all([
    left.adminService.importVoices(f.principal, { items }),
    right.adminService.importVoices(f.principal, { items: [...items].reverse() }),
  ]);
  const rows = results.flatMap(({ items }) => items);
  expect(rows.filter((row) => row.status === 'created')).toHaveLength(items.length);
  expect(rows.filter((row) => row.status === 'duplicate')).toHaveLength(items.length);
  for (const peer of [left, right]) expect(peer.trace).toHaveLength(3);
  expect(
    await f.count(
      "SELECT count(*)::int AS n FROM mio_admin_audit_logs WHERE action='voice.create'",
    ),
  ).toBe(items.length);
});

it('rejects the exact previous editor payload after a catalog model is deleted and recreated under the same raw ID', async () => {
  const { f, api, create } = await fixture();
  const { first, second } = await reviewedModels(f);
  const id = (await create()).id;
  const patch = (body: unknown) => api('/' + id, 'PATCH', body);
  const previous = (await (await patch({ models: [first, second], published: true })).json()) as {
    models: unknown[];
  };
  expect(previous.models).toEqual([first, second]);
  await f.adminService.deleteModel(f.principal, { rawModelId: firstId });
  await f.store.importRoutes([makeAudioRouteFixture(firstId)]);
  const current = (await (await api()).json()) as {
    items: unknown[];
    models: { modelId: string; catalogModelKey: string }[];
  };
  const replacementKey = current.models.find((row) => row.modelId === firstId)!.catalogModelKey;
  expect(replacementKey).not.toBe(first.catalogModelKey);
  const audit = () => api('/' + id + '/audit').then((result) => result.json());
  const prior = await audit();
  await failure(
    await patch({ name: 'stale edit', models: previous.models }),
    409,
    'VOICE_MODEL_UNAVAILABLE',
  );
  expect(await audit()).toEqual(prior);
  expect(await (await api()).json()).toEqual(current);
  const verifiedAgain = { ...first, catalogModelKey: replacementKey, evidence: 'new model review' };
  expect(await (await patch({ models: [verifiedAgain, second] })).json()).toMatchObject({
    models: [verifiedAgain, second],
  });
  await failure(await patch({ models: previous.models }), 409, 'VOICE_MODEL_UNAVAILABLE');
  await failure(
    await patch({ models: [{ ...first, evidence: verifiedAgain.evidence }, second] }),
    409,
    'VOICE_MODEL_UNAVAILABLE',
  );
  expect((await f.adminService.readVoiceLibrary()).items[0]?.models).toEqual([
    verifiedAgain,
    second,
  ]);
});

it('waits for discovery before occupying catalog or voice rows needed by an in-flight TTS transaction', async () => {
  const f = await providerSqlFixture([firstId, secondId]);
  await f.store.importRoutes([makeAudioRouteFixture(firstId), makeAudioRouteFixture(secondId)]);
  const { first } = await reviewedModels(f);
  const { id } = await f.adminService.createVoice(f.principal, input);
  await f.adminService.updateVoice(f.principal, id, { models: [first] });
  const edit = f.peer(),
    preview = f.peer(),
    remove = f.peer();
  stopFixtureRefreshes(f, edit, preview, remove);
  const tts = await f.pool.connect();
  const discovery = await f.pool.connect();
  try {
    await tts.query('BEGIN');
    const providerLock = 'SELECT id FROM mio_provider_configs WHERE id=$1 FOR UPDATE';
    await tts.query(providerLock, [f.providerId]);
    await discovery.query('BEGIN');
    await discovery.query('LOCK TABLE mio_official_voices IN SHARE MODE');
    const waiting = discovery.query(providerLock, [f.providerId]);
    const writes = Promise.allSettled([
      edit.adminService.updateVoice(f.principal, id, { name: 'updated' }),
      preview.admin.replaceVoicePreview(f.account, id, {
        mp3: Buffer.from('ID3fixture'),
        generationAuthorized: false,
        sample: null,
        durationMs: null,
      }),
      remove.adminService.deleteModel(f.principal, { rawModelId: firstId }),
    ]);
    try {
      await Promise.all(
        [f.database.applicationName, edit.name, preview.name, remove.name].map((name) =>
          f.waitBlocked(name),
        ),
      );
      await tts.query(
        'SELECT model_key FROM mio_provider_catalog_models WHERE raw_model_id=$1 FOR SHARE NOWAIT',
        [firstId],
      );
      await tts.query('SELECT id FROM mio_official_voices WHERE id=$1 FOR SHARE NOWAIT', [id]);
    } finally {
      await tts.query('ROLLBACK');
      await waiting;
      await discovery.query('ROLLBACK');
      const results = await writes;
      expect(results.map((result) => result.status)).toEqual([
        'fulfilled',
        'fulfilled',
        'fulfilled',
      ]);
    }
  } finally {
    tts.release(true);
    discovery.release(true);
  }
  expect((await f.adminService.readVoiceLibrary()).items[0]).toMatchObject({
    name: 'updated',
    hasPreview: true,
    models: [],
  });
});

it('serves the current preview to an eligible user session through the public audio route only', async () => {
  const { f, api, create } = await fixture(async () => ({ sample: null, durationMs: null }));
  const { first, second } = await reviewedModels(f);
  const voice = await create();
  const id = '/' + voice.id;
  expect((await api(id, 'PATCH', { models: [first, second], published: true })).status).toBe(200);
  const page = await f.service.voices.list(f.actor.userId, new URLSearchParams('source=system'));
  expect(page.total).toBe(1);
  const current = page.items[0]!;
  expect(current.modelRefs).toHaveLength(2);
  expect(current.generationAvailable).toBe(true);
  expect(current.previewUrl).toBeUndefined();
  const bytes = Buffer.from('ID3official');
  expect(
    (
      await api(id + '/preview', 'POST', {
        mp3Base64: bytes.toString('base64'),
        playbackAuthorized: true,
        generationAuthorized: false,
      })
    ).status,
  ).toBe(200);
  const handler = createAudioHandler(
    f.service,
    async (headers) =>
      headers.has('cookie') ? { userId: headers.get('cookie')!, sessionId: 'fixture' } : null,
    [origin],
  );
  const server = createServer((req, res) => void handler(req, res));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = await listenLoopback(server);
  const get = (path: string, userId?: string) =>
    fetch('http://127.0.0.1:' + port + path, {
      headers: { origin, ...(userId ? { cookie: userId } : {}) },
    });
  const user = f.actor.userId;
  const detail = (await (await get('/api/v1/audio/voices/' + current.voiceRef, user)).json()) as {
    previewUrl: string;
  };
  expect(detail.previewUrl).toBe('/api/v1/audio/voices/' + current.voiceRef + '/preview');
  await failure(await get(detail.previewUrl), 401, 'UNAUTHORIZED');
  await failure(await get(detail.previewUrl, randomUUID()), 404, 'VOICE_NOT_FOUND');
  await failure(await get(detail.previewUrl + '?admin=true', user), 400, 'QUERY_INVALID');
  const preview = await get(detail.previewUrl, user);
  expect(preview.status).toBe(200);
  expect(preview.headers.get('cache-control')).toBe('private, no-store');
  expect(Buffer.from(await preview.arrayBuffer())).toEqual(bytes);
  expect((await api(id, 'PATCH', { published: false })).status).toBe(200);
  await failure(await get(detail.previewUrl, user), 404, 'VOICE_NOT_FOUND');
  expect((await f.service.voices.list(user, new URLSearchParams())).total).toBe(0);
});
