import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, onTestFinished, test, vi } from 'vitest';
import { AssetLibraryStore } from '../../src/asset-library/store.ts';
import { createAssetLibraryService } from '../../src/asset-library/service.ts';
import { CanvasStore } from '../../src/canvas/store.ts';
import { emptyCanvasDocument } from '../../src/canvas/document.ts';
import { readUserProfile } from '../../src/auth/account.ts';
import { wechatAccountId } from '../../src/integrations/wechat.ts';
import { ProviderStore } from '../../src/providers/store.ts';
import { decryptCredential } from '../../src/providers/credentials.ts';
import { preuploadMigration, runMigration } from '../../scripts/service/legacy-migration/load.ts';
import type { MigrationHistory } from '../../scripts/service/legacy-migration/load-model.ts';
import {
  emptyPlan,
  identity,
  migrationFixture,
  syntheticProvider,
  syntheticUser,
} from './load-fixture.ts';

test('recovers a lost raw PUT acknowledgement and only transfers a later object once', async () => {
  const f = await migrationFixture();
  const user = syntheticUser();
  const first = await f.asset(user.id, 'image/jpeg', 'first.jpg');
  const second = await f.asset(user.id, 'image/jpeg', 'second.jpg', Buffer.from('first.jpg'));
  const original = { ...emptyPlan(), users: [user], assets: [first] };

  f.cos.staleAck();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const firstRun = preuploadMigration(original, {
    ...f.targets,
    objects: {
      ...f.cos.objects,
      async put(input, signal) {
        entered.resolve();
        await release.promise;
        return f.cos.objects.put(input, signal);
      },
    },
  });
  await Promise.race([entered.promise, firstRun]);
  try {
    await expect(preuploadMigration(original, f.targets)).rejects.toMatchObject({
      code: 'MIGRATION_BUSY',
    });
  } finally {
    release.resolve();
  }
  await expect(firstRun).rejects.toThrow('acknowledgement lost');
  expect(f.cos.calls).toHaveLength(1);
  await expect(preuploadMigration(original, f.targets)).resolves.toMatchObject({
    media: { uploaded: 0, reused: 1 },
  });
  await expect(
    preuploadMigration({ ...original, assets: [first, second] }, f.targets),
  ).resolves.toMatchObject({
    media: { uploaded: 1, reused: 1 },
  });
  expect(new Set(f.cos.calls).size).toBe(2);
  await expect(
    preuploadMigration(
      {
        ...original,
        assets: [{ ...first, sha256: 'f'.repeat(64) }],
      },
      f.targets,
    ),
  ).rejects.toMatchObject({ code: 'MIGRATION_INPUT_CONFLICT' });
  expect(f.cos.calls).toHaveLength(2);
});

test('writes runtime-readable account, provider, canvas and U1 rows without reviving deletions', async () => {
  const f = await migrationFixture();
  const phone = ['+86', '137', '0000', '0001'].join('');
  const openid = randomUUID();
  const apiKey = randomBytes(24).toString('base64url');
  const rejectedKey = randomBytes(24).toString('base64url');
  const user = {
    ...syntheticUser(),
    phoneNumber: phone,
    phoneNumberVerified: true,
    displayId: 'fixture-display',
    wechat: {
      id: randomUUID(),
      appId: 'wx-fixture',
      openid,
      accountId: wechatAccountId('wx-fixture', openid),
    },
  };
  const disabled = { ...syntheticUser(), disabled: true, disabledAt: user.createdAt };
  const asset = await f.asset(user.id, 'image/png', 'shared.png');
  const provider = syntheticProvider(user.id, f.targets.legacyKey, apiKey);
  const rejected = syntheticProvider(disabled.id, f.targets.legacyKey, rejectedKey);
  const canvasProject = {
    ...identity(),
    ownerId: user.id,
    name: '旧项目',
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    archivedAt: null,
  };
  const canvas = identity();
  const result = identity();
  const common = {
    ownerId: user.id,
    producerKind: 'canvas',
    outputIndex: 0,
    mediaType: 'image',
    displayPrompt: '原提示词',
    transcript: null,
    displayName: '原输出.png',
    sourceSnapshot: { name: '原画布' },
    sourceDeleted: false,
    projectId: canvasProject.id,
    contextType: 'canvas',
    contextId: canvas.id,
    width: null,
    height: null,
    durationSeconds: null,
  } as const;
  const known: MigrationHistory = {
    ...identity(),
    ...common,
    businessTaskId: randomUUID(),
    state: 'active',
    inputAssetIds: [],
    completedAt: user.createdAt,
    assetId: asset.id,
  };
  const unknown: MigrationHistory = {
    ...identity(),
    ...common,
    businessTaskId: randomUUID(),
    state: 'active',
    inputAssetIds: [],
    completedAt: null,
    assetId: asset.id,
    sourceDeleted: true,
  };
  const tombstone: MigrationHistory = {
    ...identity(),
    ...common,
    businessTaskId: randomUUID(),
    state: 'purged',
    completedAt: null,
    assetId: null,
  };
  const plan = {
    ...emptyPlan(),
    users: [{ ...user, avatarAssetId: asset.id }, disabled],
    providers: [provider, rejected],
    assets: [asset],
    canvasProjects: [canvasProject],
    canvases: [
      {
        ...canvas,
        ownerId: user.id,
        projectId: canvasProject.id,
        title: '原画布',
        document: {
          ...emptyCanvasDocument,
          records: [
            {
              id: 'node',
              type: 'free-canvas-node' as const,
              x: 0,
              y: 0,
              props: { nodeType: 'image' as const },
            },
          ],
        },
        revision: 5,
        sortOrder: null,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        archivedAt: null,
        nodes: [
          {
            nodeId: 'node',
            nodeType: 'image' as const,
            outputVersion: 1,
            currentResultId: result.id,
          },
        ],
        inputs: [],
        batches: [
          {
            ...identity(),
            nodeId: 'node',
            createdAt: user.createdAt,
            usedInputs: [],
            outputs: [
              {
                ...result,
                outputIndex: 0,
                assetId: asset.id,
                materialId: null,
                text: null,
                transcript: null,
                historyId: known.id,
              },
            ],
          },
        ],
      },
    ],
    references: [
      {
        ownerId: user.id,
        context: { type: 'canvas' as const, id: canvas.id },
        positionId: 'result:' + result.id,
        assetIds: [asset.id],
      },
    ],
    history: [known, unknown, tombstone],
  };
  // Keep only the row identity in the source observation.
  const { sourceId, sourceDigest } = user;
  const safePlan = { ...plan, sourceRecords: [{ kind: 'user', sourceId, sourceDigest }] };

  const modelTransport = vi.fn<typeof f.targets.modelTransport>(async () => Response.json({}));
  modelTransport.mockImplementation(async (url, init) => {
    expect(url).toBe('https://api.onelinkai.cloud/v1/models');
    expect(init.method).toBe('GET');
    return new Headers(init.headers).get('authorization') === 'Bearer ' + apiKey
      ? Response.json({ data: [{ id: 'mio-fixture-model', object: 'model' }] })
      : new Response('unauthorized', { status: 401 });
  });
  const targets = { ...f.targets, modelTransport };
  const first = await runMigration(safePlan, targets);
  const trialFlags = async () =>
    (
      await f.targets.auth.query(
        'SELECT "isNewUser","trialReminderDismissed" FROM "user" WHERE id=$1',
        [user.id],
      )
    ).rows[0];
  expect(await trialFlags()).toEqual({ isNewUser: false, trialReminderDismissed: false });
  expect(first.media).toEqual({ uploaded: 1, reused: 0 });
  expect(first.discovery.map(({ state }) => state)).toEqual(['connected', 'rejected']);
  const report = JSON.stringify(first);
  for (const privateValue of [apiKey, rejectedKey, openid, phone])
    expect(report.includes(privateValue)).toBe(false);
  expect(await readUserProfile(f.targets.auth, user.id)).toMatchObject({
    userId: user.id,
    displayId: user.displayId,
    wechatBound: true,
    avatarAssetId: asset.id,
  });
  expect(
    (await f.targets.auth.query('SELECT disabled FROM "user" WHERE id=$1', [disabled.id])).rows[0],
  ).toEqual({ disabled: true });
  const providerRow = await new ProviderStore(
    f.targets.providers,
    f.targets.providerConfig,
  ).current(user.id);
  expect(providerRow?.credential_version).toBe(1);
  expect(
    decryptCredential(
      providerRow!,
      {
        ownerId: user.id,
        providerId: provider.id,
        credentialVersion: 1,
      },
      f.targets.providerConfig,
    ) === apiKey,
  ).toBe(true);

  const reader = new CanvasStore(new Pool({ connectionString: f.mediaURL }), true, false);
  onTestFinished(() => reader.close());
  expect(await reader.canvas(user.id, canvas.id)).toMatchObject({
    revision: 5,
    nodeStates: [{ currentResultId: result.id, currentResult: { assetId: asset.id } }],
  });
  const library = createAssetLibraryService(
    new AssetLibraryStore(f.targets.media, {
      materials: true,
      derivatives: false,
      automaticDerivatives: false,
    }),
    f.cos.reader,
    false,
  );
  const actor = { userId: user.id, sessionId: randomUUID() };
  const query = { mediaType: null, cursor: null, limit: 20 };
  const history = await library.history(actor, query);
  expect(history.items.map(({ historyId }) => historyId)).toEqual([known.id, unknown.id]);
  expect(history.items[1]).toMatchObject({ completedAt: null, sourceDeleted: true });
  const resolve = async () =>
    (
      await library.resolve(actor, {
        assetIds: [asset.id],
        materialIds: [],
        context: { type: 'canvas', id: canvas.id },
      })
    ).assets[0];
  const original = await resolve();
  expect(original?.available).toBe(true);
  if (!original?.available) throw new Error('fixture resolution failed');
  await library.deleteHistory(actor, { requestId: randomUUID(), historyIds: [known.id] });
  const reopened = await resolve();
  if (!reopened?.available) throw new Error('fixture re-sign failed');
  expect(reopened.originalUrl).not.toBe(original.originalUrl);
  expect(f.cos.bytes(reopened.originalUrl)).toEqual(f.cos.bytes(original.originalUrl));

  await f.targets.auth.query(
    'UPDATE "user" SET "isNewUser"=true,"trialReminderDismissed"=true WHERE id=$1',
    [user.id],
  );
  const repeat = await runMigration(safePlan, targets);
  expect(await trialFlags()).toEqual({ isNewUser: true, trialReminderDismissed: true });
  expect(repeat.media).toEqual({ uploaded: 0, reused: 1 });
  expect(Object.values(repeat.writes)).toEqual(Object.keys(repeat.writes).map(() => 0));
  expect(modelTransport).toHaveBeenCalledTimes(2);
  expect((await library.history(actor, query)).items.map(({ historyId }) => historyId)).toEqual([
    unknown.id,
  ]);
  expect(
    (
      await f.targets.media.query('SELECT state,asset_id FROM mio_asset_history WHERE id=$1', [
        tombstone.id,
      ])
    ).rows[0],
  ).toEqual({ state: 'purged', asset_id: null });
  expect(
    (await f.targets.media.query('SELECT count(*)::int AS count FROM mio_personal_items')).rows[0],
  ).toEqual({ count: 0 });
  await expect(
    runMigration(
      {
        ...safePlan,
        sourceRecords: [{ kind: 'user', sourceId, sourceDigest: 'f'.repeat(64) }],
      },
      targets,
    ),
  ).rejects.toMatchObject({ code: 'MIGRATION_INPUT_CONFLICT' });
  expect(modelTransport).toHaveBeenCalledTimes(2);
});

test('confirms the auth commit after the media ledger transaction was interrupted', async () => {
  const f = await migrationFixture();
  await preuploadMigration(emptyPlan(), f.targets);
  await f.targets.media.query(`
    CREATE FUNCTION test_refuse_user_mapping() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.kind='user' THEN RAISE EXCEPTION 'synthetic media journal interruption'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_refuse_user_mapping BEFORE INSERT ON mio_legacy_migration_map
      FOR EACH ROW EXECUTE FUNCTION test_refuse_user_mapping();
  `);
  const user = syntheticUser();
  const plan = { ...emptyPlan(), users: [user] };
  await expect(runMigration(plan, f.targets)).rejects.toThrow(
    'synthetic media journal interruption',
  );
  expect(await readUserProfile(f.targets.auth, user.id)).toMatchObject({ userId: user.id });
  expect((await f.targets.media.query('SELECT * FROM mio_legacy_migration_map')).rowCount).toBe(0);
  await f.targets.media.query('DROP TRIGGER test_refuse_user_mapping ON mio_legacy_migration_map');
  await expect(runMigration(plan, f.targets)).resolves.toMatchObject({
    writes: { users: 0 },
    repairedMappings: { users: 1, avatars: 0, providers: 0 },
  });
  expect((await f.targets.auth.query('SELECT id FROM "user"')).rows).toEqual([{ id: user.id }]);
  expect(
    (await f.targets.media.query('SELECT source_id,target_id FROM mio_legacy_migration_map')).rows,
  ).toEqual([{ source_id: user.sourceId, target_id: user.id }]);
});

test('recovers a missing media ledger mapping without inserting another provider', async () => {
  const f = await migrationFixture();
  const user = syntheticUser();
  const provider = syntheticProvider(
    user.id,
    f.targets.legacyKey,
    randomBytes(24).toString('base64url'),
  );
  const modelTransport = vi.fn(async () => Response.json({ data: [{ id: 'fixture-model' }] }));
  const targets = { ...f.targets, modelTransport };
  const plan = { ...emptyPlan(), users: [user], providers: [provider] };
  await preuploadMigration(emptyPlan(), targets);
  await f.targets.media.query(`
    CREATE FUNCTION test_refuse_provider_mapping() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.kind='provider' THEN RAISE EXCEPTION 'synthetic provider mapping interruption'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_refuse_provider_mapping BEFORE INSERT ON mio_legacy_migration_map
      FOR EACH ROW EXECUTE FUNCTION test_refuse_provider_mapping();
  `);
  await expect(runMigration(plan, targets)).rejects.toThrow(
    'synthetic provider mapping interruption',
  );
  expect((await f.targets.providers.query('SELECT id FROM mio_provider_configs')).rows).toEqual([
    { id: provider.id },
  ]);
  expect(modelTransport).not.toHaveBeenCalled();
  await f.targets.media.query(
    'DROP TRIGGER test_refuse_provider_mapping ON mio_legacy_migration_map',
  );
  await expect(runMigration(plan, targets)).resolves.toMatchObject({
    writes: { users: 0, providers: 0 },
    repairedMappings: { users: 0, avatars: 0, providers: 1 },
  });
  expect((await f.targets.providers.query('SELECT id FROM mio_provider_configs')).rows).toEqual([
    { id: provider.id },
  ]);
  expect(modelTransport).toHaveBeenCalledTimes(1);
});

test('retains an uncertain discovery claim after the provider result commit failed', async () => {
  const f = await migrationFixture();
  const user = syntheticUser();
  const provider = syntheticProvider(
    user.id,
    f.targets.legacyKey,
    randomBytes(24).toString('base64url'),
  );
  const modelTransport = vi.fn(async () => Response.json({ data: [{ id: 'interrupted-model' }] }));
  const targets = { ...f.targets, modelTransport };
  const plan = { ...emptyPlan(), users: [user], providers: [provider] };
  await f.targets.providers.query(`
    CREATE FUNCTION test_refuse_catalog_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.last_attempt_status='connected' THEN RAISE EXCEPTION 'synthetic catalog interruption'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_refuse_catalog_write BEFORE UPDATE ON mio_provider_configs
      FOR EACH ROW EXECUTE FUNCTION test_refuse_catalog_write();
  `);
  await expect(runMigration(plan, targets)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  expect(modelTransport).toHaveBeenCalledOnce();
  await f.targets.providers.query('DROP TRIGGER test_refuse_catalog_write ON mio_provider_configs');
  const loaded = await runMigration(plan, targets);
  expect(loaded.discovery).toEqual([
    {
      providerId: provider.id,
      state: 'uncertain',
      errorCode: 'MIGRATION_DISCOVERY_OUTCOME_UNKNOWN',
    },
  ]);
  expect(modelTransport).toHaveBeenCalledOnce();
});
