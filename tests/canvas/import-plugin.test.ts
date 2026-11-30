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

async function canvasCounts() {
  return (
    await observer.query(`SELECT
      (SELECT count(*)::integer FROM mio_canvas_projects) AS projects,
      (SELECT count(*)::integer FROM mio_canvases) AS canvases,
      (SELECT count(*)::integer FROM mio_canvas_requests) AS requests,
      (SELECT count(*)::integer FROM mio_canvas_nodes) AS nodes,
      (SELECT count(*)::integer FROM mio_canvas_results) AS results,
      (SELECT count(*)::integer FROM mio_library_references WHERE consumer_kind='canvas-result') AS refs`)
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

type Imported = {
  projectId: string;
  canvasId: string;
  revision: string;
  inputToNode: {
    source: { kind: string; historyId: string };
    nodeId: string;
    resultId: string;
    assetId: string;
    nodeType: string;
    outputVersion: string;
  }[];
};
const importPath = '/api/v1/canvas-project-imports';
async function source(mediaType: 'image' | 'video' = 'image', owner = ownerId) {
  const id = randomUUID(),
    name = mediaType === 'image' ? '原图.png' : '大原件.mp4';
  await observer.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,staging_deleted_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,'ready',now(),now())`,
    [
      id,
      owner,
      name,
      mediaType === 'image' ? 'image/png' : 'video/mp4',
      mediaType === 'image' ? 95 : 23597725,
      'stage/' + id,
      'raw/' + id,
    ],
  );
  const client = await observer.connect();
  try {
    await client.query('BEGIN');
    const output = await registerLibraryOutput(client, {
      ownerId: owner,
      assetId: id,
      sourceKind: 'import-fixture',
      businessTaskId: randomUUID(),
      outputIndex: 0,
      completedAt: null,
      displayName: name,
      mediaType,
      sourceSnapshot: { sourceName: 'original-context' },
    });
    await client.query('COMMIT');
    return {
      assetId: id,
      source: { kind: 'generation_history' as const, historyId: output.historyId! },
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
const resultsPath = (canvas: string, node: string) =>
  `/api/v1/canvases/${canvas}/nodes/${Buffer.from(node).toString('base64url')}/results`;

it('imports real image and >20MiB video nodes through Cookie routes with complete result mapping and no fake history', async () => {
  const image = await source(),
    video = await source('video');
  const snapshot = async () =>
    (await observer.query('SELECT to_jsonb(h) AS value FROM mio_library_history h ORDER BY id'))
      .rows;
  const before = await snapshot(),
    input = {
      requestId: randomUUID(),
      projectName: '  cafe\u0301导入  ',
      sources: [image.source, video.source, image.source],
    };
  const imported = await read<Imported>(call(importPath, input), 201);
  expect(imported.revision).toBe('0');
  expect(imported.inputToNode.map((n) => n.assetId)).toEqual([image.assetId, video.assetId]);
  expect(cloud.sign).not.toHaveBeenCalled();
  expect(await read<Project>(call('/api/v1/canvas-projects/' + imported.projectId))).toMatchObject({
    name: 'café导入',
    firstCanvasId: imported.canvasId,
  });
  expect(await read(call('/api/v1/canvases/' + imported.canvasId))).toMatchObject({
    title: '画布1',
    revision: '0',
    document: {
      records: [
        {
          id: imported.inputToNode[0]!.nodeId,
          type: 'free-canvas-node',
          x: 0,
          y: 0,
          props: { nodeType: 'image', label: '原图.png' },
        },
        {
          id: imported.inputToNode[1]!.nodeId,
          type: 'free-canvas-node',
          x: 360,
          y: 0,
          props: { nodeType: 'video', label: '大原件.mp4' },
        },
      ],
    },
  });
  for (const node of imported.inputToNode)
    expect(await read(call(resultsPath(imported.canvasId, node.nodeId)))).toMatchObject({
      outputVersion: '1',
      currentResultId: node.resultId,
      currentResult: { assetId: node.assetId, resultId: node.resultId },
    });
  expect(
    await read(
      call(importPath, {
        ...input,
        projectName: 'café导入',
        sources: [image.source, video.source],
      }),
      201,
    ),
  ).toEqual(imported);
  expect(await snapshot()).toEqual(before);
  expect(
    await read(
      call('/api/v1/canvases/' + imported.canvasId + '/assets/resolve', {
        assetIds: [image.assetId, video.assetId],
      }),
    ),
  ).toMatchObject({ items: [{ available: true }, { available: true }] });
  expect(cloud.sign).toHaveBeenCalledTimes(2);
  await failure(
    call('/api/v1/canvases/' + imported.canvasId, undefined, { cookie: otherCookie }),
    404,
    'CANVAS_NOT_FOUND',
  );
});

it('enforces import methods, Cookie, Origin, JSON, body authority and whole-batch source checks', async () => {
  const valid = await source(),
    foreign = await source('image', otherId),
    input = { requestId: randomUUID(), sources: [valid.source] },
    before = await canvasCounts();
  await failure(call(importPath, input, { cookie: '' }), 401, 'UNAUTHORIZED');
  await failure(call(importPath, input, { origin: null }), 403, 'ORIGIN_REQUIRED');
  await failure(call(importPath, input, { contentType: 'text/plain' }), 415, 'JSON_REQUIRED');
  await failure(call(importPath + '?x=1', input), 400, 'QUERY_INVALID');
  await failure(call(importPath, { ...input, targetProjectId: randomUUID() }), 400, 'BODY_INVALID');
  await failure(
    call(importPath, { ...input, sources: [valid.source, foreign.source] }),
    409,
    'IMPORT_SOURCE_UNAVAILABLE',
  );
  await failure(
    call(importPath, { ...input, sources: [{ kind: 'personal_folder', folderId: randomUUID() }] }),
    400,
    'BODY_INVALID',
  );
  await failure(call(importPath), 405, 'METHOD_NOT_ALLOWED');
  const preflight = await call(importPath, undefined, { method: 'OPTIONS', cookie: '' });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
  expect(await canvasCounts()).toEqual(before);
});

it('accepts exact32KiB raw JSON and rejects one more byte without even replaying a write', async () => {
  const valid = await source(),
    body = JSON.stringify({ requestId: randomUUID(), sources: [valid.source] }),
    exact = body + ' '.repeat(32768 - Buffer.byteLength(body));
  const imported = await read<Imported>(call(importPath, undefined, { rawBody: exact }), 201);
  expect((await read<Project>(call('/api/v1/canvas-projects/' + imported.projectId))).name).toBe(
    '素材导入',
  );
  const before = await canvasCounts();
  await failure(call(importPath, undefined, { rawBody: exact + ' ' }), 413, 'BODY_TOO_LARGE');
  expect(await canvasCounts()).toEqual(before);
});

it('replays racing requests after source hiding, restart and relogin without creating extra projects', async () => {
  const valid = await source(),
    input = { requestId: randomUUID(), sources: [valid.source] };
  const [one, two] = await Promise.all([
    read<Imported>(call(importPath, input), 201),
    read<Imported>(call(importPath, input), 201),
  ]);
  expect(two).toEqual(one);
  const before = await canvasCounts();
  await observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [
    valid.source.historyId,
  ]);
  expect(await read(call(importPath, input), 201)).toEqual(one);
  await failure(
    call(importPath, { ...input, requestId: randomUUID() }),
    409,
    'IMPORT_SOURCE_UNAVAILABLE',
  );
  expect(await canvasCounts()).toEqual(before);
  const saved = await read(call('/api/v1/canvases/' + one.canvasId));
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
    .map((s) => s.split(';')[0])
    .join('; ');
  expect(await read(call('/api/v1/canvases/' + one.canvasId))).toEqual(saved);
  expect(await read(call(importPath, input), 201)).toEqual(one);
  expect(
    await read(
      call('/api/v1/canvases/' + one.canvasId + '/assets/resolve', { assetIds: [valid.assetId] }),
    ),
  ).toMatchObject({ items: [{ assetId: valid.assetId, available: true }] });
  expect(await canvasCounts()).toEqual(before);
});

it('does not register the import route without the canvas opt-in', async () => {
  await plugin.dispose();
  vi.stubEnv('MIO_CANVAS_ENABLED', undefined);
  const registrations = vi.spyOn(ctx.webServer, 'register');
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
  expect(registrations.mock.calls.map(([route]) => route.path)).not.toContain(importPath);
  expect(
    (await call(importPath, { requestId: randomUUID(), sources: [] }, { origin: null })).status,
  ).toBe(404);
  registrations.mockRestore();
});
