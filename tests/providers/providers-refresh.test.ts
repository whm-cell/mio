import { randomBytes, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import { legacyReference } from '../../src/providers/catalog.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { createProviderService } from '../../src/providers/service.ts';
import type { ModelTransport } from '../../src/integrations/onelink/models.ts';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { findFixtureRoute, makeChatRouteFixture } from './fixtures/onelink-routes-fixture.ts';

let database: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
const services: ReturnType<typeof createProviderService>[] = [];
const masterKey = randomBytes(32);
const metadata = (ids: string[]) =>
  Response.json({ data: ids.map((id) => ({ id, object: 'model', owned_by: 'fixture' })) });

beforeAll(async () => {
  database = await authDatabase();
  pool = new Pool({ connectionString: database.url });
  await pool.query(providerSchemaSQL);
}, 30000);

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  await pool.query(
    'TRUNCATE mio_provider_model_route_revisions, mio_provider_model_routes, mio_provider_scene_binding_models, mio_provider_scene_bindings, mio_provider_catalog_models, mio_provider_platform_defaults',
  );
});

afterAll(async () => {
  await pool?.end();
  await database?.close();
});

async function resolveRawIdFromRef(ref: string): Promise<string> {
  const legacy = legacyReference(ref);
  if (legacy) return legacy.id;
  if (ref.startsWith('onelink:model:')) {
    const key = ref.slice('onelink:model:'.length);
    const { rows } = await pool.query<{ raw_model_id: string }>(
      `SELECT raw_model_id FROM mio_provider_catalog_models WHERE model_key=$1
       UNION ALL SELECT raw_model_id FROM mio_provider_models WHERE model_key=$1`,
      [key],
    );
    if (rows[0]?.raw_model_id) return rows[0].raw_model_id;
  }
  return ref;
}

async function fixture(transport: ModelTransport, videoRuntime = false) {
  const config = { databaseURL: database.url, masterKey, masterKeyId: 'refresh-fixture' };
  const store = await createProviderStore(config);
  const service = createProviderService(store, config, transport, videoRuntime);
  services.push(service);
  const actor = { userId: randomUUID(), sessionId: 'fixture' };
  await service.save(actor, 0, 'synthetic-refresh-private-key');
  const declare = async (
    ref: string,
    profile: 'openai-chat' | 'anthropic-messages' = 'openai-chat',
  ) => {
    const rawModelId = await resolveRawIdFromRef(ref);
    await store.importRoutes([
      makeChatRouteFixture(rawModelId, profile === 'anthropic-messages' ? 'anthropic' : 'openai', {
        driver: profile,
        source: 'deterministic protocol fixture',
        sourceVersion: 'v1',
      }),
    ]);
  };
  const choose = async (ref: string) =>
    service.preference(actor, (await service.get(actor))!.revision, ref, {
      usage: 'chat',
      isDefault: true,
    });
  return { config, store, service, actor, declare, choose };
}

it('omits verification aggregation only for fresh runtime snapshots and retains catalog observations', async () => {
  const f = await fixture(async () => metadata(['runtime-chat', 'image-vidu-q2']));
  await f.service.discover(f.actor);
  await f.declare('runtime-chat');
  await f.store.importRoutes([findFixtureRoute('image-vidu-q2', 'image.generate')]);
  const catalog = (await f.service.catalog(f.actor)).items;
  const chatRef = catalog.find((item) => item.modelId === 'runtime-chat')!.modelRef;
  const imageRef = catalog.find((item) => item.modelId === 'image-vidu-q2')!.modelRef;
  const states = vi.spyOn(f.store, 'catalogState');
  const points = vi.spyOn(f.store, 'modelState');
  const queries = vi.spyOn(Pool.prototype, 'query');
  try {
    const selected = await f.service.selectChat(f.actor, chatRef);
    const chat = await f.service.resolveChat(f.actor, selected);
    expect((await f.service.snapshotImage(f.actor, imageRef)).modelId).toBe('image-vidu-q2');
    expect(states).not.toHaveBeenCalled();
    expect(points.mock.calls).toEqual([
      [f.actor.userId, chatRef],
      [f.actor.userId, chatRef],
      [f.actor.userId, imageRef],
    ]);
    for (const result of points.mock.results)
      expect(await result.value).not.toHaveProperty('verifications');
    expect(queries).toHaveBeenCalledTimes(3);
    for (const [sql, args] of queries.mock.calls) {
      expect(sql).toContain('FROM mio_provider_configs WHERE owner_id=$1');
      expect(sql).toContain('NULL::jsonb AS discovery');
      expect(sql).not.toContain('mio_provider_model_verifications');
      expect(args).toEqual([f.actor.userId, expect.any(String), null, expect.any(String)]);
    }
    await f.store.recordVerification(f.actor.userId, chat, 'fixture:runtime-projection');
    expect(
      (await f.service.catalog(f.actor)).items.find((item) => item.modelRef === chatRef)!
        .adaptation!.verification.status,
    ).toBe('verified');
    expect(await states.mock.results.at(-1)!.value).toHaveProperty(
      'verifications',
      expect.any(Array),
    );
    await f.service.save(f.actor, (await f.service.get(f.actor))!.revision, 'rotated-runtime-key');
    expect(await f.service.resolveChat(f.actor, selected)).toMatchObject({
      credentialVersion: 2,
      apiKey: 'rotated-runtime-key',
    });
  } finally {
    queries.mockRestore();
    states.mockRestore();
    points.mockRestore();
  }
});

it.each(['empty', 'current', 'stale'] as const)(
  'omits unconsumed verification reads for model listing, preferences and recording with %s observations',
  async (observations) => {
    const f = await fixture(async () => metadata(['projection-chat', 'image-vidu-q2']));
    await f.service.discover(f.actor);
    await f.declare('projection-chat');
    await f.store.importRoutes([findFixtureRoute('image-vidu-q2', 'image.generate')]);
    const catalog = await f.service.catalog(f.actor);
    const ref = catalog.items.find((item) => item.modelId === 'projection-chat')!.modelRef;
    const snapshot = await f.service.resolveChat(f.actor, await f.service.selectChat(f.actor, ref));
    if (observations !== 'empty') {
      await f.store.recordVerification(f.actor.userId, snapshot, 'fixture:existing-observation');
      if (observations === 'stale')
        await pool.query(
          "UPDATE mio_provider_model_verifications SET tested_tuple=jsonb_set(tested_tuple,'{credentialVersion}','0') WHERE provider_id=$1",
          [snapshot.providerConfigId],
        );
    }
    const before = await f.service.listImageModels(f.actor);
    expect(before.map((item) => item.modelId)).toEqual(['image-vidu-q2']);
    const queries = vi.spyOn(Client.prototype, 'query');
    try {
      expect(await f.service.listImageModels(f.actor)).toEqual(before);
      const changed = await f.service.preference(
        f.actor,
        (await f.service.get(f.actor))!.revision,
        ref,
        { name: 'preferred chat', usage: 'chat', isDefault: true },
      );
      expect(changed.id).toBe(snapshot.providerConfigId);
      await f.store.recordVerification(f.actor.userId, snapshot, 'fixture:latest-observation');
      const stateReads = queries.mock.calls
        .map(([sql]) => sql)
        .filter(
          (sql): sql is string =>
            typeof sql === 'string' &&
            (sql.startsWith('SELECT c.*,') || sql.startsWith('WITH config AS MATERIALIZED')),
        );
      expect(stateReads).toHaveLength(3);
      for (const sql of stateReads) {
        expect(sql).not.toContain('mio_provider_model_verifications');
        expect(sql).not.toContain('mio_provider_scene_binding_models');
      }
      const visible = await f.service.catalog(f.actor);
      expect(visible.items.find((item) => item.modelRef === ref)).toMatchObject({
        name: 'preferred chat',
        adaptation: {
          verification: { status: 'verified', evidence: 'fixture:latest-observation' },
        },
      });
      expect(visible.defaults).toContainEqual(
        expect.objectContaining({
          modelRef: ref,
          effective: true,
        }),
      );
      expect(
        queries.mock.calls.some(
          ([sql]) =>
            typeof sql === 'string' &&
            sql.startsWith('SELECT c.*,') &&
            sql.includes('mio_provider_model_verifications') &&
            sql.includes('mio_provider_scene_binding_models'),
        ),
      ).toBe(true);
    } finally {
      queries.mockRestore();
    }
  },
);

it('preserves precise discovery while projecting only platform models and freezing the selected route', async () => {
  let ids = ['Future-Q', 'future-Q', 'claude-does-not-prove-protocol', 'vendor:route-K'];
  const f = await fixture(async () => metadata(ids));
  await expect(f.service.selectChat(f.actor, 'onelink:chat:Future-Q')).rejects.toThrow(
    'MODEL_HIDDEN',
  );
  await f.service.discover(f.actor);
  const first = await f.service.catalog(f.actor);
  expect(first.items).toEqual([]);
  expect(first.provider!.discovery!.ids).toEqual(ids);
  await f.declare('Future-Q');
  const selected = (await f.service.catalog(f.actor)).items[0]!;
  expect(selected).toMatchObject({
    modelId: 'Future-Q',
    discovered: true,
    supplierMetadataSource: 'onelink-v1-models',
  });
  await f.choose(selected.modelRef);
  const binding = await f.service.selectChat(f.actor);
  const snapshot = await f.service.resolveChat(f.actor, binding);
  expect(snapshot).toMatchObject({
    modelId: 'Future-Q',
    modelKey: selected.modelKey,
    credentialVersion: 1,
    catalogVersion: 1,
    adaptationVersion: 1,
    operation: 'chat',
    profile: 'openai-chat',
  });
  expect(snapshot.contextWindow).toBeUndefined();
  expect((await f.service.catalog(f.actor)).defaults[0]).toMatchObject({ effective: true });
  ids = ['future-Q'];
  await f.service.discover(f.actor);
  expect(await f.service.resolveChat(f.actor, binding)).toMatchObject({
    modelKey: selected.modelKey,
    catalogVersion: 2,
  });
  expect((await f.service.catalog(f.actor)).items[0]!.discovered).toBe(false);
  expect(snapshot.catalogVersion).toBe(1);
  ids = ['Future-Q', 'future-Q'];
  await f.service.discover(f.actor);
  expect((await f.service.selectChat(f.actor)).modelKey).toBe(selected.modelKey);
  await f.declare(selected.modelRef, 'anthropic-messages');
  expect(await f.service.resolveChat(f.actor, binding)).toMatchObject({
    modelKey: selected.modelKey,
    catalogVersion: 3,
    adaptationVersion: 2,
    profile: 'anthropic-messages',
  });
  expect(snapshot.profile).toBe('openai-chat');
});

it('updates retained members once per refresh and removes only missing members without touching other owners', async () => {
  const originalIds = Array.from({ length: 100 }, (_, index) => `refresh-write-${index}`);
  let ids = originalIds;
  const f = await fixture(async () => metadata(ids));
  const other = await fixture(async () => metadata(originalIds));
  await f.service.discover(f.actor);
  await other.service.discover(other.actor);
  await f.store.importRoutes(originalIds.map((id) => makeChatRouteFixture(id, 'openai')));
  const original = await f.service.catalog(f.actor);
  const otherOriginal = await other.service.catalog(other.actor);
  const providerId = original.provider!.id;
  await pool.query(`
    CREATE TABLE mio_provider_refresh_writes (
      provider_id uuid NOT NULL, raw_model_id text NOT NULL,
      old_state text NOT NULL, new_state text NOT NULL
    );
    CREATE FUNCTION record_provider_refresh_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO mio_provider_refresh_writes VALUES
        (NEW.provider_id, NEW.raw_model_id, OLD.membership_state, NEW.membership_state);
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER provider_refresh_write AFTER UPDATE ON mio_provider_models
      FOR EACH ROW EXECUTE FUNCTION record_provider_refresh_write();
  `);
  try {
    await f.service.discover(f.actor);
    expect(
      (
        await pool.query(`SELECT provider_id, old_state, new_state, count(*)::int AS writes
        FROM mio_provider_refresh_writes GROUP BY provider_id, old_state, new_state`)
      ).rows,
    ).toEqual([
      { provider_id: providerId, old_state: 'current', new_state: 'current', writes: 100 },
    ]);
    const refreshed = await f.service.catalog(f.actor);
    expect(refreshed.provider!.catalog.version).toBe(2);
    expect(refreshed.provider!.discovery!.ids).toEqual(originalIds);
    expect(refreshed.items).toHaveLength(100);
    for (const model of refreshed.items) {
      const previous = original.items.find((item) => item.modelId === model.modelId)!;
      expect(model).toMatchObject({
        modelKey: previous.modelKey,
        modelRef: previous.modelRef,
        firstSeenAt: previous.firstSeenAt,
        membership: 'current',
        credentialVersion: 1,
        catalogVersion: 2,
        discovered: true,
      });
      expect(Date.parse(model.lastSeenAt!)).toBeGreaterThanOrEqual(
        Date.parse(previous.lastSeenAt!),
      );
    }

    await pool.query('TRUNCATE mio_provider_refresh_writes');
    ids = originalIds.slice(1);
    await f.service.discover(f.actor);
    expect(
      (
        await pool.query(`SELECT old_state, new_state, count(*)::int AS writes
        FROM mio_provider_refresh_writes GROUP BY old_state, new_state ORDER BY new_state`)
      ).rows,
    ).toEqual([
      { old_state: 'current', new_state: 'current', writes: 99 },
      { old_state: 'current', new_state: 'removed', writes: 1 },
    ]);
    const removed = (await f.service.catalog(f.actor)).items.find(
      (item) => item.modelId === originalIds[0],
    )!;
    expect(removed).toMatchObject({ membership: 'removed', discovered: false, catalogVersion: 2 });

    await pool.query('TRUNCATE mio_provider_refresh_writes');
    ids = originalIds;
    await f.service.discover(f.actor);
    expect(
      (
        await pool.query(`SELECT old_state, new_state, count(*)::int AS writes
        FROM mio_provider_refresh_writes GROUP BY old_state, new_state ORDER BY old_state`)
      ).rows,
    ).toEqual([
      { old_state: 'current', new_state: 'current', writes: 99 },
      { old_state: 'removed', new_state: 'current', writes: 1 },
    ]);
    const restored = (await f.service.catalog(f.actor)).items.find(
      (item) => item.modelId === originalIds[0],
    )!;
    expect(restored).toMatchObject({
      modelKey: removed.modelKey,
      modelRef: removed.modelRef,
      firstSeenAt: removed.firstSeenAt,
      membership: 'current',
      catalogVersion: 4,
      discovered: true,
    });
    expect(await f.service.catalog(other.actor)).toEqual(otherOriginal);
    expect(
      (await pool.query('SELECT DISTINCT provider_id FROM mio_provider_refresh_writes')).rows,
    ).toEqual([{ provider_id: providerId }]);
  } finally {
    await pool.query(`
      DROP TRIGGER IF EXISTS provider_refresh_write ON mio_provider_models;
      DROP FUNCTION IF EXISTS record_provider_refresh_write();
      DROP TABLE IF EXISTS mio_provider_refresh_writes;
    `);
  }
});

it("resolves an existing task owner's current key independently of admission and discovery", async () => {
  const transport = vi.fn(async () => metadata(['model']));
  const f = await fixture(transport);
  expect(await f.service.resolveImageTaskCredential(f.actor.userId)).toBe(
    'synthetic-refresh-private-key',
  );
  await f.service.settings(f.actor, (await f.service.get(f.actor))!.revision, { enabled: false });
  await f.service.save(f.actor, (await f.service.get(f.actor))!.revision, 'rotated-task-key');
  expect(await f.service.get(f.actor)).toMatchObject({
    enabled: false,
    credentialAuthState: 'unchecked',
  });
  expect(await f.service.resolveImageTaskCredential(f.actor.userId)).toBe('rotated-task-key');
  await expect(f.service.resolveImageTaskCredential(randomUUID())).rejects.toThrow(
    'PROVIDER_NOT_CONFIGURED',
  );
  await pool.query('UPDATE mio_provider_configs SET auth_tag=$2 WHERE owner_id=$1', [
    f.actor.userId,
    Buffer.alloc(16),
  ]);
  await expect(f.service.resolveImageTaskCredential(f.actor.userId)).rejects.toThrow(
    'PROVIDER_CREDENTIAL_UNAVAILABLE',
  );
  await f.service.save(f.actor, (await f.service.get(f.actor))!.revision, 'restored-task-key');
  expect(await f.service.resolveImageTaskCredential(f.actor.userId)).toBe('restored-task-key');
  expect(transport).not.toHaveBeenCalled();
});

it('shows image route and eligibility separately while preserving the chat view', async () => {
  let ids = ['gpt-image-2-elig'];
  const f = await fixture(async () => metadata(ids));
  await f.service.discover(f.actor);
  const baseFixture = findFixtureRoute('gpt-image-2', 'image.generate');
  await f.store.importRoutes([
    {
      ...baseFixture,
      rawModelId: 'gpt-image-2-elig',
    },
  ]);
  const item = (await f.service.catalog(f.actor)).items[0]!;
  expect(item).toMatchObject({
    adaptation: null,
    runnable: false,
    unavailableReason: 'ADAPTER_PENDING',
    image: {
      adaptation: {
        vendor: 'openai',
        operation: 'image.generate',
        profile: 'openai-images',
        sourceKind: 'protocol-reference',
        metadata: {
          image: {
            modes: ['generate', 'edit'],
            references: { maxImages: 16 },
            mask: { format: 'png' },
          },
        },
        verification: { status: 'unverified' },
      },
      enabled: true,
      runnable: true,
      unavailableReason: null,
    },
  });
  expect(await f.service.snapshotImage(f.actor, item.modelRef)).toMatchObject({
    modelId: 'gpt-image-2-elig',
    vendor: 'openai',
    profile: 'openai-images',
    capabilityMetadata: {
      image: {
        modes: ['generate', 'edit'],
        references: { maxImages: 16 },
        mask: { format: 'png' },
      },
    },
  });
  ids = [];
  await f.service.discover(f.actor);
  expect((await f.service.catalog(f.actor)).items[0]!.image).toMatchObject({
    runnable: true,
    unavailableReason: null,
  });
});

it('requires an enabled async route for Vidu without inferring it from a discovered model id', async () => {
  const f = await fixture(async () => metadata(['fixture-vidu-alt', 'fixture-vidu-unrouted']));
  await f.service.discover(f.actor);
  const viduFixture = findFixtureRoute('image-vidu-q2', 'image.generate');
  await f.store.importRoutes([
    {
      ...viduFixture,
      rawModelId: 'fixture-vidu-unrouted',
      enabled: false,
    },
    {
      ...viduFixture,
      rawModelId: 'fixture-vidu-alt',
    },
  ]);
  const items = (await f.service.catalog(f.actor)).items;
  expect(items.find((item) => item.modelId === 'fixture-vidu-unrouted')).toBeUndefined();
  const supported = items.find((item) => item.modelId === 'fixture-vidu-alt')!;
  expect(supported.image.runnable).toBe(true);
  expect(await f.service.snapshotImage(f.actor, supported.modelRef)).toMatchObject({
    modelId: 'fixture-vidu-alt',
    vendor: 'vidu',
    profile: 'vidu-images',
  });
});

it('projects declared video modes as unavailable until a runtime driver is implemented', async () => {
  const f = await fixture(async () => metadata(['fixture-video-member']));
  await f.service.discover(f.actor);
  const legacyRef = 'onelink:video:fixture-video-member';
  const missingRoute = await f.service.videoCapabilities(f.actor, legacyRef);
  expect(missingRoute).toMatchObject({
    modelRef: legacyRef,
    available: false,
    unavailableReason: 'MODEL_HIDDEN',
    modes: [],
    cancellation: { supported: false },
  });

  await f.store.importRoutes([
    {
      rawModelId: 'fixture-video-member',
      operation: 'video.generate',
      vendor: 'kling',
      driver: 'kling-videos',
      classification: 'video',
      submitPath: '/kling/v1/videos/text2video',
      queryPathTemplate: '/kling/v1/videos/text2video/{task_id}',
      paramSpec: { supportedModes: ['text_to_video', 'first_frame'] },
      sourceKind: 'protocol-reference',
      source: 'fixture video protocol',
      sourceVersion: 'v1',
      enabled: true,
    },
  ]);
  const item = (await f.service.catalog(f.actor)).items[0]!;
  const pending = await f.service.videoCapabilities(f.actor, item.modelRef);
  expect(pending).toMatchObject({
    available: false,
    unavailableReason: 'ADAPTER_PENDING',
    modes: [
      { mode: 'text_to_video', supported: false },
      { mode: 'first_frame', supported: false },
    ],
    cancellation: { supported: false },
  });
  expect(pending.capabilitiesVersion).not.toBe(missingRoute.capabilitiesVersion);
  expect(pending).not.toHaveProperty('apiKey');
  expect(pending).not.toHaveProperty('credential');
  await expect(f.service.snapshotVideo(f.actor, item.modelRef)).rejects.toThrow('ADAPTER_PENDING');

  await f.store.importRoutes([
    {
      rawModelId: 'fixture-video-member',
      operation: 'video.generate',
      vendor: 'kling',
      driver: 'kling-videos',
      classification: 'video',
      submitPath: '/kling/v1/videos/text2video',
      queryPathTemplate: '/kling/v1/videos/text2video/{task_id}',
      paramSpec: { supportedModes: ['text_to_video', 'first_frame'] },
      sourceKind: 'protocol-reference',
      source: 'fixture video protocol',
      sourceVersion: 'v1',
      enabled: false,
    },
  ]);
  const disabled = await f.service.videoCapabilities(f.actor, item.modelRef);
  expect(disabled).toMatchObject({
    available: false,
    unavailableReason: 'MODEL_HIDDEN',
  });
  expect(disabled.capabilitiesVersion).not.toBe(pending.capabilitiesVersion);

  const provider = await f.service.get(f.actor);
  await pool.query(
    `INSERT INTO mio_provider_catalog_models (
       provider_type, raw_model_id, category, user_visible
     ) VALUES ('onelink', 'fixture-video-hidden', 'video', false)`,
  );
  await pool.query(
    `INSERT INTO mio_provider_models (
       provider_id, raw_model_id, supplier_metadata, metadata_source,
       credential_version, catalog_version, first_seen_at, last_seen_at, membership_state
     ) VALUES ($1, 'fixture-video-hidden', '{}', 'onelink-v1-models', 1, 1, now(), now(), 'current')`,
    [provider!.id],
  );
  const hidden = await f.service.videoCapabilities(f.actor, 'onelink:video:fixture-video-hidden');
  const unknown = await f.service.videoCapabilities(
    f.actor,
    'onelink:video:fixture-video-does-not-exist',
  );
  expect(hidden).toMatchObject({
    available: false,
    unavailableReason: 'MODEL_HIDDEN',
    modes: [],
  });
  expect(unknown).toMatchObject({
    available: false,
    unavailableReason: 'MODEL_HIDDEN',
    modes: [],
  });
});

it('requires an explicit Volcengine route and freezes the image driver without guessing the model name', async () => {
  const f = await fixture(async () => metadata(['doubao-seedream-4.0-freeze']));
  await f.service.discover(f.actor);
  const ref = 'onelink:image:doubao-seedream-4.0-freeze';
  await expect(f.service.snapshotImage(f.actor, ref)).rejects.toThrow('MODEL_HIDDEN');
  const volcFixture = findFixtureRoute('doubao-seedream-4.0', 'image.generate');
  await f.store.importRoutes([{ ...volcFixture, rawModelId: 'doubao-seedream-4.0-freeze' }]);
  const item = (await f.service.catalog(f.actor)).items[0]!;
  expect(item.image).toMatchObject({
    runnable: true,
    adaptation: { vendor: 'volcengine', profile: 'volcengine-ark-images' },
  });
  expect(await f.service.snapshotImage(f.actor, ref)).toMatchObject({
    modelId: 'doubao-seedream-4.0-freeze',
    vendor: 'volcengine',
    profile: 'volcengine-ark-images',
    adaptationVersion: 1,
  });
});

it('takes one encrypted snapshot of ordered inpaint candidates independent of personal model access', async () => {
  const transport = vi.fn(async () => metadata([]));
  const f = await fixture(transport);
  const edit = findFixtureRoute('gpt-image-2', 'image.generate');
  const primaryId = 'z-inpaint-hidden';
  const fallbackId = 'a-inpaint-preference-disabled';
  const legacyId = 'b-inpaint-without-mask';
  await f.store.importRoutes([
    { ...edit, rawModelId: primaryId },
    { ...edit, rawModelId: fallbackId },
    { ...edit, rawModelId: legacyId, paramSpec: { ...edit.paramSpec, allowMaskPng: false } },
  ]);
  const items = (await f.service.catalog(f.actor)).items;
  const primary = items.find((item) => item.modelId === primaryId)!;
  const fallback = items.find((item) => item.modelId === fallbackId)!;
  const settings = await f.service.settings(f.actor, 1, { defaultImageWatermark: true });
  const preferences = await f.service.preference(f.actor, settings.revision, fallback.modelRef, {
    usage: 'image',
    enabled: false,
  });

  await pool.query(
    'UPDATE mio_provider_catalog_models SET user_visible=false WHERE raw_model_id=ANY($1::text[])',
    [[primaryId, legacyId]],
  );
  await pool.query(
    "INSERT INTO mio_provider_scene_bindings (scene_key, enabled, revision) VALUES ('image.inpaint', true, 7)",
  );
  await pool.query(
    `INSERT INTO mio_provider_scene_binding_models (scene_key, priority, raw_model_id)
      VALUES ('image.inpaint', 2, $1), ('image.inpaint', 0, $2), ('image.inpaint', 1, $3)`,
    [fallbackId, primaryId, legacyId],
  );

  const queries = vi.spyOn(Pool.prototype, 'query');
  try {
    const snapshot = await f.service.snapshotSceneImage(f.actor, 'image.inpaint');
    expect(queries).toHaveBeenCalledTimes(1);
    expect(queries.mock.calls[0]?.[0]).toContain('mio_provider_scene_binding_models');
    expect(snapshot).toMatchObject({
      sceneKey: 'image.inpaint',
      bindingRevision: 7,
      providerConfigId: settings.id,
      providerRevision: preferences.revision,
      catalogVersion: null,
      credentialVersion: 1,
      defaultImageWatermark: true,
      candidates: [
        {
          modelId: primaryId,
          modelRef: primary.modelRef,
          priority: 0,
          isFallback: false,
          route: { editPath: '/v1/images/edits', paramSpec: { allowMaskPng: true } },
        },
        {
          modelId: legacyId,
          priority: 1,
          isFallback: true,
          route: { paramSpec: { allowMaskPng: false } },
        },
        { modelId: fallbackId, modelRef: fallback.modelRef, priority: 2, isFallback: true },
      ],
    });
    for (const candidate of snapshot.candidates) expect(candidate).not.toHaveProperty('credential');
    expect(f.service.openAccountSnapshot(f.actor.userId, snapshot)).toBe(
      'synthetic-refresh-private-key',
    );
  } finally {
    queries.mockRestore();
  }
  await expect(f.service.snapshotImage(f.actor, primary.modelRef)).rejects.toMatchObject({
    status: 409,
    code: 'MODEL_HIDDEN',
  });
  await expect(f.service.snapshotImage(f.actor, fallback.modelRef)).rejects.toMatchObject({
    status: 409,
    code: 'MODEL_DISABLED',
  });

  const catalog = await f.service.catalog(f.actor, 'image');
  expect(catalog.scenes).toEqual({
    'image.smart_upscale': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'image.inpaint': { available: true },
    'image.outpaint': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'video.smart_upscale_1080p': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'video.smart_upscale_4k': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'video.subtitle_remove': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'chat.vision_understand': { available: false, reason: 'SCENE_NOT_ENABLED' },
  });
  expect(catalog.items.map((item) => item.modelId)).toEqual([fallbackId]);
  expect(JSON.stringify(catalog)).not.toContain(primary.modelKey);
  expect(transport).not.toHaveBeenCalled();
});

it('checks account readiness before reporting scene availability or taking a snapshot', async () => {
  const f = await fixture(async () => new Response('', { status: 401 }));
  const unconfigured = { userId: randomUUID() };
  const sceneKey = 'image.inpaint';
  await expect(f.service.snapshotSceneImage(unconfigured, sceneKey)).rejects.toMatchObject({
    status: 404,
    code: 'PROVIDER_NOT_CONFIGURED',
  });
  expect((await f.service.catalog(unconfigured)).scenes[sceneKey]).toEqual({
    available: false,
    reason: 'PROVIDER_NOT_CONFIGURED',
  });
  await expect(f.service.snapshotSceneImage(f.actor, sceneKey)).rejects.toMatchObject({
    status: 409,
    code: 'SCENE_NOT_ENABLED',
  });
  await f.service.discover(f.actor);
  await expect(f.service.snapshotSceneImage(f.actor, sceneKey)).rejects.toMatchObject({
    status: 409,
    code: 'PROVIDER_AUTH_REJECTED',
  });
  expect((await f.service.catalog(f.actor)).scenes[sceneKey]).toEqual({
    available: false,
    reason: 'PROVIDER_AUTH_REJECTED',
  });
  await f.service.settings(f.actor, (await f.service.get(f.actor))!.revision, { enabled: false });
  await expect(f.service.snapshotSceneImage(f.actor, sceneKey)).rejects.toMatchObject({
    status: 409,
    code: 'PROVIDER_DISABLED',
  });
  expect((await f.service.catalog(f.actor)).scenes[sceneKey]).toEqual({
    available: false,
    reason: 'PROVIDER_DISABLED',
  });
});

it('selects visible routed models before discovery and retains platform admission on an empty refresh', async () => {
  let ids = ['directory-member'];
  const f = await fixture(async () => metadata(ids));
  await f.store.importRoutes([
    makeChatRouteFixture('directory-member', 'openai'),
    makeChatRouteFixture('docs-only-model', 'openai'),
  ]);
  const missing = 'onelink:model:00000000-0000-4000-8000-000000000000';
  await expect(f.service.selectChat(f.actor, missing)).rejects.toThrow('MODEL_HIDDEN');
  const noDiscovery = await f.service.catalog(f.actor);
  expect(noDiscovery.provider!.catalog.version).toBeNull();
  expect(noDiscovery.items).toEqual([
    expect.objectContaining({ modelId: 'directory-member', discovered: false, runnable: true }),
    expect.objectContaining({ modelId: 'docs-only-model', discovered: false, runnable: true }),
  ]);
  await f.choose(noDiscovery.items[1]!.modelRef);
  expect(await f.service.selectChat(f.actor)).toMatchObject({ modelId: 'docs-only-model' });
  await f.service.discover(f.actor);
  expect(await f.service.selectChat(f.actor, 'onelink:chat:docs-only-model')).toMatchObject({
    modelId: 'docs-only-model',
  });
  const member = (await f.service.catalog(f.actor)).items[0]!;
  expect(member.discovered).toBe(true);
  ids = [];
  await f.service.discover(f.actor);
  expect(await f.service.selectChat(f.actor, member.modelRef)).toMatchObject({
    modelRef: member.modelRef,
  });
  expect((await f.service.catalog(f.actor)).items[0]!.discovered).toBe(false);
});

it('derives explicit multi-reference and geometry capability metadata from route paramSpec without guessing it', async () => {
  const f = await fixture(async () => metadata(['gpt-image-2-geom']));
  await f.service.discover(f.actor);
  const ref = 'onelink:image:gpt-image-2-geom';
  const baseFixture = findFixtureRoute('gpt-image-2', 'image.generate');
  await f.store.importRoutes([
    {
      ...baseFixture,
      rawModelId: 'gpt-image-2-geom',
      paramSpec: {
        ...baseFixture.paramSpec!,
        supportedOperations: ['generate', 'edit', 'outpaint'],
        maxReferenceImages: 4,
        allowMaskPng: false,
        allowOutpaintGeometry: true,
      },
    },
  ]);
  expect(await f.service.snapshotImage(f.actor, ref)).toMatchObject({
    capabilityMetadata: {
      image: {
        modes: ['generate', 'edit', 'outpaint'],
        references: { maxImages: 4 },
        geometry: { unit: 'pixels', edges: ['left', 'top', 'right', 'bottom'] },
      },
    },
  });
});

it('distinguishes empty success, temporary stale, sticky auth rejection and credential rotation across restart', async () => {
  let response = () => metadata(['New-Z']);
  const f = await fixture(async () => response());
  await f.service.discover(f.actor);
  await f.declare('New-Z');
  const ref = (await f.service.catalog(f.actor)).items[0]!.modelRef;
  await f.choose(ref);
  const binding = await f.service.selectChat(f.actor);
  response = () => new Response('', { status: 429 });
  await f.service.discover(f.actor);
  expect((await f.service.get(f.actor))!.catalog).toMatchObject({
    version: 1,
    current: true,
    stale: true,
  });
  expect((await f.service.resolveChat(f.actor, binding)).catalogVersion).toBe(1);
  response = () => new Response('', { status: 401 });
  await f.service.discover(f.actor);
  response = () => new Response('', { status: 503 });
  await f.service.discover(f.actor);
  await expect(f.service.resolveChat(f.actor, binding)).rejects.toThrow('PROVIDER_AUTH_REJECTED');
  const reopened = await createProviderStore(f.config);
  try {
    expect((await reopened.get(f.actor.userId))!.credentialAuthState).toBe('rejected');
  } finally {
    await reopened.close();
  }
  response = () => metadata(['New-Z']);
  await f.service.discover(f.actor);
  await f.service.save(
    f.actor,
    (await f.service.get(f.actor))!.revision,
    'synthetic-new-refresh-key',
  );
  expect(await f.service.selectChat(f.actor)).toMatchObject({ modelRef: ref });
  expect((await f.service.catalog(f.actor)).defaults[0]!.modelRef).toBe(ref);
  await f.service.discover(f.actor);
  expect((await f.service.resolveChat(f.actor, binding)).credentialVersion).toBe(2);
  response = () => metadata([]);
  await f.service.discover(f.actor);
  const empty = await f.service.catalog(f.actor);
  expect(empty.provider!.catalog).toMatchObject({ version: 4, current: true, stale: false });
  expect(empty.items[0]).toMatchObject({ membership: 'removed', isDefault: true, runnable: true });
  expect(empty.defaults[0]).toMatchObject({
    modelRef: ref,
    effective: true,
    unavailableReason: null,
  });
  expect(await f.choose(ref)).toBeDefined();
});

it('publishes only the latest started refresh, including a newer failure and a rotation', async () => {
  const release: ((value: Response) => void)[] = [];
  const f = await fixture(async () => new Promise<Response>((resolve) => release.push(resolve)));
  const a = f.service.discover(f.actor);
  await expect.poll(() => release.length).toBe(1);
  const b = f.service.discover(f.actor);
  await expect.poll(() => release.length).toBe(2);
  release[1]!(new Response('', { status: 401 }));
  await b;
  release[0]!(metadata(['stale-success']));
  await expect(a).rejects.toThrow('PROVIDER_REFRESH_SUPERSEDED');
  expect((await f.service.get(f.actor))!.credentialAuthState).toBe('rejected');
  expect((await f.service.catalog(f.actor)).items).toHaveLength(0);
  const old = f.service.discover(f.actor);
  await expect.poll(() => release.length).toBe(3);
  await f.service.save(
    f.actor,
    (await f.service.get(f.actor))!.revision,
    'synthetic-replacement-key',
  );
  release[2]!(metadata(['old-credential']));
  await expect(old).rejects.toThrow('PROVIDER_CREDENTIAL_CHANGED');
  expect((await f.service.get(f.actor))!.catalog.current).toBe(false);
});

it('rejects conflicting duplicates and partial/malformed metadata without replacing success', async () => {
  let value: unknown = { data: [{ id: 'New-A' }] };
  const f = await fixture(async () => Response.json(value));
  await f.declare('New-A');
  await f.service.discover(f.actor);
  for (const bad of [
    {
      data: [
        { id: 'New-A', owned_by: 'one' },
        { id: 'New-A', owned_by: 'two' },
      ],
    },
    { data: [{ id: 'New-B', created: 'unknown' }] },
    { data: [], has_more: true },
    { data: [{ id: 'New-B', description: 'synthetic-refresh-private-key' }] },
  ]) {
    value = bad;
    expect(await f.service.discover(f.actor)).toMatchObject({
      status: 'failed',
      error: 'UPSTREAM_RESPONSE_INVALID',
    });
    expect((await f.service.get(f.actor))!.catalog.version).toBe(1);
    expect((await f.service.catalog(f.actor)).items.map((item) => item.modelId)).toEqual(['New-A']);
  }
});

it('finishes an unpersistable discovery as failed and retains the last Unicode catalog', async () => {
  const model = {
    id: '模型-🧪',
    object: '模型',
    owned_by: '供应商',
    description: '说明𐐷',
  };
  let response = () => Response.json({ data: [{ ...model, ignored: '\0\uD800' }] });
  const f = await fixture(async () => response());
  expect(await f.service.discover(f.actor)).toMatchObject({ status: 'connected', ids: [model.id] });
  await f.declare(model.id);
  const { items, provider } = await f.service.catalog(f.actor);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    modelId: model.id,
    supplierMetadata: {
      object: model.object,
      owned_by: model.owned_by,
      description: model.description,
    },
  });
  expect(items[0]?.supplierMetadata).not.toHaveProperty('ignored');
  for (const invalid of [
    { id: 'id\0suffix' },
    { id: 'id\uD800suffix' },
    { id: 'id\uDC00suffix' },
    { id: 'new', description: 'invalid\0description' },
    { id: 'new', owned_by: 'invalid\uD800owner' },
    { id: 'new', object: 'invalid\uDC00object' },
  ]) {
    response = () => Response.json({ data: [{ id: 'valid-sibling' }, invalid] });
    const result = await f.service.discover(f.actor);
    expect(result).toMatchObject({ status: 'failed', ids: [], error: 'UPSTREAM_RESPONSE_INVALID' });
    const catalog = await f.service.catalog(f.actor);
    expect(catalog.provider).toMatchObject({
      catalog: { ...provider!.catalog, stale: true },
      discovery: result,
      lastAttempt: {
        status: 'failed',
        seq: result.refreshSeq,
        credentialVersion: result.credentialVersion,
        finishedAt: expect.any(String),
        error: 'UPSTREAM_RESPONSE_INVALID',
      },
    });
    expect(catalog.items).toEqual(items);
  }
});

it.each(['newer refresh', 'credential rotation'] as const)(
  'discards an invalid response arriving after a %s',
  async (race) => {
    const entered = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<Response>();
    let first = true;
    const f = await fixture(async () => {
      if (!first) return metadata(['current-catalog']);
      first = false;
      entered.resolve();
      return delayed.promise;
    });
    const old = f.service.discover(f.actor);
    const rejected = expect(old).rejects.toMatchObject({
      code:
        race === 'credential rotation'
          ? 'PROVIDER_CREDENTIAL_CHANGED'
          : 'PROVIDER_REFRESH_SUPERSEDED',
    });
    const invalid = () =>
      Response.json({ data: [{ id: 'late', description: 'invalid\0metadata' }] });
    try {
      await entered.promise;
      if (race === 'credential rotation')
        await f.service.save(f.actor, (await f.service.get(f.actor))!.revision, 'rotated-race-key');
      expect(await f.service.discover(f.actor)).toMatchObject({
        status: 'connected',
        ids: ['current-catalog'],
      });
      const latest = await f.service.catalog(f.actor);
      delayed.resolve(invalid());
      await rejected;
      expect(await f.service.catalog(f.actor)).toEqual(latest);
    } finally {
      delayed.resolve(invalid());
      await old.catch(() => {});
    }
  },
);

it('does not manufacture members or verification through route data and isolates per-user verification and default targets', async () => {
  const one = await fixture(async () => metadata(['Same-ID']));
  const two = await fixture(async () => metadata(['Same-ID']));
  await one.service.discover(one.actor);
  await two.service.discover(two.actor);
  const personal = (await one.store.state(one.actor.userId))!.models[0]!.model_key;
  await one.declare('Same-ID');
  const ref = (await one.service.catalog(one.actor)).items[0]!.modelRef;
  expect((await two.service.catalog(two.actor)).items[0]!.modelRef).toBe(ref);
  await expect(two.choose(`onelink:model:${personal}`)).rejects.toThrow('MODEL_HIDDEN');
  await expect(one.choose('onelink:chat:missing')).rejects.toThrow('MODEL_HIDDEN');
  await one.choose(ref);
  const snapshot = await one.service.resolveChat(
    one.actor,
    await one.service.selectChat(one.actor),
  );
  await one.store.recordVerification(one.actor.userId, snapshot, 'fixture:actual-success');
  expect((await one.service.catalog(one.actor)).items[0]!.adaptation!.verification.status).toBe(
    'verified',
  );
  expect((await two.service.catalog(two.actor)).items[0]!.adaptation!.verification.status).toBe(
    'unverified',
  );
  await one.declare(ref, 'anthropic-messages');
  const changed = (await one.service.catalog(one.actor)).items[0]!.adaptation!;
  expect(changed.verification).toMatchObject({
    status: 'unverified',
    evidence: 'fixture:actual-success',
  });
  const newer = await one.service.resolveChat(one.actor, await one.service.selectChat(one.actor));
  await one.store.recordVerification(one.actor.userId, newer, 'fixture:new-declaration');
  await one.store.recordVerification(one.actor.userId, snapshot, 'fixture:late-old-declaration');
  expect((await one.service.catalog(one.actor)).items[0]!.adaptation!.verification).toMatchObject({
    status: 'verified',
    evidence: 'fixture:new-declaration',
  });
  await one.service.discover(one.actor);
  const refreshed = await one.service.resolveChat(
    one.actor,
    await one.service.selectChat(one.actor),
  );
  await one.store.recordVerification(one.actor.userId, refreshed, 'fixture:new-catalog');
  await one.store.recordVerification(one.actor.userId, newer, 'fixture:late-old-catalog');
  expect((await one.service.catalog(one.actor)).items[0]!.adaptation!.verification).toMatchObject({
    status: 'verified',
    evidence: 'fixture:late-old-catalog',
  });
  await one.service.preference(one.actor, (await one.service.get(one.actor))!.revision, ref, {
    usage: 'chat',
    enabled: false,
  });
  expect((await one.service.catalog(one.actor)).defaults[0]).toMatchObject({
    modelRef: ref,
    effective: false,
    unavailableReason: 'MODEL_DISABLED',
  });
  await expect(one.service.selectChat(one.actor)).rejects.toThrow('MODEL_DEFAULT_INVALID');
  await one.service.settings(one.actor, (await one.service.get(one.actor))!.revision, {
    enabled: false,
  });
  expect(await one.service.discover(one.actor)).toMatchObject({ status: 'connected' });
  await expect(one.service.selectChat(one.actor)).rejects.toThrow('PROVIDER_DISABLED');
});

it('records only successful current video route tuples and ignores late observations after a version change', async () => {
  const f = await fixture(async () => metadata(['vega-1.5-pro']), true);
  await f.service.discover(f.actor);
  const route = legacyVideoRouteEntries(['vega-1.5-pro'])[0]!;
  await f.store.importRoutes([route]);
  const modelRef = (await f.service.catalog(f.actor)).items[0]!.modelRef;

  const original = await f.service.snapshotVideo(f.actor, modelRef);
  const verificationSnapshot = (snapshot: typeof original) => ({
    providerConfigId: snapshot.providerConfigId,
    credentialVersion: snapshot.credentialVersion,
    catalogVersion: snapshot.catalogVersion,
    adaptationVersion: snapshot.adaptationVersion,
    modelKey: snapshot.modelKey,
    operation: 'video.generate' as const,
    profile: snapshot.profile,
  });
  await f.store.recordVerification(
    f.actor.userId,
    verificationSnapshot(original),
    'video:materialized-output-v1',
  );
  expect((await f.service.catalog(f.actor)).items[0]!.video.adaptation!.verification).toMatchObject(
    { status: 'verified', evidence: 'video:materialized-output-v1' },
  );

  await f.store.importRoutes([{ ...route, sourceVersion: 'protocol-v2' }]);
  expect((await f.service.catalog(f.actor)).items[0]!.video.adaptation!.verification).toMatchObject(
    { status: 'unverified', evidence: 'video:materialized-output-v1' },
  );
  const current = await f.service.snapshotVideo(f.actor, modelRef);
  await f.store.recordVerification(
    f.actor.userId,
    verificationSnapshot(current),
    'video:materialized-output-v2',
  );
  await f.store.recordVerification(
    f.actor.userId,
    verificationSnapshot(original),
    'video:late-old-output',
  );
  expect((await f.service.catalog(f.actor)).items[0]!.video.adaptation!.verification).toMatchObject(
    { status: 'verified', evidence: 'video:materialized-output-v2' },
  );
});
