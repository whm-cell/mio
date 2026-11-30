import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import COS from 'cos-nodejs-sdk-v5';
import { Pool, Client } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { verifyAssetIntegrity } from '../../src/asset-library/integrity-verifier.ts';
import { authDatabase } from '../support/auth-database.ts';
import { createCosStorage } from '../../src/integrations/cos.ts';

async function fixture() {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  onTestFinished(async () => {
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  const assetId = randomUUID(),
    owner = 'private-owner';
  const key = 'mio/raw/' + assetId + '/' + randomUUID();
  const bytes = Buffer.from('measured original ' + assetId);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at)
    VALUES($1,$2,'original.mp4','video/mp4',$3,$4,$5,'ready','staging-etag',now())`,
    [assetId, owner, bytes.length, 'stage/' + assetId, key],
  );
  const objects = {
    head: vi.fn(async (key: string) => {
      expect(key).toMatch(/^mio\//);
      return {
        size: bytes.length,
        etag: '"opaque-raw-etag"',
        sha256: 'f'.repeat(64),
      };
    }),
    readSha256: vi.fn(async (_key: string, _etag: string, _size: number, signal: AbortSignal) => {
      signal.throwIfAborted();
      return sha256;
    }),
  };
  const controller = new AbortController();
  const run = (apply = false) =>
    verifyAssetIntegrity(database.url, objects, { assetId, apply, signal: controller.signal });
  const rows = async () => (await pool.query('SELECT * FROM mio_library_asset_integrity')).rows;
  const snapshot = async () => (await pool.query('SELECT * FROM mio_assets')).rows;
  return {
    database,
    pool,
    assetId,
    owner,
    key,
    bytes,
    sha256,
    objects,
    controller,
    run,
    rows,
    snapshot,
  };
}

it('previews with enforced read-only transactions, then immutably applies and replays measured bytes', async () => {
  const f = await fixture();
  const before = await f.snapshot();
  const query = Client.prototype.query;
  let readOnlyChecks = 0;
  const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (
    this: Client,
    ...args: Parameters<Client['query']>
  ) {
    const sql = args[0];
    if (typeof sql === 'string' && sql.startsWith('SELECT a.id,a.owner_id')) {
      return (async () => {
        expect((await this.query('SHOW transaction_read_only')).rows[0]).toEqual({
          transaction_read_only: 'on',
        });
        // A separate attempted write proves PostgreSQL enforces the snapshot, then recover via savepoint.
        await this.query('SAVEPOINT preview_write_probe');
        await expect(
          this.query("UPDATE mio_assets SET filename='forbidden' WHERE false"),
        ).rejects.toMatchObject({ code: '25006' });
        await this.query('ROLLBACK TO SAVEPOINT preview_write_probe');
        readOnlyChecks++;
        return Reflect.apply(query, this, args);
      })();
    }
    return Reflect.apply(query, this, args);
  });
  const preview = await f.run();
  spy.mockRestore();
  expect(readOnlyChecks).toBe(2);
  expect(preview).toEqual({
    assetId: f.assetId,
    mode: 'preview',
    status: 'verified',
    write: 'not-applied',
    phase: 'complete',
    sizeBytes: f.bytes.length,
    sha256: f.sha256,
    databaseClosed: true,
    pendingObjectCalls: 0,
  });
  expect(await f.rows()).toEqual([]);
  expect(await f.snapshot()).toEqual(before);
  expect(f.objects.head).toHaveBeenCalledTimes(2);
  expect(f.objects.readSha256).toHaveBeenCalledExactlyOnceWith(
    f.key,
    '"opaque-raw-etag"',
    f.bytes.length,
    expect.any(AbortSignal),
  );
  const applied = await f.run(true);
  expect(applied).toMatchObject({
    status: 'verified',
    write: 'applied',
    sha256: f.sha256,
    databaseClosed: true,
  });
  const first = await f.rows();
  expect(first).toEqual([
    {
      asset_id: f.assetId,
      owner_id: f.owner,
      object_key: f.key,
      content_type: 'video/mp4',
      size_bytes: String(f.bytes.length),
      sha256: f.sha256,
      verified_at: expect.any(Date),
    },
  ]);
  expect(await f.run(true)).toMatchObject({ status: 'verified', write: 'applied' });
  expect(await f.rows()).toEqual(first);
  expect(await f.snapshot()).toEqual(before);
  expect(JSON.stringify([preview, applied])).not.toMatch(
    /private-owner|mio\/raw|opaque|stage\/|https?:|postgres/,
  );
});

it('verifies official SDK streamed bytes and real PostgreSQL together without trusting HEAD SHA metadata', async () => {
  const f = await fixture();
  const requests: { method: string | undefined; etag: string | undefined }[] = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, etag: request.headers['if-match'] });
    response.writeHead(200, {
      'content-length': f.bytes.length,
      etag: '"opaque-live-etag"',
      'x-cos-meta-sha256': 'f'.repeat(64),
    });
    if (request.method === 'HEAD') response.end();
    else {
      response.write(f.bytes.subarray(0, 4));
      response.end(f.bytes.subarray(4));
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('LISTENER');
  const head = COS.prototype.headObject,
    get = COS.prototype.getObject;
  const redirect = (cos: COS) => {
    const client = cos as unknown as { options: { Domain: string; Protocol: string } };
    client.options.Domain = `http://127.0.0.1:${address.port}`;
    client.options.Protocol = 'http:';
  };
  const headSpy = vi.spyOn(COS.prototype, 'headObject').mockImplementation(function (
    this: COS,
    ...args: Parameters<COS['headObject']>
  ) {
    redirect(this);
    return Reflect.apply(head, this, args);
  });
  const getSpy = vi.spyOn(COS.prototype, 'getObject').mockImplementation(function (
    this: COS,
    ...args: Parameters<COS['getObject']>
  ) {
    redirect(this);
    return Reflect.apply(get, this, args);
  });
  try {
    const objects = createCosStorage({
      databaseURL: f.database.url,
      bucket: 'mio-test-1234567890',
      region: 'ap-shanghai',
      secretId: 'example-id',
      secretKey: 'example-key',
    });
    for (const apply of [false, true]) {
      const result = await verifyAssetIntegrity(f.database.url, objects, {
        assetId: f.assetId,
        apply,
        signal: f.controller.signal,
      });
      expect(result).toMatchObject({
        status: 'verified',
        write: apply ? 'applied' : 'not-applied',
        sha256: f.sha256,
        databaseClosed: true,
        pendingObjectCalls: 0,
      });
      expect(await f.rows()).toHaveLength(apply ? 1 : 0);
    }
    expect(requests.map((r) => r.method)).toEqual(['HEAD', 'GET', 'HEAD', 'HEAD', 'GET', 'HEAD']);
    expect(
      requests.filter((r) => r.method === 'GET').every((r) => r.etag === '"opaque-live-etag"'),
    ).toBe(true);
  } finally {
    headSpy.mockRestore();
    getSpy.mockRestore();
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
});

it.each([
  'state',
  'foreign-raw-key',
  'traversal',
  'external',
  'missing',
  'wrong-integrity',
] as const)(
  'does not contact object storage for invalid registered identity: %s',
  async (fault) => {
    const f = await fixture();
    if (fault === 'state') await f.pool.query("UPDATE mio_assets SET state='pending'");
    if (fault === 'foreign-raw-key')
      await f.pool.query('UPDATE mio_assets SET raw_key=$1', [
        'mio/raw/' + randomUUID() + '/' + randomUUID(),
      ]);
    if (fault === 'traversal')
      await f.pool.query("UPDATE mio_assets SET raw_key='mio/derived/x/../private'");
    if (fault === 'external')
      await f.pool.query("UPDATE mio_assets SET raw_key='https://private.invalid/secret'");
    if (fault === 'missing') await f.pool.query('DELETE FROM mio_assets');
    if (fault === 'wrong-integrity')
      await f.pool.query(
        `INSERT INTO mio_library_asset_integrity(asset_id,owner_id,object_key,content_type,size_bytes,sha256)
      VALUES($1,'other',$2,'video/mp4',$3,$4)`,
        [f.assetId, f.key, f.bytes.length, f.sha256],
      );
    expect(await f.run(true)).toMatchObject({
      status: 'failed',
      write: 'not-applied',
      errorCode: fault === 'wrong-integrity' ? 'INTEGRITY_CONFLICT' : 'ASSET_UNAVAILABLE',
      databaseClosed: true,
    });
    expect(f.objects.head).not.toHaveBeenCalled();
    expect(f.objects.readSha256).not.toHaveBeenCalled();
  },
);

it.each([
  'length-before',
  'etag-after',
  'length-after',
  'invalid-etag',
  'precondition',
  'missing-object',
  'read-error',
  'invalid-digest',
] as const)('rejects storage inconsistencies without registering a digest: %s', async (fault) => {
  const f = await fixture();
  const head = { size: f.bytes.length, etag: '"opaque-raw-etag"', sha256: 'f'.repeat(64) };
  if (fault === 'length-before')
    f.objects.head.mockResolvedValueOnce({ ...head, size: head.size + 1 });
  if (fault === 'invalid-etag') f.objects.head.mockResolvedValueOnce({ ...head, etag: 'bad\r\n' });
  if (fault === 'etag-after')
    f.objects.head
      .mockResolvedValueOnce(head)
      .mockResolvedValueOnce({ ...head, etag: '"changed"' });
  if (fault === 'length-after')
    f.objects.head
      .mockResolvedValueOnce(head)
      .mockResolvedValueOnce({ ...head, size: head.size - 1 });
  if (fault === 'precondition') f.objects.readSha256.mockRejectedValueOnce({ statusCode: 412 });
  if (fault === 'missing-object') f.objects.head.mockRejectedValueOnce({ statusCode: 404 });
  if (fault === 'read-error')
    f.objects.readSha256.mockRejectedValueOnce(new Error('secret COS url and key'));
  if (fault === 'invalid-digest')
    f.objects.readSha256.mockResolvedValueOnce('ETag-is-not-a-content-digest');
  const result = await f.run(true);
  expect(result).toMatchObject({ status: 'failed', write: 'not-applied', databaseClosed: true });
  expect(result).not.toHaveProperty('sha256');
  expect(await f.rows()).toEqual([]);
  expect(JSON.stringify(result)).not.toMatch(/secret|url and|COS|mio\/|opaque/);
});

it.each(['owner', 'key', 'type', 'size', 'etag', 'state'] as const)(
  'rechecks exact database identity after media I/O and refuses changed %s',
  async (field) => {
    const f = await fixture();
    f.objects.readSha256.mockImplementationOnce(async () => {
      const idle = (
        await f.pool.query(
          'SELECT state FROM pg_stat_activity WHERE application_name=$1 AND pid<>pg_backend_pid()',
          [f.database.applicationName],
        )
      ).rows;
      expect(idle.length).toBeGreaterThan(0);
      expect(idle.every((row) => row.state === 'idle')).toBe(true);
      const statements = {
        owner: "owner_id='changed'",
        key: "raw_key='mio/derived/changed/file.mp4'",
        type: "content_type='audio/mpeg'",
        size: 'size_bytes=size_bytes+1',
        etag: "source_etag='changed'",
        state: "state='expired'",
      };
      await f.pool.query('UPDATE mio_assets SET ' + statements[field]);
      return f.sha256;
    });
    expect(await f.run(true)).toMatchObject({
      status: 'failed',
      write: 'not-applied',
      phase: 'database-recheck',
      databaseClosed: true,
    });
    expect(await f.rows()).toEqual([]);
  },
);

it('supports registered derived objects while checking their frozen ETag rather than uploader SHA metadata', async () => {
  const f = await fixture();
  const key = `mio/derived/${randomUUID()}/${randomUUID()}/result.mp4`;
  await f.pool.query('UPDATE mio_assets SET raw_key=$1,source_etag=$2', [key, '"opaque-raw-etag"']);
  expect(await f.run()).toMatchObject({ status: 'verified', sha256: f.sha256 });
  expect(f.objects.readSha256).toHaveBeenCalledWith(
    key,
    '"opaque-raw-etag"',
    f.bytes.length,
    expect.any(AbortSignal),
  );
  f.objects.readSha256.mockClear();
  await f.pool.query("UPDATE mio_assets SET source_etag='different'");
  expect(await f.run(true)).toMatchObject({ status: 'failed', errorCode: 'OBJECT_CHANGED' });
  expect(f.objects.readSha256).not.toHaveBeenCalled();
  expect(await f.rows()).toEqual([]);
});

it.each([false, true])(
  'never overwrites a digest conflicting before or during verification: concurrent=%s',
  async (concurrent) => {
    const f = await fixture();
    const insert = () =>
      f.pool.query(
        `INSERT INTO mio_library_asset_integrity(asset_id,owner_id,object_key,content_type,size_bytes,sha256)
    VALUES($1,$2,$3,'video/mp4',$4,$5)`,
        [f.assetId, f.owner, f.key, f.bytes.length, 'b'.repeat(64)],
      );
    if (!concurrent) await insert();
    else
      f.objects.readSha256.mockImplementationOnce(async () => {
        await insert();
        return f.sha256;
      });
    expect(await f.run(true)).toMatchObject({
      status: 'failed',
      errorCode: 'INTEGRITY_CONFLICT',
      write: 'not-applied',
    });
    expect((await f.rows())[0].sha256).toBe('b'.repeat(64));
  },
);

it('stops before any database/object call when already aborted and rejects malformed IDs', async () => {
  const f = await fixture();
  f.controller.abort();
  expect(await f.run(true)).toMatchObject({
    status: 'failed',
    errorCode: 'ABORTED',
    write: 'not-applied',
    databaseClosed: true,
  });
  expect(f.objects.head).not.toHaveBeenCalled();
  await expect(
    verifyAssetIntegrity(f.database.url, f.objects, {
      assetId: 'bad',
      signal: f.controller.signal,
    }),
  ).rejects.toThrow('ASSET_INTEGRITY_INPUT_INVALID');
});

it('bounds a pending uncancellable HEAD wait and ignores its late error without starting a GET', async () => {
  const f = await fixture();
  const gate = Promise.withResolvers<{ size: number; etag: string; sha256: string }>();
  f.objects.head.mockImplementationOnce(() => gate.promise);
  const pending = f.run(true);
  await vi.waitFor(() => expect(f.objects.head).toHaveBeenCalledTimes(1));
  f.controller.abort();
  expect(await pending).toMatchObject({
    status: 'failed',
    phase: 'head-before',
    errorCode: 'ABORTED',
    write: 'not-applied',
    databaseClosed: true,
    pendingObjectCalls: 1,
  });
  gate.reject(new Error('late private object error'));
  await new Promise<void>((done) => setImmediate(done));
  expect(f.objects.readSha256).not.toHaveBeenCalled();
  expect(await f.rows()).toEqual([]);
});

it('cancels a conditional read before the second HEAD or any metadata registration', async () => {
  const f = await fixture();
  f.objects.readSha256.mockImplementationOnce(async (_key, _etag, _size, signal) => {
    f.controller.abort();
    signal.throwIfAborted();
    return f.sha256;
  });
  expect(await f.run(true)).toMatchObject({
    status: 'failed',
    phase: 'stream',
    errorCode: 'ABORTED',
    write: 'not-applied',
    databaseClosed: true,
  });
  expect(f.objects.head).toHaveBeenCalledTimes(1);
  expect(await f.rows()).toEqual([]);
});

it('retains unknown commit outcome when acknowledgement is lost after the database commits', async () => {
  const f = await fixture();
  const query = Client.prototype.query;
  let commits = 0;
  const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (
    this: Client,
    ...args: Parameters<Client['query']>
  ) {
    if (args[0] === 'COMMIT' && ++commits === 2)
      return (Reflect.apply(query, this, args) as unknown as Promise<unknown>).then(() => {
        throw new Error('receipt lost private data');
      });
    return Reflect.apply(query, this, args);
  });
  try {
    expect(await f.run(true)).toMatchObject({
      status: 'failed',
      phase: 'commit',
      write: 'unknown',
      errorCode: 'DATABASE_UNAVAILABLE',
      databaseClosed: true,
    });
  } finally {
    spy.mockRestore();
  }
  expect((await f.rows())[0].sha256).toBe(f.sha256);
  expect(await f.run(true)).toMatchObject({ status: 'verified', write: 'applied' });
});

it('reports confirmed registration even when subsequent pool cleanup fails', async () => {
  const f = await fixture();
  const end = Pool.prototype.end;
  const spy = vi.spyOn(Pool.prototype, 'end').mockImplementation(function (this: Pool) {
    return (Reflect.apply(end, this, []) as Promise<void>).then(() => {
      throw new Error('cleanup failed');
    });
  });
  try {
    expect(await f.run(true)).toMatchObject({
      status: 'failed',
      phase: 'cleanup',
      write: 'applied',
      errorCode: 'DATABASE_CLEANUP_FAILED',
      databaseClosed: true,
    });
  } finally {
    spy.mockRestore();
  }
  expect((await f.rows())[0].sha256).toBe(f.sha256);
});

it('waits for actual socket closure after pg-pool resolves before reporting databaseClosed', async () => {
  const f = await fixture();
  const end = Client.prototype.end;
  const held = Promise.withResolvers<{ client: Client; args: Parameters<Client['end']> }>();
  const spy = vi.spyOn(Client.prototype, 'end').mockImplementation(function (
    this: Client,
    ...args: Parameters<Client['end']>
  ) {
    held.resolve({ client: this, args });
  });
  let finished = false;
  const pending = f.run(true).then((value) => {
    finished = true;
    return value;
  });
  const closing = await held.promise;
  try {
    await new Promise<void>((done) => setImmediate(done));
    expect(finished).toBe(false);
    Reflect.apply(end, closing.client, closing.args);
    expect(await pending).toMatchObject({
      status: 'verified',
      write: 'applied',
      databaseClosed: true,
    });
  } finally {
    spy.mockRestore();
    Reflect.apply(end, closing.client, closing.args);
    await pending;
  }
});

it('force-closes stalled owned sockets after five seconds and preserves confirmed apply', async () => {
  const f = await fixture();
  const spy = vi.spyOn(Client.prototype, 'end').mockImplementation(() => {});
  try {
    expect(await f.run(true)).toMatchObject({
      status: 'failed',
      phase: 'cleanup',
      write: 'applied',
      errorCode: 'DATABASE_CLEANUP_FAILED',
      databaseClosed: true,
    });
  } finally {
    spy.mockRestore();
  }
  expect((await f.rows())[0].sha256).toBe(f.sha256);
});

it('rolls back a failed registration transaction without claiming a commit was attempted', async () => {
  const f = await fixture();
  const query = Client.prototype.query;
  const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (
    this: Client,
    ...args: Parameters<Client['query']>
  ) {
    const sql = args[0];
    if (typeof sql === 'string' && sql.includes('INSERT INTO mio_library_asset_integrity'))
      return (Reflect.apply(query, this, args) as unknown as Promise<unknown>).then(() => {
        throw new Error('registration failed');
      });
    return Reflect.apply(query, this, args);
  });
  try {
    expect(await f.run(true)).toMatchObject({
      status: 'failed',
      write: 'not-applied',
      phase: 'database-recheck',
      databaseClosed: true,
    });
  } finally {
    spy.mockRestore();
  }
  expect(await f.rows()).toEqual([]);
});

it('keeps applied truth when cancellation arrives after the commit acknowledgement', async () => {
  const f = await fixture();
  const query = Client.prototype.query;
  let commits = 0;
  const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (
    this: Client,
    ...args: Parameters<Client['query']>
  ) {
    if (args[0] === 'COMMIT' && ++commits === 2)
      return (Reflect.apply(query, this, args) as unknown as Promise<unknown>).then((result) => {
        f.controller.abort();
        return result;
      });
    return Reflect.apply(query, this, args);
  });
  try {
    expect(await f.run(true)).toMatchObject({
      status: 'failed',
      write: 'applied',
      phase: 'commit',
      errorCode: 'ABORTED',
      databaseClosed: true,
    });
  } finally {
    spy.mockRestore();
  }
  expect((await f.rows())[0].sha256).toBe(f.sha256);
});

it('handles borrowed PostgreSQL connection loss with a sanitized report and releases its pool', async () => {
  const f = await fixture();
  const query = Client.prototype.query;
  let killed = false;
  const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (
    this: Client,
    ...args: Parameters<Client['query']>
  ) {
    if (!killed && typeof args[0] === 'string' && args[0].startsWith('SELECT a.id,a.owner_id')) {
      killed = true;
      return (async () => {
        const pid = (await this.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        expect(
          (await f.pool.query('SELECT pg_terminate_backend($1) AS killed', [pid])).rows[0].killed,
        ).toBe(true);
        return Reflect.apply(query, this, args);
      })();
    }
    return Reflect.apply(query, this, args);
  });
  try {
    expect(await f.run(true)).toMatchObject({
      status: 'failed',
      write: 'not-applied',
      errorCode: 'DATABASE_UNAVAILABLE',
      databaseClosed: true,
    });
  } finally {
    spy.mockRestore();
  }
  expect(killed).toBe(true);
  expect(f.objects.head).not.toHaveBeenCalled();
  expect(await f.rows()).toEqual([]);
  expect(await f.run(true)).toMatchObject({ status: 'verified', write: 'applied' });
});

it('reports deadline expiry honestly while an uncancellable HEAD remains pending', async () => {
  const f = await fixture();
  const gate = Promise.withResolvers<{ size: number; etag: string; sha256: string }>();
  f.objects.head.mockImplementationOnce(() => gate.promise);
  const result = await verifyAssetIntegrity(f.database.url, f.objects, {
    assetId: f.assetId,
    signal: AbortSignal.timeout(100),
  });
  expect(result).toMatchObject({
    status: 'failed',
    write: 'not-applied',
    phase: 'head-before',
    errorCode: 'TIMEOUT',
    pendingObjectCalls: 1,
    databaseClosed: true,
  });
  gate.resolve({ size: f.bytes.length, etag: 'late', sha256: f.sha256 });
  await new Promise<void>((done) => setImmediate(done));
  expect(f.objects.readSha256).not.toHaveBeenCalled();
});

it.each([
  [],
  ['--asset-id', 'bad'],
  ['--asset-id', randomUUID(), '--owner', 'private'],
  ['--apply'],
  ['--asset-id', randomUUID(), '--apply', '--apply'],
])(
  'CLI rejects invalid arguments without reading deployment files or printing private input: %j',
  async (...args) => {
    const result = await new Promise<{ code: number | null; text: string }>((done, fail) => {
      const child = spawn(
        process.execPath,
        ['scripts/service/verify-asset-integrity.ts', ...args],
        { env: { PATH: process.env.PATH, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let text = '';
      child.stdout.on('data', (part: Buffer) => (text += part.toString()));
      child.stderr.on('data', (part: Buffer) => (text += part.toString()));
      child.on('error', fail);
      child.on('exit', (code) => done({ code, text }));
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.text)).toMatchObject({
      status: 'failed',
      write: 'not-applied',
      errorCode: 'ASSET_INTEGRITY_INPUT_INVALID',
    });
    expect(result.text).not.toContain('private');
  },
);
