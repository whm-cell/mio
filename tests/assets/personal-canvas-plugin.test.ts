import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import Tools from '@deepseek-ai/dsh-tools';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import * as Mio from '../../src/plugin.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { registerLibraryOutput } from '../../src/asset-library/store.ts';
import { authDatabase } from '../support/auth-database.ts';

const cloud = vi.hoisted(() => ({
  sign: vi.fn((key: string) => 'https://signed.invalid/' + encodeURIComponent(key)),
  io: vi.fn(() => {
    throw new Error('Canvas foundation must not invoke cloud storage');
  }),
}));

vi.mock('../../src/integrations/cos.ts', () => ({
  createCosStorage: () => ({
    uploadUrl: cloud.io,
    downloadUrl: cloud.sign,
    downloadTicket: cloud.io,
    head: cloud.io,
    readMedia: cloud.io,
    copy: cloud.io,
    delete: cloud.io,
  }),
}));

type Project = { projectId: string; firstCanvasId: string; name: string; revision: string };
type CallOptions = {
  method?: string;
  cookie?: string;
  origin?: string | null;
  contentType?: string;
  rawBody?: string | Buffer;
};

let database: Awaited<ReturnType<typeof authDatabase>>;
let observer: Pool;
let ctx: Context;
let plugin: ReturnType<Context['plugin']>;
let origin: string;
let ownerCookie: string;
let otherCookie: string;
let ownerId: string;
let otherId: string;
const secret = randomBytes(40).toString('hex');
const password = 'canvas-test-password-strong-2026';

function call(path: string, value?: unknown, options: CallOptions = {}) {
  const hasBody = value !== undefined || options.rawBody !== undefined;
  const requestOrigin = options.origin === undefined ? origin : options.origin;
  const cookie = options.cookie ?? ownerCookie;
  const body = Buffer.isBuffer(options.rawBody)
    ? new Uint8Array(options.rawBody).buffer
    : (options.rawBody ?? JSON.stringify(value));
  return fetch(`${origin}${path}`, {
    method: options.method ?? (hasBody ? 'POST' : 'GET'),
    headers: {
      ...(requestOrigin === null ? {} : { origin: requestOrigin }),
      ...(cookie ? { cookie } : {}),
      ...(hasBody ? { 'content-type': options.contentType ?? 'application/json' } : {}),
    },
    ...(hasBody ? { body } : {}),
  });
}

async function read<T>(pending: Promise<Response>, status = 200): Promise<T> {
  const response = await pending;
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json() as Promise<T>;
}

async function failure(pending: Promise<Response>, status: number, code: string) {
  const response = await pending;
  expect(response.status, await response.clone().text()).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
  return response;
}

async function login(name: string, email: string) {
  const account = await read<{ user: { id: string } }>(
    call('/api/auth/sign-up/email', { name, email, password }, { cookie: '' }),
  );
  const response = await call('/api/auth/sign-in/email', { email, password }, { cookie: '' });
  expect(response.status, await response.clone().text()).toBe(200);
  const cookie = response.headers
    .getSetCookie()
    .map((item) => item.split(';')[0])
    .join('; ');
  expect(cookie).not.toBe('');
  return { cookie, id: account.user.id };
}

async function counts() {
  return (
    await observer.query(`SELECT
 (SELECT count(*)::int FROM mio_personal_items) AS items,
 (SELECT count(*)::int FROM mio_personal_save_requests) AS receipts,
 (SELECT count(*)::int FROM mio_library_references WHERE consumer_kind='personal-library-item') AS holds,
 (SELECT count(*)::int FROM mio_library_history) AS history`)
  ).rows[0];
}

beforeAll(async () => {
  // Preserve only the regression channel; deployment domains and suppliers stay disabled.
  for (const key of Object.keys(process.env))
    if (key.startsWith('MIO_') && !key.startsWith('MIO_TEST_')) vi.stubEnv(key, undefined);
  database = await authDatabase();
  observer = new Pool({ connectionString: database.observerURL });
  ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(Tools);
  await ctx.plugin(NativeExecutor);
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  origin = ctx.webServer.getOrigin();
  for (const [key, value] of Object.entries({
    MIO_API_TOKEN: secret,
    MIO_AUTH_DATABASE_URL: database.url,
    MIO_AUTH_BASE_URL: origin,
    MIO_AUTH_SECRET: secret,
    MIO_AUTH_RATE_LIMIT_BACKEND: 'database',
    MIO_AUTH_ALLOWED_ORIGINS: '[]',
    MIO_ASSETS_DATABASE_URL: database.url,
    MIO_CANVAS_ENABLED: 'true',
    MIO_PERSONAL_LIBRARY_ENABLED: 'true',
    MIO_COS_BUCKET: 'mio-test-1234567890',
    MIO_COS_REGION: 'ap-shanghai',
    MIO_COS_SECRET_ID: 'test-secret-id',
    MIO_COS_SECRET_KEY: 'test-secret-key',
  }))
    vi.stubEnv(key, value);
  for (const file of [
    'scripts/service/migrate-auth.ts',
    'scripts/service/migrate-assets.ts',
    'scripts/service/migrate-asset-library.ts',
    'scripts/service/migrate-canvas.ts',
    'scripts/service/migrate-personal-library.ts',
  ]) {
    const result = spawnSync(process.execPath, [file, '--apply'], {
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...process.env,
        MIO_AUTH_DATABASE_URL: database.url,
        MIO_ASSETS_DATABASE_URL: database.url,
      },
    });
    // Do not include subprocess output, which can contain connection details.
    expect(result.status, `${file} must migrate the isolated fixture`).toBe(0);
  }
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
  const owner = await login('Canvas owner', 'canvas-owner@example.test');
  ownerCookie = owner.cookie;
  ownerId = owner.id;
  const other = await login('Other owner', 'canvas-other@example.test');
  otherCookie = other.cookie;
  otherId = other.id;
  expect(otherId).not.toBe(ownerId);
}, 45000);

afterEach(() => {
  expect(cloud.io).not.toHaveBeenCalled();
  cloud.sign.mockClear();
});

afterAll(async () => {
  try {
    if (ctx) await ctx.fiber.dispose();
  } finally {
    try {
      if (observer) await observer.end();
    } finally {
      try {
        if (database) await database.close();
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      }
    }
  }
}, 30000);

type Saved = {
  items: {
    libraryItemId: string;
    folderId: string | null;
    assetId: string;
    name: string;
    size: number;
    revision: string;
  }[];
};
it('registers authenticated deletion capabilities and rejects writes while the deployment gate is off', async () => {
  const capability = await read<{ deletions: { history: boolean; personal: boolean } }>(
    call('/api/v1/asset-library/capabilities'),
  );
  expect(capability.deletions).toMatchObject({ history: false, personal: false });
  for (const path of ['/api/v1/asset-history/deletions', '/api/v1/personal-library/deletions'])
    await failure(call(path, { requestId: randomUUID(), items: [] }), 409, 'DELETION_DISABLED');
  await failure(
    call('/api/v1/asset-library/capabilities', undefined, { cookie: '' }),
    401,
    'UNAUTHORIZED',
  );
});
const savePath = '/api/v1/personal-library/saves';
const emptyDocument = {
  schemaVersion: 1,
  records: [],
  businessBindings: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};
async function mediaSource(direct = false, large = false) {
  const assetId = randomUUID(),
    name = large ? '大原件.mp4' : '画布直传.png';
  const contentType = large ? 'video/mp4' : 'image/png',
    size = large ? 23597725 : 95;
  const store = new AssetStore(observer);
  if (direct) {
    await store.create(assetId, ownerId, name, contentType, size);
    await observer.query(
      "UPDATE mio_assets SET state='ready',raw_key=$2,staging_deleted_at=now() WHERE id=$1",
      [assetId, 'raw/' + assetId],
    );
  } else
    await observer.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,staging_deleted_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,'ready',now(),now())`,
      [assetId, ownerId, name, contentType, size, 'stage/' + assetId, 'raw/' + assetId],
    );
  let historyId: string | undefined;
  if (!direct) {
    const client = await observer.connect();
    try {
      await client.query('BEGIN');
      const out = await registerLibraryOutput(client, {
        ownerId,
        assetId,
        sourceKind: 'save-fixture',
        businessTaskId: randomUUID(),
        outputIndex: 0,
        completedAt: null,
        displayName: name,
        mediaType: large ? 'video' : 'image',
        sourceSnapshot: { sourceName: 'original' },
      });
      await client.query('COMMIT');
      historyId = out.historyId!;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  const p = await read<Project>(
    call('/api/v1/canvas-projects', { requestId: randomUUID(), name: '保存来源' }),
    201,
  );
  const node = '素材节点';
  await read(
    call(
      '/api/v1/canvases/' + p.firstCanvasId,
      {
        requestId: randomUUID(),
        baseRevision: '0',
        document: {
          ...emptyDocument,
          records: [
            {
              id: node,
              type: 'free-canvas-node',
              x: 0,
              y: 0,
              props: { nodeType: large ? 'video' : 'image' },
            },
          ],
        },
      },
      { method: 'PATCH' },
    ),
  );
  const result = await read<{ result: { resultId: string } }>(
    call(
      `/api/v1/canvases/${p.firstCanvasId}/nodes/${Buffer.from(node).toString('base64url')}/results`,
      {
        requestId: randomUUID(),
        expectedOutputVersion: '0',
        assetId,
        source: direct
          ? { kind: 'direct_upload', assetId }
          : { kind: 'generation_history', historyId },
        select: true,
      },
    ),
    201,
  );
  return {
    assetId,
    historyId,
    canvasId: p.firstCanvasId,
    resultId: result.result.resultId,
    name,
    size,
  };
}
const business = (s: { canvasId: string; resultId: string }) => ({
  kind: 'business_reference',
  module: 'canvas',
  canvasId: s.canvasId,
  resultId: s.resultId,
});

it('saves actual canvas uploads and retained results as independent files without signing or fake history', async () => {
  const direct = await mediaSource(true),
    large = await mediaSource(false, true);
  const before = await counts(),
    folder = await read<{ folderId: string }>(
      call('/api/v1/personal-library/folders', { requestId: randomUUID(), name: '主动保存' }),
    );
  const upload = {
    kind: 'project_upload',
    module: 'canvas',
    canvasId: direct.canvasId,
    assetId: direct.assetId,
  };
  const request = {
    requestId: randomUUID(),
    folderId: folder.folderId,
    sources: [upload, business(direct), business(large), upload],
  };
  const one = await read<Saved>(call(savePath, request));
  expect(one.items.map((i) => i.assetId)).toEqual([direct.assetId, direct.assetId, large.assetId]);
  expect(new Set(one.items.map((i) => i.libraryItemId)).size).toBe(3);
  expect(one.items[2]).toMatchObject({
    size: 23597725,
    name: large.name,
    revision: '0',
    folderId: folder.folderId,
  });
  expect(await read(call(savePath, request))).toEqual(one);
  expect(cloud.sign).not.toHaveBeenCalled();
  expect(await counts()).toEqual({
    items: before.items + 3,
    receipts: before.receipts + 1,
    holds: before.holds + 3,
    history: before.history,
  });
  const again = await read<Saved>(call(savePath, { ...request, requestId: randomUUID() }));
  expect(again.items[0]!.libraryItemId).not.toBe(one.items[0]!.libraryItemId);
  const path = '/api/v1/canvases/' + direct.canvasId;
  await read(
    call(
      path,
      { requestId: randomUUID(), baseRevision: '1', document: emptyDocument },
      { method: 'PATCH' },
    ),
  );
  expect(await read(call(savePath, request))).toEqual(one);
  await failure(
    call(savePath, { requestId: randomUUID(), sources: [business(direct)] }),
    404,
    'SOURCE_NOT_FOUND',
  );
  expect(
    await read(call('/api/v1/personal-library/nodes?folderId=' + folder.folderId)),
  ).toMatchObject({ items: expect.arrayContaining(one.items) });
  expect(
    (
      await observer.query(
        "SELECT count(*)::int AS n FROM mio_library_references WHERE consumer_kind='canvas-result' AND resource_id=$1",
        [direct.canvasId],
      )
    ).rows[0].n,
  ).toBe(0);
});

it('rejects mixed invalid/foreign or fabricated business sources as a whole and preserves Cookie/Origin/JSON rules', async () => {
  const ready = await mediaSource(),
    source = business(ready),
    input = { requestId: randomUUID(), sources: [source] },
    before = await counts();
  await failure(call(savePath, input, { cookie: '' }), 401, 'UNAUTHORIZED');
  await failure(call(savePath, input, { origin: null }), 403, 'ORIGIN_REQUIRED');
  await failure(call(savePath, input, { contentType: 'text/plain' }), 415, 'JSON_REQUIRED');
  await failure(call(savePath + '?x=1', input), 400, 'QUERY_INVALID');
  await failure(call(savePath, { ...input, ownerId }), 400, 'BODY_INVALID');
  await failure(
    call(savePath, { ...input, sources: [{ ...source, businessReferenceId: randomUUID() }] }),
    400,
    'BODY_INVALID',
  );
  await failure(
    call(savePath, { ...input, sources: [{ ...source, module: 'drama' }] }),
    400,
    'BODY_INVALID',
  );
  await failure(call(savePath, input, { cookie: otherCookie }), 404, 'SOURCE_NOT_FOUND');
  await failure(
    call(savePath, { ...input, sources: [source, { ...source, resultId: randomUUID() }] }),
    404,
    'SOURCE_NOT_FOUND',
  );
  expect(await counts()).toEqual(before);
});

it('retains successful receipts after source removal, plugin restart and relogin and bounds the raw HTTP body', async () => {
  const source = await mediaSource(true),
    input = { requestId: randomUUID(), sources: [business(source)] };
  const raw = JSON.stringify(input),
    exact = raw + ' '.repeat(32768 - Buffer.byteLength(raw));
  const saved = await read<Saved>(call(savePath, undefined, { rawBody: exact }));
  const before = await counts();
  await failure(call(savePath, undefined, { rawBody: exact + ' ' }), 413, 'BODY_TOO_LARGE');
  expect(await counts()).toEqual(before);
  await read(
    call(
      '/api/v1/canvases/' + source.canvasId,
      { requestId: randomUUID(), baseRevision: '1', document: emptyDocument },
      { method: 'PATCH' },
    ),
  );
  await plugin.dispose();
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
  const session = await call(
    '/api/auth/sign-in/email',
    { email: 'canvas-owner@example.test', password },
    { cookie: '' },
  );
  expect(session.status).toBe(200);
  ownerCookie = session.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  expect(await read(call(savePath, input))).toEqual(saved);
  expect(await counts()).toEqual(before);
  expect(await read(call('/api/v1/personal-library/nodes'))).toMatchObject({
    items: expect.arrayContaining(saved.items),
  });
});

it('registers authenticated recycle restoration, keeps deletion gated and leaves purge absent', async () => {
  const source = await mediaSource();
  const batch = randomUUID(),
    requestId = randomUUID();
  await observer.query(
    "UPDATE mio_library_history SET deleted_at=clock_timestamp()-interval '1 day' WHERE id=$1",
    [source.historyId],
  );
  await observer.query(
    "INSERT INTO mio_library_recycle_batches(id,owner_id,history_id,state,deleted_at,expires_at) SELECT $1,owner_id,id,'open',deleted_at,deleted_at+interval '30 days' FROM mio_library_history WHERE id=$2",
    [batch, source.historyId],
  );
  const beforeReferences = (
    await observer.query('SELECT * FROM mio_library_references WHERE asset_id=$1 ORDER BY id', [
      source.assetId,
    ])
  ).rows;
  const beforeHistory = (
    await observer.query(
      'SELECT completed_at,source_snapshot,sequence,revision FROM mio_library_history WHERE id=$1',
      [source.historyId],
    )
  ).rows[0]!;
  const page = await read<{ items: { batchId: string; kind: string; historyId: string }[] }>(
    call('/api/v1/recycle-bin'),
  );
  expect(page.items).toContainEqual(
    expect.objectContaining({ batchId: batch, kind: 'history', historyId: source.historyId }),
  );
  expect(JSON.stringify(page)).not.toContain('raw/');
  await failure(
    call('/api/v1/recycle-bin/restores', { requestId, batchIds: [batch] }, { cookie: otherCookie }),
    404,
    'RECYCLE_NOT_FOUND',
  );
  const restored = await read<{ items: { batchId: string; historyIds: string[] }[] }>(
    call('/api/v1/recycle-bin/restores', { requestId, batchIds: [batch] }),
  );
  expect(restored.items).toEqual([
    expect.objectContaining({ batchId: batch, historyIds: [source.historyId] }),
  ]);
  expect(
    await read(call('/api/v1/recycle-bin/restores', { requestId, batchIds: [batch] })),
  ).toEqual(restored);
  expect(
    (
      await observer.query('SELECT * FROM mio_library_references WHERE asset_id=$1 ORDER BY id', [
        source.assetId,
      ])
    ).rows,
  ).toEqual(beforeReferences);
  const after = (
    await observer.query(
      'SELECT completed_at,source_snapshot,sequence,revision,deleted_at FROM mio_library_history WHERE id=$1',
      [source.historyId],
    )
  ).rows[0]!;
  expect(after).toMatchObject({
    ...beforeHistory,
    revision: String(BigInt(beforeHistory.revision) + 1n),
    deleted_at: null,
  });
  expect(
    (await observer.query('SELECT state FROM mio_library_recycle_batches WHERE id=$1', [batch]))
      .rows,
  ).toEqual([{ state: 'restored' }]);
  await failure(
    call(
      '/api/v1/recycle-bin/purges',
      { requestId: randomUUID(), batchIds: [batch] },
      { origin: null },
    ),
    404,
    'NOT_FOUND',
  );
  await failure(
    call('/api/v1/asset-history/deletions', {
      requestId: randomUUID(),
      items: [{ historyId: source.historyId, revision: after.revision }],
    }),
    409,
    'DELETION_DISABLED',
  );
});
