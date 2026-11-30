import { createHash, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { createLibraryDownloads } from '../../src/asset-library/downloads.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { PersonalFolders } from '../../src/asset-library/personal-folders.ts';
import { canvasSchemaSQL } from '../../src/canvas/schema.ts';
import { createCanvasProjects } from '../../src/canvas/store.ts';
import type { ResultSource } from '../../src/canvas/result-input.ts';
import { authDatabase } from '../support/auth-database.ts';

type Media = 'image' | 'video' | 'audio';
type CanvasStore = Awaited<ReturnType<typeof createCanvasProjects>>;
type Downloads = Awaited<ReturnType<typeof createLibraryDownloads>>;
const secret = 'isolated-business-downloads-secret';
const business = (canvasId: string, resultId: string) => ({
  kind: 'business_reference' as const,
  module: 'canvas' as const,
  canvasId,
  resultId,
});
const upload = (canvasId: string, assetId: string) => ({
  kind: 'project_upload' as const,
  module: 'canvas' as const,
  canvasId,
  assetId,
});
function graph(media: Media | null = 'image') {
  return {
    schemaVersion: 1,
    records:
      media === null
        ? []
        : [
            {
              id: 'media',
              type: 'free-canvas-node',
              x: 0,
              y: 0,
              props: { nodeType: media, content: '编辑中的节点标题不是原件名' },
            },
          ],
    businessBindings: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

async function fixture(withCanvas = true) {
  // authDatabase permits only the isolated regression database, never mio_dev credentials.
  const database = await authDatabase();
  const observer = new Pool({ connectionString: database.observerURL, statement_timeout: 5000 });
  const canvases = new Set<CanvasStore>(),
    downloaders = new Set<Downloads>();
  const forbidden = () =>
    vi.fn(() => {
      throw new Error('BUSINESS_DOWNLOAD_MUST_NOT_ACCESS_MEDIA');
    });
  const objects = {
    downloadTicket: vi.fn((_key: string, filename: string) => ({
      downloadUrl:
        'https://isolated.invalid/' + encodeURIComponent(filename) + '?ticket=' + randomUUID(),
      expiresAt: '2026-11-27T10:05:00.000Z',
    })),
    head: forbidden(),
    readMedia: forbidden(),
    copy: forbidden(),
    put: forbidden(),
  };
  onTestFinished(async () => {
    try {
      await Promise.all([...canvases].map((store) => store.close()));
    } finally {
      try {
        await Promise.all([...downloaders].map((downloads) => downloads.close()));
      } finally {
        try {
          await observer.end();
        } finally {
          await database.close();
        }
      }
    }
  });
  for (const sql of [assetSchemaSQL, assetLibrarySchemaSQL]) await observer.query(sql);
  if (withCanvas) await observer.query(canvasSchemaSQL);
  const readOnlyURL = new URL(database.url);
  readOnlyURL.searchParams.set('application_name', database.applicationName + '_downloads');
  readOnlyURL.searchParams.set(
    'options',
    (readOnlyURL.searchParams.get('options') ?? '') + ' -c default_transaction_read_only=on',
  );
  async function startDownloads(personal = false) {
    const downloads = await createLibraryDownloads(readOnlyURL.href, objects, personal);
    downloaders.add(downloads);
    return downloads;
  }
  async function startCanvas() {
    // No object adapter is supplied: context creation and publication must be metadata-only.
    const store = await createCanvasProjects(database.url, secret);
    canvases.add(store);
    return store;
  }
  async function snapshot() {
    const tables = (
      await observer.query<{ tablename: string }>(
        'SELECT tablename FROM pg_tables WHERE schemaname=current_schema() ORDER BY tablename',
      )
    ).rows;
    const rows = await Promise.all(
      tables.map(
        async ({ tablename }) =>
          [
            tablename,
            (
              await observer.query(
                `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS rows FROM "${tablename}" t`,
              )
            ).rows[0]!.rows as unknown,
          ] as const,
      ),
    );
    return Object.fromEntries(rows);
  }
  const downloads = await startDownloads();
  return {
    database,
    observer,
    downloads,
    startDownloads,
    startCanvas,
    objects,
    snapshot,
    assetStore: new AssetStore(observer),
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function readyAsset(f: Fixture, media: Media = 'image', direct = true, owner = 'owner') {
  const id = randomUUID(),
    rawKey = 'isolated/raw/' + id;
  const size = media === 'image' ? 12345 : 23597725;
  const contentType = { image: 'image/png', video: 'video/mp4', audio: 'audio/mpeg' }[media];
  const filename = 'İ 中文原件.' + { image: 'png', video: 'mp4', audio: 'mp3' }[media];
  if (direct) {
    await f.assetStore.create(id, owner, filename, contentType, size);
    expect(
      (
        await f.observer.query('SELECT owner_id FROM mio_asset_direct_uploads WHERE asset_id=$1', [
          id,
        ])
      ).rows,
    ).toEqual([{ owner_id: owner }]);
    await f.observer.query("UPDATE mio_assets SET state='ready',raw_key=$2 WHERE id=$1", [
      id,
      rawKey,
    ]);
  } else {
    await f.observer.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,'ready',now())`,
      [id, owner, filename, contentType, size, 'isolated/staging/' + id, rawKey],
    );
  }
  return { id, rawKey, media, size, contentType, filename, owner };
}
type Asset = Awaited<ReturnType<typeof readyAsset>>;
async function history(f: Fixture, asset: Asset) {
  const historyId = randomUUID(),
    outputId = randomUUID();
  await f.observer.query(
    `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
    VALUES($1,$2,'business-download-fixture',$3,0,$4)`,
    [outputId, asset.owner, randomUUID(), asset.id],
  );
  await f.observer.query(
    `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot)
    VALUES($1,$2,$3,$4,'历史作品别名',$5,'{}')`,
    [historyId, asset.owner, outputId, asset.id, asset.media],
  );
  return { kind: 'generation_history' as const, historyId };
}
async function publish(
  store: CanvasStore,
  canvasId: string,
  asset: Asset,
  version = '0',
  source: ResultSource = { kind: 'direct_upload', assetId: asset.id },
) {
  return store.createResult(asset.owner, canvasId, 'media', {
    requestId: randomUUID(),
    expectedOutputVersion: version,
    assetId: asset.id,
    source,
    select: true,
  });
}
async function context(f: Fixture, asset: Asset) {
  const store = await f.startCanvas();
  const project = await store.createProject(asset.owner, {
    requestId: randomUUID(),
    name: '业务下载来源',
  });
  const canvasId = project.firstCanvasId;
  await store.saveCanvas(asset.owner, canvasId, {
    requestId: randomUUID(),
    baseRevision: '0',
    document: graph(asset.media),
  });
  const result = await publish(store, canvasId, asset);
  return {
    store,
    canvasId,
    projectId: project.projectId,
    ...result,
    business: business(canvasId, result.result.resultId),
    upload: upload(canvasId, asset.id),
  };
}
async function integrity(f: Fixture, asset: Asset) {
  // Synthetic registered digest metadata; no test downloads bytes or claims a COS verification.
  const sha256 = createHash('sha256')
    .update('isolated-integrity-fixture:' + asset.id)
    .digest('hex');
  await f.observer.query(
    `INSERT INTO mio_library_asset_integrity(asset_id,owner_id,object_key,content_type,size_bytes,sha256)
    VALUES($1,$2,$3,$4,$5,$6)`,
    [asset.id, asset.owner, asset.rawKey, asset.contentType, asset.size, sha256],
  );
  return sha256;
}
function noMedia(f: Fixture) {
  for (const method of [f.objects.head, f.objects.readMedia, f.objects.copy, f.objects.put])
    expect(method).not.toHaveBeenCalled();
}
async function unavailable(f: Fixture, source: unknown, owner = 'owner') {
  const before = await f.snapshot(),
    tickets = f.objects.downloadTicket.mock.calls.length;
  await expect(f.downloads.resolve(owner, source)).rejects.toMatchObject({
    status: 409,
    code: 'DOWNLOAD_SOURCE_UNAVAILABLE',
  });
  expect(f.objects.downloadTicket).toHaveBeenCalledTimes(tickets);
  expect(await f.snapshot()).toEqual(before);
  noMedia(f);
}

// Pause one real pg promise; all SQL still executes on the real isolated schema.
function queryGate(match: (sql: string) => boolean, phase: 'before' | 'after' = 'after') {
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const original = Client.prototype.query;
  let used = false,
    heldClient: { client: Client } | undefined;
  const intercept = function (this: Client, ...args: unknown[]): unknown {
    const sql = typeof args[0] === 'string' ? args[0] : '';
    if (used || !match(sql)) return Reflect.apply(original, this, args);
    used = true;
    heldClient = { client: this };
    if (phase === 'before') {
      entered.resolve();
      return resume.promise.then(() => Reflect.apply(original, this, args));
    }
    const reply: unknown = Reflect.apply(original, this, args);
    return (reply as Promise<unknown>).then(async (value) => {
      entered.resolve();
      await resume.promise;
      return value;
    });
  };
  const spy = vi
    .spyOn(Client.prototype, 'query')
    .mockImplementation(intercept as unknown as Client['query']);
  return {
    entered: entered.promise,
    release: () => resume.resolve(),
    restore: () => spy.mockRestore(),
    client: () => {
      if (!heldClient) throw new Error('query gate not entered');
      return heldClient.client;
    },
  };
}
async function enteredGate(gate: ReturnType<typeof queryGate>, outcome: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      gate.entered,
      outcome.then(() => {
        throw new Error('operation finished before query gate');
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('query gate not reached')), 2500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

it.each(['image', 'video', 'audio'] as const)(
  'renews current and retained %s originals in archived contexts without a personal schema or writes',
  async (media) => {
    const f = await fixture(),
      asset = await readyAsset(f, media),
      c = await context(f, asset);
    const digest = await integrity(f, asset),
      second = await readyAsset(f, media);
    const current = await publish(c.store, c.canvasId, second, '1');
    await f.observer.query('UPDATE mio_canvas_projects SET archived_at=now() WHERE id=$1', [
      c.projectId,
    ]);
    await f.observer.query('UPDATE mio_canvases SET archived_at=now() WHERE id=$1', [c.canvasId]);
    const before = await f.snapshot();
    expect(
      (
        await f.observer.query(
          "SELECT to_regclass('mio_personal_items') AS items,to_regclass('mio_personal_folders') AS folders",
        )
      ).rows,
    ).toEqual([{ items: null, folders: null }]);
    for (const [a, sources, sha256] of [
      [asset, [c.business, c.upload], digest],
      [
        second,
        [business(c.canvasId, current.result.resultId), upload(c.canvasId, second.id)],
        null,
      ],
    ] as const) {
      for (const source of sources) {
        const resolved = await f.downloads.resolve('owner', source);
        expect(resolved).toEqual({
          source,
          assetId: a.id,
          filename: a.filename,
          contentType: a.contentType,
          sizeBytes: a.size,
          sha256,
          downloadUrl: expect.stringMatching(/^https:\/\/isolated\.invalid\//u),
          expiresAt: '2026-11-27T10:05:00.000Z',
        });
        expect(f.objects.downloadTicket).toHaveBeenLastCalledWith(
          a.rawKey,
          a.filename,
          a.contentType,
        );
        const renewed = await f.downloads.resolve('owner', resolved.source);
        expect(renewed.downloadUrl).not.toBe(resolved.downloadUrl);
        expect({ ...renewed, downloadUrl: resolved.downloadUrl }).toEqual(resolved);
        expect(JSON.stringify(resolved)).not.toContain('isolated/raw/');
      }
    }
    expect(current.currentResultId).not.toBe(c.business.resultId);
    expect(await f.snapshot()).toEqual(before);
    noMedia(f);
  },
);

it('uses safe registered original filenames rather than history labels or editable node content', async () => {
  const f = await fixture(),
    asset = await readyAsset(f, 'image', false),
    source = await history(f, asset),
    store = await f.startCanvas();
  const imported = await store.importProject('owner', {
    requestId: randomUUID(),
    sources: [source],
  });
  const selection = business(imported.canvasId, imported.inputToNode[0]!.resultId);
  await f.observer.query('UPDATE mio_assets SET filename=$2 WHERE id=$1', [
    asset.id,
    '目录/原件\\版本:\n.txt',
  ]);
  const before = await f.snapshot();
  expect((await f.downloads.resolve('owner', selection)).filename).toBe('目录_原件_版本__.png');
  expect(f.objects.downloadTicket).toHaveBeenLastCalledWith(
    asset.rawKey,
    '目录_原件_版本__.png',
    'image/png',
  );
  expect(await f.snapshot()).toEqual(before);
  await f.observer.query("UPDATE mio_assets SET filename='CON.txt' WHERE id=$1", [asset.id]);
  expect((await f.downloads.resolve('owner', selection)).filename).toBe('_CON.png');
  noMedia(f);
});

it.each(['owner', 'key', 'type', 'size'] as const)(
  'rejects registered integrity %s mismatch for both business identities',
  async (fault) => {
    const f = await fixture(),
      asset = await readyAsset(f),
      c = await context(f, asset);
    await integrity(f, asset);
    const changes = {
      owner: "owner_id='other'",
      key: "object_key='wrong/object'",
      type: "content_type='image/jpeg'",
      size: 'size_bytes=size_bytes+1',
    };
    await f.observer.query(
      `UPDATE mio_library_asset_integrity SET ${changes[fault]} WHERE asset_id=$1`,
      [asset.id],
    );
    await unavailable(f, c.business);
    await unavailable(f, c.upload);
  },
);

it.each([
  'foreign-requester',
  'wrong-canvas',
  'foreign-canvas',
  'unbound',
  'inactive-node',
  'node-type',
  'result-type',
  'hold-missing',
  'hold-owner',
  'hold-asset',
  'hold-kind',
  'hold-resource',
  'hold-position',
  'asset-owner',
  'asset-unready',
  'asset-raw',
] as const)('refuses %s without signing or repairing the stored authority', async (fault) => {
  const f = await fixture(),
    asset = await readyAsset(f),
    c = await context(f, asset);
  let selectedBusiness = c.business,
    selectedUpload = c.upload;
  switch (fault) {
    case 'wrong-canvas':
    case 'foreign-canvas': {
      const project = await c.store.createProject(fault === 'foreign-canvas' ? 'other' : 'owner', {
        requestId: randomUUID(),
        name: '不匹配项目',
      });
      selectedBusiness = business(project.firstCanvasId, c.result.resultId);
      selectedUpload = upload(project.firstCanvasId, asset.id);
      break;
    }
    case 'unbound': {
      const unbound = await readyAsset(f),
        fakeResult = randomUUID();
      // Even a forged reference row and a genuine direct-upload origin cannot create a canvas result.
      await f.observer.query(
        `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
        VALUES($1,'owner',$2,'canvas-result',$3,$4)`,
        [randomUUID(), unbound.id, c.canvasId, fakeResult],
      );
      selectedBusiness = business(c.canvasId, fakeResult);
      selectedUpload = upload(c.canvasId, unbound.id);
      break;
    }
    case 'inactive-node':
      await f.observer.query('UPDATE mio_canvas_nodes SET active=false WHERE canvas_id=$1', [
        c.canvasId,
      ]);
      break;
    case 'node-type':
      await f.observer.query("UPDATE mio_canvas_nodes SET node_type='video' WHERE canvas_id=$1", [
        c.canvasId,
      ]);
      break;
    case 'result-type':
      await f.observer.query("UPDATE mio_canvas_results SET node_type='video' WHERE id=$1", [
        c.result.resultId,
      ]);
      break;
    case 'hold-missing':
      await f.observer.query('DELETE FROM mio_library_references WHERE position_key=$1', [
        c.result.resultId,
      ]);
      break;
    case 'hold-owner':
    case 'hold-asset':
    case 'hold-kind':
    case 'hold-resource':
    case 'hold-position': {
      const replacement = await readyAsset(f);
      const columns = {
        'hold-owner': 'owner_id',
        'hold-asset': 'asset_id',
        'hold-kind': 'consumer_kind',
        'hold-resource': 'resource_id',
        'hold-position': 'position_key',
      };
      const values = {
        'hold-owner': 'other',
        'hold-asset': replacement.id,
        'hold-kind': 'personal-library-item',
        'hold-resource': randomUUID(),
        'hold-position': randomUUID(),
      };
      await f.observer.query(
        `UPDATE mio_library_references SET ${columns[fault]}=$2 WHERE position_key=$1`,
        [c.result.resultId, values[fault]],
      );
      break;
    }
    case 'asset-owner':
      await f.observer.query("UPDATE mio_assets SET owner_id='other' WHERE id=$1", [asset.id]);
      break;
    case 'asset-unready':
      await f.observer.query("UPDATE mio_assets SET state='expired' WHERE id=$1", [asset.id]);
      break;
    case 'asset-raw':
      await f.observer.query('UPDATE mio_assets SET raw_key=NULL WHERE id=$1', [asset.id]);
      break;
  }
  const owner = fault === 'foreign-requester' ? 'other' : 'owner';
  await unavailable(f, selectedBusiness, owner);
  await unavailable(f, selectedUpload, owner);
});

it.each(['missing', 'foreign', 'personal-policy'] as const)(
  'requires positive direct-upload provenance (%s), while preserving independent business-result authority',
  async (fault) => {
    const f = await fixture(),
      asset = await readyAsset(f),
      c = await context(f, asset);
    if (fault === 'missing')
      await f.observer.query('DELETE FROM mio_asset_direct_uploads WHERE asset_id=$1', [asset.id]);
    if (fault === 'foreign')
      await f.observer.query(
        "UPDATE mio_asset_direct_uploads SET owner_id='other' WHERE asset_id=$1",
        [asset.id],
      );
    if (fault === 'personal-policy')
      await f.observer.query(
        "INSERT INTO mio_asset_upload_policies(asset_id,purpose) VALUES($1,'personal-library')",
        [asset.id],
      );
    await unavailable(f, c.upload);
    const before = await f.snapshot();
    expect((await f.downloads.resolve('owner', c.business)).assetId).toBe(asset.id);
    expect(await f.snapshot()).toEqual(before);
  },
);

it('reports unavailable optional canvas tables without a personal schema or attempted DDL', async () => {
  const f = await fixture(false),
    asset = await readyAsset(f);
  await unavailable(f, business(randomUUID(), randomUUID()));
  await unavailable(f, upload(randomUUID(), asset.id));
  expect((await f.observer.query("SELECT to_regclass('mio_canvases') AS relation")).rows).toEqual([
    { relation: null },
  ]);
});

it.each(['delete', 'type-change'] as const)(
  'stops new tickets after an actual graph %s and never binds an old result to the recreated node',
  async (change) => {
    const f = await fixture(),
      asset = await readyAsset(f),
      c = await context(f, asset);
    const issued = await f.downloads.resolve('owner', c.business);
    await c.store.saveCanvas('owner', c.canvasId, {
      requestId: randomUUID(),
      baseRevision: '1',
      document: graph(change === 'delete' ? null : 'video'),
    });
    await unavailable(f, c.business);
    await unavailable(f, c.upload);
    await c.store.saveCanvas('owner', c.canvasId, {
      requestId: randomUUID(),
      baseRevision: '2',
      document: graph('image'),
    });
    const fresh = await c.store.listResults('owner', c.canvasId, 'media', new URLSearchParams());
    expect(fresh.nodeInstanceId).not.toBe(c.nodeInstanceId);
    expect(fresh.items).toEqual([]);
    await unavailable(f, c.business);
    await unavailable(f, c.upload);
    const replacement = await publish(c.store, c.canvasId, asset, fresh.outputVersion);
    await unavailable(f, c.business);
    expect(
      (await f.downloads.resolve('owner', business(c.canvasId, replacement.result.resultId)))
        .assetId,
    ).toBe(asset.id);
    expect((await f.downloads.resolve('owner', c.upload)).assetId).toBe(asset.id);
    // Previously issued external URLs are not synchronously revoked by a graph change.
    expect(issued.downloadUrl).toMatch(/^https:\/\/isolated\.invalid\//u);
    noMedia(f);
  },
);

it('renews real imported history and personal positions after their originals are hidden, and keeps a personal copy after node deletion', async () => {
  const f = await fixture();
  await f.observer.query(personalLibrarySchemaSQL);
  const folders = new PersonalFolders(f.observer, secret),
    downloads = await f.startDownloads(true);
  const asset = await readyAsset(f, 'video', false),
    h = await history(f, asset);
  const folder = await folders.create('owner', randomUUID(), null, '原个人来源');
  const personal = (await folders.save('owner', randomUUID(), folder.folderId, [h.historyId]))
    .items[0]!;
  const store = await f.startCanvas();
  const imported = await store.importProject('owner', {
    requestId: randomUUID(),
    sources: [h, { kind: 'personal_library', libraryItemId: personal.libraryItemId }],
  });
  const selections = imported.inputToNode.map((entry) =>
    business(imported.canvasId, entry.resultId),
  );
  const independent = (
    await folders.saveSources('owner', { requestId: randomUUID(), sources: [selections[0]] })
  ).items[0]!;
  await f.observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [
    h.historyId,
  ]);
  await f.observer.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1', [
    personal.libraryItemId,
  ]);
  await f.observer.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
    folder.folderId,
  ]);
  const before = await f.snapshot();
  for (const source of selections)
    expect((await f.downloads.resolve('owner', source)).assetId).toBe(asset.id);
  for (const source of [h, { kind: 'personal_library', libraryItemId: personal.libraryItemId }])
    await expect(downloads.resolve('owner', source)).rejects.toMatchObject({
      status: 409,
      code: 'DOWNLOAD_SOURCE_UNAVAILABLE',
    });
  expect(await f.snapshot()).toEqual(before);
  await store.saveCanvas('owner', imported.canvasId, {
    requestId: randomUUID(),
    baseRevision: '0',
    document: graph(null),
  });
  for (const source of selections) await unavailable(f, source);
  const removed = await f.snapshot();
  expect(
    (
      await downloads.resolve('owner', {
        kind: 'personal_library',
        libraryItemId: independent.libraryItemId,
      })
    ).assetId,
  ).toBe(asset.id);
  expect(await f.snapshot()).toEqual(removed);
  noMedia(f);
});

it.each(['business', 'upload'] as const)(
  'copies and canonicalizes %s caller input before the first await',
  async (kind) => {
    const f = await fixture(),
      asset = await readyAsset(f),
      c = await context(f, asset);
    const source = kind === 'business' ? c.business : c.upload;
    const input = {
      ...source,
      canvasId: source.canvasId.toUpperCase(),
      ...('resultId' in source
        ? { resultId: source.resultId.toUpperCase() }
        : { assetId: source.assetId.toUpperCase() }),
    };
    const before = await f.snapshot();
    const gate = queryGate(
      (sql) => sql === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
      'before',
    );
    const pending = Promise.allSettled([f.downloads.resolve('owner', input)]);
    try {
      await enteredGate(gate, pending);
      input.canvasId = randomUUID();
      if ('resultId' in input) input.resultId = randomUUID();
      if ('assetId' in input) input.assetId = randomUUID();
      gate.release();
      const outcome = (await pending)[0]!;
      expect(outcome.status).toBe('fulfilled');
      if (outcome.status !== 'fulfilled') throw outcome.reason;
      expect(outcome.value.source).toEqual(source);
      expect(outcome.value.assetId).toBe(asset.id);
      expect(await f.snapshot()).toEqual(before);
    } finally {
      gate.release();
      gate.restore();
      await pending;
    }
  },
);

it.each(['business', 'upload'] as const)(
  'signs %s only after the real read-only transaction COMMIT finishes',
  async (kind) => {
    const f = await fixture(),
      asset = await readyAsset(f),
      c = await context(f, asset);
    const before = await f.snapshot(),
      gate = queryGate((sql) => sql === 'COMMIT', 'before');
    const pending = Promise.allSettled([f.downloads.resolve('owner', c[kind])]);
    try {
      await enteredGate(gate, pending);
      expect((await gate.client().query('SHOW transaction_read_only')).rows).toEqual([
        { transaction_read_only: 'on' },
      ]);
      expect((await gate.client().query('SHOW transaction_isolation')).rows).toEqual([
        { transaction_isolation: 'repeatable read' },
      ]);
      expect(f.objects.downloadTicket).not.toHaveBeenCalled();
      gate.release();
      const outcome = (await pending)[0]!;
      expect(outcome.status).toBe('fulfilled');
      expect(f.objects.downloadTicket).toHaveBeenCalledTimes(1);
      expect(await f.snapshot()).toEqual(before);
    } finally {
      gate.release();
      gate.restore();
      await pending;
    }
  },
);

it.each([
  ['business', 'context'],
  ['upload', 'context'],
  ['business', 'object'],
  ['upload', 'object'],
  ['business', 'integrity'],
  ['upload', 'integrity'],
] as const)(
  'keeps one %s RR snapshot across concurrent %s changes without blocking the writer',
  async (kind, change) => {
    const f = await fixture(),
      asset = await readyAsset(f),
      c = await context(f, asset);
    const sha256 = await integrity(f, asset);
    const gate = queryGate((sql) =>
      sql.startsWith(
        kind === 'business' ? 'WITH business AS MATERIALIZED' : 'WITH uploads AS MATERIALIZED',
      ),
    );
    const pending = Promise.allSettled([f.downloads.resolve('owner', c[kind])]);
    try {
      await enteredGate(gate, pending);
      expect(f.objects.downloadTicket).not.toHaveBeenCalled();
      if (change === 'context') {
        // Real graph mutation commits while the source read is paused, proving no SHARE locks leaked.
        await c.store.saveCanvas('owner', c.canvasId, {
          requestId: randomUUID(),
          baseRevision: '1',
          document: graph(null),
        });
      } else {
        const writer = await f.observer.connect();
        try {
          await writer.query('BEGIN');
          if (change === 'object') {
            await writer.query(
              "UPDATE mio_assets SET raw_key=$2,filename='新原件.jpg',content_type='image/jpeg',size_bytes=23597725 WHERE id=$1",
              [asset.id, asset.rawKey + '-new'],
            );
            await writer.query(
              "UPDATE mio_library_asset_integrity SET object_key=$2,content_type='image/jpeg',size_bytes=23597725,sha256=$3 WHERE asset_id=$1",
              [asset.id, asset.rawKey + '-new', 'b'.repeat(64)],
            );
          } else
            await writer.query(
              'UPDATE mio_library_asset_integrity SET object_key=$2 WHERE asset_id=$1',
              [asset.id, asset.rawKey + '-mismatch'],
            );
          await writer.query('COMMIT');
        } catch (error) {
          await writer.query('ROLLBACK');
          throw error;
        } finally {
          writer.release();
        }
      }
      const afterWriter = await f.snapshot();
      gate.release();
      const outcome = (await pending)[0]!;
      expect(outcome.status).toBe('fulfilled');
      if (outcome.status !== 'fulfilled') throw outcome.reason;
      expect(outcome.value).toMatchObject({
        source: c[kind],
        assetId: asset.id,
        filename: asset.filename,
        sizeBytes: asset.size,
        contentType: asset.contentType,
        sha256,
      });
      expect(f.objects.downloadTicket).toHaveBeenLastCalledWith(
        asset.rawKey,
        asset.filename,
        asset.contentType,
      );
      expect(await f.snapshot()).toEqual(afterWriter);
      if (change === 'object') {
        expect(await f.downloads.resolve('owner', c[kind])).toMatchObject({
          assetId: asset.id,
          filename: '新原件.jpg',
          contentType: 'image/jpeg',
          sizeBytes: 23597725,
          sha256: 'b'.repeat(64),
        });
        expect(f.objects.downloadTicket).toHaveBeenLastCalledWith(
          asset.rawKey + '-new',
          '新原件.jpg',
          'image/jpeg',
        );
        expect(await f.snapshot()).toEqual(afterWriter);
      } else await unavailable(f, c[kind]);
      noMedia(f);
    } finally {
      gate.release();
      gate.restore();
      await pending;
    }
  },
);
