import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { canvasSchemaSQL, checkCanvasSchema } from '../../src/canvas/schema.ts';
import { createCanvasProjects } from '../../src/canvas/store.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture(migrate = true) {
  const database = await authDatabase();
  const observer = new Pool({ connectionString: database.observerURL });
  const resources: { store?: Awaited<ReturnType<typeof createCanvasProjects>> } = {};
  onTestFinished(async () => {
    try {
      await resources.store?.close();
    } finally {
      try {
        await observer.end();
      } finally {
        await database.close();
      }
    }
  });
  if (migrate) await observer.query(canvasSchemaSQL);
  async function start() {
    return (resources.store = await createCanvasProjects(database.url, 'canvas-test-secret'));
  }
  const counts = async () =>
    (
      await observer.query(`SELECT
    (SELECT count(*)::int FROM mio_canvas_projects) AS projects,
    (SELECT count(*)::int FROM mio_canvases) AS canvases,
    (SELECT count(*)::int FROM mio_canvas_requests) AS requests`)
    ).rows[0];
  return { database, observer, resources, start, counts };
}
const projectInput = (name = '画布项目') => ({ requestId: randomUUID(), name });

it('creates a real project and first empty canvas atomically and survives reopening the store', async () => {
  const f = await fixture(),
    store = await f.start();
  const input = projectInput();
  const project = await store.createProject('owner', input);
  expect(await f.counts()).toEqual({ projects: 1, canvases: 1, requests: 1 });
  expect(await store.getProject('owner', project.projectId)).toEqual(project);
  const canvas = await store.getCanvas('owner', project.firstCanvasId);
  expect(canvas).toMatchObject({
    id: project.firstCanvasId,
    projectId: project.projectId,
    title: '画布1',
    revision: '0',
    document: {
      schemaVersion: 1,
      records: [],
      businessBindings: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
  });
  await store.close();
  delete f.resources.store;
  expect(
    (
      await f.observer.query(
        'SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name=$1',
        [f.database.applicationName],
      )
    ).rows[0].n,
  ).toBe(0);
  const reopened = await f.start();
  expect(await reopened.getCanvas('owner', canvas.id)).toEqual(canvas);
  expect(await reopened.createProject('owner', input)).toEqual(project);
  expect(await f.counts()).toEqual({ projects: 1, canvases: 1, requests: 1 });
});

it('serializes the same request across independent pools without creating duplicate identities', async () => {
  const f = await fixture(),
    one = await f.start();
  const two = await createCanvasProjects(f.database.url, 'canvas-test-secret');
  const input = projectInput();
  try {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => (i % 2 ? one : two).createProject('owner', input)),
    );
    expect(results.every((row) => JSON.stringify(row) === JSON.stringify(results[0]))).toBe(true);
    const p = results[0]!;
    const c = { requestId: randomUUID(), projectId: p.projectId, title: '第二张' };
    const additions = await Promise.all([
      one.createCanvas('owner', c),
      two.createCanvas('owner', c),
    ]);
    expect(additions[0]).toEqual(additions[1]);
    expect(await f.counts()).toEqual({ projects: 1, canvases: 2, requests: 2 });
  } finally {
    await two.close();
  }
});

it('replays before current project-state checks, while changed arguments conflict', async () => {
  const f = await fixture(),
    store = await f.start(),
    input = projectInput();
  const p = await store.createProject('owner', input);
  const c = { requestId: randomUUID(), projectId: p.projectId, title: '第二张' };
  const child = await store.createCanvas('owner', c);
  await f.observer.query('UPDATE mio_canvas_projects SET archived_at=now() WHERE id=$1', [
    p.projectId,
  ]);
  expect(await store.createProject('owner', input)).toEqual(p);
  expect(await store.createCanvas('owner', c)).toEqual(child);
  await expect(store.createProject('owner', { ...input, name: '更改' })).rejects.toMatchObject({
    status: 409,
    code: 'REQUEST_CONFLICT',
  });
  await expect(store.createCanvas('owner', { ...c, title: '更改' })).rejects.toMatchObject({
    status: 409,
    code: 'REQUEST_CONFLICT',
  });
  await expect(
    store.createCanvas('owner', { ...c, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 404 });
  expect((await store.listProjects('owner', new URLSearchParams())).items).toEqual([]);
  expect((await store.getCanvas('owner', child.id)).id).toBe(child.id);
});

it('rolls back both entities and the receipt when a real write fails after their inserts', async () => {
  const f = await fixture(),
    store = await f.start(),
    input = projectInput();
  await f.observer
    .query(`CREATE FUNCTION fail_canvas_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'isolated injected failure'; END $$;
    CREATE TRIGGER fail_canvas_receipt BEFORE INSERT ON mio_canvas_requests
    FOR EACH ROW EXECUTE FUNCTION fail_canvas_receipt()`);
  await expect(store.createProject('owner', input)).rejects.toThrow('isolated injected failure');
  expect(await f.counts()).toEqual({ projects: 0, canvases: 0, requests: 0 });
  await f.observer.query('DROP TRIGGER fail_canvas_receipt ON mio_canvas_requests');
  await store.createProject('owner', input);
  expect(await f.counts()).toEqual({ projects: 1, canvases: 1, requests: 1 });
});

it('does not permit a committed half-project or a canvas owned by somebody else', async () => {
  const f = await fixture();
  const client = await f.observer.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO mio_canvas_projects(id,owner_id,name,name_key,first_canvas_id) VALUES($1,'owner','x','x',$2)`,
      [randomUUID(), randomUUID()],
    );
    await expect(client.query('COMMIT')).rejects.toMatchObject({ code: '23503' });
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  expect(await f.counts()).toEqual({ projects: 0, canvases: 0, requests: 0 });
  const store = await f.start(),
    p = await store.createProject('owner', projectInput());
  await expect(
    f.observer.query(
      `INSERT INTO mio_canvases(id,project_id,owner_id,title,title_key,document) VALUES($1,$2,'other','x','x','{}')`,
      [randomUUID(), p.projectId],
    ),
  ).rejects.toMatchObject({ code: '23503' });
});

it('scopes every lookup and append to the verified owner', async () => {
  const f = await fixture(),
    store = await f.start(),
    input = projectInput();
  const p = await store.createProject('owner', input);
  const before = await f.counts();
  await expect(store.getProject('other', p.projectId)).rejects.toMatchObject({ status: 404 });
  await expect(store.getCanvas('other', p.firstCanvasId)).rejects.toMatchObject({ status: 404 });
  await expect(
    store.createCanvas('other', { requestId: randomUUID(), projectId: p.projectId, title: '侵入' }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    store.listCanvases('other', new URLSearchParams({ projectId: p.projectId })),
  ).rejects.toMatchObject({ status: 404 });
  expect((await store.listProjects('other', new URLSearchParams())).items).toEqual([]);
  expect(await f.counts()).toEqual(before);
  const other = await store.createProject('other', input);
  expect(other.projectId).not.toBe(p.projectId);
});

it('pages literal Unicode name matches and rejects cursor transfer or tampering', async () => {
  const f = await fixture(),
    store = await f.start();
  const a = await store.createProject('owner', projectInput('中文%_A'));
  const b = await store.createProject('owner', projectInput('中文%_B'));
  await store.createProject('owner', projectInput('中文XY'));
  const query = { q: '中文%_', limit: '1' };
  const first = await store.listProjects('owner', new URLSearchParams(query));
  expect(first.items.map((p) => p.projectId)).toEqual([a.projectId]);
  expect(first.nextCursor).toBeTypeOf('string');
  const cursor = first.nextCursor!;
  const last = await store.listProjects('owner', new URLSearchParams({ ...query, cursor }));
  expect(last.items.map((p) => p.projectId)).toEqual([b.projectId]);
  expect(last.nextCursor).toBeNull();
  for (const [owner, q, c] of [
    ['other', query.q, cursor],
    ['owner', '中文', cursor],
    ['owner', query.q, cursor.slice(0, -2) + 'AA'],
  ])
    await expect(
      store.listProjects(owner!, new URLSearchParams({ q: q!, cursor: c! })),
    ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
  await expect(
    store.listCanvases(
      'owner',
      new URLSearchParams({ projectId: a.projectId, cursor, q: query.q }),
    ),
  ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
});

it('retains bigint sequence precision in project-scoped canvas pagination', async () => {
  const f = await fixture(),
    store = await f.start();
  const p = await store.createProject('owner', projectInput());
  await f.observer.query(
    `SELECT setval(pg_get_serial_sequence('mio_canvases','sequence'),9007199254740992)`,
  );
  const a = await store.createCanvas('owner', {
    requestId: randomUUID(),
    projectId: p.projectId,
    title: '大序号A',
  });
  const b = await store.createCanvas('owner', {
    requestId: randomUUID(),
    projectId: p.projectId,
    title: '大序号B',
  });
  const params = { projectId: p.projectId, q: '大序号', limit: '1' };
  const first = await store.listCanvases('owner', new URLSearchParams(params));
  expect(first.items).toEqual([a]);
  const second = await store.listCanvases(
    'owner',
    new URLSearchParams({ ...params, cursor: first.nextCursor! }),
  );
  expect(second.items).toEqual([b]);
  expect(second.nextCursor).toBeNull();
  expect(
    await store.listCanvases('owner', new URLSearchParams({ projectId: p.projectId, q: '无匹配' })),
  ).toEqual({ items: [], nextCursor: null });
  const other = await store.createProject('owner', projectInput('另一个项目'));
  await expect(
    store.listCanvases(
      'owner',
      new URLSearchParams({ ...params, projectId: other.projectId, cursor: first.nextCursor! }),
    ),
  ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
});

it('reapplies migration without modifying existing documents, identities or receipts', async () => {
  const f = await fixture(),
    store = await f.start(),
    input = projectInput();
  const p = await store.createProject('owner', input),
    c = await store.getCanvas('owner', p.firstCanvasId);
  await f.observer.query(canvasSchemaSQL);
  await checkCanvasSchema(f.observer);
  expect(await store.createProject('owner', input)).toEqual(p);
  expect(await store.getCanvas('owner', c.id)).toEqual(c);
  expect(await f.counts()).toEqual({ projects: 1, canvases: 1, requests: 1 });
});

it('never migrates at startup and refuses missing tables or the first-canvas constraint', async () => {
  const f = await fixture(false);
  await expect(f.start()).rejects.toThrow('CANVAS_SCHEMA');
  expect(
    (await f.observer.query("SELECT to_regclass('mio_canvas_projects') AS p")).rows[0].p,
  ).toBeNull();
  await f.observer.query(canvasSchemaSQL);
  await f.observer.query(
    'ALTER TABLE mio_canvas_projects DROP CONSTRAINT mio_canvas_projects_first_canvas',
  );
  await expect(f.start()).rejects.toThrow('CANVAS_SCHEMA');
});

it.each([
  { requestId: randomUUID(), name: 'x', ownerId: 'other' },
  { requestId: randomUUID(), name: 'x', document: {} },
  { requestId: 'bad', name: 'x' },
  { requestId: randomUUID(), name: ' ' },
  { requestId: randomUUID(), name: '字'.repeat(86) },
  { requestId: randomUUID(), name: 'x\u0000y' },
  { requestId: randomUUID(), name: 'x\ud800y' },
])('rejects invalid or authority-bearing create input before any write: %j', async (input) => {
  const f = await fixture(),
    store = await f.start();
  await expect(store.createProject('owner', input)).rejects.toMatchObject({ status: 400 });
  expect(await f.counts()).toEqual({ projects: 0, canvases: 0, requests: 0 });
});

it('normalizes names and request identity consistently without truncation', async () => {
  const f = await fixture(),
    store = await f.start(),
    requestId = randomUUID();
  const p = await store.createProject('owner', {
    requestId: requestId.toUpperCase(),
    name: '  cafe\u0301  ',
  });
  expect(p.name).toBe('café');
  expect(await store.createProject('owner', { requestId, name: 'café' })).toEqual(p);
  expect((await store.createProject('owner', projectInput('字'.repeat(85)))).name).toHaveLength(85);
});

it.each([
  'limit=0',
  'limit=101',
  'limit=1&limit=2',
  'owner=other',
  'projectId=bad',
  'cursor=',
  'q=',
  'q=%00',
])('rejects malformed project query %s', async (query) => {
  const f = await fixture(),
    store = await f.start();
  await expect(store.listProjects('owner', new URLSearchParams(query))).rejects.toMatchObject({
    status: 400,
  });
});
