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
import { authDatabase } from '../support/auth-database.ts';

const cloud = vi.hoisted(() => ({
  io: vi.fn(() => {
    throw new Error('Canvas foundation must not invoke cloud storage');
  }),
}));

vi.mock('../../src/integrations/cos.ts', () => ({
  createCosStorage: () => ({
    uploadUrl: cloud.io,
    downloadUrl: cloud.io,
    downloadTicket: cloud.io,
    head: cloud.io,
    readMedia: cloud.io,
    copy: cloud.io,
    delete: cloud.io,
  }),
}));

type Project = { projectId: string; firstCanvasId: string; name: string; revision: string };
type Canvas = { id: string; projectId: string; title: string; revision: string };
type Page<T> = { items: T[]; nextCursor: string | null };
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
const emptyDocument = {
  schemaVersion: 1,
  records: [],
  businessBindings: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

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

function createProject(name = `Project ${randomUUID()}`, cookie = ownerCookie) {
  return read<Project>(
    call('/api/v1/canvas-projects', { requestId: randomUUID(), name }, { cookie }),
    201,
  );
}

async function canvasCounts() {
  return (
    await observer.query(`SELECT
      (SELECT count(*)::integer FROM mio_canvas_projects) AS projects,
      (SELECT count(*)::integer FROM mio_canvases) AS canvases,
      (SELECT count(*)::integer FROM mio_canvas_requests) AS requests`)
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

afterEach(async () => {
  expect(cloud.io).not.toHaveBeenCalled();
  if (!observer) return;
  expect(
    (
      await observer.query(`SELECT
        (SELECT count(*)::integer FROM mio_assets) AS assets,
        (SELECT count(*)::integer FROM mio_library_outputs) AS outputs,
        (SELECT count(*)::integer FROM mio_library_history) AS history,
        (SELECT count(*)::integer FROM mio_library_references) AS refs`)
    ).rows[0],
  ).toEqual({ assets: 0, outputs: 0, history: 0, refs: 0 });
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

it('creates a project and its empty first canvas through Cookie-authenticated mounted routes', async () => {
  const before = await canvasCounts();
  const project = await createProject('  Cafe\u0301 项目  ');
  expect(project).toMatchObject({
    name: 'Café 项目',
    revision: '0',
    archivedAt: null,
    createdAt: expect.any(String),
    updatedAt: expect.any(String),
  });
  expect(project.projectId).not.toBe(project.firstCanvasId);
  expect(await read(call(`/api/v1/canvas-projects/${project.projectId}`))).toEqual(project);
  const canvas = await read<Canvas & { document: unknown }>(
    call(`/api/v1/canvases/${project.firstCanvasId}`),
  );
  expect(canvas).toMatchObject({
    id: project.firstCanvasId,
    projectId: project.projectId,
    title: '画布1',
    revision: '0',
    archivedAt: null,
    document: emptyDocument,
  });
  expect(canvas.document).toEqual(emptyDocument);
  expect(
    (
      await observer.query('SELECT owner_id FROM mio_canvas_projects WHERE id=$1', [
        project.projectId,
      ])
    ).rows,
  ).toEqual([{ owner_id: ownerId }]);
  expect(await canvasCounts()).toEqual({
    projects: before.projects + 1,
    canvases: before.canvases + 1,
    requests: before.requests + 1,
  });
});

it('replays each creation key, rejects changed input, and commits concurrent requests only once', async () => {
  const before = await canvasCounts();
  const input = { requestId: randomUUID(), name: 'Concurrent project' };
  const projects = await Promise.all(
    Array.from({ length: 4 }, () => read<Project>(call('/api/v1/canvas-projects', input), 201)),
  );
  const project = projects[0]!;
  for (const value of projects) expect(value).toEqual(project);
  expect(await read(call('/api/v1/canvas-projects', input), 201)).toEqual(project);
  await failure(
    call('/api/v1/canvas-projects', { ...input, name: 'Changed project' }),
    409,
    'REQUEST_CONFLICT',
  );
  // The same request ID belongs to separate operation and owner namespaces.
  const canvasInput = { requestId: input.requestId, projectId: project.projectId, title: 'Second' };
  const canvases = await Promise.all(
    Array.from({ length: 4 }, () => read<Canvas>(call('/api/v1/canvases', canvasInput), 201)),
  );
  for (const value of canvases) expect(value).toEqual(canvases[0]);
  expect(await read(call('/api/v1/canvases', canvasInput), 201)).toEqual(canvases[0]);
  await failure(
    call('/api/v1/canvases', { ...canvasInput, title: 'Changed canvas' }),
    409,
    'REQUEST_CONFLICT',
  );
  const other = await read<Project>(
    call('/api/v1/canvas-projects', input, { cookie: otherCookie }),
    201,
  );
  expect(other.projectId).not.toBe(project.projectId);
  expect(await canvasCounts()).toEqual({
    projects: before.projects + 2,
    canvases: before.canvases + 3,
    requests: before.requests + 3,
  });
});

it('creates a second canvas and lists and reads persisted owner-scoped metadata', async () => {
  const name = `List ${randomUUID()}`;
  const project = await createProject(name);
  const second = await read<Canvas>(
    call('/api/v1/canvases', {
      requestId: randomUUID(),
      projectId: project.projectId,
      title: '  第二张  ',
    }),
    201,
  );
  expect(second).toMatchObject({ projectId: project.projectId, title: '第二张', revision: '0' });
  expect(second.id).not.toBe(project.firstCanvasId);
  expect(await read(call(`/api/v1/canvases/${second.id}`))).toEqual({
    ...second,
    document: emptyDocument,
  });
  expect(await read(call(`/api/v1/canvas-projects/${project.projectId}`))).toEqual(project);
  expect(await read(call(`/api/v1/canvas-projects?q=${encodeURIComponent(name)}`))).toEqual({
    items: [project],
    nextCursor: null,
  });
  const path = `/api/v1/canvases?projectId=${project.projectId}`;
  const page = await read<Page<Canvas>>(call(`${path}&limit=1`));
  expect(page.items).toHaveLength(1);
  expect(page.items[0]).toMatchObject({ id: project.firstCanvasId });
  expect(page.nextCursor).toEqual(expect.any(String));
  expect(
    await read(call(`${path}&limit=1&cursor=${encodeURIComponent(page.nextCursor!)}`)),
  ).toEqual({
    items: [second],
    nextCursor: null,
  });
  expect(await read(call(`${path}&q=${encodeURIComponent('第二')}`))).toEqual({
    items: [second],
    nextCursor: null,
  });
});

it('hides foreign and missing identities and never creates a canvas in another owner project', async () => {
  const project = await createProject();
  const before = await canvasCounts();
  for (const [cookie, id, firstId] of [
    [otherCookie, project.projectId, project.firstCanvasId],
    [ownerCookie, randomUUID(), randomUUID()],
  ] as const) {
    await failure(
      call(`/api/v1/canvas-projects/${id}`, undefined, { cookie }),
      404,
      'PROJECT_NOT_FOUND',
    );
    await failure(
      call(`/api/v1/canvases/${firstId}`, undefined, { cookie }),
      404,
      'CANVAS_NOT_FOUND',
    );
    await failure(
      call(`/api/v1/canvases?projectId=${id}`, undefined, { cookie }),
      404,
      'PROJECT_NOT_FOUND',
    );
    await failure(
      call(
        '/api/v1/canvases',
        { requestId: randomUUID(), projectId: id, title: 'Foreign' },
        { cookie },
      ),
      404,
      'PROJECT_NOT_FOUND',
    );
  }
  expect(
    await read(
      call(`/api/v1/canvas-projects?q=${encodeURIComponent(project.name)}`, undefined, {
        cookie: otherCookie,
      }),
    ),
  ).toEqual({ items: [], nextCursor: null });
  expect(await canvasCounts()).toEqual(before);
});

it('enforces session, Origin, methods, query and JSON boundaries without database writes', async () => {
  const project = await createProject();
  const before = await canvasCounts();
  for (const path of [
    '/api/v1/canvas-projects',
    `/api/v1/canvas-projects/${project.projectId}`,
    `/api/v1/canvases?projectId=${project.projectId}`,
    `/api/v1/canvases/${project.firstCanvasId}`,
  ])
    await failure(call(path, undefined, { cookie: '' }), 401, 'UNAUTHORIZED');
  for (const [path, input] of [
    ['/api/v1/canvas-projects', { requestId: randomUUID(), name: 'Rejected' }],
    [
      '/api/v1/canvases',
      { requestId: randomUUID(), projectId: project.projectId, title: 'Rejected' },
    ],
  ] as const) {
    await failure(call(path, input, { cookie: '' }), 401, 'UNAUTHORIZED');
    await failure(call(path, input, { origin: 'https://foreign.example' }), 403, 'ORIGIN_DENIED');
    await failure(call(path, input, { origin: null }), 403, 'ORIGIN_REQUIRED');
    await failure(call(path, undefined, { method: 'DELETE' }), 405, 'METHOD_NOT_ALLOWED');
    await failure(call(`${path}?ownerId=${ownerId}`, input), 400, 'QUERY_INVALID');
    await failure(call(path, input, { contentType: 'text/plain' }), 415, 'JSON_REQUIRED');
    await failure(call(path, undefined, { rawBody: '{' }), 400, 'BODY_INVALID');
    // Invalid bytes inside otherwise valid JSON must not become replacement characters.
    const invalidUtf8 = Buffer.concat([
      Buffer.from(JSON.stringify(input).slice(0, -2)),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ]);
    await failure(call(path, undefined, { rawBody: invalidUtf8 }), 400, 'BODY_INVALID');
    await failure(call(path, undefined, { rawBody: ' '.repeat(8193) }), 413, 'BODY_TOO_LARGE');
    for (const value of [
      null,
      [],
      {},
      { ...input, ownerId: otherId },
      { ...input, userId: otherId },
      { ...input, document: emptyDocument },
      { ...input, revision: '0' },
    ])
      await failure(call(path, value), 400, 'BODY_INVALID');
    await failure(call(path, { ...input, requestId: 'not-a-uuid' }), 400, 'ID_INVALID');
    const preflight = await call(path, undefined, { method: 'OPTIONS', cookie: '' });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
    await failure(
      call(path, undefined, { method: 'OPTIONS', origin: null }),
      403,
      'ORIGIN_REQUIRED',
    );
  }
  for (const path of [
    `/api/v1/canvas-projects/${project.projectId}`,
    `/api/v1/canvases/${project.firstCanvasId}`,
  ]) {
    const wrongMethod = await failure(call(path, {}), 405, 'METHOD_NOT_ALLOWED');
    expect(wrongMethod.headers.get('allow')).toBe(
      path.includes('/canvases/') ? 'GET, PATCH, OPTIONS' : 'GET, OPTIONS',
    );
    await failure(call(`${path}?extra=1`), 400, 'QUERY_INVALID');
    await failure(
      call(path, undefined, { origin: 'https://foreign.example' }),
      403,
      'ORIGIN_DENIED',
    );
    expect((await call(path, undefined, { origin: null })).status).toBe(200);
  }
  for (const path of [
    '/api/v1/canvas-projects?ownerId=foreign',
    '/api/v1/canvas-projects?limit=0',
    '/api/v1/canvas-projects?limit=101',
    '/api/v1/canvas-projects?limit=1&limit=2',
    `/api/v1/canvases?projectId=${project.projectId}&extra=1`,
  ])
    await failure(call(path), 400, 'QUERY_INVALID');
  await failure(call('/api/v1/canvas-projects?cursor=invalid'), 400, 'CURSOR_INVALID');
  await failure(call('/api/v1/canvases'), 400, 'ID_INVALID');
  await failure(call('/api/v1/canvases/not-a-uuid'), 400, 'ID_INVALID');
  await failure(call('/api/v1/canvas-projects/not-a-uuid'), 400, 'ID_INVALID');
  for (const name of ['  ', '\u0000', '画'.repeat(86)])
    await failure(
      call('/api/v1/canvas-projects', { requestId: randomUUID(), name }),
      400,
      'NAME_INVALID',
    );
  await failure(
    call('/api/v1/canvases', {
      requestId: randomUUID(),
      projectId: project.projectId,
      title: '\u0000',
    }),
    400,
    'NAME_INVALID',
  );
  expect(await canvasCounts()).toEqual(before);
});

it('saves a real graph and reports revision conflicts through the Cookie-authenticated PATCH route', async () => {
  const project = await createProject('保存与冲突');
  const path = `/api/v1/canvases/${project.firstCanvasId}`;
  const records = Array.from({ length: 32 }, (_, i) => ({
    id: `node:${i}`,
    type: 'free-canvas-node',
    x: i * 10,
    y: 20,
    props: { nodeType: 'text', content: '中文草稿'.repeat(100) },
  }));
  const document = {
    schemaVersion: 1,
    records,
    businessBindings: [],
    viewport: { x: 80, y: -20, zoom: 0.7 },
  };
  const input = { requestId: randomUUID(), baseRevision: '0', title: '保存后', document };
  expect(Buffer.byteLength(JSON.stringify(input))).toBeGreaterThan(8192);
  const response = await call(path, input, { method: 'PATCH' });
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get('x-request-id')).not.toBe(input.requestId);
  const saved = await response.json();
  expect(saved).toMatchObject({ id: project.firstCanvasId, revision: '1', title: '保存后' });
  expect(await read(call(path))).toEqual({ ...saved, document });
  expect(await read(call(path, input, { method: 'PATCH' }))).toEqual(saved);
  const stale = await call(
    path,
    { ...input, requestId: randomUUID(), title: '仍为旧稿' },
    { method: 'PATCH' },
  );
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    error: { code: 'REVISION_CONFLICT', currentRevision: '1' },
  });
  expect(await read(call(path))).toEqual({ ...saved, document });
});

it('rejects unauthenticated, foreign, over-limit and forged-result PATCH requests without changing the document', async () => {
  const project = await createProject(),
    path = `/api/v1/canvases/${project.firstCanvasId}`;
  const before = await read(call(path)),
    counts = await canvasCounts();
  const input = { requestId: randomUUID(), baseRevision: '0', title: '不得保存' };
  await failure(call(path, input, { method: 'PATCH', cookie: '' }), 401, 'UNAUTHORIZED');
  await failure(
    call(path, input, { method: 'PATCH', cookie: otherCookie }),
    404,
    'CANVAS_NOT_FOUND',
  );
  await failure(call(path, input, { method: 'PATCH', origin: null }), 403, 'ORIGIN_REQUIRED');
  await failure(
    call(path, input, { method: 'PATCH', contentType: 'text/plain' }),
    415,
    'JSON_REQUIRED',
  );
  await failure(call(path + '?extra=1', input, { method: 'PATCH' }), 400, 'QUERY_INVALID');
  await failure(
    call(path, { ...input, ownerId: otherId }, { method: 'PATCH' }),
    400,
    'BODY_INVALID',
  );
  await failure(
    call(
      path,
      { ...input, document: { ...emptyDocument, results: [{ assetId: randomUUID() }] } },
      { method: 'PATCH' },
    ),
    400,
    'DOCUMENT_INVALID',
  );
  await failure(
    call(path, undefined, { method: 'PATCH', rawBody: ' '.repeat(8 * 1024 * 1024 + 1) }),
    413,
    'BODY_TOO_LARGE',
  );
  const preflight = await call(path, undefined, { method: 'OPTIONS', cookie: '' });
  expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, PATCH, OPTIONS');
  expect(await read(call(path))).toEqual(before);
  expect(await canvasCounts()).toEqual(counts);
});

it('accepts an exact8MiB raw HTTP save and preserves it when a valid JSON request grows one byte too large', async () => {
  const project = await createProject(),
    path = `/api/v1/canvases/${project.firstCanvasId}`;
  const document = {
    schemaVersion: 1,
    records: [
      {
        id: 'text:large',
        type: 'free-canvas-node',
        x: 0,
        y: 0,
        props: { nodeType: 'text', content: '' },
      },
    ],
    businessBindings: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
  const input = { requestId: randomUUID(), baseRevision: '0', document };
  const contentBytes = 8 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(input));
  document.records[0]!.props.content = 'x'.repeat(contentBytes);
  expect(Buffer.byteLength(JSON.stringify(input))).toBe(8 * 1024 * 1024);
  const saved = await read<Canvas>(call(path, input, { method: 'PATCH' }));
  expect(saved.revision).toBe('1');
  const larger = {
    ...input,
    requestId: randomUUID(),
    baseRevision: '1',
    document: {
      ...document,
      records: [
        {
          ...document.records[0]!,
          props: {
            ...document.records[0]!.props,
            content: document.records[0]!.props.content + 'x',
          },
        },
      ],
    },
  };
  expect(Buffer.byteLength(JSON.stringify(larger))).toBe(8 * 1024 * 1024 + 1);
  await failure(call(path, larger, { method: 'PATCH' }), 413, 'BODY_TOO_LARGE');
  const current = await read<Canvas & { document: typeof document }>(call(path));
  expect(current.revision).toBe('1');
  expect(current.document.records[0]!.props.content).toBe(document.records[0]!.props.content);
});

it('rereads projects, documents and creation replay after disposing and remounting the plugin', async () => {
  const input = { requestId: randomUUID(), name: 'Survives restart' };
  const project = await read<Project>(call('/api/v1/canvas-projects', input), 201);
  const saveInput = {
    requestId: randomUUID(),
    baseRevision: '0',
    document: { ...emptyDocument, viewport: { x: 345, y: -120, zoom: 0.5 } },
  };
  const saved = await read(
    call(`/api/v1/canvases/${project.firstCanvasId}`, saveInput, { method: 'PATCH' }),
  );
  const document = await read(call(`/api/v1/canvases/${project.firstCanvasId}`));
  const before = await canvasCounts();
  await plugin.dispose();
  expect((await call(`/api/v1/canvas-projects/${project.projectId}`)).status).toBe(404);
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
  expect(await read(call(`/api/v1/canvas-projects/${project.projectId}`))).toEqual(project);
  expect(await read(call(`/api/v1/canvases/${project.firstCanvasId}`))).toEqual(document);
  expect(
    await read(call(`/api/v1/canvases/${project.firstCanvasId}`, saveInput, { method: 'PATCH' })),
  ).toEqual(saved);
  expect(await read(call('/api/v1/canvas-projects', input), 201)).toEqual(project);
  expect(await canvasCounts()).toEqual(before);
});

it.each(['节点/中文%20', '.', '..', '%2e%2e'])(
  'publishes manual results through actual Cookie routes with lossless node ID %s',
  async (node) => {
    const p = await createProject('节点结果路由');
    const path = `/api/v1/canvases/${p.firstCanvasId}/nodes/${Buffer.from(node).toString('base64url')}`;
    await read(
      call(
        `/api/v1/canvases/${p.firstCanvasId}`,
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
                props: { nodeType: 'text', content: '未定稿' },
              },
            ],
          },
        },
        { method: 'PATCH' },
      ),
    );
    const input = {
      requestId: randomUUID(),
      expectedOutputVersion: '0',
      text: '已确认正文\nhttps://example.invalid',
      select: true,
    };
    const first = await read<{
      outputVersion: string;
      currentResultId: string;
      result: { resultId: string };
    }>(call(path + '/results', input), 201);
    expect(first.outputVersion).toBe('1');
    expect(first.currentResultId).toBe(first.result.resultId);
    expect(await read(call(path + '/results', input), 201)).toEqual(first);
    await failure(call(path + '/results', { ...input, text: '改写同键' }), 409, 'REQUEST_CONFLICT');
    const conflict = await call(
      path + '/current-result',
      {
        requestId: randomUUID(),
        expectedOutputVersion: '0',
        resultId: first.result.resultId,
      },
      { method: 'PUT' },
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { currentOutputVersion: '1' } });
    const changed = await read<{ outputVersion: string }>(
      call(
        path + '/current-result',
        {
          requestId: randomUUID(),
          expectedOutputVersion: '1',
          resultId: first.result.resultId,
        },
        { method: 'PUT' },
      ),
    );
    expect(changed.outputVersion).toBe('2');
    expect(await read(call(path + '/results?limit=1'))).toMatchObject({
      outputVersion: '2',
      currentResult: first.result,
      items: [first.result],
      nextCursor: null,
    });
    await failure(call(path + '/results', input, { cookie: otherCookie }), 404, 'CANVAS_NOT_FOUND');
    await failure(call(path + '/results', input, { cookie: '' }), 401, 'UNAUTHORIZED');
    await failure(call(path + '/results', input, { origin: null }), 403, 'ORIGIN_REQUIRED');
    await failure(
      call(path + '/results', input, { contentType: 'text/plain' }),
      415,
      'JSON_REQUIRED',
    );
    await failure(call(path + '/results?limit=1', input), 400, 'QUERY_INVALID');
    await failure(
      call(path + '/results', {
        ...input,
        requestId: randomUUID(),
        expectedOutputVersion: '2',
        assetId: randomUUID(),
      }),
      400,
      'BODY_INVALID',
    );
    await failure(call(path + '/current-result'), 405, 'METHOD_NOT_ALLOWED');
    const preflight = await call(path + '/current-result', undefined, { method: 'OPTIONS' });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toBe('PUT, OPTIONS');
    const unavailable = randomUUID();
    expect(
      await read(
        call(`/api/v1/canvases/${p.firstCanvasId}/assets/resolve`, {
          assetIds: [unavailable, unavailable],
        }),
      ),
    ).toEqual({ items: [{ assetId: unavailable, available: false }] });
    await failure(
      call(
        `/api/v1/canvases/${p.firstCanvasId}/assets/resolve`,
        { assetIds: [unavailable] },
        { cookie: otherCookie },
      ),
      404,
      'CANVAS_NOT_FOUND',
    );
    expect(await read<Canvas>(call(`/api/v1/canvases/${p.firstCanvasId}`))).toMatchObject({
      revision: '1',
    });
  },
);

it('leaves canvas routes unmounted when the canvas opt-in is absent', async () => {
  const before = await canvasCounts();
  await plugin.dispose();
  vi.stubEnv('MIO_CANVAS_ENABLED', undefined);
  const registrations = vi.spyOn(ctx.webServer, 'register');
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
  const paths = registrations.mock.calls.map(([route]) => route.path);
  expect(paths).toContain('/api/v1/assets');
  expect(paths).not.toContain('/api/v1/canvas-projects');
  expect(paths).not.toContain('/api/v1/canvases');
  // Auth and assets still mount, so these 404s are specific to the canvas switch.
  expect(await read(call('/api/auth/get-session'))).toMatchObject({ user: { id: ownerId } });
  await failure(call(`/api/v1/assets/${randomUUID()}`), 404, 'ASSET_NOT_FOUND');
  // The foundation fallback has its own Origin policy. Omit Origin to reach its
  // unknown-path response and verify these requests never enter a canvas handler.
  for (const path of ['/api/v1/canvas-projects', '/api/v1/canvases']) {
    expect((await call(path, undefined, { origin: null })).status).toBe(404);
    expect((await call(`${path}/${randomUUID()}`, undefined, { origin: null })).status).toBe(404);
    expect(
      (await call(path, { requestId: randomUUID(), name: 'Disabled' }, { origin: null })).status,
    ).toBe(404);
    expect((await call(path, undefined, { method: 'OPTIONS', origin: null })).status).toBe(404);
  }
  expect(await canvasCounts()).toEqual(before);
});
