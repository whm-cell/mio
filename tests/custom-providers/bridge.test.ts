import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { audioParameters } from '../../src/audio/contracts.ts';
import { textBindingFingerprint } from '../../src/canvas/text-prompt.ts';
import { createProviderBridge } from '../../src/custom-providers/bridge/index.ts';
import { createCustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import { dramaPromptFailure } from '../../src/drama/prompt-execution.ts';
import { freezeDramaChat } from '../../src/drama/tasks.ts';
import { isValidModelRef } from '../../src/providers/model-ref.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import { makeChatRouteFixture } from '../providers/fixtures/onelink-routes-fixture.ts';
import { authDatabase } from '../support/auth-database.ts';
import { customVideoTemplates } from '../../src/custom-providers/templates/video.ts';
import { defaultVideoGenerateAudio } from '../../src/generations/video/driver-capabilities.ts';

async function fixture(videoRuntime = false) {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  const config = {
    databaseURL: database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'bridge-key',
    catalogWhitelist: true,
  };
  let custom: Awaited<ReturnType<typeof createCustomProviderStore>> | undefined;
  let store: Awaited<ReturnType<typeof createProviderStore>> | undefined;
  onTestFinished(async () => {
    await Promise.allSettled([custom?.close(), store?.close(), pool.end()]);
    await database.close();
  });
  await pool.query(providerSchemaSQL);
  await pool.query(customProviderSchemaSQL);
  const onelinkStore = (store = await createProviderStore(config));
  const discoverTransport = vi.fn(async (): Promise<Response> => {
    throw new Error('unexpected discovery during resolution');
  });
  const onelink = createProviderService(onelinkStore, config, discoverTransport, videoRuntime);
  const customStore = (custom = await createCustomProviderStore(config));
  const bridge = createProviderBridge(onelink, onelinkStore, customStore, true, videoRuntime);
  const actor = { userId: randomUUID(), sessionId: 'bridge' };
  const setEnabled = async (enabled: boolean, allowLoopback?: boolean) => {
    const policy = await customStore.policy();
    await writeCustomProviderPolicy(pool, {
      expectedRevision: policy.revision,
      enabled,
      updatedBy: 'bridge-test-admin',
      ...(allowLoopback === undefined ? {} : { allowLoopback }),
    });
  };
  const card = (displayName: string, sortOrder = 0, baseUrl = 'https://custom.example/v1') =>
    customStore.createProvider(actor.userId, {
      displayName,
      sortOrder,
      baseUrl,
      authMode: 'bearer',
      defaultProtocol: 'openai-chat',
      apiKey: 'synthetic-bridge-custom-key',
    });
  const chat = async (providerId: string, rawModelId: string, isDefault = false) =>
    (
      await customStore.createModel(actor.userId, providerId, {
        rawModelId,
        usage: 'chat',
        isDefault,
      })
    ).model;
  return {
    pool,
    custom: customStore,
    actor,
    onelink,
    discoverTransport,
    store: onelinkStore,
    bridge,
    setEnabled,
    card,
    chat,
  };
}

it('chooses active and personal defaults before exact platform matches and restores OneLink after a hot disable', async () => {
  const f = await fixture();
  const { actor, bridge, custom } = f;
  expect(await bridge.providers(actor)).toEqual({
    customProvidersEnabled: false,
    customProvidersAllowLoopback: false,
    onelink: null,
    customProviders: [],
  });
  await f.setEnabled(true);
  const original = await bridge.save(actor, 0, 'synthetic-bridge-onelink-key');
  await f.store.importRoutes(
    ['team/Target', 'one-personal'].map((rawId) =>
      makeChatRouteFixture(rawId, 'openai', { contextWindow: 128_000, maxOutputTokens: 8192 }),
    ),
  );
  await f.pool.query(
    "INSERT INTO mio_provider_platform_defaults(usage,raw_model_id) VALUES('chat','team/Target')",
  );
  const legacy = await bridge.catalog(actor, 'chat');
  const platformRef = legacy.items.find((item) => item.modelId === 'team/Target')!.modelRef;
  const personalRef = legacy.items.find((item) => item.modelId === 'one-personal')!.modelRef;
  const later = await f.card('Later', 40);
  const earlier = await f.card('Earlier', 5);
  await f.chat(earlier.id, 'target-plus');
  const shortMatch = await f.chat(earlier.id, 'OTHER/target');
  await f.chat(later.id, 'TEAM/TARGET');
  const fullMatch = await f.chat(earlier.id, 'TEAM/TARGET');

  expect(await bridge.selectChat(actor)).toMatchObject({ modelRef: platformRef });
  const off = await bridge.settings(actor, original.revision, { enabled: false });
  const customScenes = (await bridge.models(actor)).scenes;
  for (const key of ['image.inpaint', 'chat.vision_understand']) {
    expect(customScenes[key]).toEqual({
      available: false,
      reason: 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED',
    });
    expect(await bridge.resolveSceneRouteCandidates(actor, key)).toEqual({
      ok: false,
      code: 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED',
    });
  }
  expect(await bridge.selectChat(actor)).toMatchObject({ modelRef: fullMatch.modelRef });
  await custom.patchModel(actor.userId, earlier.id, fullMatch.modelKey, { enabled: false });
  expect(await bridge.selectChat(actor)).toMatchObject({ modelRef: shortMatch.modelRef });

  const first = await f.chat(earlier.id, 'earlier-personal', true);
  const active = await f.chat(later.id, 'later-personal', true);
  expect(await bridge.selectChat(actor)).toMatchObject({ modelRef: active.modelRef });
  const disabled = await custom.patchProvider(actor.userId, later.id, later.revision, {
    enabled: false,
  });
  expect(await bridge.selectChat(actor)).toMatchObject({ modelRef: first.modelRef });
  await custom.patchProvider(actor.userId, later.id, disabled.revision, { enabled: true });
  const resumed = await bridge.settings(actor, off.revision, { enabled: true });
  expect(await bridge.selectChat(actor)).toMatchObject({ modelRef: active.modelRef });
  const saved = await bridge.preference(actor, resumed.revision, personalRef, {
    usage: 'chat',
    isDefault: true,
  });
  expect(await custom.activeDefaults(actor.userId)).toEqual([
    { usage: 'chat', providerKind: 'onelink', providerId: saved.id },
  ]);
  expect(await bridge.selectChat(actor)).toMatchObject({ modelRef: personalRef });

  await custom.patchModel(actor.userId, later.id, active.modelKey, { isDefault: true });
  const cleared = await bridge.preference(actor, saved.revision, null, {
    usage: 'chat',
    isDefault: false,
  });
  expect(await custom.activeDefaults(actor.userId)).toEqual([
    { usage: 'chat', providerKind: 'custom', providerId: later.id },
  ]);
  const catalog = await bridge.models(actor, 'chat');
  expect(Object.keys(catalog).sort()).toEqual(['defaults', 'items', 'scenes']);
  expect(catalog.defaults.find((item) => item.usage === 'chat')).toMatchObject({
    source: 'user',
    modelRef: active.modelRef,
    effective: true,
    platformModelRef: platformRef,
  });
  expect(catalog.items).toContainEqual(
    expect.objectContaining({
      providerKind: 'custom',
      providerId: later.id,
      providerName: 'Later',
      modelRef: active.modelRef,
    }),
  );
  expect(catalog.items).toContainEqual(
    expect.objectContaining({
      providerKind: 'onelink',
      providerId: original.id,
      providerName: 'OneLinkAI',
      modelRef: platformRef,
    }),
  );
  expect(catalog.scenes).toEqual({
    'image.smart_upscale': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'image.inpaint': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'image.outpaint': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'video.smart_upscale_1080p': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'video.smart_upscale_4k': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'video.subtitle_remove': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'chat.vision_understand': { available: false, reason: 'SCENE_NOT_ENABLED' },
  });
  const cards = await bridge.providers(actor);
  expect(cards.customProviders.map(({ id, modelCount }) => ({ id, modelCount }))).toEqual([
    { id: earlier.id, modelCount: 4 },
    { id: later.id, modelCount: 2 },
  ]);
  expect(JSON.stringify(cards)).not.toMatch(/synthetic-bridge|ciphertext/);

  await f.setEnabled(false);
  expect(await bridge.selectChat(actor)).toMatchObject({ modelRef: platformRef });
  expect(
    (await bridge.models(actor, 'chat')).items.every((item) => item.providerKind === 'onelink'),
  ).toBe(true);
  await bridge.preference(actor, cleared.revision, personalRef, { usage: 'chat', isDefault: true });
  await f.setEnabled(true);
  expect(await bridge.selectChat(actor)).toMatchObject({ modelRef: personalRef });
});

it('clears the active OneLink pointer on a mixed preference write without rereading the catalog or clearing a custom pointer', async () => {
  const f = await fixture();
  const { actor, bridge, custom, store } = f;
  await f.setEnabled(true);
  const original = await bridge.save(actor, 0, 'synthetic-bridge-onelink-key');
  await store.importRoutes(
    ['kept', 'edited'].map((id) =>
      makeChatRouteFixture(id, 'openai', { contextWindow: 128_000, maxOutputTokens: 8192 }),
    ),
  );
  const selected = await bridge.preference(actor, original.revision, 'onelink:chat:kept', {
    isDefault: true,
  });
  expect(await custom.activeDefaults(actor.userId)).toEqual([
    { usage: 'chat', providerKind: 'onelink', providerId: original.id },
  ]);

  const catalogState = vi.spyOn(store, 'catalogState');
  const changed = await bridge.preference(actor, selected.revision, 'onelink:chat:edited', {
    enabled: true,
    name: 'Edited name',
    description: 'Edited description',
    isDefault: false,
  });
  expect(await custom.activeDefaults(actor.userId)).toEqual([]);
  expect(catalogState).not.toHaveBeenCalled();
  expect(await bridge.selectChat(actor)).toMatchObject({ modelId: 'kept' });
  catalogState.mockClear();

  const card = await f.card('Custom');
  await f.chat(card.id, 'custom-active', true);
  await bridge.preference(actor, changed.revision, 'onelink:chat:edited', {
    name: 'Updated name',
    isDefault: false,
  });
  expect(catalogState).not.toHaveBeenCalled();
  expect(await custom.activeDefaults(actor.userId)).toEqual([
    { usage: 'chat', providerKind: 'custom', providerId: card.id },
  ]);
});

it.each(['chat', 'voice', 'music'] as const)(
  'preserves personally hidden platform default reason in aggregate %s unless custom takes over',
  async (usage) => {
    const f = await fixture();
    const { actor, bridge, store } = f;
    await f.setEnabled(true);
    await bridge.save(actor, 0, 'synthetic-hidden-default');
    if (usage === 'chat')
      await store.importRoutes([makeChatRouteFixture('hidden-default', 'openai')]);
    else if (usage === 'voice') {
      await store.importRoutes([makeAudioRouteFixture('hidden-default')]);
      f.discoverTransport.mockResolvedValueOnce(
        Response.json({ data: [{ id: 'hidden-default' }] }),
      );
      await bridge.discover(actor);
    } else
      await f.pool.query(
        "INSERT INTO mio_provider_catalog_models(raw_model_id,category,user_visible) VALUES('hidden-default','music',true)",
      );
    await f.pool.query(
      'INSERT INTO mio_provider_platform_defaults(usage,raw_model_id) VALUES($1,$2)',
      [usage, 'hidden-default'],
    );
    const ref = (await bridge.catalog(actor, usage)).items[0]!.modelRef;
    const patch = async (value: Parameters<typeof bridge.preference>[3]) =>
      bridge.preference(actor, (await store.current(actor.userId))!.revision, ref, {
        usage,
        ...value,
      });
    await patch({ enabled: false });
    expect(
      (await bridge.models(actor, usage)).defaults.find((d) => d.usage === usage),
    ).toMatchObject({ unavailableReason: 'MODEL_DEFAULT_NOT_SET' });
    const catalogRead = vi.spyOn(store, 'catalogState');
    const defaultRead = vi.spyOn(store, 'hasPersonalDefault');
    await patch({ hidden: true });
    expect(catalogRead).not.toHaveBeenCalled();
    expect(defaultRead).toHaveBeenCalledWith(actor.userId, usage);
    expect(
      (await bridge.models(actor, usage)).defaults.find((d) => d.usage === usage),
    ).toMatchObject({
      modelRef: null,
      source: null,
      effective: false,
      unavailableReason: 'MODEL_USER_HIDDEN',
    });
    if (usage === 'chat')
      await expect(bridge.selectChat(actor)).rejects.toMatchObject({
        code: 'MODEL_DEFAULT_NOT_SET',
      });
    const card = await f.card('Override');
    const { model } = await f.custom.createModel(actor.userId, card.id, {
      rawModelId: 'other-default',
      usage,
      isDefault: true,
      ...(usage === 'voice' ? { driver: 'minimax-tts', operation: 'audio.tts' } : {}),
    });
    expect(
      (await bridge.models(actor, usage)).defaults.find((d) => d.usage === usage),
    ).toMatchObject({
      modelRef: model.modelRef,
      source: 'user',
      unavailableReason: usage === 'music' ? 'ADAPTER_PENDING' : null,
    });
  },
);

it('hiding clears only the removed OneLink default and projects model counts', async () => {
  const f = await fixture();
  const { actor, bridge, custom, store } = f;
  await bridge.save(actor, 0, 'synthetic-hide-key');
  await store.importRoutes(['keep', 'hide'].map((id) => makeChatRouteFixture(id, 'openai')));
  const patch = async (id: string, value: Parameters<typeof bridge.preference>[3]) =>
    bridge.preference(
      actor,
      (await store.current(actor.userId))!.revision,
      'onelink:chat:' + id,
      value,
    );
  await patch('keep', { isDefault: true });
  const active = await custom.activeDefaults(actor.userId);
  expect(await store.hasPersonalDefault(actor.userId, 'chat')).toBe(true);
  expect(await store.hasPersonalDefault(actor.userId, 'voice')).toBe(false);
  expect(await store.hasPersonalDefault(randomUUID(), 'chat')).toBe(false);
  await patch('hide', { enabled: false });
  await patch('hide', { hidden: true });
  expect(await custom.activeDefaults(actor.userId)).toEqual(active);
  expect((await bridge.providers(actor)).onelink!.modelCount).toBe(1);
  expect((await bridge.models(actor, 'chat')).items.map((m) => m.modelId)).toEqual(['keep']);
  await patch('keep', { enabled: false });
  await patch('keep', { hidden: true });
  expect(await custom.activeDefaults(actor.userId)).toEqual([]);
  expect((await bridge.providers(actor)).onelink!.modelCount).toBe(0);
  expect(await store.hasPersonalDefault(actor.userId, 'chat')).toBe(false);
});

it('freezes the selected custom credential and endpoint, isolates owners and gates each later dispatch', async () => {
  const f = await fixture();
  const { actor, bridge } = f;
  await f.setEnabled(true);
  const card = await f.card('Visual');
  const { model } = await f.custom.createModel(actor.userId, card.id, {
    rawModelId: 'vendor/visual',
    usage: 'chat',
    vision: true,
    driver: 'openai-responses',
    isDefault: true,
  });
  const selected = await bridge.selectChatRoute(actor);
  expect(selected.selection).toEqual({
    providerConfigId: card.id,
    modelId: model.rawModelId,
    modelRef: model.modelRef,
    modelKey: model.modelKey,
    protocol: 'openai-responses',
  });
  expect(selected.inputModalities).toEqual(['text', 'image']);
  const frozen = await freezeDramaChat(bridge, actor, model.modelRef);
  expect(frozen.snapshot).toMatchObject({
    modelRef: model.modelRef,
    submitPath: '/responses',
    maxOutputTokens: 8192,
    endpoint: {
      baseUrl: 'https://custom.example/v1',
      authMode: 'bearer',
      allowLoopback: false,
    },
  });
  expect(frozen.credential).toMatchObject({ providerKind: 'custom', providerConfigId: card.id });
  expect(JSON.stringify(frozen)).not.toContain('synthetic-bridge-custom-key');
  expect(bridge.openAccountSnapshot(actor.userId, frozen.credential)).toBe(
    'synthetic-bridge-custom-key',
  );
  const other = { ...actor, userId: randomUUID() };
  await expect(bridge.selectChat(other, model.modelRef)).rejects.toMatchObject({
    code: 'MODEL_NOT_FOUND',
  });
  expect(() => bridge.openAccountSnapshot(other.userId, frozen.credential)).toThrow();

  const onelink = await bridge.save(actor, 0, 'synthetic-bridge-onelink-key');
  const legacy = await bridge.snapshotAccount(actor.userId, onelink.id);
  expect(bridge.openAccountSnapshot(actor.userId, legacy)).toBe('synthetic-bridge-onelink-key');
  const verify = vi.spyOn(f.onelink, 'recordVerification');
  await bridge.recordVerification(actor, frozen.snapshot, 'custom-observation');
  expect(verify).not.toHaveBeenCalled();

  const runtime = await bridge.resolveChat(actor, selected.selection);
  const moved = await f.custom.patchProvider(actor.userId, card.id, card.revision, {
    baseUrl: 'https://custom.example/v2',
  });
  const changed = await bridge.resolveChat(actor, selected.selection);
  expect(changed.credentialVersion).toBe(runtime.credentialVersion);
  expect(textBindingFingerprint(changed)).not.toBe(textBindingFingerprint(runtime));
  await f.custom.putCredential(
    actor.userId,
    card.id,
    moved.revision,
    'synthetic-rotated-custom-key',
  );
  expect(bridge.openAccountSnapshot(actor.userId, frozen.credential)).toBe(
    'synthetic-bridge-custom-key',
  );
  expect((await bridge.resolveChat(actor, selected.selection)).apiKey).toBe(
    'synthetic-rotated-custom-key',
  );

  await f.setEnabled(false);
  await expect(bridge.selectChat(actor, model.modelRef)).rejects.toMatchObject({
    status: 403,
    code: 'CUSTOM_PROVIDER_DISABLED',
  });
  await expect(bridge.assertNewDispatch(runtime)).rejects.toMatchObject({
    code: 'CUSTOM_PROVIDER_DISABLED',
  });
  await expect(bridge.snapshotAccount(actor.userId, card.id)).rejects.toMatchObject({
    status: 403,
    code: 'CUSTOM_PROVIDER_DISABLED',
  });
  expect(
    await bridge.assertChatRouteAvailable(actor, frozen.snapshot).catch(dramaPromptFailure),
  ).toEqual({ state: 'failed', error: 'CUSTOM_PROVIDER_DISABLED', errorMessage: null });
  await expect(bridge.snapshotVideo(actor, model.modelRef)).rejects.toMatchObject({
    code: 'CUSTOM_PROVIDER_DISABLED',
  });
  expect(bridge.openAccountSnapshot(actor.userId, frozen.credential)).toBe(
    'synthetic-bridge-custom-key',
  );
  expect(bridge.openAccountSnapshot(actor.userId, legacy)).toBe('synthetic-bridge-onelink-key');
});

it('rejects a text admission if the endpoint and key rotate between route and credential reads', async () => {
  const f = await fixture();
  const { actor, bridge, custom } = f;
  await f.setEnabled(true);
  const card = await f.card('Chat');
  const model = await f.chat(card.id, 'model');
  const selected = await bridge.selectChat(actor, model.modelRef);
  const read = custom.getChatCredential.bind(custom);
  const baseUrl = 'https://replacement.example/v1';
  const apiKey = 'replacement-chat-key';
  vi.spyOn(custom, 'getChatCredential').mockImplementationOnce(async (...args) => {
    await custom.putCredential(actor.userId, card.id, card.revision, apiKey, { baseUrl });
    return read(...args);
  });
  await expect(bridge.resolveChat(actor, selected)).rejects.toMatchObject({
    code: 'PROVIDER_CREDENTIAL_UNAVAILABLE',
  });
  expect(await bridge.resolveChat(actor, selected)).toMatchObject({
    apiKey,
    credentialVersion: 2,
    endpoint: { baseUrl },
  });
});

it('hot-gates saved and frozen loopback endpoints while keeping public and OneLink text admitted', async () => {
  const f = await fixture();
  const { actor, bridge, custom } = f;
  await f.setEnabled(true, true);
  const loopback = await f.card('Local', 0, 'http://localhost:8000/v1/');
  const publicCard = await f.card('Public HTTP', 1, 'http://custom.example/v1/');
  const publicModel = await f.chat(publicCard.id, 'public-text', true);
  const localModel = await f.chat(loopback.id, 'local-text', true);
  const localRoute = await bridge.selectChat(actor, localModel.modelRef);
  const publicRoute = await bridge.selectChat(actor, publicModel.modelRef);
  expect(await bridge.selectChat(actor)).toEqual(localRoute);
  const localSnapshot = await bridge.resolveChat(actor, localRoute);
  const publicSnapshot = await bridge.resolveChat(actor, publicRoute);
  expect(localSnapshot.endpoint).toMatchObject({
    baseUrl: 'http://localhost:8000/v1',
    allowLoopback: true,
  });
  expect(publicSnapshot.endpoint).toMatchObject({
    baseUrl: 'http://custom.example/v1',
    allowLoopback: false,
  });
  const frozenCredential = await bridge.snapshotAccount(actor.userId, loopback.id);
  await expect(bridge.assertNewDispatch(localSnapshot)).resolves.toBeUndefined();
  expect(await bridge.providers(actor)).toMatchObject({
    customProvidersEnabled: true,
    customProvidersAllowLoopback: true,
  });
  const oneLink = await bridge.save(actor, 0, 'synthetic-fallback-key');
  await f.store.importRoutes([makeChatRouteFixture('legacy-text', 'openai')]);
  const oneLinkRoute = await bridge.selectChat(actor, 'onelink:chat:legacy-text');

  await f.setEnabled(true, false);
  const open = vi.spyOn(custom, 'openAccountSnapshot');
  const blocked = { status: 403, code: 'CUSTOM_PROVIDER_LOOPBACK_DISABLED' };
  expect(await bridge.selectChat(actor)).toEqual(publicRoute);
  await expect(bridge.selectChat(actor, localModel.modelRef)).rejects.toMatchObject(blocked);
  await expect(bridge.assertChatRouteAvailable(actor, localRoute)).rejects.toMatchObject(blocked);
  await expect(
    custom.patchModel(actor.userId, loopback.id, localModel.modelKey, { isDefault: true }),
  ).rejects.toMatchObject(blocked);
  await f.setEnabled(true, true);
  expect(await bridge.selectChat(actor)).toEqual(localRoute);
  await f.setEnabled(true, false);
  await expect(bridge.resolveChat(actor, localRoute)).rejects.toMatchObject(blocked);
  await expect(bridge.snapshotAccount(actor.userId, loopback.id)).rejects.toMatchObject(blocked);
  await expect(bridge.assertNewDispatch(localSnapshot)).rejects.toMatchObject(blocked);
  expect(open).not.toHaveBeenCalled();
  expect(bridge.openAccountSnapshot(actor.userId, frozenCredential)).toBe(localSnapshot.apiKey);
  expect(await bridge.providers(actor)).toMatchObject({
    customProvidersEnabled: true,
    customProvidersAllowLoopback: false,
    customProviders: [
      expect.objectContaining({ id: loopback.id, enabled: true }),
      expect.objectContaining({ id: publicCard.id }),
    ],
  });

  const repaired = await custom.putCredential(
    actor.userId,
    loopback.id,
    loopback.revision,
    'public-chat-key',
    { baseUrl: 'https://custom.example/relocated/v1/' },
  );
  expect(await bridge.resolveChat(actor, localRoute)).toMatchObject({
    apiKey: 'public-chat-key',
    endpoint: { baseUrl: repaired.baseUrl, allowLoopback: false },
  });
  await expect(bridge.assertNewDispatch(localSnapshot)).rejects.toMatchObject(blocked);
  await expect(bridge.assertNewDispatch(publicSnapshot)).resolves.toBeUndefined();
  await expect(bridge.resolveChat(actor, oneLinkRoute)).resolves.toMatchObject({
    apiKey: 'synthetic-fallback-key',
    providerConfigId: oneLink.id,
  });
  await f.setEnabled(true, true);
  await expect(bridge.assertNewDispatch(localSnapshot)).resolves.toBeUndefined();
  await f.setEnabled(false);
  expect(await bridge.providers(actor)).toMatchObject({
    customProvidersEnabled: false,
    customProvidersAllowLoopback: false,
  });
  await custom.deleteProvider(actor.userId, loopback.id);
  expect((await bridge.providers(actor)).customProviders.map(({ id }) => id)).toEqual([
    publicCard.id,
  ]);
});

it('keeps music preset-only, rejects a pure expand image default and validates both model namespaces', async () => {
  const f = await fixture();
  const { actor, bridge, custom } = f;
  await f.setEnabled(true);
  const original = await bridge.save(actor, 0, 'synthetic-onelink-key');
  await f.pool.query(
    "INSERT INTO mio_provider_catalog_models(raw_model_id,category,user_visible) VALUES('Song','music',true)",
  );
  await f.pool.query(
    "INSERT INTO mio_provider_platform_defaults(usage,raw_model_id) VALUES('music','Song')",
  );
  const card = await f.card('Music');
  const { model } = await custom.createModel(actor.userId, card.id, {
    rawModelId: 'vendor/SONG',
    usage: 'music',
  });
  const { items, defaults } = await bridge.models(actor, 'music');
  expect(defaults.find((item) => item.usage === 'music')).toMatchObject({
    modelRef: items.find((item) => item.providerKind === 'onelink')?.modelRef,
    source: 'platform',
    effective: false,
    unavailableReason: 'ADAPTER_PENDING',
  });
  await bridge.settings(actor, original.revision, { enabled: false });
  const catalog = await bridge.models(actor, 'music');
  expect(catalog.items).toEqual([
    expect.objectContaining({
      modelRef: model.modelRef,
      music: {
        runnable: false,
        selectable: true,
        enabled: true,
        unavailableReason: 'ADAPTER_PENDING',
      },
    }),
  ]);
  expect(catalog.defaults.find((item) => item.usage === 'music')).toMatchObject({
    modelRef: model.modelRef,
    source: 'platform',
    effective: false,
    unavailableReason: 'ADAPTER_PENDING',
  });
  await expect(bridge.selectChat(actor)).rejects.toMatchObject({ code: 'MODEL_DEFAULT_NOT_SET' });
  await expect(
    custom.createModel(actor.userId, card.id, {
      rawModelId: 'expand',
      usage: 'image',
      operation: 'image.outpaint',
      driver: 'kling-images',
      isDefault: true,
    }),
  ).rejects.toMatchObject({ code: 'MODEL_USAGE_UNSUPPORTED' });
  expect(isValidModelRef(model.modelRef)).toBe(true);
  expect(isValidModelRef('onelink:model:' + model.modelKey)).toBe(true);
  expect(isValidModelRef('onelink:model:legacy')).toBe(false);
  expect(isValidModelRef('custom:model:' + model.modelKey + '/x')).toBe(false);
});

it('counts the saved OneLink directory for the card after a failed discovery and while disabled', async () => {
  const f = await fixture();
  const { actor, bridge, discoverTransport } = f;
  const catalogState = vi.spyOn(f.store, 'catalogState');
  expect((await bridge.providers(actor)).onelink).toBeNull();
  expect(catalogState).not.toHaveBeenCalled();

  await f.setEnabled(true);
  const custom = await f.card('Pinned custom', -2_147_483_648);
  const original = await bridge.save(actor, 0, 'synthetic-card-key');
  await f.store.importRoutes(
    ['visible-first', 'visible-second'].map((rawId) => makeChatRouteFixture(rawId, 'openai')),
  );
  discoverTransport
    .mockResolvedValueOnce(
      Response.json({ data: [{ id: 'visible-first' }, { id: 'visible-second' }] }),
    )
    .mockResolvedValueOnce(Response.json({ error: 'upstream failed' }, { status: 503 }));
  expect(await bridge.discover(actor)).toMatchObject({ status: 'connected' });
  expect(await bridge.discover(actor)).toMatchObject({ status: 'failed' });
  const configured = (await bridge.get(actor))!;
  expect(configured.catalog).toMatchObject({ current: true, stale: true });
  const disabled = await bridge.settings(actor, configured.revision, {
    enabled: false,
    defaultImageWatermark: true,
    defaultVideoWatermark: true,
  });
  const cards = await bridge.providers(actor);
  expect(cards.onelink).toMatchObject({
    id: original.id,
    enabled: false,
    revision: disabled.revision,
    modelCount: 2,
    defaultImageWatermark: true,
    defaultVideoWatermark: true,
  });
  expect(cards.customProviders).toEqual([
    expect.objectContaining({ id: custom.id, enabled: true, modelCount: 0 }),
  ]);
  expect(cards.onelink!.sortOrder).toBeLessThan(cards.customProviders[0]!.sortOrder);
  expect((await bridge.models(actor)).items).toEqual([]);
  expect((await bridge.catalog(actor)).items).toHaveLength(2);
  expect(await bridge.get(actor)).not.toHaveProperty('modelCount');
  expect(await bridge.get(actor)).not.toHaveProperty('sortOrder');
  expect(discoverTransport).toHaveBeenCalledTimes(2);
});

it('lists four image protocols with the existing DSH and aggregate contracts', async () => {
  const f = await fixture();
  const { actor, bridge, custom } = f;
  await f.setEnabled(true);
  const card = await f.card('Image relay');
  const drivers = ['openai-images', 'volcengine-ark-images', 'vidu-images', 'kling-images'];
  const models = [];
  for (const driver of drivers) {
    const { model } = await custom.createModel(actor.userId, card.id, {
      rawModelId: `${driver}-model`,
      usage: 'image',
      driver,
      operation: 'image.generate',
      isDefault: driver === 'openai-images',
    });
    models.push(model);
  }
  const { model: expand } = await custom.createModel(actor.userId, card.id, {
    rawModelId: 'platform-target',
    usage: 'image',
    driver: 'kling-images',
    operation: 'image.outpaint',
  });
  const pendingModelKey = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_custom_provider_models(model_key,provider_id,owner_id,raw_model_id,display_name,
      usage,operation,driver) VALUES($1,$2,$3,'legacy','legacy','image','image.generate','openai-images')`,
    [pendingModelKey, card.id, actor.userId],
  );
  const pending = await custom.patchModel(actor.userId, card.id, pendingModelKey, {
    displayName: 'Legacy',
  });
  expect(pending.model.submitPath).toBeNull();
  const platform = await f.pool.query<{ model_key: string }>(
    `INSERT INTO mio_provider_catalog_models(raw_model_id,category,user_visible)
     VALUES('platform-target','image',true) RETURNING model_key`,
  );
  await f.pool.query(
    "INSERT INTO mio_provider_platform_defaults(usage,raw_model_id) VALUES('image','platform-target')",
  );

  const catalog = await bridge.models(actor, 'image');
  expect(catalog.items.map((item) => item.modelRef)).toEqual(models.map((model) => model.modelRef));
  expect(catalog.items[0]).toMatchObject({
    providerKind: 'custom',
    providerId: card.id,
    category: 'image',
    protocol: null,
    runnable: false,
    adaptation: null,
    image: {
      enabled: true,
      runnable: true,
      unavailableReason: null,
      adaptation: {
        operation: 'image.generate',
        profile: 'openai-images',
        declarationVersion: 1,
        metadata: { image: { mask: { format: 'png' } } },
      },
      parameters: {
        allowedSizes: ['1K', '2K', '3K', '4K'],
        defaultSize: '1K',
        maxN: 10,
        maxReferenceImages: 16,
      },
    },
    preferences: [{ usage: 'image', isDefault: true, effectiveDefault: true }],
  });
  expect(Object.keys(catalog.items[0]!.image.parameters!).sort()).toEqual([
    'allowedAspectRatios',
    'allowedSizes',
    'defaultSize',
    'maxN',
    'maxReferenceImages',
  ]);
  expect(catalog.defaults.find(({ usage }) => usage === 'image')).toMatchObject({
    modelRef: models[0]!.modelRef,
    source: 'user',
    effective: true,
    platformModelRef: `onelink:model:${platform.rows[0]!.model_key}`,
  });
  expect((await bridge.models(actor, 'chat')).items).toEqual([]);
  const listed = await bridge.listImageModels(actor);
  expect(listed.map((item) => item.driver)).toEqual(drivers);
  for (const item of listed) expect(Object.keys(item)).toHaveLength(19);
  expect(listed[0]).toMatchObject({
    supportedOperations: ['generate', 'edit', 'outpaint'],
    allowMaskPng: true,
  });
  expect(await bridge.snapshotImage(actor, models[0]!.modelRef)).toMatchObject({
    route: { paramSpec: { allowOutpaintGeometry: true } },
  });
  expect(catalog.items[1]!.image.parameters).toMatchObject({ maxN: 4, maxReferenceImages: 14 });
  expect(listed[1]).toMatchObject({ driver: 'volcengine-ark-images', maxN: 4 });
  expect(listed[2]).toMatchObject({ requiresAsync: true, allowExplicitN: false, maxN: 1 });
  expect(listed[3]).toMatchObject({ requiresAsync: true, allowedSizes: ['1K', '2K'] });
  await expect(bridge.snapshotImage(actor, expand.modelRef)).rejects.toMatchObject({
    code: 'MODEL_USAGE_UNSUPPORTED',
  });
  await expect(bridge.snapshotImage(actor, pending.model.modelRef)).rejects.toMatchObject({
    code: 'ADAPTER_PENDING',
  });
  await expect(bridge.selectChat(actor, models[0]!.modelRef)).rejects.toMatchObject({
    code: 'ADAPTER_PENDING',
  });
  await custom.patchModel(actor.userId, card.id, models[0]!.modelKey, { enabled: false });
  expect(await custom.activeDefaults(actor.userId)).toEqual([]);
  expect(
    (await bridge.models(actor)).defaults.find(({ usage }) => usage === 'image'),
  ).toMatchObject({
    modelRef: null,
    effective: false,
  });
  await f.pool.query(
    "INSERT INTO mio_provider_catalog_models(raw_model_id,category,user_visible) VALUES('vidu-images-model','image',true)",
  );
  await f.pool.query(
    "UPDATE mio_provider_platform_defaults SET raw_model_id='vidu-images-model' WHERE usage='image'",
  );
  expect(
    (await bridge.models(actor, 'image')).defaults.find(({ usage }) => usage === 'image'),
  ).toMatchObject({
    modelRef: models[2]!.modelRef,
    source: 'platform',
    effective: true,
  });
  expect(f.discoverTransport).not.toHaveBeenCalled();
});

it('binds image admission and resumed credentials to their exact account cards', async () => {
  const f = await fixture();
  const { actor, bridge, custom } = f;
  await f.setEnabled(true);
  const oneLink = await bridge.save(actor, 0, 'synthetic-image-onelink-key');
  const card = await f.card('Image relay', 0, 'https://images.example/ent/v2');
  const foreignOwner = randomUUID();
  const foreignCard = await custom.createProvider(foreignOwner, {
    displayName: 'Foreign card',
    baseUrl: 'https://other.example/v1',
    authMode: 'token',
    defaultProtocol: 'openai-chat',
    apiKey: 'synthetic-foreign-key',
  });
  const { model } = await custom.createModel(actor.userId, card.id, {
    rawModelId: 'vidu-image',
    usage: 'image',
    driver: 'vidu-images',
    operation: 'image.generate',
  });
  const snapshot = await bridge.snapshotImage(actor, model.modelRef);
  expect(snapshot).toMatchObject({
    providerKind: 'custom',
    providerConfigId: card.id,
    providerRevision: 1,
    credentialVersion: 1,
    catalogVersion: null,
    modelKey: model.modelKey,
    profile: 'vidu-images',
    adaptationVersion: 1,
    endpoint: { baseUrl: card.baseUrl, authMode: 'bearer', allowLoopback: false },
    route: { submitPath: '/reference2image', queryPathTemplate: '/tasks/{task_id}/creations' },
  });
  expect(JSON.stringify(snapshot)).not.toContain('synthetic-bridge-custom-key');
  expect(bridge.openImageSnapshot(actor.userId, snapshot)).toBe('synthetic-bridge-custom-key');
  expect(() => bridge.openImageSnapshot(foreignOwner, snapshot)).toThrow(
    'PROVIDER_CREDENTIAL_UNAVAILABLE',
  );
  await expect(
    bridge.snapshotImage({ userId: foreignOwner }, model.modelRef),
  ).rejects.toMatchObject({ code: 'MODEL_NOT_FOUND' });
  await expect(bridge.resolveImageTaskCredential(actor.userId)).resolves.toBe(
    'synthetic-image-onelink-key',
  );
  await expect(bridge.resolveImageTaskCredential(actor.userId, oneLink.id)).resolves.toBe(
    'synthetic-image-onelink-key',
  );
  await expect(
    bridge.resolveImageTaskCredential(actor.userId, foreignCard.id),
  ).rejects.toMatchObject({ code: 'PROVIDER_NOT_CONFIGURED' });

  const rotated = await custom.putCredential(
    actor.userId,
    card.id,
    card.revision,
    'synthetic-image-new-key',
  );
  await expect(bridge.resolveImageTaskCredential(actor.userId, card.id)).resolves.toEqual({
    apiKey: 'synthetic-image-new-key',
    baseUrl: card.baseUrl,
    authMode: 'bearer',
  });
  const moved = await custom.putCredential(
    actor.userId,
    card.id,
    rotated.revision,
    'synthetic-image-moved-key',
    { baseUrl: 'https://different.example/v2', authMode: 'x-api-key' },
  );
  const current = await bridge.snapshotImage(actor, model.modelRef);
  expect(current).toMatchObject({
    providerRevision: 3,
    credentialVersion: 3,
    endpoint: { baseUrl: moved.baseUrl, authMode: 'x-api-key' },
  });
  expect(bridge.openImageSnapshot(actor.userId, current)).toBe('synthetic-image-moved-key');
  expect(bridge.openImageSnapshot(actor.userId, snapshot)).toBe('synthetic-bridge-custom-key');
  await custom.patchProvider(actor.userId, card.id, moved.revision, { enabled: false });
  await f.setEnabled(false);
  await expect(bridge.resolveImageTaskCredential(actor.userId, card.id)).resolves.toEqual({
    apiKey: 'synthetic-image-moved-key',
    baseUrl: moved.baseUrl,
    authMode: 'x-api-key',
  });
  await expect(bridge.assertImageDispatch(snapshot.endpoint!)).rejects.toMatchObject({
    code: 'CUSTOM_PROVIDER_DISABLED',
  });
  await expect(bridge.snapshotImage(actor, model.modelRef)).rejects.toMatchObject({
    code: 'CUSTOM_PROVIDER_DISABLED',
  });
  await custom.deleteProvider(actor.userId, card.id);
  await expect(bridge.resolveImageTaskCredential(actor.userId, card.id)).rejects.toMatchObject({
    code: 'PROVIDER_NOT_CONFIGURED',
  });
  expect(f.discoverTransport).not.toHaveBeenCalled();
});

it('uses the known image provider kind to avoid custom probes and forbids custom credential fallback', async () => {
  const f = await fixture();
  const oneLink = await f.bridge.save(f.actor, 0, 'synthetic-oneLink-key');
  const customCredential = vi.spyOn(f.custom, 'getImageTaskCredential');
  const oneLinkCredential = vi.spyOn(f.onelink, 'resolveImageTaskCredential');
  await expect(
    f.bridge.resolveImageTaskCredential(f.actor.userId, oneLink.id, 'onelink'),
  ).resolves.toBe('synthetic-oneLink-key');
  await expect(f.bridge.resolveImageTaskCredential(f.actor.userId, undefined)).resolves.toBe(
    'synthetic-oneLink-key',
  );
  expect(customCredential).not.toHaveBeenCalled();
  expect(oneLinkCredential.mock.calls).toEqual([
    [f.actor.userId, oneLink.id],
    [f.actor.userId, undefined],
  ]);
  oneLinkCredential.mockClear();
  await expect(
    f.bridge.resolveImageTaskCredential(f.actor.userId, oneLink.id, 'custom'),
  ).rejects.toMatchObject({ status: 404, code: 'PROVIDER_NOT_CONFIGURED' });
  expect(customCredential).toHaveBeenCalledExactlyOnceWith(f.actor.userId, oneLink.id);
  expect(oneLinkCredential).not.toHaveBeenCalled();
  await expect(f.bridge.resolveImageTaskCredential(f.actor.userId, oneLink.id)).resolves.toBe(
    'synthetic-oneLink-key',
  );
  expect(customCredential).toHaveBeenCalledTimes(2);
  expect(oneLinkCredential).toHaveBeenCalledExactlyOnceWith(f.actor.userId, oneLink.id);
});

it('removes revoked loopback cards from image defaults and blocks new admissions and dispatch', async () => {
  const f = await fixture();
  const { actor, bridge, custom } = f;
  await f.setEnabled(true, true);
  const card = await f.card('Loopback', 0, 'http://127.0.0.1:4030/v1');
  const { model } = await custom.createModel(actor.userId, card.id, {
    rawModelId: 'loopback-image',
    usage: 'image',
    driver: 'openai-images',
    operation: 'image.generate',
    isDefault: true,
  });
  const snapshot = await bridge.snapshotImage(actor, model.modelRef);
  expect(snapshot.endpoint?.allowLoopback).toBe(true);
  await expect(bridge.assertImageDispatch(snapshot.endpoint!)).resolves.toBeUndefined();
  await f.setEnabled(true, false);
  const catalog = await bridge.models(actor, 'image');
  expect(catalog.items).toEqual([]);
  expect(catalog.defaults.find(({ usage }) => usage === 'image')).toMatchObject({
    modelRef: null,
    effective: false,
  });
  await expect(bridge.listImageModels(actor)).rejects.toMatchObject({
    code: 'PROVIDER_NOT_CONFIGURED',
  });
  for (const action of [
    () => bridge.snapshotImage(actor, model.modelRef),
    () => bridge.assertImageDispatch(snapshot.endpoint!),
    () => custom.patchModel(actor.userId, card.id, model.modelKey, { isDefault: true }),
  ]) {
    await expect(action()).rejects.toMatchObject({
      status: 403,
      code: 'CUSTOM_PROVIDER_LOOPBACK_DISABLED',
    });
  }
  await expect(bridge.resolveImageTaskCredential(actor.userId, card.id)).resolves.toMatchObject({
    baseUrl: card.baseUrl,
    authMode: 'bearer',
  });
});

it('keeps OneLink voice effects exclusive to its own speech-2.8-turbo catalog and admission', async () => {
  const f = await fixture();
  const { actor, bridge } = f;
  const rawModelId = 'speech-2.8-turbo';
  await f.setEnabled(true);
  await bridge.save(actor, 0, 'synthetic-card-key');
  await f.store.importRoutes([makeAudioRouteFixture(rawModelId)]);
  f.discoverTransport.mockResolvedValueOnce(Response.json({ data: [{ id: rawModelId }] }));
  await bridge.discover(actor);
  const card = await f.card('Voice relay');
  const { model } = await f.custom.createModel(actor.userId, card.id, {
    rawModelId,
    usage: 'voice',
    operation: 'audio.tts',
    driver: 'minimax-tts',
  });
  const { items } = await bridge.ttsModelCatalog(actor);
  const [oneLink, custom] = items;
  expect(items).toMatchObject([
    { modelId: rawModelId, providerName: 'OneLinkAI' },
    { modelId: rawModelId, modelRef: model.modelRef, providerName: card.displayName },
  ]);
  const legacy = await bridge.snapshotAudio(actor, oneLink!.modelRef, 'tts');
  const relay = await bridge.snapshotAudio(actor, model.modelRef, 'tts');
  expect(legacy.capabilities).toEqual(oneLink!.parameters);
  expect(relay.capabilities).toEqual(custom!.parameters);
  expect(relay).toMatchObject({
    providerKind: 'custom',
    capabilities: {
      formats: expect.arrayContaining(['mp3']),
      voiceModify: null,
      emotions: [],
      textMarkers: { pause: false, interjections: [], segmentedEmotion: false },
    },
  });
  const effect = { format: 'mp3', voiceModify: { soundEffects: 'lofi_telephone' } };
  expect(audioParameters(effect, legacy.capabilities)).toMatchObject(effect);
  expect(() => audioParameters(effect, relay.capabilities)).toThrow('AUDIO_PARAMETERS_INVALID');
});

it('projects five custom video templates, admits Veo, and freezes exact card credentials and endpoint', async () => {
  const f = await fixture(true);
  const { actor, custom, bridge } = f;
  await f.setEnabled(true);
  const card = await custom.createProvider(actor.userId, {
    displayName: 'Video relay',
    baseUrl: 'https://video.example/v1beta',
    authMode: 'token',
    defaultProtocol: 'openai-chat',
    apiKey: 'synthetic-video-key',
    defaultVideoWatermark: true,
  });
  const models = [];
  for (const [index, template] of customVideoTemplates.entries()) {
    const { model } = await custom.createModel(actor.userId, card.id, {
      rawModelId: index === 1 ? 'kling-v2-5-turbo' : `vendor/native-${index}`,
      usage: 'video',
      driver: template.driver,
      operation: template.operation,
      submitPath: template.submitPath,
      isDefault: true,
    });
    models.push(model);
  }
  await f.pool.query(
    `INSERT INTO mio_custom_provider_models(model_key,provider_id,owner_id,raw_model_id,display_name,usage,operation,driver) VALUES($1,$2,$3,'legacy-video','Legacy video','video','video.generate','adapter-pending')`,
    [randomUUID(), card.id, actor.userId],
  );
  const catalog = await bridge.models(actor, 'video');
  expect(catalog.items).toHaveLength(5);
  expect(catalog.items.every((item) => item.video.runnable)).toBe(true);
  const veo = models[4]!;
  expect(catalog.defaults.find(({ usage }) => usage === 'video')).toMatchObject({
    modelRef: veo.modelRef,
    effective: true,
    source: 'user',
  });
  for (const model of models) {
    const capabilities = await bridge.videoCapabilities(actor, model.modelRef);
    const admission = await bridge.videoAdmission(actor, model.modelRef);
    const snapshot = admission.snapshot();
    expect(capabilities).toMatchObject({
      available: true,
      unavailableReason: null,
      capabilitiesVersion: snapshot.capabilitiesVersion,
      modes: model.capabilityMetadata.video!.modes.map((mode) => ({
        mode,
        supported: true,
        parameters: { certifiedImages: false, certifiedVideos: false },
      })),
    });
    expect(snapshot).toMatchObject({
      providerKind: 'custom',
      providerConfigId: card.id,
      credentialVersion: 1,
      providerRevision: card.revision,
      defaultVideoWatermark: true,
      catalogVersion: null,
      endpoint: { baseUrl: card.baseUrl, authMode: 'token', allowLoopback: false },
      modelName: model.displayName,
      route: { submitPath: model.submitPath },
      adaptationVersion: 1,
    });
    expect(await bridge.snapshotVideo(actor, model.modelRef)).toEqual(snapshot);
    if (model.rawModelId === 'kling-v2-5-turbo') {
      expect(capabilities.modes.every((mode) => mode.parameters?.generateAudio === true)).toBe(
        true,
      );
      const catalogModes = catalog.items.find((item) => item.modelRef === model.modelRef)!.video
        .modes;
      expect(catalogModes).toHaveLength(3);
      for (const mode of catalogModes)
        expect(mode.parameters).toMatchObject({ generateAudio: true });
      expect(
        defaultVideoGenerateAudio(snapshot.profile, snapshot.modelId, 'custom'),
      ).toBeUndefined();
      expect(defaultVideoGenerateAudio(snapshot.profile, snapshot.modelId)).toBeUndefined();
    }
    expect(bridge.openImageSnapshot(actor.userId, snapshot)).toBe('synthetic-video-key');
    expect(JSON.stringify(snapshot)).not.toContain('synthetic-video-key');
    await expect(
      bridge.snapshotVideo({ userId: randomUUID() }, model.modelRef),
    ).rejects.toMatchObject({ code: 'MODEL_NOT_FOUND' });
  }
  const frozen = await bridge.snapshotVideo(actor, veo.modelRef);
  await custom.putCredential(actor.userId, card.id, card.revision, 'moved-video-key', {
    baseUrl: 'https://moved.example/v1beta',
    authMode: 'bearer',
  });
  const moved = await bridge.snapshotVideo(actor, veo.modelRef);
  expect(bridge.openImageSnapshot(actor.userId, moved)).toBe('moved-video-key');
  expect(bridge.openImageSnapshot(actor.userId, frozen)).toBe('synthetic-video-key');
  expect(moved.capabilitiesVersion).not.toBe(frozen.capabilitiesVersion);
  expect(frozen.endpoint).toEqual({
    baseUrl: card.baseUrl,
    authMode: 'token',
    allowLoopback: false,
  });
  expect(moved.endpoint).toEqual({
    baseUrl: 'https://moved.example/v1beta',
    authMode: 'bearer',
    allowLoopback: false,
  });
  await f.setEnabled(false);
  expect((await bridge.models(actor, 'video')).items).toEqual([]);
  await expect(bridge.snapshotVideo(actor, veo.modelRef)).rejects.toMatchObject({
    code: 'CUSTOM_PROVIDER_DISABLED',
  });
  await expect(bridge.videoCapabilities(actor, veo.modelRef)).rejects.toMatchObject({
    status: 403,
    code: 'CUSTOM_PROVIDER_DISABLED',
  });
  await expect(bridge.videoAdmission(actor, veo.modelRef)).rejects.toMatchObject({
    status: 403,
    code: 'CUSTOM_PROVIDER_DISABLED',
  });
  expect(f.discoverTransport).not.toHaveBeenCalled();
});

it('selects valid video defaults and platform matches while excluding legacy and revoked cards', async () => {
  const f = await fixture(true);
  const { actor, custom, bridge } = f;
  await f.setEnabled(true, true);
  const template = customVideoTemplates[3]!;
  const first = await f.card('Earlier video', 1);
  const active = await f.card('Active video', 2, 'http://127.0.0.1:39999/v1');
  const add = async (providerId: string, rawModelId: string, isDefault = false) =>
    (
      await custom.createModel(actor.userId, providerId, {
        rawModelId,
        usage: 'video',
        driver: template.driver,
        operation: template.operation,
        submitPath: template.submitPath,
        isDefault,
      })
    ).model;
  const early = await add(first.id, 'vendor/target', true);
  const latest = await add(active.id, 'active-video', true);
  const selected = async () =>
    (await bridge.models(actor, 'video')).defaults.find(({ usage }) => usage === 'video');
  expect(await selected()).toMatchObject({
    modelRef: latest.modelRef,
    effective: true,
    source: 'user',
  });
  await f.setEnabled(true, false);
  expect(await selected()).toMatchObject({ modelRef: early.modelRef, effective: true });
  await expect(bridge.snapshotVideo(actor, latest.modelRef)).rejects.toMatchObject({
    code: 'CUSTOM_PROVIDER_LOOPBACK_DISABLED',
  });
  await expect(bridge.videoCapabilities(actor, latest.modelRef)).rejects.toMatchObject({
    status: 403,
    code: 'CUSTOM_PROVIDER_LOOPBACK_DISABLED',
  });
  await expect(bridge.videoAdmission(actor, latest.modelRef)).rejects.toMatchObject({
    status: 403,
    code: 'CUSTOM_PROVIDER_LOOPBACK_DISABLED',
  });
  await custom.patchModel(actor.userId, first.id, early.modelKey, { isDefault: false });
  await f.pool.query(
    "INSERT INTO mio_provider_catalog_models(raw_model_id,category,user_visible) VALUES('team/TARGET','video',true)",
  );
  await f.pool.query(
    "INSERT INTO mio_provider_platform_defaults(usage,raw_model_id) VALUES('video','team/TARGET')",
  );
  expect(await selected()).toMatchObject({
    modelRef: early.modelRef,
    effective: true,
    source: 'platform',
  });
  await custom.patchModel(actor.userId, first.id, early.modelKey, { enabled: false });
  expect(await selected()).toMatchObject({
    modelRef: null,
    unavailableReason: 'MODEL_DEFAULT_NOT_SET',
  });
  await expect(bridge.snapshotVideo(actor, early.modelRef)).rejects.toMatchObject({
    code: 'MODEL_DISABLED',
  });
  const legacyKey = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_custom_provider_models(model_key,provider_id,owner_id,raw_model_id,display_name,usage,operation,driver) VALUES($1,$2,$3,'legacy-unbound','Legacy','video','video.generate','adapter-pending')`,
    [legacyKey, first.id, actor.userId],
  );
  await custom.patchModel(actor.userId, first.id, legacyKey, { displayName: 'Renamed legacy' });
  await expect(
    custom.patchModel(actor.userId, first.id, legacyKey, { isDefault: true }),
  ).rejects.toMatchObject({ code: 'MODEL_USAGE_UNSUPPORTED' });
  expect((await bridge.models(actor, 'video')).items).toEqual([]);
  expect(await bridge.videoCapabilities(actor, `custom:model:${legacyKey}`)).toMatchObject({
    available: false,
    unavailableReason: 'ADAPTER_PENDING',
  });
});

it('takes query paths and parameter bounds from the matched server template despite stored JSON drift', async () => {
  const f = await fixture(true);
  await f.setEnabled(true);
  const card = await f.card('Template authority');
  const template = customVideoTemplates[0]!;
  const { model } = await f.custom.createModel(f.actor.userId, card.id, {
    rawModelId: 'doubao-seedance-2.0',
    usage: 'video',
    driver: template.driver,
    operation: template.operation,
    submitPath: template.submitPath,
    isDefault: true,
  });
  await f.pool.query(
    `UPDATE mio_custom_provider_models SET query_path_template='/drift/{task_id}',param_spec=$2 WHERE model_key=$1`,
    [model.modelKey, { supportedModes: ['multiframe'], parameters: {} }],
  );
  const snapshot = await f.bridge.snapshotVideo(f.actor, model.modelRef);
  expect(snapshot.route).toMatchObject({
    queryPathTemplate: template.queryPathTemplate,
    paramSpec: template.paramSpec,
  });
  const capabilities = await f.bridge.videoCapabilities(f.actor, model.modelRef);
  expect(capabilities.modes.map(({ mode }) => mode)).toEqual(template.paramSpec.supportedModes);
  const full = capabilities.modes.find(({ mode }) => mode === 'full');
  expect(full?.parameters).toMatchObject({
    maxAudios: 3,
    referenceAudioRequiresVisual: true,
    certifiedImages: false,
    certifiedVideos: false,
  });
  expect(full?.parameters).not.toHaveProperty('referenceAudioLimits');
  expect((await f.custom.findModel(f.actor.userId, model.modelKey))?.model.queryPathTemplate).toBe(
    '/drift/{task_id}',
  );
  expect(f.discoverTransport).not.toHaveBeenCalled();
});

it('keeps a custom image default out of enabled video scenes before and after OneLink setup', async () => {
  const f = await fixture(true);
  const { actor, bridge, custom } = f;
  await f.setEnabled(true);
  const card = await f.card('Image default');
  const { model } = await custom.createModel(actor.userId, card.id, {
    rawModelId: 'image-default',
    usage: 'image',
    driver: 'openai-images',
    operation: 'image.generate',
    isDefault: true,
  });
  const sceneKey = 'video.smart_upscale_1080p';
  const primary = 'happyhorse-1.0-video-edit';
  await f.store.importRoutes(legacyVideoRouteEntries([primary]));
  await f.pool.query(
    "INSERT INTO mio_provider_scene_bindings(scene_key,enabled) VALUES ('image.smart_upscale',true), ($1,true), ('video.smart_upscale_4k',true)",
    [sceneKey],
  );
  await f.pool.query(
    'INSERT INTO mio_provider_scene_binding_models(scene_key,priority,raw_model_id) VALUES ($1,0,$2)',
    [sceneKey, primary],
  );
  const before = await bridge.models(actor);
  expect(before.scenes['image.smart_upscale']).toMatchObject({
    available: true,
    resolvedSource: { providerKind: 'custom', modelName: model.displayName },
  });
  for (const key of [sceneKey, 'video.smart_upscale_4k']) {
    expect(before.scenes[key]).toEqual({ available: false, reason: 'PROVIDER_NOT_CONFIGURED' });
    expect(await bridge.resolveSceneRouteCandidates(actor, key)).toEqual({
      ok: false,
      code: 'PROVIDER_NOT_CONFIGURED',
    });
    await expect(bridge.snapshotSceneVideo(actor, key)).rejects.toMatchObject({
      status: 404,
      code: 'PROVIDER_NOT_CONFIGURED',
    });
  }
  await bridge.save(actor, 0, 'synthetic-bridge-scene-key');
  const after = await bridge.models(actor, 'image');
  expect(after.scenes[sceneKey]).toEqual({ available: true });
  expect(after.scenes['video.smart_upscale_4k']).toEqual({
    available: false,
    reason: 'SCENE_MODEL_UNAVAILABLE',
  });
  expect(await bridge.snapshotSceneVideo(actor, sceneKey)).toMatchObject([
    { providerKind: 'onelink', modelId: primary },
  ]);
  const text = 'happyhorse-1.0-t2v';
  const backup = 'doubao-seedance-2-0-fast';
  await f.store.importRoutes(legacyVideoRouteEntries([text, backup]));
  await f.pool.query(
    `INSERT INTO mio_provider_scene_binding_models(scene_key,priority,raw_model_id)
     VALUES ($1,1,$2),($1,2,$3),('video.smart_upscale_4k',0,$4),('video.smart_upscale_4k',1,$3)`,
    [sceneKey, text, backup, primary],
  );
  await f.pool.query(
    "UPDATE mio_provider_model_routes SET enabled=false WHERE raw_model_id=$1 AND operation='video.generate'",
    [primary],
  );
  const mismatch = { available: false, reason: 'SCENE_MODEL_CAPABILITY_MISMATCH' };
  const catalog = await bridge.models(actor, 'video');
  expect(catalog.scenes[sceneKey]).toEqual(mismatch);
  expect(catalog.scenes['video.smart_upscale_4k']).toEqual({ available: true });
  await f.pool.query(
    "UPDATE mio_provider_model_routes SET enabled=true WHERE raw_model_id=$1 AND operation='video.generate'",
    [primary],
  );
  expect((await bridge.models(actor)).scenes['video.smart_upscale_4k']).toEqual(mismatch);
  expect((await bridge.snapshotSceneVideo(actor, sceneKey)).map((item) => item.modelId)).toEqual([
    primary,
    backup,
  ]);
  expect(f.discoverTransport).not.toHaveBeenCalled();
});
