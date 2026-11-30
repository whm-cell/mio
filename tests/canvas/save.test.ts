import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { canvasSchemaSQL } from '../../src/canvas/schema.ts';
import { createCanvasProjects } from '../../src/canvas/store.ts';
import { authDatabase } from '../support/auth-database.ts';

function document(content = '保存的中文正文') {
  return {
    schemaVersion: 1,
    records: [
      {
        id: 'group:1',
        type: 'canvasGroup',
        x: 10,
        y: 20,
        props: { label: '组合', groupWidth: 600, groupHeight: 400, stacked: true },
      },
      {
        id: 'text:1',
        type: 'free-canvas-node',
        x: 20,
        y: 30,
        props: { nodeType: 'text', parentId: 'group:1', content },
      },
      {
        id: 'image:1',
        type: 'free-canvas-node',
        x: 310,
        y: 30,
        props: {
          nodeType: 'image',
          prompt: '根据上游绘制',
          model: 'draft-model',
          ratio: '16:9',
          count: 2,
          imageSourceIds: ['text:1'],
        },
      },
    ],
    businessBindings: [
      {
        id: 'binding:text:image',
        fromId: 'text:1',
        toId: 'image:1',
        role: 'prompt',
        order: 0,
        enabled: true,
      },
    ],
    viewport: { x: 123, y: -80, zoom: 0.75 },
  };
}

async function fixture() {
  const db = await authDatabase(),
    observer = new Pool({ connectionString: db.observerURL });
  const resources: { store?: Awaited<ReturnType<typeof createCanvasProjects>> } = {};
  onTestFinished(async () => {
    try {
      await resources.store?.close();
    } finally {
      try {
        await observer.end();
      } finally {
        await db.close();
      }
    }
  });
  await observer.query(canvasSchemaSQL);
  const start = async () =>
    (resources.store = await createCanvasProjects(db.url, 'save-test-secret'));
  const store = await start();
  const project = await store.createProject('owner', { requestId: randomUUID(), name: '保存项目' });
  const snapshot = async () =>
    (
      await observer.query(
        `SELECT
    (SELECT to_jsonb(c) FROM mio_canvases c WHERE id=$1) AS canvas,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY operation,request_id) FROM mio_canvas_requests r) AS receipts`,
        [project.firstCanvasId],
      )
    ).rows[0];
  return { db, observer, resources, start, store, project, id: project.firstCanvasId, snapshot };
}

it('atomically saves layout, drafts, parameters, groups, viewport and title, then reopens after restart', async () => {
  const f = await fixture();
  const input = {
    requestId: randomUUID(),
    baseRevision: '0',
    title: '  cafe\u0301画布  ',
    document: document(),
  };
  const saved = await f.store.saveCanvas('owner', f.id, input);
  expect(saved).toMatchObject({
    id: f.id,
    projectId: f.project.projectId,
    title: 'café画布',
    revision: '1',
  });
  expect(saved).not.toHaveProperty('document');
  expect(await f.store.getCanvas('owner', f.id)).toEqual({ ...saved, document: input.document });
  await f.store.close();
  delete f.resources.store;
  const reopened = await f.start();
  expect(await reopened.getCanvas('owner', f.id)).toEqual({ ...saved, document: input.document });
  expect(await reopened.saveCanvas('owner', f.id, input)).toEqual(saved);
  expect((await reopened.getCanvas('owner', f.id)).revision).toBe('1');
});

it('allows only one concurrent tab save from the same base revision and reports the actual current revision', async () => {
  const f = await fixture();
  const other = await createCanvasProjects(f.db.url, 'save-test-secret');
  const inputs = ['甲稿', '乙稿'].map((content) => ({
    requestId: randomUUID(),
    baseRevision: '0',
    document: document(content),
  }));
  try {
    const results = await Promise.allSettled([
      f.store.saveCanvas('owner', f.id, inputs[0]),
      other.saveCanvas('owner', f.id, inputs[1]),
    ]);
    const winner = results.findIndex((r) => r.status === 'fulfilled');
    expect(winner).toBeGreaterThanOrEqual(0);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((results[1 - winner] as PromiseRejectedResult).reason).toMatchObject({
      status: 409,
      code: 'REVISION_CONFLICT',
      currentRevision: '1',
    });
    expect(await f.store.getCanvas('owner', f.id)).toMatchObject({
      revision: '1',
      document: inputs[winner]!.document,
    });
    expect(
      (
        await f.observer.query(
          "SELECT count(*)::int AS n FROM mio_canvas_requests WHERE operation LIKE 'canvas-save:%'",
        )
      ).rows[0].n,
    ).toBe(1);
  } finally {
    await other.close();
  }
});

it('serializes identical requests across pools and replays the old receipt without reverting a newer document', async () => {
  const f = await fixture(),
    other = await createCanvasProjects(f.db.url, 'save-test-secret');
  const input = { requestId: randomUUID(), baseRevision: '0', document: document('第一稿') };
  try {
    const replies = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        (i % 2 ? other : f.store).saveCanvas('owner', f.id, input),
      ),
    );
    for (const reply of replies) expect(reply).toEqual(replies[0]);
    const reverse = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(reverse)
        : value && typeof value === 'object'
          ? Object.fromEntries(
              Object.entries(value)
                .reverse()
                .map(([k, v]) => [k, reverse(v)]),
            )
          : value;
    expect(await f.store.saveCanvas('owner', f.id, reverse(input))).toEqual(replies[0]);
    const current = await f.store.saveCanvas('owner', f.id, {
      requestId: randomUUID(),
      baseRevision: '1',
      document: document('第二稿'),
    });
    expect(current.revision).toBe('2');
    expect(await other.saveCanvas('owner', f.id, input)).toEqual(replies[0]);
    expect(await f.store.getCanvas('owner', f.id)).toMatchObject({
      revision: '2',
      document: document('第二稿'),
    });
    await expect(
      f.store.saveCanvas('owner', f.id, { ...input, baseRevision: '2' }),
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
  } finally {
    await other.close();
  }
});

it('scopes save request keys to the real target canvas', async () => {
  const f = await fixture();
  const second = await f.store.createCanvas('owner', {
    requestId: randomUUID(),
    projectId: f.project.projectId,
    title: '第二张',
  });
  const input = { requestId: randomUUID(), baseRevision: '0', document: document() };
  const one = await f.store.saveCanvas('owner', f.id, input),
    two = await f.store.saveCanvas('owner', second.id, input);
  expect(one.id).not.toBe(two.id);
  expect(one.revision).toBe('1');
  expect(two.revision).toBe('1');
});

it('rejects a foreign or missing canvas without leaking a revision or changing any stored fact', async () => {
  const f = await fixture(),
    before = await f.snapshot();
  const input = { requestId: randomUUID(), baseRevision: '0', document: document() };
  for (const [owner, id] of [
    ['other', f.id],
    ['owner', randomUUID()],
  ]) {
    await expect(f.store.saveCanvas(owner!, id!, input)).rejects.toMatchObject({
      status: 404,
      code: 'CANVAS_NOT_FOUND',
    });
    expect(await f.snapshot()).toEqual(before);
  }
});

it.each(['canvas', 'project'])(
  'keeps archived %s readable, rejects new writes, and replays its prior successful save',
  async (kind) => {
    const f = await fixture(),
      input = { requestId: randomUUID(), baseRevision: '0', document: document() };
    const saved = await f.store.saveCanvas('owner', f.id, input);
    if (kind === 'canvas')
      await f.observer.query('UPDATE mio_canvases SET archived_at=now() WHERE id=$1', [f.id]);
    else
      await f.observer.query('UPDATE mio_canvas_projects SET archived_at=now() WHERE id=$1', [
        f.project.projectId,
      ]);
    const before = await f.snapshot();
    expect(await f.store.saveCanvas('owner', f.id, input)).toEqual(saved);
    await expect(
      f.store.saveCanvas('owner', f.id, { ...input, requestId: randomUUID(), baseRevision: '1' }),
    ).rejects.toMatchObject({ status: 404 });
    expect((await f.store.getCanvas('owner', f.id)).document).toEqual(input.document);
    expect(await f.snapshot()).toEqual(before);
  },
);

it('rolls document, title, revision and receipt back when the receipt insert actually fails', async () => {
  const f = await fixture(),
    before = await f.snapshot();
  await f.observer.query(`CREATE FUNCTION fail_canvas_save() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'isolated save failure'; END $$;
    CREATE TRIGGER fail_canvas_save BEFORE INSERT ON mio_canvas_requests FOR EACH ROW
    WHEN (NEW.operation LIKE 'canvas-save:%') EXECUTE FUNCTION fail_canvas_save()`);
  const input = {
    requestId: randomUUID(),
    baseRevision: '0',
    title: '不能留下',
    document: document('不能留下'),
  };
  await expect(f.store.saveCanvas('owner', f.id, input)).rejects.toThrow('isolated save failure');
  expect(await f.snapshot()).toEqual(before);
  await f.observer.query('DROP TRIGGER fail_canvas_save ON mio_canvas_requests');
  expect((await f.store.saveCanvas('owner', f.id, input)).revision).toBe('1');
});

it('recovers a lost commit acknowledgement with the original key without writing a second version', async () => {
  const f = await fixture();
  const input = { requestId: randomUUID(), baseRevision: '0', document: document('提交已发生') };
  const query = Client.prototype.query;
  let armed = true;
  const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (
    this: Client,
    ...args: Parameters<Client['query']>
  ) {
    if (args[0] === 'COMMIT' && armed) {
      armed = false;
      return (Reflect.apply(query, this, args) as unknown as Promise<unknown>).then(() => {
        throw new Error('isolated acknowledgement loss');
      });
    }
    return Reflect.apply(query, this, args);
  });
  try {
    await expect(f.store.saveCanvas('owner', f.id, input)).rejects.toThrow(
      'isolated acknowledgement loss',
    );
  } finally {
    spy.mockRestore();
  }
  const actual = await f.store.getCanvas('owner', f.id);
  expect(actual).toMatchObject({ revision: '1', document: input.document });
  const receipt = await f.store.saveCanvas('owner', f.id, input);
  expect(receipt).not.toHaveProperty('document');
  expect({ ...receipt, document: input.document }).toEqual(actual);
  expect((await f.store.getCanvas('owner', f.id)).revision).toBe('1');
  expect(
    (
      await f.observer.query(
        'SELECT count(*)::int AS n FROM mio_canvas_requests WHERE operation=$1',
        ['canvas-save:' + f.id],
      )
    ).rows[0].n,
  ).toBe(1);
});

it('freezes the validated graph and title before waiting for a connection/request lock', async () => {
  const f = await fixture(),
    lock = await f.observer.connect();
  const original = document('原稿'),
    requestId = randomUUID();
  const input = {
    requestId,
    baseRevision: '0',
    title: '原标题',
    document: structuredClone(original),
  };
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      JSON.stringify(['canvas-request', 'owner', 'canvas-save:' + f.id, requestId]),
    ]);
    const pending = f.store.saveCanvas('owner', f.id, input);
    input.title = '迟到修改';
    input.document.records[1]!.props.content = '迟到修改';
    await lock.query('COMMIT');
    const saved = await pending;
    expect(saved.title).toBe('原标题');
    expect((await f.store.getCanvas('owner', f.id)).document).toEqual(original);
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
});

it('increments exact bigint revisions and rejects further writes at the PostgreSQL maximum', async () => {
  const f = await fixture();
  await f.observer.query("UPDATE mio_canvases SET revision='9223372036854775806' WHERE id=$1", [
    f.id,
  ]);
  const saved = await f.store.saveCanvas('owner', f.id, {
    requestId: randomUUID(),
    baseRevision: '9223372036854775806',
    title: '大版本',
  });
  expect(saved.revision).toBe('9223372036854775807');
  const before = await f.snapshot();
  await expect(
    f.store.saveCanvas('owner', f.id, {
      requestId: randomUUID(),
      baseRevision: saved.revision,
      title: '不能溢出',
    }),
  ).rejects.toMatchObject({ status: 409, currentRevision: saved.revision });
  expect(await f.snapshot()).toEqual(before);
});

it.each([0, '-1', '01', '1.0', '9223372036854775808', '1'.repeat(1000)])(
  'rejects invalid base revision %j without a write',
  async (baseRevision) => {
    const f = await fixture(),
      before = await f.snapshot();
    await expect(
      f.store.saveCanvas('owner', f.id, { requestId: randomUUID(), baseRevision, title: 'x' }),
    ).rejects.toMatchObject({ status: 400, code: 'REVISION_INVALID' });
    expect(await f.snapshot()).toEqual(before);
  },
);

it.each([
  {},
  { requestId: randomUUID(), baseRevision: '0' },
  { requestId: randomUUID(), baseRevision: '0', title: 'x', ownerId: 'other' },
  { requestId: randomUUID(), baseRevision: '0', document: null },
  { requestId: randomUUID(), baseRevision: '0', title: null },
])('rejects malformed or extra-authority save input %j atomically', async (input) => {
  const f = await fixture(),
    before = await f.snapshot();
  await expect(f.store.saveCanvas('owner', f.id, input)).rejects.toMatchObject({ status: 400 });
  expect(await f.snapshot()).toEqual(before);
});

it('accepts the exact8MiB canonical wire request and rejects one byte more without truncation', async () => {
  const f = await fixture(),
    requestId = randomUUID();
  const input = { requestId, baseRevision: '0', document: document('') };
  const overhead = Buffer.byteLength(JSON.stringify(input));
  input.document.records[1]!.props.content = 'a'.repeat(8 * 1024 * 1024 - overhead);
  expect(Buffer.byteLength(JSON.stringify(input))).toBe(8 * 1024 * 1024);
  const saved = await f.store.saveCanvas('owner', f.id, input);
  expect(saved.revision).toBe('1');
  const read = await f.store.getCanvas('owner', f.id);
  expect((read.document as ReturnType<typeof document>).records[1]!.props.content).toHaveLength(
    8 * 1024 * 1024 - overhead,
  );
  const before = await f.snapshot();
  await expect(
    f.store.saveCanvas('owner', f.id, {
      ...input,
      requestId: randomUUID(),
      baseRevision: '1',
      document: document(input.document.records[1]!.props.content + 'a'),
    }),
  ).rejects.toMatchObject({ status: 413, code: 'BODY_TOO_LARGE' });
  expect(await f.snapshot()).toEqual(before);
});

it('rejects a NUL in editable prose as a document error before PostgreSQL changes any stored fact', async () => {
  const f = await fixture(),
    before = await f.snapshot();
  await expect(
    f.store.saveCanvas('owner', f.id, {
      requestId: randomUUID(),
      baseRevision: '0',
      document: document('不能写入\u0000正文'),
    }),
  ).rejects.toMatchObject({ status: 400, code: 'DOCUMENT_INVALID' });
  expect(await f.snapshot()).toEqual(before);
});
