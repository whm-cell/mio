import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createProviderBridge } from '../../src/custom-providers/bridge/index.ts';
import { createCustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';

const upstream = () => ({
  base_resp: { status_code: 0 },
  system_voice: [{ voice_id: 'shared', voice_name: 'Shared', description: ['English'] }],
  voice_cloning: null,
  voice_generation: [],
});

async function fixture() {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  await pool.query(providerSchemaSQL + customProviderSchemaSQL);
  const config = {
    databaseURL: database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'voice-bridge',
  };
  const store = await createProviderStore(config);
  const custom = await createCustomProviderStore(config);
  const onelink = createProviderService(store, config, async () =>
    Response.json({ data: [{ id: 'legacy-audio' }] }),
  );
  const bridge = createProviderBridge(onelink, store, custom, false, false);
  const reply: { status: number; value: unknown; hold: boolean } = {
    status: 200,
    value: upstream(),
    hold: false,
  };
  const requests: {
    path: string | undefined;
    auth: string | undefined;
    method: string | undefined;
    body: unknown;
  }[] = [];
  const held: (() => void)[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push({
        path: request.url,
        method: request.method,
        auth: request.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString()),
      });
      const { status, value } = reply;
      const send = () =>
        response
          .writeHead(status, { 'content-type': 'application/json' })
          .end(JSON.stringify(value));
      if (reply.hold) held.push(send);
      else send();
    })();
  });
  const address = await listenLoopback(server);
  onTestFinished(async () => {
    await bridge.close();
    await custom.close();
    await pool.end();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await database.close();
  });
  const actor = { userId: randomUUID(), sessionId: 'voices' };
  const policy = async (enabled = true, allowLoopback = true) => {
    const current = await custom.policy();
    await writeCustomProviderPolicy(pool, {
      expectedRevision: current.revision,
      enabled,
      allowLoopback,
      updatedBy: 'fixture',
    });
  };
  await policy();
  const local = await bridge.save(actor, 0, 'legacy-secret');
  await bridge.discover(actor);
  await store.importRoutes(
    (['audio.tts', 'audio.clone', 'audio.voices.list'] as const).map((operation) =>
      makeAudioRouteFixture('legacy-audio', operation),
    ),
  );
  const oneRef = (await bridge.listAudioModels(actor, 'tts'))[0]!.modelRef;
  await pool.query(
    `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq)
    SELECT $1,'system','local-'||i,'Local '||i,'["English"]',1 FROM generate_series(1,3) i`,
    [local.id],
  );
  const card = (name: string, owner = actor.userId) =>
    custom.createProvider(owner, {
      displayName: name,
      baseUrl: `http://127.0.0.1:${address.port}/${name}/v1`,
      authMode: 'bearer',
      defaultProtocol: 'openai-chat',
      apiKey: 'custom-secret-' + name,
    });
  const a = await card('a');
  const b = await card('b');
  const model = async (providerId: string, name: string, isDefault = false) =>
    (
      await custom.createModel(actor.userId, providerId, {
        rawModelId: name,
        usage: 'voice',
        driver: 'minimax-tts',
        operation: 'audio.tts',
        isDefault,
      })
    ).model;
  const a1 = await model(a.id, 'voice-A', true);
  const a2 = await model(a.id, 'voice-A2');
  const b1 = await model(b.id, 'voice-B', true);
  return {
    pool,
    custom,
    bridge,
    actor,
    onelink,
    store,
    oneRef,
    local,
    a,
    b,
    a1,
    a2,
    b1,
    requests,
    held,
    reply,
    policy,
    card,
  };
}

it('projects runnable custom TTS, keeps clone OneLink-only, and resolves the unified active voice default', async () => {
  const f = await fixture();
  const { bridge, actor, custom, a1, b1 } = f;
  const catalog = await bridge.models(actor, 'voice');
  expect(catalog.items.filter((item) => item.providerKind === 'custom')).toHaveLength(3);
  expect(catalog.items.find((item) => item.modelRef === a1.modelRef)?.voice).toMatchObject({
    enabled: true,
    runnable: true,
    generationAvailable: true,
  });
  expect(
    (await bridge.listVoiceModels(actor)).filter((item) => item.modelRef.startsWith('custom:')),
  ).toHaveLength(3);
  expect((await bridge.listAudioModels(actor, 'tts')).map((item) => item.modelRef)).toEqual(
    expect.arrayContaining([f.oneRef, a1.modelRef, b1.modelRef]),
  );
  expect((await bridge.listAudioModels(actor, 'clone')).map((item) => item.modelRef)).toEqual([
    f.oneRef,
  ]);
  const tts = await bridge.ttsModelCatalog(actor);
  expect(tts.defaultModelRef).toBe(b1.modelRef);
  expect(tts.items.find((item) => item.modelRef === f.oneRef)).not.toHaveProperty('providerId');
  for (const model of [a1, f.a2, b1])
    expect(tts.items.find((item) => item.modelRef === model.modelRef)).toMatchObject({
      providerId: model.providerId,
    });
  const saved = await bridge.preference(actor, (await f.onelink.get(actor))!.revision, f.oneRef, {
    usage: 'voice',
    isDefault: true,
  });
  expect((await bridge.ttsModelCatalog(actor)).defaultModelRef).toBe(f.oneRef);
  await custom.patchModel(actor.userId, f.a.id, a1.modelKey, { isDefault: true });
  expect((await bridge.ttsModelCatalog(actor)).defaultModelRef).toBe(a1.modelRef);
  const snapshot = await bridge.snapshotAudio(actor, a1.modelRef, 'tts');
  expect(snapshot).toMatchObject({
    providerKind: 'custom',
    providerConfigId: f.a.id,
    catalogVersion: null,
    profile: 'minimax-tts',
    submitPath: '/t2a_v2',
    endpoint: { baseUrl: f.a.baseUrl },
  });
  expect(bridge.openAudioSnapshot(actor.userId, snapshot)).toBe('custom-secret-a');
  const verification = vi.spyOn(f.onelink, 'recordAudioVerification');
  await bridge.recordAudioVerification(actor.userId, snapshot, 'custom result');
  expect(verification).not.toHaveBeenCalled();
  await expect(bridge.snapshotAudio(actor, a1.modelRef, 'clone')).rejects.toMatchObject({
    status: 409,
    code: 'MODEL_USAGE_UNSUPPORTED',
  });
  await custom.patchProvider(actor.userId, f.a.id, f.a.revision, { enabled: false });
  expect((await bridge.ttsModelCatalog(actor)).defaultModelRef).toBe(f.oneRef);
  await f.policy(false);
  expect((await bridge.ttsModelCatalog(actor)).items.map((item) => item.modelRef)).toEqual([
    f.oneRef,
  ]);
  await expect(bridge.snapshotAudio(actor, b1.modelRef, 'tts')).rejects.toMatchObject({
    status: 403,
    code: 'CUSTOM_PROVIDER_DISABLED',
  });
  await expect(bridge.snapshotAudio(actor, b1.modelRef, 'clone')).rejects.toMatchObject({
    status: 403,
    code: 'CUSTOM_PROVIDER_DISABLED',
  });
  expect(saved.id).toBe(f.local.id);
  expect(f.requests).toEqual([]);
});

it('uses the global microsecond cursor across both tables and filters explicit cards without losing rows', async () => {
  const f = await fixture();
  for (const card of [f.a, f.b])
    await f.custom.voices.sync(
      f.actor.userId,
      card,
      [0, 1, 2].map((i) => ({
        upstreamId: 'voice-' + i,
        name: 'Voice ' + i,
        source: 'system',
        descriptions: ['English'],
      })),
    );
  await f.pool.query("UPDATE mio_provider_voices SET created_at='2026-12-12T01:02:03.123456Z'");
  await f.pool.query(
    "UPDATE mio_custom_provider_voices SET created_at='2026-12-12T01:02:03.123456Z'",
  );
  const expected = (
    await f.pool.query<{ id: string }>(`SELECT id FROM (
    SELECT id,created_at FROM mio_provider_voices UNION ALL SELECT id,created_at FROM mio_custom_provider_voices
  ) all_voices ORDER BY created_at DESC,id DESC`)
  ).rows.map((row) => row.id);
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const query = new URLSearchParams({ limit: '2', ...(cursor ? { cursor } : {}) });
    const page = await f.bridge.voices.list(f.actor.userId, query);
    expect(page.total).toBe(9);
    seen.push(...page.items.map((item) => item.voiceRef));
    cursor = page.nextCursor;
  } while (cursor);
  expect(seen).toEqual(expected);
  const localId = (await f.pool.query<{ id: string }>('SELECT id FROM mio_provider_voices LIMIT 1'))
    .rows[0]!.id;
  const customId = (
    await f.pool.query<{ id: string }>('SELECT id FROM mio_custom_provider_voices LIMIT 1')
  ).rows[0]!.id;
  expect(await f.bridge.voices.favorite(f.actor.userId, localId, true)).not.toHaveProperty(
    'providerId',
  );
  await f.bridge.voices.favorite(f.actor.userId, customId, true);
  const favorites = await f.bridge.voices.list(
    f.actor.userId,
    new URLSearchParams({ favorite: 'true', limit: '1' }),
  );
  expect(favorites.total).toBe(2);
  expect(favorites.items).toHaveLength(1);
  expect(favorites.nextCursor).not.toBeNull();
  const favoriteTail = await f.bridge.voices.list(
    f.actor.userId,
    new URLSearchParams({ favorite: 'true', limit: '1', cursor: favorites.nextCursor! }),
  );
  expect(favoriteTail.items).toHaveLength(1);
  expect(favoriteTail.items[0]!.voiceRef).not.toBe(favorites.items[0]!.voiceRef);
  expect(favoriteTail.nextCursor).toBeNull();
  expect(
    await f.bridge.voices.list(f.actor.userId, new URLSearchParams({ search: 'unmatched' })),
  ).toMatchObject({ total: 0, items: [], catalog: { status: 'connected', current: true } });
  expect(
    await f.bridge.voices.list(
      f.actor.userId,
      new URLSearchParams({ modelRef: f.a1.modelRef, source: 'voice_cloning' }),
    ),
  ).toMatchObject({ total: 0, items: [], catalog: { status: 'connected', current: true } });
  expect(
    (await f.bridge.voices.list(f.actor.userId, new URLSearchParams({ modelRef: f.a1.modelRef })))
      .total,
  ).toBe(3);
  expect(
    (await f.bridge.voices.list(f.actor.userId, new URLSearchParams({ modelRef: f.oneRef }))).total,
  ).toBe(3);
  await f.policy(true, false);
  expect((await f.bridge.voices.list(f.actor.userId, new URLSearchParams())).total).toBe(3);
  await expect(
    f.bridge.voices.list(f.actor.userId, new URLSearchParams({ modelRef: f.a1.modelRef })),
  ).rejects.toMatchObject({ code: 'CUSTOM_PROVIDER_LOOPBACK_DISABLED' });
  expect(f.requests).toEqual([]);
});

it('isolates voice resolution, favorite and manual deletion across owner/card identities', async () => {
  const f = await fixture();
  await f.custom.voices.sync(f.actor.userId, f.a, [
    { upstreamId: 'shared', name: 'Shared', source: 'system', descriptions: [] },
  ]);
  const synced = (
    await f.custom.voices.list(
      f.actor.userId,
      { search: '', source: null, favorite: null, before: null, limit: 10 },
      [f.a.id],
    )
  ).items[0]!;
  const manual = await f.custom.voices.upsertManual(f.actor.userId, f.a.id, {
    upstreamId: 'manual',
    name: 'Manual',
  });
  const admission = await f.bridge.snapshotAudio(f.actor, f.a1.modelRef, 'tts');
  expect(await f.bridge.resolveAudioVoice(f.actor.userId, synced.id, admission)).toMatchObject({
    upstream_id: 'shared',
    available: true,
  });
  await expect(
    f.bridge.resolveAudioVoice(
      f.actor.userId,
      synced.id,
      await f.bridge.snapshotAudio(f.actor, f.b1.modelRef, 'tts'),
    ),
  ).rejects.toMatchObject({ code: 'VOICE_NOT_FOUND' });
  await expect(f.bridge.voices.get('foreign', manual)).rejects.toMatchObject({
    code: 'VOICE_NOT_FOUND',
  });
  const before = await f.bridge.voices.get(f.actor.userId, manual);
  expect(await f.bridge.voices.favorite(f.actor.userId, manual, true)).toMatchObject({
    manual: true,
    favorite: true,
    createdAt: before.createdAt,
    available: true,
  });
  await expect(f.bridge.voices.delete(f.actor.userId, synced.id)).rejects.toMatchObject({
    code: 'VOICE_NOT_FOUND',
  });
  await expect(f.bridge.voices.delete('foreign', manual)).rejects.toMatchObject({
    code: 'VOICE_NOT_FOUND',
  });
  await f.bridge.voices.delete(f.actor.userId, manual);
  await expect(f.bridge.voices.get(f.actor.userId, manual)).rejects.toMatchObject({
    code: 'VOICE_NOT_FOUND',
  });
  await f.custom.patchProvider(f.actor.userId, f.a.id, f.a.revision, { enabled: false });
  expect(await f.bridge.voices.get(f.actor.userId, synced.id)).toMatchObject({
    available: false,
    generationAvailable: false,
  });
  await expect(
    f.bridge.resolveAudioVoice(f.actor.userId, synced.id, admission),
  ).rejects.toMatchObject({ code: 'PROVIDER_DISABLED' });
});

it('refreshes each card once, preserves UUID/favorite/manual, and leaves exact stored rows intact on upstream failures', async () => {
  const f = await fixture();
  const owner = f.actor.userId;
  await f.custom.voices.sync(
    owner,
    f.a,
    ['shared', 'gone'].map((upstreamId) => ({
      upstreamId,
      source: 'system',
      name: upstreamId,
      descriptions: [],
    })),
  );
  const first = (
    await f.custom.voices.list(
      owner,
      { search: '', source: null, favorite: null, before: null, limit: 10 },
      [f.a.id],
    )
  ).items.find((item) => item.upstream_id === 'shared')!;
  await f.custom.voices.favorite(owner, first.id, true);
  const manual = await f.custom.voices.upsertManual(owner, f.a.id, {
    upstreamId: 'manual',
    name: 'Manual',
  });
  expect(await f.bridge.voices.refresh(owner, f.a1.modelRef)).toEqual({
    status: 'connected',
    source: 'upstream',
    count: 2,
  });
  expect(await f.custom.voices.owned(owner, first.id)).toMatchObject({
    favorite: true,
    present: true,
  });
  expect(await f.custom.voices.owned(owner, manual)).toMatchObject({ manual: true, present: true });
  expect(f.requests[0]).toMatchObject({
    path: '/a/v1/get_voice',
    method: 'POST',
    auth: 'Bearer custom-secret-a',
    body: { voice_type: 'all' },
  });
  const checkpoint = f.requests.length;
  expect(await f.bridge.voices.refresh(owner, f.oneRef)).toEqual({
    status: 'connected',
    source: 'local',
    count: 3,
  });
  expect(f.requests).toHaveLength(checkpoint);
  await f.bridge.voices.refresh(owner);
  expect(
    f.requests
      .slice(checkpoint)
      .map((item) => item.path)
      .sort(),
  ).toEqual(['/a/v1/get_voice', '/b/v1/get_voice']);
  const old = (await f.pool.query('SELECT * FROM mio_custom_provider_voices ORDER BY id')).rows;
  for (const [status, value, code] of [
    [200, { base_resp: { status_code: 0 }, system_voice: null }, 'VOICE_UPSTREAM_UNAVAILABLE'],
    [401, {}, 'VOICE_UPSTREAM_REJECTED'],
    [200, { base_resp: { status_code: 19 } }, 'VOICE_UPSTREAM_REJECTED'],
  ] as const) {
    f.reply.status = status;
    f.reply.value = value;
    const calls = f.requests.length;
    await expect(f.bridge.voices.refresh(owner, f.a2.modelRef)).rejects.toMatchObject({ code });
    expect(f.requests).toHaveLength(calls + 1);
    expect(
      (await f.pool.query('SELECT * FROM mio_custom_provider_voices ORDER BY id')).rows,
    ).toEqual(old);
  }
  await f.policy(false);
  const calls = f.requests.length;
  expect(await f.bridge.voices.refresh(owner)).toEqual({
    status: 'connected',
    source: 'local',
    count: 3,
  });
  await expect(f.bridge.voices.refresh(owner, f.a1.modelRef)).rejects.toMatchObject({
    code: 'CUSTOM_PROVIDER_DISABLED',
  });
  await f.policy(true, false);
  await f.bridge.voices.refresh(owner);
  await expect(f.bridge.voices.refresh(owner, f.a1.modelRef)).rejects.toMatchObject({
    code: 'CUSTOM_PROVIDER_LOOPBACK_DISABLED',
  });
  expect(f.requests).toHaveLength(calls);
});

async function holdRefresh(empty = false) {
  const f = await fixture();
  const owner = f.actor.userId;
  const refresh = () => f.bridge.voices.refresh(owner, f.a1.modelRef);
  await f.custom.voices.sync(owner, f.a, [
    { upstreamId: 'shared', name: 'Before', source: 'system', descriptions: [] },
  ]);
  const query = new URLSearchParams({ modelRef: f.a1.modelRef });
  const { voiceRef } = (await f.bridge.voices.list(owner, query)).items[0]!;
  f.reply.hold = true;
  if (empty) f.reply.value = { ...upstream(), system_voice: [] };
  const pending = refresh().catch((error: unknown) => error);
  await vi.waitFor(() => expect(f.held).toHaveLength(1));
  f.reply.hold = false;
  expect(f.requests[0]).toMatchObject({ path: '/a/v1/get_voice', auth: 'Bearer custom-secret-a' });
  await f.custom.voices.favorite(owner, voiceRef, true);
  const manual = await f.custom.voices.upsertManual(owner, f.a.id, {
    upstreamId: 'manual',
    name: 'Manual',
  });
  return {
    ...f,
    owner,
    refresh,
    voiceRef,
    manual,
    rows: async () =>
      (await f.pool.query('SELECT * FROM mio_custom_provider_voices ORDER BY id')).rows,
    release() {
      f.held[0]!();
      return pending;
    },
  };
}

it.each([
  ['baseUrl', '/a/v1/next/get_voice', 'Bearer custom-secret-a'],
  ['authMode', '/a/v1/get_voice', 'Token custom-secret-a'],
  ['credential', '/a/v1/get_voice', 'Bearer replacement-key'],
] as const)('keeps the newer refresh after %s changes', async (change, path, auth) => {
  const f = await holdRefresh(change === 'credential');
  const { owner, custom, a } = f;
  if (change === 'credential')
    await custom.putCredential(owner, a.id, a.revision, 'replacement-key');
  else
    await custom.patchProvider(
      owner,
      a.id,
      a.revision,
      change === 'baseUrl' ? { baseUrl: a.baseUrl + '/next' } : { authMode: 'token' },
    );
  f.reply.value = {
    ...upstream(),
    system_voice: [
      { voice_id: 'shared', voice_name: 'Fresh' },
      { voice_id: 'new', voice_name: 'New' },
    ],
  };
  expect(await f.refresh()).toMatchObject({ count: 3 });
  expect(f.requests[1]).toMatchObject({ path, auth });
  const before = await f.rows();
  expect(await f.release()).toMatchObject({ status: 409, code: 'PROVIDER_REVISION_CONFLICT' });
  expect(await f.rows()).toEqual(before);
  expect(f.requests).toHaveLength(2);
});

it.each([
  ['card', 409, 'PROVIDER_DISABLED'],
  ['policy', 403, 'CUSTOM_PROVIDER_DISABLED'],
  ['loopback', 403, 'CUSTOM_PROVIDER_LOOPBACK_DISABLED'],
] as const)('rejects a late /get_voice after disabling %s', async (change, status, code) => {
  const f = await holdRefresh();
  if (change === 'card')
    await f.custom.patchProvider(f.owner, f.a.id, f.a.revision, { enabled: false });
  else await f.policy(change !== 'policy', false);
  const before = await f.rows();
  expect(await f.release()).toMatchObject({ status, code });
  expect(await f.rows()).toEqual(before);
  expect(f.requests).toHaveLength(1);
});

it('accepts an in-flight refresh across a rename and keeps concurrent favorites and manual voices', async () => {
  const f = await holdRefresh();
  await f.custom.patchProvider(f.owner, f.a.id, f.a.revision, { displayName: 'Renamed' });
  expect(await f.release()).toEqual({ status: 'connected', source: 'upstream', count: 2 });
  expect(await f.custom.voices.owned(f.owner, f.voiceRef)).toMatchObject({
    name: 'Shared',
    favorite: true,
    present: true,
  });
  expect(await f.custom.voices.owned(f.owner, f.manual)).toMatchObject({
    manual: true,
    present: true,
  });
  expect(f.requests).toHaveLength(1);
});

it('aborts and drains every in-flight card refresh before closing, without changing the stored catalog', async () => {
  const f = await fixture();
  f.reply.hold = true;
  const pending = f.bridge.voices.refresh(f.actor.userId).then(
    () => null,
    (error: unknown) => error,
  );
  await vi.waitFor(() => expect(f.requests).toHaveLength(2));
  await f.bridge.voices.close();
  expect(await pending).toMatchObject({ code: 'VOICE_UPSTREAM_UNAVAILABLE' });
  expect(
    (await f.pool.query('SELECT count(*)::integer AS count FROM mio_custom_provider_voices'))
      .rows[0].count,
  ).toBe(0);
  expect(() => f.bridge.voices.refresh(f.actor.userId)).toThrow('VOICE_UNAVAILABLE');
});

it('keeps all historical pending voice operations manageable but never runnable or selectable as default', async () => {
  const f = await fixture();
  const rows = (
    await f.pool.query<{ model_key: string; operation: string }>(
      `INSERT INTO mio_custom_provider_models
    (model_key,provider_id,owner_id,raw_model_id,display_name,usage,operation,driver)
    SELECT gen_random_uuid(),$1,$2,'legacy-'||operation,'Pending','voice',operation,'adapter-pending'
    FROM unnest(ARRAY['audio.tts','audio.clone','audio.voices.list']) operation RETURNING model_key,operation`,
      [f.a.id, f.actor.userId],
    )
  ).rows;
  const refs = rows.map((row) => 'custom:model:' + row.model_key);
  expect(
    (await f.bridge.models(f.actor, 'voice')).items.filter((item) => refs.includes(item.modelRef)),
  ).toEqual([]);
  expect(
    (await f.bridge.ttsModelCatalog(f.actor)).items.filter((item) => refs.includes(item.modelRef)),
  ).toEqual([]);
  for (const row of rows) {
    await expect(
      f.bridge.snapshotAudio(f.actor, 'custom:model:' + row.model_key, 'tts'),
    ).rejects.toMatchObject({ code: 'MODEL_USAGE_UNSUPPORTED' });
    const renamed = await f.custom.patchModel(f.actor.userId, f.a.id, row.model_key, {
      displayName: 'Historical ' + row.operation,
      enabled: false,
    });
    expect(renamed.model).toMatchObject({
      displayName: 'Historical ' + row.operation,
      enabled: false,
      isDefault: false,
      operation: row.operation,
      driver: 'adapter-pending',
      submitPath: null,
      paramSpec: {},
    });
    await expect(
      f.custom.patchModel(f.actor.userId, f.a.id, row.model_key, { isDefault: true }),
    ).rejects.toMatchObject({ code: 'MODEL_USAGE_UNSUPPORTED' });
  }
});
