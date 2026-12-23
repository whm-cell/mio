import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import { createHomeExamplesHandler } from '../src/home-examples/http.ts';
import { runNextExample, type ExampleRuntime } from '../src/home-examples/jobs.ts';
import { createHomeExamples } from '../src/home-examples/service.ts';
import { enqueuePublish } from '../src/home-examples/slots.ts';
import { deletionAuthFixture } from './account-deletion/fixture.ts';
import { libraryFixture } from './asset-library/fixture.ts';
import { document, node, serveCanvas } from './canvas/fixture.ts';
import { listenLoopback } from './support/http-server.ts';

type Auth = Awaited<ReturnType<typeof deletionAuthFixture>>;
type User = Awaited<ReturnType<Auth['register']>>;
let sessions: Auth;
let author: User, reader: User;

beforeAll(async () => {
  sessions = await deletionAuthFixture();
  [author, reader] = await Promise.all([sessions.register(), sessions.register()]);
});
afterAll(async () => {
  await sessions?.close();
});

async function serve(runtime: ExampleRuntime) {
  const home = createHomeExamples(runtime);
  const origin = sessions.config.baseURL;
  let lookups = 0;
  const identity = async (headers: Headers) => {
    lookups++;
    return sessions.auth.identity(headers);
  };
  const server = createServer(createHomeExamplesHandler(home, identity, sessions.config.origins));
  const { port } = await listenLoopback(server);
  onTestFinished(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await home.close();
  });
  const base = 'http://127.0.0.1:' + port + '/api/v1/home-examples';
  const post = { method: 'POST', headers: { origin, cookie: reader.cookie } };
  return { base, origin, post, lookups: () => lookups };
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({
    error: { code, message: code, requestId: response.headers.get('X-Request-Id') },
  });
}

it('serves empty public slots without reading sessions and enforces origin, method and claim input boundaries', async () => {
  const f = await libraryFixture();
  const { base, origin, lookups, post } = await serve(f);
  const claim = base + '/canvas/claim';
  const job = base + '/claims/' + randomUUID();
  const publicRead = await fetch(base, { headers: post.headers });
  expect(publicRead.status).toBe(200);
  expect(publicRead.headers.get('Access-Control-Allow-Origin')).toBe(origin);
  expect(publicRead.headers.get('Access-Control-Allow-Credentials')).toBe('true');
  expect(publicRead.headers.get('Vary')).toBe('Origin');
  expect(publicRead.headers.get('Cache-Control')).toBe('no-store');
  expect(publicRead.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(publicRead.headers.get('X-Request-Id')).toBeTruthy();
  expect(publicRead.headers.get('Set-Cookie')).toBeNull();
  expect(await publicRead.json()).toEqual({ canvas: null, drama: null });
  for (const url of [base, claim, job]) {
    const preflight = await fetch(url, { method: 'OPTIONS', headers: { origin } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe(
      url === claim ? 'POST, OPTIONS' : 'GET, OPTIONS',
    );
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type');
    await expectError(await fetch(url, { method: 'OPTIONS' }), 403, 'ORIGIN_REQUIRED');
    await expectError(
      await fetch(url, { headers: { origin: origin + '/' } }),
      403,
      'ORIGIN_DENIED',
    );
    await expectError(await fetch(url + '?ownerId=forged'), 400, 'QUERY_INVALID');
  }
  const wrong = await fetch(base, post);
  expect(wrong.headers.get('Allow')).toBe('GET, OPTIONS');
  await expectError(wrong, 405, 'METHOD_NOT_ALLOWED');
  await expectError(await fetch(claim), 405, 'METHOD_NOT_ALLOWED');
  await expectError(await fetch(base + '/extra'), 404, 'NOT_FOUND');
  expect(lookups()).toBe(0);

  await expectError(
    await fetch(claim, { method: 'POST', headers: { origin, authorization: 'Bearer ignored' } }),
    401,
    'UNAUTHORIZED',
  );
  await expectError(await fetch(job), 401, 'UNAUTHORIZED');
  await expectError(
    await fetch(claim, { method: 'POST', headers: { cookie: reader.cookie } }),
    403,
    'ORIGIN_REQUIRED',
  );
  await expectError(await fetch(claim, { ...post, body: '{}' }), 415, 'JSON_REQUIRED');
  const headers = { ...post.headers, 'content-type': 'application/json' };
  for (const body of ['{"ownerId":"forged"}', 'null', '[]', '{'])
    await expectError(await fetch(claim, { method: 'POST', headers, body }), 400, 'QUERY_INVALID');
  await expectError(
    await fetch(claim, { method: 'POST', headers, body: ' '.repeat(8193) }),
    413,
    'BODY_TOO_LARGE',
  );
  await expectError(await fetch(base + '/unknown/claim', post), 400, 'QUERY_INVALID');
  await expectError(await fetch(base + '/claims/bad-id', { headers }), 400, 'QUERY_INVALID');
  await expectError(await fetch(job, { headers }), 404, 'PROJECT_NOT_FOUND');
  await expectError(await fetch(claim, post), 404, 'HOME_EXAMPLE_NOT_CONFIGURED');
  expect((await f.pool.query('SELECT 1 FROM mio_home_example_claims')).rowCount).toBe(0);
});

it('publishes a safe signed cover, survives source purge and reuses only an active canvas claim', async () => {
  const f = await libraryFixture();
  const canvas = await serveCanvas(f.database.url, author, reader.userId, false, f);
  const { projectId, firstCanvasId } = await canvas.project('作者项目');
  const assetId = await f.asset(author.userId);
  const key = () => ({ requestId: randomUUID() });
  const patch = await canvas.request('canvases/' + firstCanvasId, 'PATCH', {
    ...key(),
    baseRevision: 0,
    document: document([node('image', 'image', { assetId })]),
  });
  expect(patch.status).toBe(200);
  await f.pool.query(
    `INSERT INTO mio_asset_thumbnails(asset_id,owner_id,thumbnail_key,content_type,size_bytes,width,height)
     VALUES($1,$2,'mio/thumbnails/author.webp','image/webp',42,480,240)`,
    [assetId, author.userId],
  );
  const copied = new Set<string>();
  f.objects.head = async () => ({ size: 42, etag: 'original' });
  f.objects.copy = async (_from, to) => {
    copied.add(to);
    return { etag: 'frozen' };
  };
  await enqueuePublish(f.pool, 'admin', 'canvas', {
    userId: author.userId,
    projectId,
    expectedRevision: 0,
    title: '画布示例',
  });
  expect(await runNextExample(f)).toBe(true);
  const frozen = (
    await f.pool.query<{ example_project_id: string; raw_key: string }>(
      `SELECT e.example_project_id,a.raw_key FROM mio_home_examples e
       JOIN mio_assets a ON a.id=e.cover_asset_id WHERE e.slot='canvas'`,
    )
  ).rows[0]!;
  expect(copied.has(frozen.raw_key)).toBe(true);
  const writes = new Set(copied);
  const purge = (id: string, cookie: string) =>
    canvas.request('canvas-projects/' + id + '/purge', 'POST', key(), cookie);
  expect((await purge(projectId, 'alice')).status).toBe(200);
  const { base, post, lookups } = await serve(f);
  const publicRead = await fetch(base);
  expect(publicRead.status).toBe(200);
  expect(await publicRead.json()).toEqual({
    canvas: {
      slot: 'canvas',
      revision: 1,
      title: '画布示例',
      coverUrl: f.objects.originalUrl!(frozen.raw_key, 'image/webp'),
    },
    drama: null,
  });
  expect(lookups()).toBe(0);
  const claim = async (options: RequestInit = post) => {
    const response = await fetch(base + '/canvas/claim', options);
    expect(response.status).toBe(200);
    return (await response.json()) as {
      projectId: string;
      defaultCanvasId: string;
      reused: boolean;
    };
  };
  const [first, second] = await Promise.all([
    claim(),
    claim({
      method: 'POST',
      headers: { ...post.headers, 'content-type': 'application/json' },
      body: '{}',
    }),
  ]);
  expect(first).toEqual({
    status: 'ready',
    slot: 'canvas',
    projectId: expect.any(String),
    defaultCanvasId: expect.any(String),
    reused: expect.any(Boolean),
  });
  expect(second).toEqual({ ...first, reused: !first.reused });
  expect([projectId, frozen.example_project_id]).not.toContain(first.projectId);
  expect(await canvas.store.project(reader.userId, first.projectId)).toMatchObject({
    defaultCanvasId: first.defaultCanvasId,
  });
  expect(await claim()).toEqual({ ...first, reused: true });
  expect(
    (await canvas.request('canvas-projects/' + first.projectId, 'DELETE', key(), 'bob')).status,
  ).toBe(200);
  const replacement = await claim();
  expect(replacement.reused).toBe(false);
  expect(replacement.projectId).not.toBe(first.projectId);
  expect((await purge(replacement.projectId, 'bob')).status).toBe(200);
  const latest = await claim();
  expect(latest.reused).toBe(false);
  expect([first.projectId, replacement.projectId]).not.toContain(latest.projectId);
  expect(
    (await f.pool.query('SELECT owner_id,project_id FROM mio_home_example_claims')).rows,
  ).toEqual([{ owner_id: reader.userId, project_id: latest.projectId }]);
  expect(copied).toEqual(writes);
  f.objects.originalUrl = () => {
    throw new Error('private signing detail');
  };
  await expectError(await fetch(base), 503, 'HOME_EXAMPLES_UNAVAILABLE');
});

it('queues a drama claim and exposes its outcome only to that user, excluding publish jobs', async () => {
  const f = await libraryFixture();
  const project = await f.drama(author.userId);
  await f.pool.query(
    "INSERT INTO mio_drama_script_workspaces(project_id,owner_id,stage,text) VALUES($1,$2,'draft','剧本')",
    [project.id, author.userId],
  );
  const publish = await enqueuePublish(f.pool, reader.userId, 'drama', {
    userId: author.userId,
    projectId: project.id,
    expectedRevision: 0,
  });
  expect(await runNextExample(f)).toBe(true);
  const { base, post } = await serve(f);
  expect(await (await fetch(base)).json()).toEqual({
    canvas: null,
    drama: { slot: 'drama', revision: 1, title: '作品', coverUrl: null },
  });
  const claim = () => fetch(base + '/drama/claim', post);
  const pending = await claim();
  expect(pending.status).toBe(202);
  const body = (await pending.json()) as { jobId: string };
  expect(body).toEqual({ status: 'pending', slot: 'drama', jobId: expect.any(String) });
  const job = (jobId: string, cookie: string) =>
    fetch(base + '/claims/' + jobId, { headers: { cookie } });
  await expectError(await job(publish.jobId, reader.cookie), 404, 'PROJECT_NOT_FOUND');
  await expectError(await job(body.jobId, author.cookie), 404, 'PROJECT_NOT_FOUND');
  await expectError(await fetch(base + '/claims/' + body.jobId), 401, 'UNAUTHORIZED');
  const read = async () => {
    const response = await job(body.jobId, reader.cookie);
    expect(response.status).toBe(200);
    return response.json();
  };
  await expect.poll(read, { timeout: 8000 }).toEqual({
    jobId: body.jobId,
    slot: 'drama',
    status: 'succeeded',
    projectId: expect.any(String),
    errorCode: null,
  });
  const { projectId } = await read();
  expect(projectId).not.toBe(project.id);
  const ready = await claim();
  expect(ready.status).toBe(200);
  expect(await ready.json()).toEqual({ status: 'ready', slot: 'drama', projectId, reused: true });
});
