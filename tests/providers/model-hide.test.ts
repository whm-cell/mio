import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { catalogView, modelReference } from '../../src/providers/catalog.ts';
import { checkProviderSchema, providerSchemaSQL } from '../../src/providers/schema.ts';
import { providerSqlFixture } from './fixtures/provider-sql-fixture.ts';
import { makeAudioRouteFixture } from './fixtures/onelink-audio-route.ts';
import { findFixtureRoute } from './fixtures/onelink-routes-fixture.ts';

async function fixture() {
  const f = await providerSqlFixture();
  const items = (await f.service.catalog(f.actor)).items;
  const ref = items.find((item) => item.modelId === 'batch-a')!.modelRef;
  const other = items.find((item) => item.modelId === 'batch-z')!.modelRef;
  const patch = async (modelRef: string, value: Parameters<typeof f.service.preference>[3]) =>
    f.service.preference(
      f.actor,
      (await f.store.current(f.actor.userId))!.revision,
      modelRef,
      value,
    );
  const refresh = async (connected: boolean) => {
    const start = await f.store.beginRefresh(f.actor.userId);
    await f.store.finishRefresh(
      f.actor.userId,
      start,
      {
        credentialVersion: start.credential_version,
        refreshSeq: start.latest_refresh_seq,
        checkedAt: new Date().toISOString(),
        scope: 'models-only',
        status: connected ? 'connected' : 'failed',
        ids: ['batch-a', 'batch-z'],
        error: connected ? null : 'UPSTREAM_UNAVAILABLE',
      },
      ['batch-a', 'batch-z'].map((id) => ({ id, metadata: { id } })),
    );
  };
  return { ...f, ref, other, patch, refresh };
}

it('rejects direct preference writes without usage before advancing revision', async () => {
  const f = await fixture();
  const before = (await f.store.current(f.actor.userId))!;
  for (const patch of [{ hidden: true }, { enabled: false }, { isDefault: true }] as const) {
    expect(() => f.service.preference(f.actor, before.revision, f.ref, patch)).toThrow(
      'MODEL_USAGE_REQUIRED',
    );
  }
  expect((await f.store.current(f.actor.userId))!.revision).toBe(before.revision);
});

it.each(['chat', 'image', 'video', 'voice', 'music'] as const)(
  'reports a personally hidden platform default explicitly for %s',
  async (usage) => {
    const f = await fixture();
    const id = 'batch-a';
    if (usage === 'image' || usage === 'video')
      await f.store.importRoutes([
        {
          ...(usage === 'image'
            ? findFixtureRoute('gpt-image-2', 'image.generate')
            : legacyVideoRouteEntries(['video-kling-v3'])[0]!),
          rawModelId: id,
        },
      ]);
    if (usage === 'voice') await f.store.importRoutes([makeAudioRouteFixture(id)]);
    if (usage === 'music')
      await f.pool.query(
        "UPDATE mio_provider_catalog_models SET category='music' WHERE raw_model_id=$1",
        [id],
      );
    await f.pool.query(
      'INSERT INTO mio_provider_platform_defaults(usage,raw_model_id) VALUES($1,$2)',
      [usage, id],
    );
    const ref = (await f.service.catalog(f.actor, usage)).items[0]!.modelRef;
    await f.patch(ref, { usage, enabled: false });
    expect(
      (await f.service.catalog(f.actor, usage)).defaults.find((d) => d.usage === usage),
    ).toMatchObject({ source: 'platform', unavailableReason: 'MODEL_DISABLED' });
    await f.patch(ref, { usage, hidden: true });
    expect(
      (await f.service.catalog(f.actor, usage)).defaults.find((d) => d.usage === usage),
    ).toMatchObject({
      source: 'platform',
      effective: false,
      unavailableReason: 'MODEL_USER_HIDDEN',
    });
    if (usage === 'voice') {
      await f.pool.query(
        "UPDATE mio_provider_models SET membership_state='removed' WHERE provider_id=$1 AND raw_model_id=$2",
        [f.providerId, id],
      );
      expect(
        (await f.service.catalog(f.actor, usage)).defaults.find((d) => d.usage === usage),
      ).toMatchObject({ source: 'platform', effective: false, unavailableReason: 'MODEL_REMOVED' });
      await f.pool.query(
        'UPDATE mio_provider_catalog_models SET user_visible=false WHERE raw_model_id=$1',
        [id],
      );
      expect(
        (await f.service.catalog(f.actor, usage)).defaults.find((d) => d.usage === usage),
      ).toMatchObject({ source: 'platform', effective: false, unavailableReason: 'MODEL_HIDDEN' });
    }
  },
);

it('migrates idempotently, validates the exact constraint and rejects illegal hidden rows', async () => {
  const f = await fixture();
  await f.patch(f.ref, { usage: 'chat', enabled: false });
  await f.pool.query(providerSchemaSQL);
  await f.pool.query(providerSchemaSQL);
  await checkProviderSchema(f.pool);
  expect(
    (await f.store.state(f.actor.userId))!.preferences[0]!.hidden_credential_version,
  ).toBeNull();
  for (const [version, enabled, isDefault] of [
    [0, false, false],
    [-1, false, false],
    [1, true, false],
    [1, false, true],
  ]) {
    await expect(
      f.pool.query(
        'UPDATE mio_provider_model_preferences SET hidden_credential_version=$1,enabled=$2,is_default=$3',
        [version, enabled, isDefault],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  }
  await f.pool.query(
    'ALTER TABLE mio_provider_model_preferences DROP CONSTRAINT mio_provider_model_preferences_hidden_check',
  );
  await expect(checkProviderSchema(f.pool)).rejects.toThrow(
    'hidden preference constraint required',
  );
  await f.pool.query(providerSchemaSQL);
  await checkProviderSchema(f.pool);
});

it('requires disabled, hides only the owner, clears default and keeps runtime MODEL_DISABLED', async () => {
  const f = await fixture();
  await expect(f.patch(f.ref, { usage: 'chat', hidden: true })).rejects.toMatchObject({
    code: 'MODEL_MUST_BE_DISABLED',
  });
  await f.patch(f.ref, { usage: 'chat', isDefault: true });
  await f.patch(f.ref, { usage: 'chat', enabled: false });
  const before = (await f.store.current(f.actor.userId))!;
  const saved = await f.patch(f.ref, { usage: 'chat', hidden: true });
  expect(saved.revision).toBe(before.revision + 1);
  expect(saved.discovery!.ids).toContain('batch-a');
  const state = (await f.store.state(f.actor.userId))!;
  expect(state.preferences[0]).toMatchObject({
    hidden_credential_version: 1,
    enabled: false,
    is_default: false,
  });
  expect((await f.service.catalog(f.actor)).items.map((m) => m.modelId)).toEqual(['batch-z']);
  await expect(f.service.selectChat(f.actor, f.ref)).rejects.toMatchObject({
    code: 'MODEL_DISABLED',
  });
  for (const value of [
    { hidden: true, usage: 'chat' },
    { enabled: false, usage: 'chat' },
    { isDefault: true, usage: 'chat' },
    { name: 'hidden' },
    { description: 'hidden' },
  ] as const) {
    await expect(f.patch(f.ref, value)).rejects.toMatchObject({ code: 'MODEL_HIDDEN' });
  }
  await f.patch(f.ref, { usage: 'chat', isDefault: false });
  const owner = randomUUID();
  await f.store.save(owner, 0, 'other-synthetic-key');
  expect((await f.service.catalog({ userId: owner })).items.map((m) => m.modelId)).toContain(
    'batch-a',
  );
  expect(JSON.stringify(await f.service.catalog(f.actor))).not.toContain('hiddenCredentialVersion');
});

it('same key never restores, failed rotated key never restores, successful rotated key restores only hidden rows', async () => {
  const f = await fixture();
  await f.patch(f.ref, { name: 'personal name', description: 'personal description' });
  await f.patch(f.other, { usage: 'chat', isDefault: true });
  await f.patch(f.other, { usage: 'chat', enabled: false });
  await f.patch(f.ref, { usage: 'chat', enabled: false });
  // Platform models may be hidden before the first discovery.
  await f.pool.query(
    'UPDATE mio_provider_configs SET catalog_version=NULL,catalog_credential_version=NULL,last_attempt_seq=NULL WHERE id=$1',
    [f.providerId],
  );
  await f.patch(f.ref, { usage: 'chat', hidden: true });
  await f.refresh(true);
  await f.refresh(true);
  expect((await f.service.catalog(f.actor)).items.map((m) => m.modelId)).not.toContain('batch-a');
  await f.store.save(
    f.actor.userId,
    (await f.store.current(f.actor.userId))!.revision,
    'rotated-synthetic-key',
  );
  await f.refresh(false);
  expect((await f.service.catalog(f.actor)).items.map((m) => m.modelId)).not.toContain('batch-a');
  await f.refresh(true);
  const state = (await f.store.state(f.actor.userId))!;
  expect(state.preferences.find((p) => p.raw_model_id === 'batch-a')).toMatchObject({
    hidden_credential_version: null,
    enabled: true,
    is_default: false,
  });
  expect(state.preferences.find((p) => p.raw_model_id === 'batch-z')).toMatchObject({
    hidden_credential_version: null,
    enabled: false,
    is_default: true,
  });
  expect(
    (await f.service.catalog(f.actor)).items.find((m) => m.modelId === 'batch-a'),
  ).toMatchObject({ name: 'personal name', description: 'personal description' });
});

it('filters voice and music without leaking internal hiding metadata', async () => {
  const f = await fixture();
  await f.store.importRoutes([makeAudioRouteFixture('batch-a')]);
  await f.pool.query(
    "INSERT INTO mio_provider_catalog_models(raw_model_id,category,user_visible) VALUES('song','music',true)",
  );
  const voice = (await f.service.catalog(f.actor, 'voice')).items[0]!.modelRef;
  const song = (await f.service.catalog(f.actor, 'music')).items[0]!.modelRef;
  for (const [ref, usage] of [
    [voice, 'voice'],
    [song, 'music'],
  ] as const) {
    await f.patch(ref, { usage, enabled: false });
    await f.patch(ref, { usage, hidden: true });
    expect((await f.service.catalog(f.actor, usage)).items).toEqual([]);
  }
  expect((await f.service.catalog(f.actor, 'chat')).items.map((m) => m.modelId)).toContain(
    'batch-a',
  );
});

it('serializes competing hides with one revision winner and keeps another usage visible', async () => {
  const f = await fixture();
  const image = findFixtureRoute('gpt-image-2', 'image.generate');
  await f.store.importRoutes([{ ...image, rawModelId: 'batch-a' }]);
  await f.patch(f.ref, { usage: 'chat', enabled: false });
  const expected = (await f.store.current(f.actor.userId))!.revision;
  const results = await Promise.allSettled(
    [f.store, f.peer().store].map((store) =>
      store.preference(f.actor.userId, expected, f.ref, 'chat', { hidden: true }),
    ),
  );
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')).toMatchObject({
    reason: { code: 'PROVIDER_REVISION_CONFLICT' },
  });
  const state = await f.store.catalogState(f.actor.userId);
  expect(catalogView(state, 'chat').items.map((m) => m.modelId)).not.toContain('batch-a');
  expect(catalogView(state, 'image').items.map((m) => m.modelId)).toContain('batch-a');
  expect(catalogView(state).items.find((m) => m.modelId === 'batch-a')).toMatchObject({
    category: 'image',
  });
  await f.patch(f.ref, { name: 'still visible' });
  const model = state.catalog_models.find((m) => m.raw_model_id === 'batch-a')!;
  expect(modelReference(model.model_key)).toBe(f.ref);
});
