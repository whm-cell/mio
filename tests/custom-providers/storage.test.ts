import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { accountClosureSchemaSQL } from '../../src/account-deletion/domain-schema.ts';
import { createCustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import {
  readCustomProviderPolicy,
  writeCustomProviderPolicy,
} from '../../src/custom-providers/storage/policy.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import type { CreateCustomProvider } from '../../src/custom-providers/storage/contracts.ts';
import { authDatabase } from '../support/auth-database.ts';

const input: CreateCustomProvider = {
  displayName: 'Text relay',
  baseUrl: 'https://relay.example.com/v1',
  authMode: 'bearer',
  defaultProtocol: 'openai-responses',
  apiKey: 'custom-provider-fixture-secret',
};

async function fixture() {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  const config = {
    databaseURL: database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'custom-fixture',
  };
  await pool.query(accountClosureSchemaSQL([]));
  return {
    pool,
    config,
    async close() {
      await pool.end();
      await database.close();
    },
  };
}

it('applies an independent idempotent migration, leaves hot policy off without a row, and joins caller transactions', async () => {
  const f = await fixture();
  try {
    await expect(createCustomProviderStore(f.config)).rejects.toThrow('custom-providers:migrate');
    const env = {
      ...process.env,
      MIO_PROVIDERS_DATABASE_URL: f.config.databaseURL,
      MIO_PROVIDERS_MASTER_KEY: f.config.masterKey.toString('base64'),
      MIO_PROVIDERS_MASTER_KEY_ID: f.config.masterKeyId,
    };
    for (const flag of [[], ['--apply'], ['--apply']]) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['scripts/service/migrate-custom-providers.ts', ...flag],
        { env },
      );
      expect(stdout).toContain(
        flag.length ? 'Custom provider schema is current.' : 'mio_custom_provider_policy',
      );
    }
    const {
      rows: [existing],
    } = await f.pool.query(
      `SELECT to_regclass('mio_provider_configs') AS onelink,
        to_regclass('mio_admin_accounts') AS admin,
        (SELECT count(*)::int FROM pg_tables WHERE schemaname=current_schema()
          AND tablename LIKE 'mio_custom_provider_%') AS custom_tables,
        (SELECT count(*)::int FROM mio_custom_provider_policy) AS policy_rows`,
    );
    expect(existing).toEqual({ onelink: null, admin: null, custom_tables: 5, policy_rows: 0 });
    const store = await createCustomProviderStore(f.config);
    try {
      expect(await store.policy()).toEqual({
        enabled: false,
        allowLoopback: false,
        revision: 0,
        updatedAt: null,
        updatedBy: null,
      });
      await expect(store.createProvider('owner', input)).rejects.toMatchObject({
        status: 403,
        code: 'CUSTOM_PROVIDER_DISABLED',
      });
      const transaction = await f.pool.connect();
      try {
        await transaction.query('BEGIN');
        expect(
          await writeCustomProviderPolicy(transaction, {
            expectedRevision: 0,
            enabled: true,
            updatedBy: 'operator-a',
          }),
        ).toMatchObject({ enabled: true, revision: 1, updatedBy: 'operator-a' });
        expect((await readCustomProviderPolicy(f.pool)).enabled).toBe(false);
        await transaction.query('ROLLBACK');
      } finally {
        transaction.release();
      }
      const updates = await Promise.all(
        ['operator-a', 'operator-b'].map((updatedBy) =>
          writeCustomProviderPolicy(f.pool, { expectedRevision: 0, enabled: true, updatedBy }),
        ),
      );
      expect(updates.filter(Boolean)).toHaveLength(1);
      expect((await store.policy()).revision).toBe(1);
      await expect(
        f.pool.query('INSERT INTO mio_custom_provider_policy(id) VALUES(2)'),
      ).rejects.toMatchObject({
        code: '23514',
      });
    } finally {
      await store.close();
    }
  } finally {
    await f.close();
  }
});

it('checks enables under the policy row lock and allows editing cards after loopback is disabled', async () => {
  const f = await fixture();
  const owner = 'address-owner';
  let store: Awaited<ReturnType<typeof createCustomProviderStore>> | undefined;
  try {
    await f.pool.query(customProviderSchemaSQL);
    await writeCustomProviderPolicy(f.pool, {
      expectedRevision: 0,
      enabled: true,
      allowLoopback: true,
      updatedBy: 'operator',
    });
    store = await createCustomProviderStore(f.config);
    await expect(
      store.createProvider(owner, { ...input, baseUrl: 'http://169.254.169.254/v1' }),
    ).rejects.toMatchObject({ status: 400, code: 'PROVIDER_BASE_URL_INVALID' });
    const card = await store.createProvider(owner, {
      ...input,
      baseUrl: 'http://[::ffff:127.0.0.7]:3021/v1/',
    });
    expect(card.baseUrl).toBe('http://[::ffff:7f00:7]:3021/v1');
    const admitted = (await store.snapshotAccount(owner, card.id))!;
    expect(admitted).toMatchObject({ providerKind: 'custom', providerConfigId: card.id });
    const blocked = { status: 403, code: 'CUSTOM_PROVIDER_LOOPBACK_DISABLED' };

    const admin = await f.pool.connect();
    let committed = false;
    try {
      await admin.query('BEGIN');
      await writeCustomProviderPolicy(admin, {
        expectedRevision: 1,
        enabled: true,
        allowLoopback: false,
        updatedBy: 'operator',
      });
      const {
        rows: [backend],
      } = await admin.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const enable = store
        .patchProvider(owner, card.id, card.revision, { enabled: true })
        .catch((error: unknown) => error);
      await vi.waitFor(async () => {
        const { rows } = await f.pool.query<{ waiting: boolean }>(
          'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))) AS waiting',
          [backend!.pid],
        );
        expect(rows[0]?.waiting).toBe(true);
      });
      await admin.query('COMMIT');
      committed = true;
      expect(await enable).toMatchObject(blocked);
    } finally {
      if (!committed) await admin.query('ROLLBACK');
      admin.release();
    }

    await expect(store.snapshotAccount(owner, card.id)).rejects.toMatchObject(blocked);
    expect(store.openAccountSnapshot(owner, admitted)).toBe(input.apiKey);
    const [preserved] = await store.listProviders(owner);
    expect(preserved).toMatchObject({ id: card.id, displayName: input.displayName, revision: 1 });

    const reordered = await store.patchProvider(owner, card.id, card.revision, {
      sortOrder: -1,
      defaultImageWatermark: true,
      defaultVideoWatermark: true,
    });
    expect(reordered).toMatchObject({
      baseUrl: card.baseUrl,
      sortOrder: -1,
      enabled: true,
      defaultImageWatermark: true,
      defaultVideoWatermark: true,
      revision: 2,
    });
    const disabled = await store.patchProvider(owner, card.id, reordered.revision, {
      displayName: 'Renamed',
      enabled: false,
    });
    expect(disabled).toMatchObject({
      displayName: 'Renamed',
      baseUrl: card.baseUrl,
      enabled: false,
      revision: 3,
    });
    await expect(
      store.patchProvider(owner, card.id, disabled.revision, { enabled: true }),
    ).rejects.toMatchObject(blocked);
    await expect(
      store.patchProvider(owner, card.id, disabled.revision, { baseUrl: card.baseUrl }),
    ).rejects.toMatchObject(blocked);

    await expect(
      store.putCredential(owner, card.id, disabled.revision, 'next-key'),
    ).rejects.toMatchObject(blocked);
    const baseUrl = 'http://relay.example.com:8080/v2/';
    await expect(
      store.patchProvider(owner, card.id, disabled.revision, { baseUrl, enabled: true }),
    ).rejects.toMatchObject({ status: 400, code: 'PROVIDER_CREDENTIAL_REQUIRED' });
    const moved = await store.putCredential(owner, card.id, disabled.revision, 'next-key', {
      baseUrl,
    });
    expect(moved).toMatchObject({
      baseUrl: 'http://relay.example.com:8080/v2',
      enabled: false,
      revision: 4,
      credentialVersion: 2,
    });
    expect(
      await store.patchProvider(owner, card.id, moved.revision, { enabled: true }),
    ).toMatchObject({
      enabled: true,
      revision: 5,
    });
    const current = await store.snapshotAccount(owner, card.id);
    expect(store.openAccountSnapshot(owner, current!)).toBe('next-key');
    expect(store.openAccountSnapshot(owner, admitted)).toBe(input.apiKey);
  } finally {
    await store?.close();
    await f.close();
  }
});

it('commits one complete endpoint and credential pair across encryption failure and competing writes', async () => {
  const f = await fixture();
  const owner = 'rotation-owner';
  let store: Awaited<ReturnType<typeof createCustomProviderStore>> | undefined;
  try {
    await f.pool.query(customProviderSchemaSQL);
    await writeCustomProviderPolicy(f.pool, {
      expectedRevision: 0,
      enabled: true,
      updatedBy: 'operator',
    });
    store = await createCustomProviderStore(f.config);
    const { id, revision } = await store.createProvider(owner, input);
    const before = await store.recordTest(owner, id, revision, 'PROVIDER_TEST_AUTH_FAILED');
    const snapshot = await store.snapshotAccount(owner, id);
    const broken = await createCustomProviderStore({ ...f.config, masterKey: Buffer.alloc(1) });
    try {
      await expect(
        broken.putCredential(owner, id, revision, 'uncommitted-key', {
          displayName: 'Uncommitted',
          baseUrl: 'https://uncommitted.example/v1',
        }),
      ).rejects.toMatchObject({ code: 'ERR_CRYPTO_INVALID_KEYLEN' });
    } finally {
      await broken.close();
    }
    expect(await store.listProviders(owner)).toEqual([{ ...before, modelCount: 0 }]);
    expect(await store.snapshotAccount(owner, id)).toEqual(snapshot);

    const choices = [
      { displayName: 'A', baseUrl: 'https://a.example/v1', authMode: 'token', apiKey: 'key-a' },
      { displayName: 'B', baseUrl: 'https://b.example/v1', authMode: 'bearer', apiKey: 'key-b' },
    ] as const;
    const writer = store;
    const updates = await Promise.allSettled(
      choices.map(({ apiKey, ...patch }) =>
        writer.putCredential(owner, id, revision, apiKey, patch),
      ),
    );
    expect(updates.filter(({ status }) => status === 'rejected')).toMatchObject([
      { reason: { status: 409, code: 'PROVIDER_REVISION_CONFLICT' } },
    ]);
    const { apiKey, ...winner } =
      choices[updates.findIndex(({ status }) => status === 'fulfilled')]!;
    expect(await store.testTarget(owner, id)).toMatchObject({
      apiKey,
      endpoint: { baseUrl: winner.baseUrl },
      provider: {
        ...winner,
        revision: 2,
        credentialVersion: 2,
        lastTestStatus: null,
        lastTestAt: null,
        lastTestError: null,
      },
    });
    expect(store.openAccountSnapshot(owner, snapshot!)).toBe(input.apiKey);
  } finally {
    await store?.close();
    await f.close();
  }
});

it('serializes the 20-card limit and binds encrypted credentials to the owner, card and version', async () => {
  const f = await fixture();
  const owner = 'limit-owner';
  let store: Awaited<ReturnType<typeof createCustomProviderStore>> | undefined;
  try {
    await f.pool.query(customProviderSchemaSQL);
    await writeCustomProviderPolicy(f.pool, {
      expectedRevision: 0,
      enabled: true,
      updatedBy: 'operator',
    });
    store = await createCustomProviderStore(f.config);
    const acquired = store;
    const results = await Promise.allSettled(
      Array.from({ length: 23 }, (_, index) =>
        acquired.createProvider(owner, {
          ...input,
          displayName: `Relay ${index}`,
          sortOrder: index,
        }),
      ),
    );
    const rejected = results.filter((item) => item.status === 'rejected');
    expect(rejected).toHaveLength(3);
    for (const result of rejected)
      expect(result.reason).toMatchObject({ code: 'PROVIDER_LIMIT_REACHED' });
    const created = await store.listProviders(owner);
    expect(created).toHaveLength(20);
    expect(created.every((item) => item.enabled && item.hasKey && item.masked === '********')).toBe(
      true,
    );
    expect(created.map((item) => item.sortOrder)).toEqual(
      created.map((item) => item.sortOrder).sort((a, b) => a - b),
    );
    expect(JSON.stringify(created)).not.toContain(input.apiKey);
    const { id } = created[0]!;
    await expect(
      store.patchProvider('other-owner', id, 1, { enabled: false }),
    ).rejects.toMatchObject({
      status: 404,
    });
    const snapshot = await store.snapshotAccount(owner, id);
    expect(snapshot).toMatchObject({ providerKind: 'custom', providerConfigId: id });
    expect(store.openAccountSnapshot(owner, snapshot!)).toBe(input.apiKey);
    expect(() => store!.openAccountSnapshot('other-owner', snapshot!)).toThrow(
      'PROVIDER_CREDENTIAL_UNAVAILABLE',
    );
    expect(() =>
      store!.openAccountSnapshot(owner, { ...snapshot!, providerConfigId: randomUUID() }),
    ).toThrow('PROVIDER_CREDENTIAL_UNAVAILABLE');
    expect(() => store!.openAccountSnapshot(owner, { ...snapshot!, credentialVersion: 2 })).toThrow(
      'PROVIDER_CREDENTIAL_UNAVAILABLE',
    );
    const { rows } = await f.pool.query<{ ciphertext: Buffer }>(
      'SELECT ciphertext FROM mio_custom_provider_configs WHERE id=$1',
      [id],
    );
    expect(rows[0]!.ciphertext.includes(input.apiKey)).toBe(false);
    expect(
      await store.patchProvider(owner, id, 1, { enabled: false, defaultImageWatermark: true }),
    ).toMatchObject({
      revision: 2,
      credentialVersion: 1,
      enabled: false,
      defaultImageWatermark: true,
    });
    await expect(store.putCredential(owner, id, 1, 'new-secret')).rejects.toMatchObject({
      status: 409,
      code: 'PROVIDER_REVISION_CONFLICT',
    });
    expect(await store.putCredential(owner, id, 2, 'new-secret')).toMatchObject({
      revision: 3,
      credentialVersion: 2,
    });
    expect(await store.snapshotAccount(owner, id)).toBeNull();
    await store.patchProvider(owner, id, 3, { enabled: true });
    expect((await store.getChatCredential(owner, id, 2)).apiKey).toBe('new-secret');
    await expect(store.getChatCredential(owner, id, 1)).rejects.toMatchObject({
      code: 'PROVIDER_CREDENTIAL_UNAVAILABLE',
    });
  } finally {
    await store?.close();
    await f.close();
  }
});

it('maintains case-sensitive model identity, per-card defaults, active pointers and pending presets', async () => {
  const f = await fixture();
  const owner = 'model-owner';
  let store: Awaited<ReturnType<typeof createCustomProviderStore>> | undefined;
  try {
    await f.pool.query(customProviderSchemaSQL);
    await writeCustomProviderPolicy(f.pool, {
      expectedRevision: 0,
      enabled: true,
      updatedBy: 'operator',
    });
    store = await createCustomProviderStore(f.config);
    const first = await store.createProvider(owner, input);
    const second = await store.createProvider(owner, { ...input, displayName: 'Second relay' });
    const { model: initial } = await store.createModel(owner, first.id, {
      rawModelId: 'relay/Text-v1',
      usage: 'chat',
      isDefault: true,
    });
    expect(initial).toMatchObject({
      driver: 'openai-responses',
      declarationVersion: 1,
      isDefault: true,
      capabilityMetadata: {
        contextWindow: 128000,
        maxOutputTokens: 8192,
        inputModalities: ['text'],
      },
    });
    const { model: sibling } = await store.createModel(owner, first.id, {
      rawModelId: 'relay/text-v1',
      usage: 'chat',
      isDefault: true,
    });
    await expect(
      store.createModel(owner, first.id, {
        rawModelId: 'relay/Text-v1',
        usage: 'chat',
        isDefault: true,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_MODEL_ALREADY_EXISTS' });
    expect(
      (await store.listModels(owner, first.id))
        .filter((model) => model.isDefault)
        .map((model) => model.modelKey),
    ).toEqual([sibling.modelKey]);
    const { model: edited } = await store.patchModel(owner, first.id, initial.modelKey, {
      vision: true,
      contextWindow: 200000,
      maxOutputTokens: 16000,
    });
    expect(edited).toMatchObject({
      modelRef: initial.modelRef,
      declarationVersion: 2,
      isDefault: false,
      capabilityMetadata: {
        contextWindow: 200000,
        maxOutputTokens: 16000,
        inputModalities: ['text', 'image'],
      },
    });
    expect(await store.findModel('someone-else', initial.modelKey)).toBeNull();
    expect(await store.findModel(owner, initial.modelKey)).toMatchObject({
      provider: { id: first.id },
      model: edited,
    });
    await expect(
      store.createModel(owner, second.id, {
        rawModelId: 'image-only',
        usage: 'image',
        operation: 'image.outpaint',
        driver: 'kling-images',
        isDefault: true,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'MODEL_USAGE_UNSUPPORTED' });
    await store.createModel(owner, second.id, {
      rawModelId: 'expansion',
      usage: 'image',
      operation: 'image.outpaint',
      driver: 'kling-images',
    });
    const { model: music } = await store.createModel(owner, second.id, {
      rawModelId: 'song',
      usage: 'music',
      isDefault: true,
    });
    expect(music).toMatchObject({ isDefault: true, driver: 'adapter-pending' });
    await store.createModel(owner, second.id, {
      rawModelId: 'agent',
      usage: 'chat',
      isDefault: true,
    });
    expect(await store.activeDefaults(owner)).toEqual(
      expect.arrayContaining([
        { usage: 'chat', providerKind: 'custom', providerId: second.id },
        { usage: 'music', providerKind: 'custom', providerId: second.id },
      ]),
    );
    expect(
      (await store.listModels(owner, first.id)).find((model) => model.modelKey === sibling.modelKey)
        ?.isDefault,
    ).toBe(true);
    const original = randomUUID();
    await store.writeOneLinkDefault(owner, 'chat', original, true);
    await writeCustomProviderPolicy(f.pool, {
      expectedRevision: 1,
      enabled: false,
      updatedBy: 'operator',
    });
    await store.deleteProvider(owner, second.id);
    expect(await store.activeDefaults(owner)).toEqual([
      { usage: 'chat', providerKind: 'onelink', providerId: original },
    ]);
    expect((await store.listAllModels(owner)).every((model) => model.providerId === first.id)).toBe(
      true,
    );
    expect(await store.snapshotAccount(owner, first.id)).toBeNull();
  } finally {
    await store?.close();
    await f.close();
  }
});
