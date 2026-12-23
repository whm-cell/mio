import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { expect, it, onTestFinished, vi } from 'vitest';
import { sha256Bytes } from '@mio/foundation/hash';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { modelReference } from '../../src/providers/catalog.ts';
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

function recording(mp3: Buffer, durationMs: number) {
  return {
    key: 'mio/raw/' + randomUUID() + '/' + randomUUID(),
    etag: randomUUID(),
    sha256: sha256Bytes(mp3),
    sizeBytes: mp3.length,
    durationMs,
  };
}

async function fixture(prepare?: PreparePreview) {
  const f = await providerSqlFixture([firstId, secondId, 'chat-only', 'clone-only']);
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
  const readAudio = vi.fn<NonNullable<AssetObjectStore['readAudio']>>();
  const remove = vi.fn<AssetObjectStore['delete']>().mockResolvedValue(undefined);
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
    { readAudio, delete: remove },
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
  return { f, api, create, host, cookie, readAudio, remove };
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
  const batch = { ids: [voice.id], published: true };
  await failure(await api('/batch', 'POST', batch, user), 401, 'ADMIN_UNAUTHORIZED');
  await failure(
    await api('/batch', 'POST', batch, { origin: 'https://other.invalid' }),
    403,
    'ORIGIN_DENIED',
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
  expect(Object.keys(data)).toEqual(['items']);
  expect(data.items).toHaveLength(3);
  expect(data.items.every((row) => row.name === input.name)).toBe(true);
  expect(data.items[0]).toMatchObject({
    published: false,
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

it('imports published voices in a single request without changing existing drafts or republishing duplicates', async () => {
  const { f, api, create } = await fixture();
  const draft = await create();
  const published = { ...input, upstreamId: 'Published' };
  const items = [{ ...input, name: 'override' }, published, null, published];
  await failure(
    await api('/import', 'POST', { items, published: 'true' }),
    400,
    'ADMIN_INPUT_INVALID',
  );
  const result = await api('/import', 'POST', { items, published: true });
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    items: [
      { index: 0, status: 'duplicate' },
      { index: 1, status: 'created' },
      { index: 2, status: 'failed' },
      { index: 3, status: 'duplicate' },
    ],
  });
  expect(
    await (await api('/import', 'POST', { items: [published], published: false })).json(),
  ).toMatchObject({ items: [{ status: 'duplicate' }] });
  const voices = (await f.adminService.readVoiceLibrary()).items;
  expect(voices).toHaveLength(2);
  expect(voices.find((row) => row.id === draft.id)).toMatchObject({ ...input, published: false });
  const active = voices.find((row) => row.upstreamId === published.upstreamId)!;
  expect(active).toMatchObject({ ...published, published: true });
  expect((await f.adminService.readVoiceAudit(active.id)).items).toMatchObject([
    { action: 'voice.create', after: { published: true } },
  ]);
  expect(
    await f.count('SELECT count(*)::int AS n FROM mio_provider_voices WHERE official_voice_id=$1', [
      active.id,
    ]),
  ).toBe(1);
});

it('publishes the selected IDs atomically and supports a 592-item filtered selection beyond 16 KiB', async () => {
  const { f, api, create } = await fixture();
  const excluded = await create();
  const items = Array.from({ length: 592 }, (_, i) => ({ ...input, upstreamId: 'Filter-' + i }));
  const inserted = await api('/import', 'POST', { items, published: false });
  expect(inserted.status).toBe(200);
  await inserted.body?.cancel();
  const ids = (await f.adminService.readVoiceLibrary()).items
    .filter((row) => row.upstreamId.startsWith('Filter-'))
    .map((row) => row.id);
  expect(ids).toHaveLength(items.length);
  const post = (body: unknown) => api('/batch', 'POST', body);
  for (const data of [
    { ids: [], published: true },
    { ids: ['invalid'], published: true },
    { ids: [ids[0]], published: 'false' },
    { ids },
    { ids: [ids[0]], published: true, owner: 'other' },
  ])
    await failure(await post(data), 400, 'ADMIN_INPUT_INVALID');
  await failure(
    await post({ ids: [ids[0], randomUUID(), ids[1]], published: true }),
    404,
    'VOICE_NOT_FOUND',
  );
  expect((await f.adminService.readVoiceLibrary()).items.every((v) => !v.published)).toBe(true);
  expect(await f.count('SELECT count(*)::int AS n FROM mio_provider_voices')).toBe(0);

  const batch = async (selected: string[], published: boolean) => {
    const response = await post({ ids: selected, published });
    expect(response.status).toBe(200);
    return response.json();
  };
  const selected = [ids[0]!, ids[1]!, ids[0]!];
  expect(await batch(selected, true)).toEqual({ updated: 2 });
  expect(await batch(ids, true)).toEqual({ updated: 590 });
  expect(await batch(ids, true)).toEqual({ updated: 0 });
  const library = (await f.adminService.readVoiceLibrary()).items;
  expect(library.filter((v) => !v.published).map((v) => v.id)).toEqual([excluded.id]);
  expect(
    await f.count(
      'SELECT count(*)::int AS n FROM mio_provider_voices WHERE official_voice_id IS NOT NULL',
    ),
  ).toBe(592);
  expect(await batch(selected, false)).toEqual({ updated: 2 });
  expect(await batch(ids, false)).toEqual({ updated: 590 });
  expect(await batch(ids, false)).toEqual({ updated: 0 });
  expect((await f.adminService.readVoiceLibrary()).items.every((v) => !v.published)).toBe(true);
  for (const action of ['voice.publish', 'voice.unpublish']) {
    expect(
      await f.count('SELECT count(*)::int AS n FROM mio_admin_audit_logs WHERE action=$1', [
        action,
      ]),
    ).toBe(592);
  }
  expect((await f.adminService.readVoiceAudit(ids[0]!)).items).toMatchObject([
    { action: 'voice.unpublish', before: { published: true }, after: { published: false } },
    { action: 'voice.publish', before: { published: false }, after: { published: true } },
    { action: 'voice.create' },
  ]);
});

it('publishes directly to every eligible TTS model and retains personal references without adopting private or inactive voices', async () => {
  const { f, api, create } = await fixture();
  const first = f.models.find((model) => model.raw_model_id === firstId)!;
  const previous = f.models.find((model) => model.raw_model_id === secondId)!;
  const existing = await f.pool.query<{ id: string; source: string }>(
    `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq,
       favorite,registration_model_key,registration_evidence)
     VALUES ($1,'system',$2,'private label','[]',1,true,$3,'private evidence'),
            ($1,'voice_cloning',$2,'private clone','[]',1,true,NULL,NULL),
            ($1,'voice_generation',$2,'private generated','[]',1,true,NULL,NULL) RETURNING id,source`,
    [f.providerId, input.upstreamId, previous.model_key],
  );
  await f.store.save('other-owner', 0, 'synthetic-fixture-key');
  await f.pool.query(
    `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq,present)
     SELECT id,'system',$1,'private inactive','[]',1,false FROM mio_provider_configs WHERE owner_id='other-owner'`,
    [input.upstreamId],
  );
  expect(await (await api()).json()).toEqual({ items: [] });
  const voice = await create();
  const id = '/' + voice.id;
  const patch = (body: unknown) => api(id, 'PATCH', body);
  for (const data of [
    {},
    { upstreamId: 'replace' },
    { name: null },
    { tags: null },
    { models: [] },
    { published: 'true' },
  ])
    await failure(await patch(data), 400, 'ADMIN_INPUT_INVALID');
  const published = await patch({ published: true });
  expect(published.status).toBe(200);
  const data = await published.json();
  expect(data).toMatchObject({ ...input, published: true, hasPreview: false, hasSample: false });
  for (const key of ['models', 'linkedCount', 'unlinkedCount', 'unlinkedReasons'])
    expect(data).not.toHaveProperty(key);
  expect(await (await patch({ published: true })).json()).toEqual(data);

  const system = () => f.service.voices.list(f.actor.userId, new URLSearchParams('source=system'));
  const current = (await system()).items;
  const firstRef = modelReference(first.model_key);
  const secondRef = modelReference(previous.model_key);
  const stable = {
    voiceRef: existing.rows.find((row) => row.source === 'system')!.id,
    favorite: true,
    registrationModelRef: null,
  };
  expect(current).toHaveLength(1);
  expect(current[0]).toMatchObject({
    ...stable,
    name: input.name,
    generationAvailable: true,
    modelRefs: [firstRef, secondRef].sort(),
  });
  await f.store.importRoutes([{ ...makeAudioRouteFixture(secondId), enabled: false }]);
  expect((await system()).items[0]).toMatchObject({ ...stable, modelRefs: [firstRef] });
  await f.store.importRoutes([makeAudioRouteFixture(secondId)]);
  await f.adminService.updateModel(f.principal, { rawModelId: firstId, userVisible: false });
  expect((await system()).items[0]).toMatchObject({ ...stable, modelRefs: [secondRef] });
  await f.adminService.updateModel(f.principal, { rawModelId: firstId, userVisible: true });
  const metadata = { name: '新名称', tags: [], language: null };
  const linked = await (await patch(metadata)).json();
  expect(linked).toMatchObject({ ...metadata, upstreamId: input.upstreamId, published: true });
  expect(await (await patch(metadata)).json()).toEqual(linked);
  expect((await system()).items[0]).toMatchObject({
    ...stable,
    ...metadata,
    modelRefs: [firstRef, secondRef].sort(),
  });
  expect(
    await f.count('SELECT count(*)::int AS n FROM mio_provider_voices WHERE official_voice_id=$1', [
      voice.id,
    ]),
  ).toBe(1);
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
  expect((await system()).total).toBe(0);
  expect((await patch({ published: true })).status).toBe(200);
  expect((await system()).items[0]).toMatchObject(stable);
  await f.pool.query(
    `INSERT INTO mio_admin_audit_logs(id,actor_name,action,target_id,after_state)
     VALUES(gen_random_uuid(),'another','user.rename',$1,'{"name":"private detail"}')`,
    [voice.id],
  );
  const audit = (await (await api(id + '/audit')).json()) as {
    items: { action: string; actorName: string }[];
  };
  expect(audit.items.map((e) => e.action)).toEqual([
    'voice.publish',
    'voice.unpublish',
    'voice.update',
    'voice.publish',
    'voice.create',
  ]);
  expect(audit.items.every((e) => e.actorName === f.account.username)).toBe(true);
  expect(audit.items[2]).toMatchObject({
    before: { ...input, published: true },
    after: { ...metadata, published: true },
  });
  for (const result of [audit, linked, await (await api()).json()]) {
    const json = JSON.stringify(result);
    for (const secret of [f.providerId, f.actor.userId, 'other-owner', 'private'])
      expect(json).not.toContain(secret);
  }
});

it('stores only COS metadata, keeps the previous version on failure and removes a stale sample when replaced below two seconds', async () => {
  const mp3 = Buffer.from('ID3test preview data');
  const sample = Buffer.from('ID3test audio sample');
  const previewFile = recording(mp3, 7000);
  const sampleFile = recording(sample, 3200);
  const prepare = vi.fn<PreparePreview>(async (bytes) => {
    if (bytes.toString('utf8', 0, 3) !== 'ID3')
      throw new VoiceError(400, 'VOICE_PREVIEW_AUDIO_INVALID', 'secret decoder error', {
        publicMessage: 'MP3 无效',
      });
    return { preview: previewFile, sample: sampleFile };
  });
  const { f, api, create, readAudio, remove } = await fixture(prepare);
  const id = (await create()).id;
  const path = '/' + id + '/preview';
  const upload = { mp3Base64: mp3.toString('base64') };
  for (const bad of [
    { mp3Base64: '' },
    { mp3Base64: null },
    { mp3Base64: undefined },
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
  expect(prepare).toHaveBeenCalledWith(mp3);
  expect(
    await f.count(
      "SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid='mio_official_voices'::regclass AND NOT attisdropped AND atttypid='bytea'::regtype",
    ),
  ).toBe(0);
  const read = async () =>
    (
      await f.pool.query(
        `SELECT preview_version,preview_key,preview_size,preview_sha256,preview_etag,preview_duration_ms,
      sample_key,sample_size,sample_sha256,sample_etag,sample_duration_ms FROM mio_official_voices WHERE id=$1`,
        [id],
      )
    ).rows[0];
  const previous = await read();
  expect(previous).toEqual({
    preview_version: expect.any(String),
    preview_key: previewFile.key,
    preview_size: mp3.length,
    preview_etag: previewFile.etag,
    preview_sha256: previewFile.sha256,
    preview_duration_ms: 7000,
    sample_key: sampleFile.key,
    sample_etag: sampleFile.etag,
    sample_size: sample.length,
    sample_sha256: sampleFile.sha256,
    sample_duration_ms: 3200,
  });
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
  expect(readAudio).not.toHaveBeenCalled();
  readAudio
    .mockRejectedValueOnce(new Error('secret: missing object'))
    .mockResolvedValueOnce(Buffer.alloc(mp3.length))
    .mockResolvedValueOnce(mp3);
  for (let i = 0; i < 2; i++) {
    const failureBody = await failure(await api(path), 503, 'ADMIN_UNAVAILABLE');
    expect(JSON.stringify(failureBody)).not.toContain('secret');
  }
  const preview = await api(path);
  expect(preview.status).toBe(200);
  expect(preview.headers.get('content-type')).toBe('audio/mpeg');
  expect(preview.headers.get('cache-control')).toBe('private, no-store');
  expect(Buffer.from(await preview.arrayBuffer())).toEqual(mp3);

  expect(readAudio).toHaveBeenLastCalledWith(
    previewFile.key,
    previewFile.etag,
    mp3.length,
    expect.any(AbortSignal),
  );
  const replacement = Buffer.alloc(5 * 1024 * 1024);
  replacement.write('ID3replacement');
  const short = recording(replacement, 1999);
  prepare.mockResolvedValueOnce({ preview: short, sample: null });
  expect(
    await (await api(path, 'POST', { mp3Base64: replacement.toString('base64') })).json(),
  ).toMatchObject({ hasPreview: true, hasSample: false });
  const current = await read();
  expect(current).toMatchObject({
    preview_key: short.key,
    preview_duration_ms: 1999,
    preview_sha256: short.sha256,
    sample_key: null,
    sample_size: null,
    sample_etag: null,
    sample_sha256: null,
    sample_duration_ms: null,
  });
  expect(current.preview_version).not.toBe(previous.preview_version);
  expect(remove.mock.calls.map(([key]) => key).sort()).toEqual(
    [previewFile.key, sampleFile.key].sort(),
  );
  readAudio.mockResolvedValueOnce(replacement);
  expect(Buffer.from(await (await api(path)).arrayBuffer()).equals(replacement)).toBe(true);
  expect(readAudio).toHaveBeenLastCalledWith(
    short.key,
    short.etag,
    replacement.length,
    expect.any(AbortSignal),
  );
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
    },
  });
  expect(JSON.stringify(logs).length).toBeLessThan(2000);
  const json = JSON.stringify([logs, await (await api()).json()]);
  for (const secret of [
    mp3.toString(),
    sample.toString(),
    upload.mp3Base64,
    'mp3Base64',
    previewFile.key,
    previewFile.etag,
    previewFile.sha256,
    sampleFile.key,
    short.key,
    short.etag,
    short.sha256,
  ])
    expect(json).not.toContain(secret);
});

it('rolls back import, publication, user links and audio when the administrator audit insert fails', async () => {
  const { f, api, create, remove } = await fixture(async (mp3) => {
    const preview = recording(mp3, 2000);
    return { preview, sample: preview };
  });
  const id = (await create()).id;
  await f.pool.query(`CREATE FUNCTION fail_official_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action LIKE 'voice.%' THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END$$;
    CREATE TRIGGER fail_official_audit BEFORE INSERT ON mio_admin_audit_logs
      FOR EACH ROW EXECUTE FUNCTION fail_official_audit()`);
  await failure(
    await api('/import', 'POST', {
      items: [{ ...input, upstreamId: 'rollback' }],
      published: true,
    }),
    503,
    'ADMIN_UNAVAILABLE',
  );
  await failure(
    await api('/' + id, 'PATCH', { published: true, name: 'rolled back' }),
    503,
    'ADMIN_UNAVAILABLE',
  );
  await failure(
    await api('/batch', 'POST', { ids: [id], published: true }),
    503,
    'ADMIN_UNAVAILABLE',
  );
  await failure(
    await api('/' + id + '/preview', 'POST', {
      mp3Base64: 'SUQz',
    }),
    503,
    'ADMIN_UNAVAILABLE',
  );
  expect(remove).toHaveBeenCalledTimes(1);
  const saved = (await (await api()).json()) as { items: unknown[] };
  expect(saved.items).toHaveLength(1);
  expect(saved.items[0]).toMatchObject({
    ...input,
    published: false,
    hasPreview: false,
    hasSample: false,
  });
  expect(await f.count('SELECT count(*)::int AS n FROM mio_provider_voices')).toBe(0);
});

it('publishes without a TTS route, admits later routes and keeps publication across deleting and recreating the last model', async () => {
  const f = await providerSqlFixture([firstId]);
  stopFixtureRefreshes(f);
  const voice = await f.adminService.createVoice(f.principal, input);
  await f.adminService.updateVoice(f.principal, voice.id, { published: true });
  const list = async () =>
    (await f.service.voices.list(f.actor.userId, new URLSearchParams('source=system'))).items;
  expect(await list()).toHaveLength(0);
  await f.store.importRoutes([makeAudioRouteFixture(firstId)]);
  const current = await list();
  expect(current).toHaveLength(1);
  const linked = {
    voiceRef: current[0]!.voiceRef,
    modelRefs: [modelReference(f.models[0]!.model_key)],
    generationAvailable: true,
  };
  expect(current[0]).toMatchObject(linked);
  await expect(
    f.adminService.deleteModel(f.principal, { rawModelId: firstId }),
  ).resolves.toMatchObject({ ok: true });
  expect((await f.adminService.readVoiceLibrary()).items[0]).toMatchObject({
    id: voice.id,
    published: true,
  });
  expect((await list()).some((v) => v.generationAvailable)).toBe(false);
  await f.store.importRoutes([makeAudioRouteFixture(firstId)]);
  expect(await list()).toMatchObject([linked]);
  expect((await f.adminService.readVoiceAudit(voice.id)).items.map((e) => e.action)).toEqual([
    'voice.publish',
    'voice.create',
  ]);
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

it('serializes overlapping batches in ID order without locking unrelated voice writes', async () => {
  const f = await providerSqlFixture([firstId]);
  const left = f.peer(),
    right = f.peer();
  stopFixtureRefreshes(f, left, right);
  await f.store.importRoutes([makeAudioRouteFixture(firstId)]);
  const items = ['a', 'b', 'c'].map((upstreamId) => ({ ...input, upstreamId }));
  await f.adminService.importVoices(f.principal, { items });
  const [one, two, other] = (await f.adminService.readVoiceLibrary()).items
    .map((row) => row.id)
    .sort();
  const blocker = await f.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM mio_official_voices WHERE id=$1 FOR UPDATE', [one]);
    const publish = Promise.all([
      left.adminService.publishVoices(f.principal, { ids: [one, two], published: true }),
      right.adminService.publishVoices(f.principal, { ids: [two, one], published: true }),
    ]);
    try {
      await Promise.all([f.waitBlocked(left.name), f.waitBlocked(right.name)]);
      await blocker.query("SET LOCAL lock_timeout = '1s'");
      await blocker.query("UPDATE mio_official_voices SET name='other' WHERE id=$1", [other]);
    } finally {
      await blocker.query('COMMIT');
      expect((await publish).map((r) => r.updated).sort()).toEqual([0, 2]);
    }
  } finally {
    blocker.release(true);
  }
  expect(
    await f.count(
      "SELECT count(*)::int AS n FROM mio_admin_audit_logs WHERE action='voice.publish'",
    ),
  ).toBe(2);
  expect(
    await f.count(
      'SELECT count(*)::int AS n FROM mio_provider_voices WHERE official_voice_id IS NOT NULL',
    ),
  ).toBe(2);
  expect(
    (await f.adminService.readVoiceLibrary()).items.find((row) => row.id === other),
  ).toMatchObject({ name: 'other', published: false });
});

it('serves the current preview to an eligible user session through the public audio route only', async () => {
  const bytes = Buffer.from('ID3official');
  const file = recording(bytes, 2000);
  const nextBytes = Buffer.from('ID3replacement');
  const next = recording(nextBytes, 5000);
  const prepare = vi
    .fn<PreparePreview>()
    .mockResolvedValueOnce({ preview: file, sample: file })
    .mockResolvedValueOnce({ preview: next, sample: next });
  const { f, api, create, readAudio } = await fixture(prepare);
  const voice = await create();
  const id = '/' + voice.id;
  expect((await api(id, 'PATCH', { published: true })).status).toBe(200);
  const page = await f.service.voices.list(f.actor.userId, new URLSearchParams('source=system'));
  expect(page.total).toBe(1);
  const current = page.items[0]!;
  expect(current.modelRefs).toHaveLength(2);
  expect(current.generationAvailable).toBe(true);
  expect(current.previewUrl).toBeUndefined();
  const upload = async (mp3: Buffer) => {
    const response = await api(id + '/preview', 'POST', { mp3Base64: mp3.toString('base64') });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ hasPreview: true, hasSample: true });
  };
  await upload(bytes);
  const handler = createAudioHandler(
    f.service,
    async (headers) =>
      headers.has('cookie') ? { userId: headers.get('cookie')!, sessionId: 'fixture' } : null,
    [origin],
    undefined,
    { readAudio },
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
  expect(readAudio).not.toHaveBeenCalled();
  readAudio
    .mockRejectedValueOnce(new Error('secret: missing object'))
    .mockResolvedValueOnce(bytes.subarray(1))
    .mockResolvedValueOnce(Buffer.alloc(bytes.length))
    .mockResolvedValueOnce(bytes);
  const missing = await failure(
    await get(detail.previewUrl, user),
    503,
    'AUDIO_STORAGE_UNAVAILABLE',
  );
  expect(JSON.stringify(missing)).not.toContain('secret');
  await failure(await get(detail.previewUrl, user), 503, 'AUDIO_INPUT_CHANGED');
  await failure(await get(detail.previewUrl, user), 503, 'AUDIO_INPUT_CHANGED');
  const preview = await get(detail.previewUrl, user);
  expect(preview.status).toBe(200);
  expect(preview.headers.get('content-type')).toBe('audio/mpeg');
  expect(readAudio).toHaveBeenLastCalledWith(
    file.key,
    file.etag,
    file.sizeBytes,
    expect.any(AbortSignal),
  );
  expect(preview.headers.get('cache-control')).toBe('private, no-store');
  expect(Buffer.from(await preview.arrayBuffer())).toEqual(bytes);
  await upload(nextBytes);
  readAudio.mockResolvedValueOnce(nextBytes);
  const updated = await get(detail.previewUrl, user);
  expect(Buffer.from(await updated.arrayBuffer())).toEqual(nextBytes);
  expect(readAudio).toHaveBeenLastCalledWith(
    next.key,
    next.etag,
    next.sizeBytes,
    expect.any(AbortSignal),
  );
  expect((await api(id, 'PATCH', { published: false })).status).toBe(200);
  await failure(await get(detail.previewUrl, user), 404, 'VOICE_NOT_FOUND');
  expect(readAudio).toHaveBeenCalledTimes(5);
  expect((await f.service.voices.list(user, new URLSearchParams())).total).toBe(0);
});
