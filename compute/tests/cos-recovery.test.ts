import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type COSClient from 'cos-nodejs-sdk-v5';
import { afterEach, expect, it, vi } from 'vitest';
import { paths, probePath } from '../src/adapters/media.ts';

const directories: string[] = [];
afterEach(() => {
  vi.doUnmock('cos-nodejs-sdk-v5');
  vi.resetModules();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

it('passes temporary session credentials to the B COS SDK client', async () => {
  const constructor = vi.fn();
  vi.doMock('cos-nodejs-sdk-v5', () => ({
    default: class {
      constructor(options: unknown) {
        constructor(options);
      }
    },
  }));
  const { ObjectStore } = await import('../src/adapters/cos.ts');
  new ObjectStore({
    bucket: 'test',
    region: 'test',
    secretId: 'id',
    secretKey: 'key',
    sessionToken: 'synthetic-token',
  });
  expect(constructor).toHaveBeenCalledWith(
    expect.objectContaining({ SecurityToken: 'synthetic-token', SecretId: 'id', SecretKey: 'key' }),
  );
});

it('does not treat a timed-out PUT as cancelled or start a same-key HEAD while it remains unresolved', async () => {
  let finish: (value: object) => void = () => {};
  const remote = new Promise<object>((resolve) => {
    finish = resolve;
  });
  const putObject = vi.fn(() => remote);
  const headObject = vi.fn(async () => ({
    ETag: '"object"',
    headers: { 'content-length': '1', 'x-cos-meta-sha256': 'a'.repeat(64) },
  }));
  vi.doMock('cos-nodejs-sdk-v5', () => ({
    default: class {
      putObject = putObject;
      headObject = headObject;
    },
  }));
  const { ObjectStore } = await import('../src/adapters/cos.ts');
  const root = mkdtempSync(join(tmpdir(), 'mio-pending-put-'));
  directories.push(root);
  const attemptId = randomUUID();
  const bytes = Buffer.from('x');
  writeFileSync(paths(root, attemptId).output, bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const store = new ObjectStore({
    bucket: 'test',
    region: 'test',
    secretId: 'test',
    secretKey: 'test',
  });
  const key = `mio/derived/${randomUUID()}/${attemptId}/result.mp4`;
  const uploadAbort = new AbortController();
  const upload = store.upload(key, root, attemptId, bytes.length, sha256, uploadAbort.signal);
  await vi.waitFor(() => expect(putObject).toHaveBeenCalledOnce());
  uploadAbort.abort();
  await expect(upload).rejects.toThrow('EXECUTION_TIMEOUT');
  const headAbort = new AbortController();
  const blockedHead = store.head(key, headAbort.signal);
  headAbort.abort();
  await expect(blockedHead).rejects.toThrow('EXECUTION_TIMEOUT');
  expect(headObject).not.toHaveBeenCalled();
  const afterSettlement = store.head(key, AbortSignal.timeout(5000));
  expect(headObject).not.toHaveBeenCalled();
  finish({});
  await expect(afterSettlement).resolves.toMatchObject({ sizeBytes: 1, etag: '"object"' });
  expect(headObject).toHaveBeenCalledOnce();
  expect(putObject).toHaveBeenCalledOnce();
});

async function createObjectStore(
  putObject: (params: Record<string, unknown>) => Promise<object>,
  headObject: (params: Record<string, unknown>) => Promise<object>,
  getObjectStream: () => Readable,
) {
  vi.doMock('cos-nodejs-sdk-v5', () => ({
    default: class {
      putObject = putObject;
      headObject = headObject;
      getObjectStream = getObjectStream;
    },
  }));
  const { ObjectStore } = await import('../src/adapters/cos.ts');
  return new ObjectStore({ bucket: 'test', region: 'test', secretId: 'id', secretKey: 'key' });
}

it('continues to hash the full downloaded content for video recovery verification', async () => {
  const expected = Buffer.from('expected-video-bytes');
  const sha256 = createHash('sha256').update(expected).digest('hex');
  const getObjectStream = vi
    .fn()
    .mockReturnValueOnce(Readable.from(expected))
    .mockReturnValueOnce(Readable.from(Buffer.alloc(expected.length)));
  const store = await createObjectStore(
    async () => ({}),
    async () => ({}),
    getObjectStream,
  );
  await expect(
    store.verify('video-key', expected.length, sha256, AbortSignal.timeout(5000)),
  ).resolves.toBe(true);
  await expect(
    store.verify('video-key', expected.length, sha256, AbortSignal.timeout(5000)),
  ).resolves.toBe(false);
  expect(getObjectStream).toHaveBeenCalledTimes(2);
});

it('verifies video and audio through the actual conditional COS response before consuming bytes', async () => {
  const { default: COS } = await import('cos-nodejs-sdk-v5');
  const { ObjectStore } = await import('../src/adapters/cos.ts');
  const bytes = Buffer.from('private-video-probe-source');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const jobId = randomUUID();
  const attemptId = randomUUID();
  const messageId = randomUUID();
  const source = {
    stagingKey: `mio/staging/video/${jobId}/0/${attemptId}.media`,
    sizeBytes: bytes.length,
    etag: '"staging-etag"',
    sha256,
  };
  const command = {
    version: 1 as const,
    type: 'video.probe' as const,
    messageId,
    jobId,
    outputIndex: 0,
    attemptId,
    attempt: 1 as const,
    source,
  };
  const audio = {
    assetId: randomUUID(),
    key: 'fixture-audio',
    sizeBytes: source.sizeBytes,
    etag: source.etag,
    sha256,
  };
  const verifiedHeaders = {
    'content-length': String(bytes.length),
    etag: source.etag,
    'x-cos-meta-sha256': sha256,
  };
  let reply: { status: number; headers: Record<string, string>; body: Buffer } = {
    status: 200,
    headers: verifiedHeaders,
    body: bytes,
  };
  const requests: {
    method: string | undefined;
    key: string | undefined;
    etag: string | undefined;
  }[] = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, key: request.url, etag: request.headers['if-match'] });
    response.writeHead(reply.status, reply.headers).end(reply.body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST_SERVER_ADDRESS');
  const original = COS.prototype.getObject;
  const get = vi.spyOn(COS.prototype, 'getObject').mockImplementation(function (
    this: COSClient,
    ...args
  ) {
    const client = this as unknown as { options: { Domain: string; Protocol: string } };
    client.options.Domain = `http://127.0.0.1:${address.port}`;
    client.options.Protocol = 'http:';
    return original.apply(this, args);
  });
  const head = vi
    .spyOn(COS.prototype, 'headObject')
    .mockRejectedValue(new Error('unexpected HEAD'));
  const root = mkdtempSync(join(tmpdir(), 'mio-probe-cos-'));
  directories.push(root);
  const store = new ObjectStore({
    bucket: 'mio-test-1234567890',
    region: 'ap-shanghai',
    secretId: 'fixture',
    secretKey: 'fixture',
  });
  const download = () => store.downloadVideoProbe(command, root, AbortSignal.timeout(5000));
  try {
    const path = await download();
    expect(path).toBe(probePath(root, messageId));
    expect(readFileSync(path)).toEqual(bytes);
    expect(get).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ Key: source.stagingKey, IfMatch: source.etag }),
      expect.any(Function),
    );
    const inspectionId = randomUUID();
    await expect(
      store.downloadAudio(audio, root, inspectionId, AbortSignal.timeout(5000)),
    ).resolves.toBe(sha256);
    expect(readFileSync(paths(root, inspectionId).input)).toEqual(bytes);
    const legacyId = randomUUID();
    reply = {
      status: 200,
      headers: { 'content-length': String(bytes.length), etag: source.etag },
      body: bytes,
    };
    await expect(
      store.downloadAudio(audio, root, legacyId, AbortSignal.timeout(5000)),
    ).resolves.toBeNull();
    expect(readFileSync(paths(root, legacyId).input)).toEqual(bytes);

    const errorBody = Buffer.from('<Error><Code>Unavailable</Code></Error>'.repeat(16));
    reply = {
      status: 503,
      headers: { 'content-type': 'application/xml', 'x-cos-request-id': 'get-503+/==' },
      body: errorBody,
    };
    await expect(
      store.verifyMedia(
        source.stagingKey,
        source.etag,
        bytes.length,
        sha256,
        AbortSignal.timeout(5000),
      ),
    ).rejects.toHaveProperty('cause.headers.x-cos-request-id', 'get-503+/==');
    reply = {
      status: 412,
      headers: { 'content-type': 'application/xml', 'x-cos-request-id': 'get-412' },
      body: errorBody,
    };
    await expect(
      store.verifyMedia(
        source.stagingKey,
        source.etag,
        bytes.length,
        sha256,
        AbortSignal.timeout(5000),
      ),
    ).rejects.toMatchObject({
      message: 'OUTPUT_MISMATCH',
      cause: { statusCode: 412, headers: { 'x-cos-request-id': 'get-412' } },
    });
    for (const [status, code] of [
      [404, 'SOURCE_CHANGED'],
      [412, 'SOURCE_CHANGED'],
      [408, 'STORAGE_FAILURE'],
      [429, 'STORAGE_FAILURE'],
      [503, 'STORAGE_FAILURE'],
    ] as const) {
      reply = { status, headers: { 'content-type': 'application/xml' }, body: errorBody };
      await expect(download()).rejects.toThrow(code);
      expect(() => readFileSync(path)).toThrow();
      const audioRead = store.downloadAudio(audio, root, randomUUID(), AbortSignal.timeout(5000));
      if (status === 404) await expect(audioRead).rejects.toMatchObject({ statusCode: 404 });
      else
        await expect(audioRead).rejects.toThrow(
          status === 412 ? 'INPUT_CHANGED' : 'STORAGE_FAILURE',
        );
    }
    reply = {
      status: 200,
      headers: { ...verifiedHeaders, 'content-length': String(bytes.length - 1) },
      body: bytes.subarray(1),
    };
    await expect(download()).rejects.toThrow('SOURCE_CHANGED');
    await expect(
      store.downloadAudio(audio, root, randomUUID(), AbortSignal.timeout(5000)),
    ).rejects.toThrow('INPUT_CHANGED');

    for (const headers of [
      { ...verifiedHeaders, etag: '"other"' },
      { ...verifiedHeaders, 'x-cos-meta-sha256': 'b'.repeat(64) },
    ]) {
      reply = { status: 200, headers, body: bytes };
      await expect(download()).rejects.toThrow('SOURCE_CHANGED');
      await expect(
        store.downloadAudio(audio, root, randomUUID(), AbortSignal.timeout(5000)),
      ).rejects.toThrow('INPUT_CHANGED');
    }
    reply = { status: 200, headers: verifiedHeaders, body: Buffer.alloc(bytes.length) };
    await expect(download()).rejects.toThrow('SOURCE_CHANGED');
    expect(() => readFileSync(path)).toThrow();

    expect(head).not.toHaveBeenCalled();
    expect(requests.length).toBeGreaterThanOrEqual(2);
    for (const value of requests) expect(value).toMatchObject({ method: 'GET', etag: source.etag });
  } finally {
    head.mockRestore();
    get.mockRestore();
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
});

it('preserves SDK diagnostics when a conditional verification fails before a response stream', async () => {
  const error = {
    statusCode: 503,
    code: 'ServiceUnavailable',
    headers: { 'x-cos-request-id': 'verify-503' },
  };
  vi.doMock('cos-nodejs-sdk-v5', () => ({
    default: class {
      getObject(_options: unknown, callback: (error: object) => void) {
        setImmediate(() => callback(error));
      }
    },
  }));
  const { ObjectStore } = await import('../src/adapters/cos.ts');
  const store = new ObjectStore({
    bucket: 'test',
    region: 'test',
    secretId: 'id',
    secretKey: 'key',
  });
  const verify = store.verifyMedia('video', '"etag"', 1, 'a'.repeat(64), AbortSignal.timeout(5000));
  await expect(verify).rejects.toThrow('STORAGE_FAILURE');
  await expect(verify).rejects.toHaveProperty('cause.code', error.code);
  await expect(verify).rejects.toHaveProperty('cause.statusCode', error.statusCode);
  await expect(verify).rejects.toHaveProperty('cause.headers.x-cos-request-id', 'verify-503');
  await expect(verify).rejects.toHaveProperty('cause.cause', error);
});

it.each([
  { statusCode: 201, ETag: '"value"' },
  { statusCode: 200 },
  { statusCode: 200, ETag: '' },
  { statusCode: 200, ETag: 'bad\nvalue' },
  { statusCode: 200, ETag: 'x'.repeat(257) },
])('rejects an unconfirmed media PUT receipt %j', async (receipt) => {
  const root = mkdtempSync(join(tmpdir(), 'mio-media-put-'));
  directories.push(root);
  const { MediaFiles } = await import('../src/adapters/media-files.ts');
  const files = new MediaFiles(root, randomUUID());
  const signal = AbortSignal.timeout(5000);
  await files.write('out', 'bytes');
  const store = await createObjectStore(
    async (options) => {
      for await (const chunk of options.Body as Readable)
        expect(chunk).toEqual(Buffer.from('bytes'));
      return { ...receipt, headers: { 'x-cos-request-id': 'bad-receipt' } };
    },
    async () => ({}),
    () => Readable.from([]),
  );
  const upload = store.uploadMedia(
    'test',
    files,
    'out',
    await files.digest('out', signal),
    'video/mp4',
    signal,
  );
  await expect(upload).rejects.toThrow('UPLOAD_UNKNOWN');
  await expect(upload).rejects.toHaveProperty('cause.statusCode', receipt.statusCode);
  await expect(upload).rejects.toHaveProperty('cause.headers.x-cos-request-id', 'bad-receipt');
});

it('keeps the COS request ID when a successful HEAD lacks required metadata', async () => {
  const store = await createObjectStore(
    async () => ({}),
    async () => ({ statusCode: 200, RequestId: 'bad-head' }),
    () => Readable.from([]),
  );
  const head = store.headMedia('test', AbortSignal.timeout(5000));
  await expect(head).rejects.toThrow('OBJECT_HEAD_INVALID');
  await expect(head).rejects.toHaveProperty('cause.RequestId', 'bad-head');
});

it.each([400, 401, 403, 404, 409])(
  'preserves the original PUT error for HTTP %i without a retry',
  async (statusCode) => {
    const root = mkdtempSync(join(tmpdir(), 'mio-media-conflict-'));
    directories.push(root);
    const { MediaFiles } = await import('../src/adapters/media-files.ts');
    const files = new MediaFiles(root, randomUUID());
    const signal = AbortSignal.timeout(5000);
    await files.write('output', 'bytes');
    const cause = Object.assign(new Error('refused'), {
      statusCode,
      headers: { 'x-cos-request-id': 'deny-write' },
    });
    const put = vi.fn(async () => {
      throw cause;
    });
    const store = await createObjectStore(
      put,
      async () => ({}),
      () => Readable.from([]),
    );
    const upload = store.uploadMedia(
      'existing',
      files,
      'output',
      await files.digest('output', signal),
      'video/mp4',
      signal,
    );
    await expect(upload).rejects.toThrow(
      statusCode === 409 ? 'STORAGE_OBJECT_EXISTS' : 'STORAGE_WRITE_REJECTED',
    );
    await expect(upload).rejects.toHaveProperty('cause', cause);
    expect(put).toHaveBeenCalledOnce();
  },
);

it('sets private ACL and immutable checksums on both media outputs and the manifest PUT', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mio-media-put-'));
  directories.push(root);
  const attemptId = randomUUID();
  const { MediaFiles } = await import('../src/adapters/media-files.ts');
  const files = new MediaFiles(root, attemptId);
  const putObject = vi.fn(async (options: Record<string, unknown>) => {
    let length = 0;
    for await (const chunk of options.Body as Readable) length += (chunk as Buffer).length;
    expect(length).toBe(options.ContentLength);
    return { statusCode: 200, ETag: '"object"' };
  });
  const store = await createObjectStore(
    putObject,
    async () => ({}),
    () => Readable.from([]),
  );
  const signal = AbortSignal.timeout(5000);
  for (const [name, mime] of [
    ['audio.wav', 'audio/wav'],
    ['manifest.json', 'application/json'],
  ]) {
    const body = Buffer.from(name!);
    await files.write(name!, body);
    const hash = createHash('sha256').update(body).digest('hex');
    const key = `mio/media/${randomUUID()}/${attemptId}/${name}`;
    const digest = await files.digest(name!, signal);
    await expect(store.uploadMedia(key, files, name!, digest, mime!, signal)).resolves.toEqual({
      etag: '"object"',
    });
    expect(putObject).toHaveBeenLastCalledWith(
      expect.objectContaining({
        Key: key,
        ACL: 'private',
        ContentLength: body.length,
        ContentType: mime,
        'x-cos-meta-sha256': hash,
        Headers: {
          'x-cos-forbid-overwrite': 'true',
          'Content-MD5': createHash('md5').update(body).digest('base64'),
        },
      }),
    );
  }
  expect(putObject).toHaveBeenCalledTimes(2);
});

it.each([
  [412, undefined, 'INPUT_CHANGED'],
  [408, undefined, 'STORAGE_FAILURE'],
  [429, undefined, 'STORAGE_FAILURE'],
  [503, undefined, 'STORAGE_FAILURE'],
  [undefined, 'ECONNRESET', 'STORAGE_FAILURE'],
  [403, undefined, 'MEDIA_OBJECT_RESPONSE'],
  [404, undefined, 'MEDIA_OBJECT_RESPONSE'],
] as const)(
  'classifies a conditional media GET failure %s / %s as %s',
  async (statusCode, code, expected) => {
    const getObject = vi.fn((_options: unknown, callback: (error: object) => void) =>
      setImmediate(() => callback({ statusCode, code })),
    );
    vi.doMock('cos-nodejs-sdk-v5', () => ({
      default: class {
        getObject = getObject;
      },
    }));
    const { ObjectStore } = await import('../src/adapters/cos.ts');
    const { MediaFiles } = await import('../src/adapters/media-files.ts');
    const root = mkdtempSync(join(tmpdir(), 'mio-media-get-'));
    directories.push(root);
    const store = new ObjectStore({
      bucket: 'test',
      region: 'test',
      secretId: 'id',
      secretKey: 'key',
    });
    const assetId = randomUUID(),
      key = `mio/raw/${assetId}/${randomUUID()}`;
    await expect(
      store.downloadMedia(
        { assetId, key, sizeBytes: 1, etag: '"frozen"' },
        new MediaFiles(root, randomUUID()),
        'input-0',
        AbortSignal.timeout(5000),
      ),
    ).rejects.toThrow(expected);
    expect(getObject).toHaveBeenCalledOnce();
    expect(getObject).toHaveBeenCalledWith(
      expect.objectContaining({ Key: key, IfMatch: '"frozen"' }),
      expect.any(Function),
    );
  },
);
