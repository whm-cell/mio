import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { registerAssetHistory } from '../../src/asset-library/history.ts';
import type { HistoryRegistration } from '../../src/asset-library/contracts.ts';
import { createAssetLibraryService } from '../../src/asset-library/service.ts';
import { defaultAssetName, assetNameDay } from '../../src/asset-library/naming.ts';
import {
  handoffAssetBootstrap,
  replaceBusinessAssetReference,
  businessAssetReferences,
} from '../../src/asset-library/references.ts';
import { libraryFixture } from './fixture.ts';

it('H05: concurrent registration deduplicates and purged production identities never revive', async () => {
  const f = await libraryFixture();
  const first = await f.history();
  const replay = await Promise.all(
    Array.from({ length: 5 }, () =>
      f.transaction((client) => registerAssetHistory(client, first.input)),
    ),
  );
  expect(replay).toEqual(
    Array.from({ length: 5 }, () => ({ historyId: first.historyId, state: 'active' })),
  );
  expect((await f.pool.query('SELECT count(*) FROM mio_asset_history')).rows[0].count).toBe('1');
  expect(
    (await f.pool.query('SELECT last_value FROM mio_asset_name_counters')).rows[0].last_value,
  ).toBe('1');
  await f.transaction(async (client) => {
    await client.query("UPDATE mio_asset_history SET state='purged',asset_id=NULL WHERE id=$1", [
      first.historyId,
    ]);
    await client.query(
      "DELETE FROM mio_asset_holders WHERE holder_type='history' AND holder_id=$1",
      [first.historyId],
    );
  });
  const purged = await f.transaction((client) => registerAssetHistory(client, first.input));
  expect(purged).toEqual({ historyId: first.historyId, state: 'purged' });
  expect((await f.call('/api/v1/asset-history').then((r) => r.json())).items).toEqual([]);
  expect(
    (await f.pool.query("SELECT * FROM mio_asset_holders WHERE holder_type='history'")).rows,
  ).toEqual([]);
});

it('H09-H10: completion ordering, microsecond ties and legacy null pagination are stable and isolated', async () => {
  const f = await libraryFixture();
  const context = { projectId: randomUUID(), contextType: 'canvas', contextId: randomUUID() };
  const times = [
    '2026-11-28T10:00:00.000001Z',
    '2026-11-28T13:00:00.000001Z',
    '2026-11-28T13:00:00.000002Z',
    '2026-11-28T13:00:00.000002Z',
  ];
  const histories = [];
  for (const time of times) histories.push(await f.history({ completedAt: time, context }));
  const nullA = await f.history({ context });
  const nullB = await f.history({ context });
  // U5 historical import is the sole nullable-time path; online registration remains non-null typed.
  await f.pool.query('UPDATE mio_asset_history SET completed_at=NULL WHERE id=ANY($1::uuid[])', [
    [nullA.historyId, nullB.historyId],
  ]);
  await f.history({ ownerId: f.otherId });
  const expected = [histories[3]!, histories[2]!, histories[1]!, histories[0]!, nullB, nullA].map(
    (h) => h.historyId,
  );
  const actual: string[] = [];
  let cursor: string | null = null;
  let firstCursor = '';
  do {
    const response = await f.call(
      `/api/v1/asset-history?limit=2${cursor === null ? '' : `&cursor=${cursor}`}`,
    );
    expect(response.status).toBe(200);
    const page = await response.json();
    actual.push(...page.items.map((item: { historyId: string }) => item.historyId));
    cursor = page.nextCursor;
    if (!firstCursor && cursor) firstCursor = cursor;
  } while (cursor !== null);
  expect(actual).toEqual(expected);
  const scoped = await f.service.contextHistory(
    f.actor,
    { mediaType: null, cursor: null, limit: 100 },
    context,
  );
  expect(scoped.items.map((row) => row.historyId)).toEqual(expected);
  expect(
    (await f.call(`/api/v1/asset-history?cursor=${firstCursor}`, undefined, 'other')).status,
  ).toBe(400);
  expect((await f.call(`/api/v1/asset-history?mediaType=video&cursor=${firstCursor}`)).status).toBe(
    400,
  );
  const imagePage = await f
    .call('/api/v1/asset-history?mediaType=image&limit=100')
    .then((r) => r.json());
  expect(imagePage.items.map((item: { historyId: string }) => item.historyId)).toEqual(expected);
  expect(
    imagePage.items.slice(-2).map((item: { completedAt: string | null }) => item.completedAt),
  ).toEqual([null, null]);
});

it('projects metadata from the same three history queries and hides it when an original is unavailable', async () => {
  const f = await libraryFixture();
  const ready = await f.history({ assetId: await f.asset(f.ownerId, 'image/tiff') });
  const claimed = await f.history();
  await f.pool.query(
    `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state)
     SELECT raw_key,owner_id,'deleting' FROM mio_assets WHERE id=$1`,
    [claimed.input.assetId],
  );
  const query = vi.spyOn(f.pool, 'query');
  const response = await f.call('/api/v1/asset-history');
  expect(response.status).toBe(200);
  expect((await response.json()).items).toMatchObject([
    {
      historyId: claimed.historyId,
      available: false,
      contentType: null,
      size: null,
      preview: null,
    },
    { historyId: ready.historyId, available: true, contentType: 'image/tiff', size: 42 },
  ]);
  expect(query).toHaveBeenCalledTimes(3);
  query.mockRestore();
});

it('batches only missing audio voices on the requested page and projects them without writes', async () => {
  const f = await libraryFixture();
  const context = { projectId: randomUUID(), contextType: 'canvas', contextId: randomUUID() };
  const audio = async (overrides: Partial<HistoryRegistration>) => {
    const { input } = await f.history({
      producerKind: 'audio',
      mediaType: 'audio',
      assetId: overrides.assetId ?? (await f.asset(f.ownerId, 'audio/mpeg')),
      context,
      sourceSnapshot: {},
      ...overrides,
    });
    return input;
  };
  const tts = await audio({ sourceSnapshot: { text: '工作台配音' } });
  const clone = await audio({ sourceSnapshot: { kind: 'clone', voiceSnapshot: { name: ' ' } } });
  const mismatch = await audio({ sourceSnapshot: { kind: 'tts' } });
  const blank = await audio({});
  const malformed = await audio({ businessTaskId: 'legacy' });
  const fresh = await audio({ sourceSnapshot: { voiceSnapshot: { name: '已有音色' } } });
  const edit = await audio({
    producerKind: 'compute.media',
    businessTaskId: tts.businessTaskId,
    assetId: tts.assetId,
    sourceSnapshot: { operation: 'audio.trim' },
  });
  const ttsVoice = { name: '原声音色', source: 'system' };
  const cloneVoice = { name: '复刻音色', source: 'voice_cloning' };
  const read = vi.fn(
    async () =>
      new Map([
        [tts.businessTaskId, { assetId: tts.assetId, voiceSnapshot: ttsVoice }],
        [clone.businessTaskId, { assetId: clone.assetId, voiceSnapshot: cloneVoice }],
        [mismatch.businessTaskId, { assetId: randomUUID(), voiceSnapshot: ttsVoice }],
        [
          blank.businessTaskId,
          { assetId: blank.assetId, voiceSnapshot: { name: ' ', source: null } },
        ],
      ]),
  );
  const service = createAssetLibraryService(
    f.store,
    f.objects,
    false,
    false,
    undefined,
    undefined,
    read,
  );
  f.service.history = service.history;
  await f.history();
  const images = await f.call('/api/v1/asset-history?mediaType=image');
  expect(images.status).toBe(200);
  expect(read).not.toHaveBeenCalled();
  const path = '/api/v1/asset-history?mediaType=audio';
  const first = await f.call(path + '&limit=3');
  expect(first.status).toBe(200);
  expect((await first.json()).items).toHaveLength(3);
  expect(read).not.toHaveBeenCalled();
  const response = await f.call(path);
  expect(response.status).toBe(200);
  const { items } = await response.json();
  const ids = [blank, mismatch, clone, tts].map((input) => input.businessTaskId);
  expect(read).toHaveBeenCalledExactlyOnceWith(f.ownerId, ids);
  expect(items.map((item: { sourceSnapshot: unknown }) => item.sourceSnapshot)).toEqual([
    edit.sourceSnapshot,
    fresh.sourceSnapshot,
    malformed.sourceSnapshot,
    blank.sourceSnapshot,
    mismatch.sourceSnapshot,
    { ...clone.sourceSnapshot, voiceSnapshot: cloneVoice },
    { ...tts.sourceSnapshot, voiceSnapshot: ttsVoice },
  ]);
  read.mockClear();
  const scoped = await service.contextHistory(
    f.actor,
    { mediaType: 'audio', limit: 20, cursor: null },
    context,
  );
  expect(scoped.items).toEqual(items);
  expect(read).toHaveBeenCalledExactlyOnceWith(f.ownerId, ids);
  const stored = await f.pool.query(
    'SELECT source_snapshot FROM mio_asset_history WHERE owner_id=$1 AND producer_kind=$2 AND business_task_id=ANY($3) ORDER BY history_seq',
    [f.ownerId, 'audio', [tts.businessTaskId, clone.businessTaskId]],
  );
  expect(stored.rows.map((row) => row.source_snapshot)).toEqual([
    tts.sourceSnapshot,
    clone.sourceSnapshot,
  ]);
});

it('H07/H11: upload and source removal do not create extra histories or hide snapshots', async () => {
  const f = await libraryFixture();
  await f.asset();
  expect((await f.call('/api/v1/asset-history').then((r) => r.json())).items).toEqual([]);
  const context = { projectId: randomUUID(), contextType: 'role', contextId: randomUUID() };
  const first = await f.history({ context });
  await f.pool.query('UPDATE mio_asset_history SET source_deleted=true WHERE id=$1', [
    first.historyId,
  ]);
  const query = { mediaType: null, cursor: null, limit: 20 } as const;
  const global = await f.service.history(f.actor, query);
  const scoped = await f.service.contextHistory(f.actor, query, context);
  expect(global.items).toEqual(scoped.items);
  expect(global.items[0]).toMatchObject({
    historyId: first.historyId,
    sourceDeleted: true,
    sourceSnapshot: { name: '角色甲' },
  });
  await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [first.historyId],
  });
  expect((await f.service.history(f.actor, query)).items).toEqual([]);
  expect((await f.service.contextHistory(f.actor, query, context)).items).toEqual([]);
});

it('allocates owner-local UTC+8 names atomically, falls back for symbols and never inherits edit prompts', async () => {
  const f = await libraryFixture();
  expect(assetNameDay('2026-11-27T16:00:00Z')).toBe('20261128');
  expect(assetNameDay('2026-11-27T15:59:59Z')).toBe('20261127');
  expect(defaultAssetName(' /\\\n\t\u0000', '抽帧', '20261128', '1', 'png')).toBe(
    '抽帧_20261128_1.png',
  );
  expect(defaultAssetName('!@#$%^', '生图', '20261128', '2', 'png')).toBe('生图_20261128_2.png');
  expect(defaultAssetName('😀星空 /猫咪好', '生图', '20261128', '3', 'png')).toBe(
    '星空猫咪_20261128_3.png',
  );
  expect(defaultAssetName('___一二三四', '生图', '20261128', '4', 'png')).toBe(
    '一二三四_20261128_4.png',
  );
  const first = await f.history({ completedAt: '2026-11-27T16:00:00Z', displayPrompt: null });
  const batch = await Promise.all(
    Array.from({ length: 5 }, () =>
      f.history({
        completedAt: '2026-11-27T16:00:00Z',
        displayPrompt: '山河/ \n风景',
      }),
    ),
  );
  const edited = await f.history({
    outputKind: 'edit',
    displayPrompt: 'DO NOT INHERIT',
    sourceLabel: '编辑',
  });
  const nextDay = await f.history({ completedAt: '2026-11-28T16:00:00Z' });
  const other = await f.history({ ownerId: f.otherId });
  const rows = (await f.pool.query('SELECT id,display_name,display_prompt FROM mio_asset_history'))
    .rows;
  const byId = new Map(rows.map((row) => [row.id, row]));
  expect(byId.get(first.historyId).display_name).toBe('生图_20261128_1.png');
  expect(
    batch
      .map((row) => Number(byId.get(row.historyId).display_name.split('_')[2].split('.')[0]))
      .sort(),
  ).toEqual([2, 3, 4, 5, 6]);
  expect(byId.get(edited.historyId)).toMatchObject({
    display_prompt: null,
    display_name: '编辑_20261128_7.png',
  });
  expect(byId.get(nextDay.historyId).display_name).toBe('一只可爱_20261129_1.png');
  expect(byId.get(other.historyId).display_name).toBe('一只可爱_20261128_1.png');
});

it.each([
  ['VIDEO/MP4', 'video', 'mp4'],
  ['Image/PNg', 'image', 'png'],
  ['AuDiO/MpEg', 'audio', 'mp3'],
] as const)(
  'uses case-insensitive MIME for default naming and history previews: %s',
  async (contentType, mediaType, extension) => {
    const f = await libraryFixture();
    const assetId = await f.asset(f.ownerId, contentType);
    const history = await f.history({ assetId, mediaType });
    const response = await f.call('/api/v1/asset-history');
    expect(response.status).toBe(200);
    expect((await response.json()).items).toEqual([
      expect.objectContaining({
        historyId: history.historyId,
        assetId,
        contentType,
        size: 42,
        available: true,
        displayName: `一只可爱_20261128_1.${extension}`,
        preview: expect.objectContaining({
          originalUrl: expect.stringContaining(`/mio/raw/${assetId}/`),
        }),
      }),
    ]);
    expect(
      (await f.pool.query('SELECT content_type FROM mio_assets WHERE id=$1', [assetId])).rows,
    ).toEqual([{ content_type: contentType }]);
  },
);

it.each(['VIDEO/MP4', 'Image/PNg', 'AuDiO/MpEg'])(
  'resolves a saved business reference without history for a legal mixed-case MIME: %s',
  async (contentType) => {
    const f = await libraryFixture();
    const assetId = await f.upload(contentType);
    const context = await f.canvas();
    await f.transaction((client) =>
      replaceBusinessAssetReference(client, f.ownerId, {
        context,
        positionId: 'node/output',
        assetIds: [assetId],
      }),
    );
    const response = await f.call('/api/v1/assets/resolve', {
      assetIds: [assetId],
      canvasId: context.id,
    });
    expect(response.status).toBe(200);
    expect((await response.json()).assets).toEqual([
      expect.objectContaining({
        assetId,
        contentType,
        available: true,
        originalUrl: expect.stringContaining(`/mio/raw/${assetId}/`),
        downloadUrl: expect.stringContaining(`/mio/raw/${assetId}/`),
      }),
    ]);
    expect((await f.pool.query('SELECT id FROM mio_asset_history')).rows).toEqual([]);
  },
);

it('L01-L05/L14: deleting history transfers only its hold and saved positions still re-sign after tombstoning', async () => {
  const f = await libraryFixture();
  const first = await f.history({
    mediaType: 'audio',
    transcript: '逐字稿',
    assetId: await f.asset(f.ownerId, 'audio/mpeg'),
    durationSeconds: 0,
  });
  const context = await f.canvas();
  const siblingContext = await f.drama();
  await f.transaction(async (client) => {
    await replaceBusinessAssetReference(client, f.ownerId, {
      context,
      positionId: 'node/version/0',
      assetIds: [first.input.assetId],
    });
    await replaceBusinessAssetReference(client, f.ownerId, {
      context,
      positionId: 'node/version/1',
      assetIds: [first.input.assetId],
    });
    await replaceBusinessAssetReference(client, f.ownerId, {
      context: siblingContext,
      positionId: 'shot/current',
      assetIds: [first.input.assetId],
    });
    await handoffAssetBootstrap(client, f.ownerId, [first.input.assetId]);
    expect(await businessAssetReferences(client, f.ownerId, context)).toHaveLength(2);
  });
  const before = await f
    .call('/api/v1/assets/resolve', { assetIds: [first.input.assetId] })
    .then((r) => r.json());
  expect(before.assets[0]).toMatchObject({
    available: true,
    transcript: '逐字稿',
    durationSeconds: 0,
  });
  expect(before.assets[0].originalUrl).toContain('inline=');
  expect(before.assets[0].downloadUrl).toContain('attachment=');
  const requestId = randomUUID();
  const body = { requestId, historyIds: [first.historyId] };
  const deleted = await f.call('/api/v1/asset-history/deletions', body);
  expect(deleted.status).toBe(200);
  const receipt = await deleted.json();
  expect(await f.call('/api/v1/asset-history/deletions', body).then((r) => r.json())).toEqual(
    receipt,
  );
  expect(
    (await f.call('/api/v1/asset-history/deletions', { requestId, historyIds: [randomUUID()] }))
      .status,
  ).toBe(409);
  const holderTypes = (
    await f.pool.query('SELECT holder_type FROM mio_asset_holders WHERE asset_id=$1', [
      first.input.assetId,
    ])
  ).rows;
  expect(holderTypes.filter((row) => row.holder_type === 'recycle_batch')).toHaveLength(1);
  expect(
    holderTypes.filter((row) => row.holder_type === 'history' || row.holder_type === 'asset'),
  ).toHaveLength(0);
  expect(
    (
      await f.pool.query(
        'SELECT used_bytes,object_count FROM mio_storage_usage WHERE owner_id=$1',
        [f.ownerId],
      )
    ).rows[0],
  ).toMatchObject({ used_bytes: '42', object_count: '1' });
  const resolve = (extra: object = {}, cookie = 'owner') =>
    f
      .call(
        '/api/v1/assets/resolve',
        {
          assetIds: [first.input.assetId],
          ...extra,
        },
        cookie,
      )
      .then((r) => r.json());
  expect((await resolve()).assets[0]).toEqual({ assetId: first.input.assetId, available: false });
  expect((await resolve({ canvasId: randomUUID() })).assets[0].available).toBe(false);
  expect((await resolve({ canvasId: context.id }, 'other')).assets[0].available).toBe(false);
  expect((await resolve({ canvasId: context.id })).assets[0].available).toBe(true);
  expect(
    (
      await f.call('/api/v1/recycle-bin/purges', {
        requestId: randomUUID(),
        batchIds: [receipt.items[0].recycleBatchId],
      })
    ).status,
  ).toBe(200);
  await f.transaction(async (client) => {
    await replaceBusinessAssetReference(client, f.ownerId, {
      context,
      positionId: 'node/version/0',
      assetIds: [],
    });
  });
  expect((await resolve({ canvasId: context.id })).assets[0].available).toBe(true);
  expect((await resolve({ dramaProjectId: siblingContext.id })).assets[0].available).toBe(true);
  await f.transaction((client) =>
    replaceBusinessAssetReference(client, f.ownerId, {
      context,
      positionId: 'node/version/1',
      assetIds: [],
    }),
  );
  expect((await resolve({ canvasId: context.id })).assets[0].available).toBe(false);
  expect((await resolve({ dramaProjectId: siblingContext.id })).assets[0].available).toBe(true);
});
