import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import { createAdminHandler } from '../../src/admin/http.ts';
import { adminSchemaSQL } from '../../src/admin/schema.ts';
import { createAdminService } from '../../src/admin/service.ts';
import { createAdminStore } from '../../src/admin/store.ts';
import { hashAdminPassword } from '../../src/auth/admin-password.ts';
import { createHomeExamplesHandler } from '../../src/home-examples/http.ts';
import { createHomeExamples } from '../../src/home-examples/service.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { deletionAuthFixture } from '../account-deletion/fixture.ts';
import { libraryFixture } from '../asset-library/fixture.ts';
import { serveCanvas } from '../canvas/fixture.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';

const origin = 'https://admin.example.test';
const credentials = { username: 'examples_admin', password: 'examples-test-password' };
const root = '/home-examples';
const canvas = root + '/canvas';
const drama = root + '/drama';
const jobs = root + '/jobs/';
const empty = { canvas: null, drama: null };
let sessions: Awaited<ReturnType<typeof deletionAuthFixture>>;
let db: Awaited<ReturnType<typeof authDatabase>>;
let audits: Pool;
let providers: ReturnType<typeof createProviderService>;
let admin: ReturnType<typeof createAdminService>;

beforeAll(async () => {
  // Auth, admin and media have independent search paths, as in a split deployment.
  sessions = await deletionAuthFixture();
  db = await authDatabase();
  audits = new Pool({ connectionString: db.observerURL });
  await audits.query(providerSchemaSQL);
  await audits.query(adminSchemaSQL);
  const config = { databaseURL: db.url, masterKey: randomBytes(32), masterKeyId: 'examples' };
  providers = createProviderService(await createProviderStore(config), config);
  const store = await createAdminStore({ databaseURL: db.url, allowedOrigins: [origin] });
  admin = createAdminService(store, providers, config);
  await store.bootstrapSuperAdmin(
    credentials.username,
    await hashAdminPassword(credentials.password),
  );
});

afterAll(async () => {
  await admin?.close();
  await providers?.close();
  await audits?.end();
  await db?.close();
  await sessions?.close();
});

async function serve() {
  await audits.query('TRUNCATE mio_admin_audit_logs');
  const author = await sessions.register();
  const f = await libraryFixture();
  const projects = await serveCanvas(f.database.url, author, f.otherId, false, f);
  const { id } = await f.drama(author.userId);
  const home = createHomeExamples(f);
  const manage = createAdminHandler(
    admin,
    [origin],
    undefined,
    undefined,
    sessions.auth,
    home.management,
  );
  const display = createHomeExamplesHandler(home, sessions.auth.identity, sessions.config.origins);
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/v1/admin/')) void manage(req, res);
    else void display(req, res);
  });
  const base = 'http://127.0.0.1:' + (await listenLoopback(server)).port + '/api/v1';
  onTestFinished(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await home.close();
  });
  const login = await fetch(base + '/admin/auth/login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify(credentials),
  });
  expect(login.status).toBe(200);
  const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  expect(cookie).toMatch(/^mio\.admin_session=/);
  const { admin: actor } = (await login.json()) as { admin: { id: string } };
  function request(path: string, method = 'GET', body?: unknown, session = cookie) {
    return fetch(base + '/admin' + path, {
      method,
      headers: {
        origin,
        ...(session ? { cookie: session } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  const get = (path: string) => json(request(path));
  const cards = () => json(fetch(base + root));
  const candidates = '/users/' + author.userId + '/example-candidates';
  const source = { userId: author.userId, projectId: id, expectedRevision: 0 };
  return { ...f, projects, author, actor, request, get, cards, candidates, source };
}

async function json(call: Promise<Response> | Response, status = 200) {
  const response = await call;
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(status);
  return body;
}
async function error(call: Promise<Response> | Response, status: number, code: string) {
  expect(await json(call, status)).toMatchObject({ error: { code } });
}

it('requires an admin session on all five routes and rejects malformed requests before writing', async () => {
  const { request, author, candidates, source, pool } = await serve();
  const job = jobs + randomUUID();
  for (const [url, method] of [
    [candidates, 'GET'],
    [root, 'GET'],
    [job, 'GET'],
    [canvas, 'PUT'],
    [drama, 'DELETE'],
  ] as const) {
    for (const session of ['', author.cookie])
      await error(
        request(url, method, method === 'GET' ? undefined : { extra: true }, session),
        401,
        'UNAUTHORIZED',
      );
  }
  await error(request('/users', 'GET', undefined, author.cookie), 401, 'ADMIN_UNAUTHORIZED');
  const options = await request(canvas, 'OPTIONS', undefined, '');
  expect(options.status).toBe(204);
  expect(options.headers.get('access-control-allow-methods')).toBe('PUT, DELETE, OPTIONS');
  for (const query of [
    '',
    'kind=other',
    'kind=canvas&kind=drama',
    'kind=drama&limit=0',
    'kind=drama&limit=101',
    'kind=drama&cursor=bad',
    'kind=canvas&cursor=9999999999999999999.' + randomUUID(),
    'kind=canvas&extra=1',
  ])
    await error(request(candidates + '?' + query), 400, 'QUERY_INVALID');
  for (const path of [root, job])
    await error(request(path + '?actorId=test'), 400, 'QUERY_INVALID');
  await error(request(drama + '?extra=1', 'PUT', source), 400, 'QUERY_INVALID');
  await error(request(root + '/other', 'PUT', source), 400, 'ADMIN_INPUT_INVALID');
  await error(request(drama, 'DELETE', source), 400, 'ADMIN_INPUT_INVALID');
  for (const body of [
    {},
    { ...source, projectId: 'bad' },
    { ...source, title: '  ' },
    { ...source, expectedRevision: -1 },
    { ...source, expectedRevision: '0' },
    { ...source, actorId: 'forged' },
  ])
    await error(request(drama, 'PUT', body), 400, 'ADMIN_INPUT_INVALID');
  await error(request(job), 404, 'PROJECT_NOT_FOUND');
  expect(
    (await audits.query("SELECT 1 FROM mio_admin_audit_logs WHERE action LIKE 'home_example.%'"))
      .rowCount,
  ).toBe(0);
  await audits.query(
    "ALTER TABLE mio_admin_audit_logs ADD CONSTRAINT refuse_publish CHECK(action <> 'home_example.publish')",
  );
  try {
    await error(request(drama, 'PUT', source), 503, 'ADMIN_UNAVAILABLE');
  } finally {
    await audits.query('ALTER TABLE mio_admin_audit_logs DROP CONSTRAINT refuse_publish');
  }
  expect((await pool.query('SELECT 1 FROM mio_home_example_jobs')).rowCount).toBe(0);
  const claimId = randomUUID();
  await pool.query(
    `INSERT INTO mio_home_example_jobs(id,kind,slot,actor_id,source_owner_id,source_project_id,example_revision,status)
     VALUES($1,'claim_drama','drama',$2,'system:home-example',$3,1,'succeeded')`,
    [claimId, author.userId, randomUUID()],
  );
  await error(request(jobs + claimId), 404, 'PROJECT_NOT_FOUND');
});

it('pages literal name matches within the selected owner and kind, excluding archived projects', async () => {
  const { get, request, author, source, candidates, projects, pool } = await serve();
  const { userId } = author;
  expect(await get('/users?q=' + encodeURIComponent(author.email))).toMatchObject({
    items: [{ userId }],
  });
  const foreign = await projects.project('Intro%_foreign', 'bob');
  const archived = await projects.project('Intro%_archived');
  await pool.query('UPDATE mio_canvas_projects SET archived_at=now() WHERE id=$1', [
    archived.projectId,
  ]);
  // The first two rows tie. The third has a larger UUID but is one microsecond older.
  const [low, mid, high] = [randomUUID(), randomUUID(), randomUUID()].sort();
  const ids = [mid, low, high];
  await pool.query(
    `INSERT INTO mio_canvas_projects(id,owner_id,name,updated_at)
     SELECT id,$1,'Intro%_' || n, '2026-01-01 00:00:00.123456Z'::timestamptz - (n/3)*interval '1 microsecond'
     FROM unnest($2::uuid[]) WITH ORDINALITY AS matches(id,n)`,
    [userId, ids],
  );
  await pool.query(
    "INSERT INTO mio_canvas_projects(id,owner_id,name,updated_at) SELECT gen_random_uuid(),$1,'IntroXXXXX' || i,'2026-01-02' FROM generate_series(1,18) i",
    [userId],
  );
  const path = candidates + '?kind=canvas';
  const first = (await get(path)) as { items: unknown[]; nextCursor: string };
  expect(first.items).toHaveLength(20);
  expect(await get(path + '&cursor=' + first.nextCursor)).toMatchObject({
    items: [{ projectId: ids[2] }],
    nextCursor: null,
  });
  const search = path + '&limit=1&q=' + encodeURIComponent('intro%_');
  let page = search;
  for (const [index, projectId] of ids.entries()) {
    const result = (await get(page)) as { nextCursor: string | null };
    expect(result).toEqual({
      items: [
        {
          projectId,
          name: 'Intro%_' + (index + 1),
          updatedAt: '2026-01-01T00:00:00.123Z',
          isCurrentSourceExample: false,
        },
      ],
      nextCursor: index === 2 ? null : expect.any(String),
    });
    page = search + '&cursor=' + result.nextCursor;
  }
  expect(await get(candidates + '?kind=drama')).toMatchObject({
    items: [{ projectId: source.projectId, name: '作品' }],
    nextCursor: null,
  });
  await pool.query("UPDATE mio_drama_projects SET status='archived' WHERE id=$1", [
    source.projectId,
  ]);
  expect(await get(candidates + '?kind=drama')).toEqual({ items: [], nextCursor: null });
  await error(request('/users/missing/example-candidates?kind=drama'), 404, 'USER_NOT_FOUND');
  await error(request(drama, 'PUT', { ...source, userId: 'missing' }), 404, 'USER_NOT_FOUND');
  await error(request(drama, 'PUT', source), 409, 'PROJECT_ARCHIVED');
  await error(
    request(canvas, 'PUT', { ...source, projectId: archived.projectId }),
    409,
    'PROJECT_ARCHIVED',
  );
  for (const projectId of [foreign.projectId, randomUUID()])
    await error(request(canvas, 'PUT', { ...source, projectId }), 404, 'PROJECT_NOT_FOUND');
  expect((await pool.query('SELECT 1 FROM mio_home_example_jobs')).rowCount).toBe(0);
});

it('publishes both slots, reports a running job and conflicts, and clears only the requested public card', async () => {
  const { projects, request, candidates, actor, author, get, cards, source, pool, asset, objects } =
    await serve();
  const { userId, projectId } = source;
  expect(await get(root)).toEqual({ slots: empty, activeJobs: empty });
  const { projectId: canvasId } = await projects.project('画布原名');
  const canvasSource = { ...source, projectId: canvasId };
  const canvasJob = (await json(
    request(canvas, 'PUT', { ...canvasSource, title: '  启程  ' }),
    202,
  )) as { jobId: string };
  expect(canvasJob).toEqual({ jobId: expect.any(String), slot: 'canvas', status: 'pending' });
  await expect
    .poll(() => get(jobs + canvasJob.jobId), { timeout: 8000 })
    .toEqual({ ...canvasJob, status: 'succeeded', errorCode: null });
  const card = { slot: 'canvas', revision: 1, title: '启程', coverUrl: null };
  expect(await cards()).toEqual({ canvas: card, drama: null });
  await pool.query(
    "INSERT INTO mio_drama_script_workspaces(project_id,owner_id,text) VALUES($1,$2,'剧本')",
    [projectId, userId],
  );
  await pool.query('UPDATE mio_drama_projects SET cover_asset_id=$1 WHERE id=$2', [
    await asset(userId),
    projectId,
  ]);
  const gate = Promise.withResolvers<void>();
  let coverKey = '';
  objects.head = async () => ({ size: 42, etag: 'source' });
  objects.copy = async (_from, to) => {
    coverKey = to;
    await gate.promise;
    return { etag: 'frozen' };
  };
  let jobId: string;
  try {
    const attempts = await Promise.all([
      request(drama, 'PUT', source),
      request(drama, 'PUT', source),
    ]);
    expect(attempts.map((item) => item.status).sort()).toEqual([202, 409]);
    await error(
      attempts.find((item) => item.status === 409)!,
      409,
      'HOME_EXAMPLE_PUBLISH_IN_PROGRESS',
    );
    const pending = (await json(
      attempts.find((item) => item.status === 202)!,
      202,
    )) as { jobId: string };
    expect(pending).toEqual({ jobId: expect.any(String), slot: 'drama', status: 'pending' });
    jobId = pending.jobId;
    const running = { ...pending, status: 'running', errorCode: null };
    await expect.poll(() => get(jobs + jobId), { timeout: 8000 }).toEqual(running);
    expect(await get(root)).toMatchObject({
      slots: { canvas: card, drama: null },
      activeJobs: { canvas: null, drama: running },
    });
    await error(
      request(drama, 'DELETE', { expectedRevision: 0 }),
      409,
      'HOME_EXAMPLE_PUBLISH_IN_PROGRESS',
    );
    expect(await cards()).toEqual({ canvas: card, drama: null });
  } finally {
    gate.resolve();
  }
  await expect
    .poll(() => get(jobs + jobId), { timeout: 8000 })
    .toEqual({ jobId, slot: 'drama', status: 'succeeded', errorCode: null });
  expect(coverKey).toMatch(/^mio\/raw\//);
  const otherCard = {
    slot: 'drama',
    revision: 1,
    title: '作品',
    coverUrl: objects.originalUrl!(coverKey, 'image/png'),
  };
  const owner = {
    sourceOwnerId: userId,
    sourceOwnerName: 'private owner',
    updatedBy: actor.id,
    updatedAt: expect.any(String),
  };
  expect(await get(root)).toEqual({
    slots: {
      canvas: { ...card, ...owner, sourceProjectId: canvasId },
      drama: { ...otherCard, ...owner, sourceProjectId: projectId },
    },
    activeJobs: empty,
  });
  expect(await cards()).toEqual({ canvas: card, drama: otherCard });
  expect(await get(candidates + '?kind=canvas')).toMatchObject({
    items: [{ projectId: canvasId, isCurrentSourceExample: true }],
  });
  await error(request(drama, 'PUT', source), 409, 'HOME_EXAMPLE_REVISION_CONFLICT');
  await error(
    request(canvas, 'DELETE', { expectedRevision: 0 }),
    409,
    'HOME_EXAMPLE_REVISION_CONFLICT',
  );
  expect(await json(request(canvas, 'DELETE', { expectedRevision: 1 }))).toEqual({
    slot: 'canvas',
    cleared: true,
    revision: 2,
  });
  expect(await get(root)).toMatchObject({
    slots: { canvas: null, drama: otherCard },
    activeJobs: empty,
  });
  await error(
    request(canvas, 'DELETE', { expectedRevision: 0 }),
    404,
    'HOME_EXAMPLE_NOT_CONFIGURED',
  );
  expect(await sessions.auth.deleteAccount(author, {})).toMatchObject({ status: 'ok' });
  await error(request(candidates + '?kind=drama'), 404, 'USER_NOT_FOUND');
  await error(request(drama, 'PUT', { ...source, expectedRevision: 1 }), 404, 'USER_NOT_FOUND');
  expect(await get(root)).toMatchObject({
    slots: { canvas: null, drama: { ...otherCard, sourceOwnerName: null } },
  });
  expect(await cards()).toEqual({ canvas: null, drama: otherCard });
  const logs = await audits.query(
    `SELECT actor_id,actor_name,action,target_id,after_state FROM mio_admin_audit_logs WHERE action LIKE 'home_example.%'`,
  );
  const byAdmin = { actor_id: actor.id, actor_name: credentials.username, target_id: 'canvas' };
  expect(logs.rows).toEqual(
    expect.arrayContaining([
      { ...byAdmin, action: 'home_example.publish', after_state: { requested: canvasSource } },
      {
        ...byAdmin,
        action: 'home_example.clear',
        after_state: { requested: { expectedRevision: 1 } },
      },
    ]),
  );
}, 30000);
