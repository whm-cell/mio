import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseLegacyJsonl } from '../../scripts/service/legacy-migration/extract-format.ts';
import { transformLegacySnapshot } from '../../scripts/service/legacy-migration/transform.ts';
import { migrationFixture, syntheticCipher, time, timestamps } from './transform-fixtures.ts';

describe('legacy migration JSONL v1', () => {
  it('rejects a version mismatch, duplicate keys, extra credential fields and damaged files', () => {
    const input = migrationFixture();
    const ownerId = input.user();
    const valid = input.jsonl();
    expect(parseLegacyJsonl(valid + '\r\n')).toHaveLength(1);
    expect(() => parseLegacyJsonl(valid.replace('"version":1', '"version":2'))).toThrow(
      'INVALID_FIELD',
    );
    expect(() => parseLegacyJsonl(valid.replace('"version":1', '"version":2,"version":1'))).toThrow(
      'DUPLICATE_JSON_KEY',
    );
    expect(() => parseLegacyJsonl(valid + '\n\n')).toThrow('INVALID_JSON');
    expect(() =>
      parseLegacyJsonl(valid.replace('"nickname":', '"password_hash":"invalid","nickname":')),
    ).toThrow('INVALID_FIELD');
    input.add('storageObject', {
      ownerId,
      relativePath: 'nested/../fixture.png',
      filename: 'fixture.png',
      sizeBytes: 2,
      contentType: 'image/png',
      createdAt: time('storage_objects.created_at'),
    });
    expect(() => input.plan()).toThrow('relativePath');
  });

  it('binds each field to its verified domain and normalizes writer-specific times without truncation', () => {
    const input = migrationFixture();
    const ownerId = input.user({
      createdAt: time('users.created_at', '2026-11-23T12:28:26.123456', 'shanghai-naive'),
      updatedAt: time('users.updated_at', '2026-11-23T04:29:02.120', 'utc-naive'),
    });
    const file = input.media(ownerId, 'sample.png', 'image/png');
    input.result(ownerId, {
      assetId: file.assetId,
      completedAt: time('asset_outputs.completed_at', '2026-11-23T12:35:59.325671+08:00'),
    });
    const plan = input.plan();
    expect(plan.users[0]).toMatchObject({
      createdAt: '2026-11-23T04:28:26.123456Z',
      updatedAt: '2026-11-23T04:29:02.120000Z',
    });
    expect(plan.history[0]?.completedAt).toBe('2026-11-23T04:35:59.325671Z');
    const base = input.jsonl();
    expect(() => parseLegacyJsonl(base.replace('users.created_at', 'users.updated_at'))).toThrow(
      'TIMESTAMP_SOURCE_MISMATCH',
    );
    expect(() =>
      parseLegacyJsonl(base.replace('asset_outputs.completed_at', 'creation_outputs.completed_at')),
    ).toThrow('TIMESTAMP_SOURCE_MISMATCH');
    expect(() =>
      parseLegacyJsonl(base.replace('asset_outputs.completed_at', 'asset_outputs.created_at')),
    ).toThrow('UNVERIFIED_COMPLETION_COLUMN');
    expect(() => parseLegacyJsonl(base.replace('2026-11-23T12:28', '2026-02-30T12:28'))).toThrow(
      'INVALID_TIMESTAMP',
    );
    const unknown = migrationFixture();
    unknown.user({ createdAt: time('users.created_at', null, 'unknown') });
    expect(() => unknown.plan()).toThrow('REQUIRED_TIMESTAMP_UNKNOWN');
  });
});

describe('legacy identity and placement facts', () => {
  it('preserves accounts and deterministically picks the newest tested enabled OneLink config', () => {
    const input = migrationFixture();
    const syntheticPhone = '13' + '0'.repeat(9);
    const syntheticOpenid = 'fixture-' + randomUUID();
    const ownerId = input.user({
      nickname: '保留昵称',
      displayId: 'fixture-display',
      phone: syntheticPhone,
      wechatOpenid: syntheticOpenid,
    });
    const disabledId = input.user({ isActive: false, phone: '13****0000' });
    const config = {
      ownerId,
      providerType: 'OneLink',
      ...timestamps('provider_configs'),
      cipher: syntheticCipher(),
    };
    input.add('provider', {
      ...config,
      enabled: false,
      lastTestedAt: time('provider_configs.last_tested_at', '2026-11-28T17:00:00+08:00'),
    });
    input.add('provider', {
      ...config,
      enabled: true,
      lastTestedAt: time('provider_configs.last_tested_at', '2026-11-25T09:00:00+08:00'),
    });
    const selected = input.add('provider', {
      ...config,
      enabled: true,
      defaultVideoWatermark: true,
      lastTestedAt: time('provider_configs.last_tested_at', '2026-11-26T09:00:00+08:00'),
    });
    input.add('provider', { ownerId, providerType: 'other', enabled: true });
    const { plan } = input;
    expect(() => plan()).toThrow('WECHAT_APP_ID_REQUIRED');
    const options = { wechatAppId: 'fixture-app' };
    const mapped = plan(options);
    expect(mapped.users.find((row) => row.id === ownerId)).toMatchObject({
      name: '保留昵称',
      displayId: 'fixture-display',
      phoneNumber: '+86' + syntheticPhone,
      phoneNumberVerified: true,
      disabled: false,
      email: 'phone-' + ownerId + '@auth.mio.invalid',
      wechat: {
        appId: options.wechatAppId,
        openid: syntheticOpenid,
        accountId: JSON.stringify([options.wechatAppId, syntheticOpenid]),
      },
    });
    expect(mapped.users.find((row) => row.id === disabledId)).toMatchObject({
      phoneNumber: null,
      phoneNumberVerified: false,
      disabled: true,
      disabledAt: null,
    });
    expect(mapped.providers).toMatchObject([
      {
        sourceId: selected,
        enabled: true,
        defaultVideoWatermark: true,
        lastTestedAt: '2026-11-26T01:00:00.000000Z',
      },
    ]);
    expect(mapped.sourceRecords).toHaveLength(6);
    const report = JSON.stringify(mapped.report);
    for (const secret of [syntheticPhone, syntheticOpenid, config.cipher.ciphertext])
      expect(report).not.toContain(secret);
  });

  it('balances independent file facts, deleted and unknown-time outputs, and exclusions', () => {
    const input = migrationFixture();
    const ownerId = input.user();
    const sessionId = input.add('workbenchSession', { ownerId, name: '旧创作会话' });
    const shotId = input.add('workbenchShot', { ownerId, sessionId, name: '旧创作镜头' });
    const source = { domain: 'workbench', sessionId, shotId };
    for (const [ext, type] of [
      ['png', 'image'],
      ['mp4', 'video'],
      ['mp3', 'audio'],
    ] as const) {
      const { assetId } = input.media(ownerId, 'live.' + ext, type + '/' + ext);
      input.result(ownerId, { source, assetId, mediaType: type });
    }
    const dead = input.media(ownerId, 'deleted.png', 'image/png', { deleted: true });
    const tombstone = input.result(ownerId, {
      source,
      assetId: dead.assetId,
      deleted: true,
      outputKind: 'unknown',
    });
    const missing = input.media(ownerId, 'missing.png', 'image/png', { missing: true });
    input.result(ownerId, { source, assetId: missing.assetId });
    input.result(ownerId, { source, state: 'failed', deleted: true });
    input.result(ownerId, { source, state: 'pending', deleted: true });
    input.result(ownerId, { source, mediaType: 'text', deleted: true });
    input.media(ownerId, 'unreferenced.png', 'image/png');
    input.media(ownerId, 'derived.png', 'image/png', { derived: true });
    input.media(ownerId, 'drift.png', 'image/png', { drifted: true });
    const orphan = input.file('fixture-private-path/unregistered.bin', 'orphan');
    const plan = input.plan();
    expect(plan.report.placements).toEqual({
      expected: 9,
      history: 3,
      tombstones: 1,
      projectUploads: 0,
      certifiedMaterials: 0,
      residual: 5,
      excludedResults: 3,
    });
    expect(plan.report.files).toMatchObject({
      inventory: { count: 8 },
      retained: { count: 3 },
      drifted: { count: 1 },
      retired: { count: 2 },
      unreferenced: { count: 1 },
      orphan: { count: 1, bytes: orphan.sizeBytes, entries: [{ sizeBytes: orphan.sizeBytes }] },
      missing: [{ sizeBytes: 22 }],
    });
    expect(plan.history.find((row) => row.sourceId === tombstone)).toMatchObject({
      producerKind: 'workbench',
      state: 'purged',
      assetId: null,
      completedAt: null,
    });
    expect(plan.history.filter((row) => row.state === 'active')).toHaveLength(3);
    for (const history of plan.history.filter((row) => row.state === 'active'))
      expect(history).toMatchObject({
        sourceDeleted: true,
        completedAt: null,
        producerKind: 'workbench',
        contextType: 'workbench',
        projectId: null,
        contextId: null,
        sourceSnapshot: { sessionName: '旧创作会话', shotName: '旧创作镜头' },
      });
    expect(plan.assets.every((row) => row.aliases.length === 1)).toBe(true);
    expect(JSON.stringify(plan.report)).not.toMatch(/fixture-private-path|旧创作会话|旧创作镜头/);
    const reversed = transformLegacySnapshot(
      parseLegacyJsonl(input.jsonl()).reverse(),
      [...input.files].reverse(),
    );
    expect(reversed).toEqual(plan);
  });

  it('keeps historical v1 digests for absent or empty input facts and rejects non-UUID slots', () => {
    const input = migrationFixture();
    const ownerId = input.user();
    const asset = input.media(ownerId, 'legacy-original.png', 'image/png');
    const sessionId = input.add('workbenchSession', { ownerId, name: '旧会话' });
    const sourceId = input.result(ownerId, {
      source: { domain: 'workbench', sessionId },
      assetId: asset.assetId,
    });
    // Normalized by the baseline v1 reader before optional workbench facts were introduced.
    const sourceDigest = '19b132dd665086ddfd452a7ef871532593caf674426631661c188921244247bc';
    const baseline = input.plan();
    expect(baseline.sourceRecords).toContainEqual({ kind: 'result', sourceId, sourceDigest });
    expect(baseline.history[0]).toMatchObject({ sourceId, sourceDigest });
    const row = input.rows.find(({ data }) => data.id === sourceId)!;
    row.data.inputAssetIds = [];
    row.data.modelRef = null;
    expect(input.plan()).toEqual(baseline);
    row.data.inputAssetIds = ['https://example.invalid/reference.png'];
    expect(() => input.plan()).toThrow('INVALID_FIELD line 5.result.inputAssetIds[0]');
    row.data.inputAssetIds = [];
    const legacyRef = 'onelink:image:vendor/' + 'x'.repeat(249);
    row.data.modelRef = legacyRef;
    expect(input.plan().history[0]!.sourceSnapshot).toHaveProperty('modelRef', legacyRef);
    row.data.modelRef = legacyRef + 'x';
    expect(() => input.plan()).toThrow('INVALID_FIELD line 5.result.modelRef');
  });

  it('retains only confirmed same-owner input originals and records unresolved source facts', () => {
    const input = migrationFixture();
    const ownerId = input.user();
    const other = input.user();
    const original = input.media(ownerId, 'original.png', 'image/png');
    const reference = input.media(ownerId, 'real-reference.png', 'image/png');
    const foreign = input.media(other, 'unrelated-reference.png', 'image/png');
    const missing = input.media(ownerId, 'missing-reference.png', 'image/png', { missing: true });
    const unknownId = input.id();
    const sessionId = input.add('workbenchSession', { ownerId, name: '可确认来源' });
    const sourceId = input.result(ownerId, {
      source: { domain: 'workbench', sessionId },
      assetId: original.assetId,
      inputAssetIds: [reference.assetId, foreign.assetId, unknownId, missing.assetId],
    });
    const result = input.plan();
    expect(result.history).toHaveLength(1);
    expect(result.history[0]).toMatchObject({
      sourceId,
      inputAssetIds: [reference.storageObjectId],
      sourceSnapshot: { inputAssetIds: [reference.storageObjectId] },
    });
    expect(result.history[0]!.sourceSnapshot).not.toHaveProperty('modelRef');
    expect(result.assets.map(({ sourceId }) => sourceId)).toEqual([
      original.storageObjectId,
      reference.storageObjectId,
    ]);
    expect(result.report.residuals).toEqual(
      expect.arrayContaining([
        { code: 'WORKBENCH_INPUT_UNCONFIRMED', sourceId, field: foreign.assetId },
        { code: 'WORKBENCH_INPUT_UNCONFIRMED', sourceId, field: unknownId },
        expect.objectContaining({ code: 'FILE_MISSING', sourceId: missing.assetId }),
      ]),
    );
  });

  it('shares one physical asset only for explicitly proven aliases of one storage record', () => {
    const input = migrationFixture();
    const ownerId = input.user();
    const stored = input.media(ownerId, 'shared.png', 'image/png');
    const secondAlias = input.add('asset', { ownerId, storageObjectId: stored.storageObjectId });
    const firstResult = input.result(ownerId, { assetId: stored.assetId });
    const secondResult = input.result(ownerId, { assetId: secondAlias });
    const plan = input.plan();
    expect(plan.assets).toHaveLength(1);
    expect(plan.assets[0]?.aliases.map(({ sourceId }) => sourceId)).toEqual([
      stored.assetId,
      secondAlias,
    ]);
    expect(plan.history.map(({ sourceId, assetId }) => [sourceId, assetId])).toEqual([
      [firstResult, stored.storageObjectId],
      [secondResult, stored.storageObjectId],
    ]);
    expect(plan.report.files).toMatchObject({ inventory: { count: 1 }, retained: { count: 1 } });
  });

  it('never guesses identity from paths or permits an alias from another owner', () => {
    const input = migrationFixture();
    const ownerId = input.user();
    const second = input.user();
    const asset = input.media(ownerId, 'same.png', 'image/png');
    input.add('asset', { ownerId: second, storageObjectId: asset.storageObjectId });
    expect(() => input.plan()).toThrow('ASSET_OBJECT_BINDING');
    input.rows.pop();
    input.media(ownerId, 'same.png', 'image/png');
    expect(() => input.plan()).toThrow(/DUPLICATE_(STORAGE_PATH|SOURCE_IDENTITY)/);
  });

  it('requires the owning account before admitting a declared deleted output to its history', () => {
    const input = migrationFixture();
    const owner = input.user();
    const other = input.user();
    const deleted = input.media(other, 'old-deleted.png', 'image/png', { deleted: true });
    input.result(owner, { assetId: deleted.assetId, deleted: true });
    expect(() => input.plan()).toThrow('ASSET_OWNER_BINDING');
  });
});
