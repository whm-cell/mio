import COS from 'cos-nodejs-sdk-v5';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createCosStorage } from '../../src/integrations/cos.ts';
import { readAssetConfig } from '../../src/assets/config.ts';
import { createAssetService } from '../../src/assets/service.ts';
import type { AssetStore } from '../../src/assets/store.ts';

type ObjectCallback = (error: COS.CosError, result: COS.GetObjectResult) => void;

// Keep the actual SDK transport, signing, piping and completion behavior; only
// redirect its endpoint and optionally hold the final callback for lifecycle tests.
async function localObjectReader(
  listener: RequestListener,
  completion?: (error: COS.CosError, result: COS.GetObjectResult, callback: ObjectCallback) => void,
) {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST_SERVER_ADDRESS');
  const endpoint = 'http://127.0.0.1:' + address.port;
  const redirect = (client: COS) => {
    const options = (client as unknown as { options: { Domain: string; Protocol: string } })
      .options;
    options.Domain = endpoint;
    options.Protocol = 'http:';
  };
  const originalGet = COS.prototype.getObject;
  const originalHead = COS.prototype.headObject;
  const get = vi.spyOn(COS.prototype, 'getObject').mockImplementation(function (
    this: COS,
    ...args
  ) {
    redirect(this);
    if (completion) {
      const values = args as unknown as [COS.GetObjectParams, ObjectCallback];
      const callback = values[1];
      values[1] = (error, result) => completion(error, result, callback);
    }
    return originalGet.apply(this, args);
  });
  const head = vi.spyOn(COS.prototype, 'headObject').mockImplementation(function (
    this: COS,
    ...args
  ) {
    redirect(this);
    return originalHead.apply(this, args);
  });
  return {
    storage: createCosStorage({
      databaseURL: 'postgresql://example.invalid/media',
      bucket: 'mio-test-1234567890',
      region: 'ap-shanghai',
      secretId: 'isolated-fixture',
      secretKey: 'isolated-secret',
    }),
    get,
    head,
    async close() {
      get.mockRestore();
      head.mockRestore();
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

it('hashes incremental SDK bytes without concatenating or trusting opaque ETags and forged HEAD SHA metadata', async () => {
  const etag = '"opaque-multipart-receipt-27"';
  const forged = 'f'.repeat(64);
  const chunkSize = 32 * 1024;
  const chunkCount = 64;
  const size = chunkSize * chunkCount;
  const expected = createHash('sha256');
  for (let i = 0; i < chunkCount; i++) expected.update(Buffer.alloc(chunkSize, i));
  const sha256 = expected.digest('hex');
  const requests: { method: string | undefined; etag: string | undefined }[] = [];
  const fixture = await localObjectReader(async (request, response) => {
    requests.push({ method: request.method, etag: request.headers['if-match'] });
    response.writeHead(200, {
      etag,
      'content-length': String(size),
      'x-cos-meta-sha256': forged,
    });
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    for (let i = 0; i < chunkCount; i++) {
      if (!response.write(Buffer.alloc(chunkSize, i))) await once(response, 'drain');
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    response.end();
  });
  try {
    const object = await fixture.storage.head('incremental');
    expect(object).toEqual({ size, etag, sha256: forged });
    const concat = vi.spyOn(Buffer, 'concat');
    let digest: string;
    let concatenations: number;
    try {
      digest = await fixture.storage.readSha256!(
        'incremental',
        object.etag,
        object.size,
        AbortSignal.timeout(5000),
      );
      concatenations = concat.mock.calls.length;
    } finally {
      concat.mockRestore();
    }
    expect(digest).toBe(sha256);
    expect(digest).not.toBe(forged);
    expect(concatenations).toBe(0);
    expect(requests).toEqual([
      { method: 'HEAD', etag: undefined },
      { method: 'GET', etag },
    ]);
    expect(fixture.get).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ IfMatch: etag, Output: expect.anything() }),
      expect.any(Function),
    );
  } finally {
    await fixture.close();
  }
});

it.each([
  [412, '<Error><Code>PreconditionFailed</Code><Message>changed</Message></Error>'],
  [412, 'oops'],
  [412, ''],
  [206, 'data'],
  [206, 'partial body larger than the expected length'],
])('rejects SDK digest status %i before consuming its body %j', async (status, body) => {
  const fixture = await localObjectReader((_request, response) => {
    response.writeHead(status, { 'content-type': 'application/xml' });
    response.end(body);
  });
  try {
    await expect(
      fixture.storage.readSha256!('changed', '"frozen"', 4, AbortSignal.timeout(5000)),
    ).rejects.toMatchObject({ message: 'ASSET_OBJECT_RESPONSE', statusCode: status });
  } finally {
    await fixture.close();
  }
});

it.each([
  ['short', 'ab'],
  ['long', 'abcdefgh'],
])('rejects the SDK digest %s body and closes the sender', async (_name, body) => {
  const disconnected = Promise.withResolvers<void>();
  const fixture = await localObjectReader((_request, response) => {
    response.on('close', () => disconnected.resolve());
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    if (body.length > 4) response.write(body);
    else response.end(body);
  });
  try {
    await expect(
      fixture.storage.readSha256!('wrong-length', '"etag"', 4, AbortSignal.timeout(5000)),
    ).rejects.toMatchObject({ status: 409, code: 'ASSET_SIZE_MISMATCH' });
    await disconnected.promise;
  } finally {
    await fixture.close();
  }
});

it.each(['headers pending', 'during body'])(
  'cancels the SDK digest with %s and disconnects the HTTP sender',
  async (phase) => {
    const entered = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const fixture = await localObjectReader((_request, response) => {
      response.on('close', () => disconnected.resolve());
      if (phase === 'during body') {
        response.writeHead(200, { 'content-type': 'application/octet-stream' });
        response.write('da');
      }
      entered.resolve();
    });
    const controller = new AbortController();
    try {
      const read = fixture.storage.readSha256!('cancelled', '"etag"', 4, controller.signal);
      const rejected = expect(read).rejects.toThrow();
      await entered.promise;
      if (phase === 'during body') {
        const stream = fixture.get.mock.calls[0]![0].Output as Readable;
        if (!stream.readableDidRead) await once(stream, 'readable');
        // Let the async iterator consume the received bytes before cancellation.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      controller.abort();
      await rejected;
      await disconnected.promise;
    } finally {
      controller.abort();
      await fixture.close();
    }
  },
);

it.each(['success', 'late failure', 'late status', 'cancel'] as const)(
  'waits for SDK digest completion after all bytes: %s',
  async (outcome) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fixture = await localObjectReader(
      (_request, response) => response.end('data'),
      (error, result, callback) => {
        entered.resolve();
        void release.promise.then(() => {
          if (outcome === 'late failure')
            callback(
              {
                code: 'InternalError',
                message: 'late SDK failure',
                error: new Error('late SDK failure'),
                statusCode: 503,
                url: 'http://127.0.0.1/exact',
                method: 'GET',
              },
              result,
            );
          else if (outcome === 'late status') callback(error, { ...result, statusCode: 206 });
          else callback(error, result);
        });
      },
    );
    const controller = new AbortController();
    try {
      let settled = false;
      const read = fixture.storage.readSha256!('exact', '"etag"', 4, controller.signal);
      void read.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await entered.promise;
      const stream = fixture.get.mock.calls[0]![0].Output as Readable;
      if (!stream.readableEnded) await once(stream, 'end');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      if (outcome === 'cancel') {
        controller.abort();
        await expect(read).rejects.toThrow('ASSET_READ_ABORTED');
      } else {
        release.resolve();
        if (outcome === 'success')
          expect(await read).toBe(createHash('sha256').update('data').digest('hex'));
        else
          await expect(read).rejects.toMatchObject({
            message: 'ASSET_OBJECT_RESPONSE',
            statusCode: outcome === 'late failure' ? 503 : 206,
          });
      }
      // Late sender errors must remain observed after either iterator exit.
      expect(stream.emit('error', new Error('late sender failure'))).toBe(true);
    } finally {
      release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await fixture.close();
    }
  },
);

it('validates digest size metadata before GET, allows the 1 GiB boundary and preaborts without GET', async () => {
  const requests: string[] = [];
  const fixture = await localObjectReader((request, response) => {
    requests.push(request.url!);
    if (request.url === '/one-byte') response.end('x');
    else {
      response.writeHead(412);
      response.end();
    }
  });
  try {
    for (const size of [
      0,
      -1,
      0.5,
      NaN,
      Infinity,
      -Infinity,
      1024 ** 3 + 1,
      Number.MAX_SAFE_INTEGER,
    ]) {
      await expect(
        fixture.storage.readSha256!('invalid', '"etag"', size, AbortSignal.timeout(5000)),
      ).rejects.toThrow('ASSET_READ_SIZE_INVALID');
    }
    await expect(
      fixture.storage.readSha256!('preaborted', '"etag"', 4, AbortSignal.abort()),
    ).rejects.toThrow();
    expect(fixture.get).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
    expect(
      await fixture.storage.readSha256!('one-byte', '"etag"', 1, AbortSignal.timeout(5000)),
    ).toBe(createHash('sha256').update('x').digest('hex'));
    // A real conditional GET proves 1 GiB passes preflight without allocating it.
    await expect(
      fixture.storage.readSha256!('one-gib', '"etag"', 1024 ** 3, AbortSignal.timeout(5000)),
    ).rejects.toMatchObject({ statusCode: 412 });
    expect(requests).toEqual(['/one-byte', '/one-gib']);
    expect(fixture.get).toHaveBeenCalledTimes(2);
  } finally {
    await fixture.close();
  }
});

it.each(['readImage', 'readMedia', 'readAudio'] as const)(
  'preserves buffered SDK %s reads including empty objects',
  async (method) => {
    const fixture = await localObjectReader((request, response) => {
      response.end(request.url === '/empty' ? '' : 'data');
    });
    try {
      for (const [key, body] of [
        ['empty', ''],
        ['full', 'data'],
      ] as const)
        expect(
          Buffer.from(
            await fixture.storage[method]!(key, '"etag"', body.length, AbortSignal.timeout(5000)),
          ).toString(),
        ).toBe(body);
    } finally {
      await fixture.close();
    }
  },
);

it('uses a supplied temporary session token in signed URLs without changing long-term key support', () => {
  const token = 'synthetic+token=/&%#?';
  const getObjectUrl = vi.spyOn(COS.prototype, 'getObjectUrl');
  const env = {
    MIO_ASSETS_DATABASE_URL: 'postgresql://example.invalid/media',
    MIO_COS_BUCKET: 'mio-test-1234567890',
    MIO_COS_REGION: 'ap-shanghai',
    MIO_COS_SECRET_ID: 'synthetic-id',
    MIO_COS_SECRET_KEY: 'synthetic-key',
    MIO_COS_SESSION_TOKEN: token,
  };
  try {
    const config = readAssetConfig(env)!;
    const storage = createCosStorage(config);
    const download = storage.downloadUrl('mio/raw/example/attempt');
    const downloadOriginal = getObjectUrl.mock.results.at(-1)!.value as string;
    const url = new URL(download);
    expect(url.searchParams.get('x-cos-security-token')).toBe(token);
    expect(download).toBe(
      downloadOriginal.replace(
        `&x-cos-security-token=${token}`,
        `&x-cos-security-token=${encodeURIComponent(token)}`,
      ),
    );
    const upload = storage.uploadUrl('mio/staging/example', 123);
    const uploadOriginal = getObjectUrl.mock.results.at(-1)!.value as string;
    expect(new URL(upload).searchParams.get('x-cos-security-token')).toBe(token);
    expect(upload).toBe(
      uploadOriginal.replace(
        `&x-cos-security-token=${token}`,
        `&x-cos-security-token=${encodeURIComponent(token)}`,
      ),
    );
    expect(url.searchParams.get('q-signature')).toBeTruthy();
    expect(url.searchParams.get('q-sign-time')).toMatch(/^\d+;\d+$/);
    const [start, end] = url.searchParams.get('q-sign-time')!.split(';').map(Number);
    expect(end! - start!).toBe(300);
    expect(() => readAssetConfig({ ...env, MIO_COS_SESSION_TOKEN: '' })).toThrow('ASSET_CONFIG');
    expect(
      readAssetConfig({ ...env, MIO_COS_SESSION_TOKEN: undefined })?.sessionToken,
    ).toBeUndefined();
    getObjectUrl.mockReturnValue('https://example.invalid/?q-signature=example');
    expect(() => storage.downloadUrl('mio/raw/example/attempt')).toThrow(
      'COS_SIGNED_URL_TOKEN_MISSING',
    );
  } finally {
    getObjectUrl.mockRestore();
  }
});

it('uses the official SDK to bind PUT length and host and signs a private attachment download', () => {
  const storage = createCosStorage({
    databaseURL: 'postgresql://example.invalid/media',
    bucket: 'mio-test-1234567890',
    region: 'ap-shanghai',
    secretId: 'example-id',
    secretKey: 'example-key',
  });
  const upload = new URL(storage.uploadUrl('mio/staging/example', 123));
  expect(upload.protocol).toBe('https:');
  expect(upload.searchParams.get('q-header-list')).toBe('content-length;host');
  expect(upload.searchParams.get('q-sign-time')).toMatch(/^\d+;\d+$/);
  const download = new URL(storage.downloadUrl('mio/raw/example/attempt'));
  expect(download.protocol).toBe('https:');
  expect(download.searchParams.get('response-content-disposition')).toBe('attachment');
  expect(download.searchParams.get('q-signature')).toBeTruthy();
  const playback = new URL(storage.audioPlaybackUrl!('mio/raw/example/attempt', 'audio/mpeg'));
  expect(playback.pathname).toBe(download.pathname);
  expect(playback.searchParams.get('response-content-disposition')).toBe('inline');
  expect(playback.searchParams.get('response-content-type')).toBe('audio/mpeg');
  expect(playback.searchParams.get('q-signature')).toBeTruthy();
});

it.each([
  ['中文 文件.png', '%E4%B8%AD%E6%96%87%20%E6%96%87%E4%BB%B6.png', 'image/png', 'png'],
  ['report "draft" !\'()*.jpg', 'report%20%22draft%22%20%21%27%28%29%2A.jpg', 'image/jpeg', 'jpg'],
  ['attack"; filename="other.png', 'attack%22%3B%20filename%3D%22other.png', 'image/png', 'png'],
  ['voice 😀.mp3', 'voice%20%F0%9F%98%80.mp3', 'audio/mpeg', 'mp3'],
  ['photo.jpeg.exe', 'photo.jpeg.exe', 'image/png', 'exe'],
  ['vector.svg', 'vector.svg', 'image/svg+xml', 'svg'],
  ['clip 100%+&?.mp4', 'clip%20100%25%2B%26%3F.mp4', 'video/mp4', 'mp4'],
])(
  'signs the exact RFC 5987 filename and registered MIME for %s',
  (filename, encoded, contentType, suffix) => {
    const config = {
      databaseURL: 'postgresql://example.invalid/media',
      bucket: 'mio-test-1234567890',
      region: 'ap-shanghai',
      secretId: 'example-id',
      secretKey: 'example-key',
    };
    const signer = vi.spyOn(COS.prototype, 'getObjectUrl');
    const head = vi.spyOn(COS.prototype, 'headObject');
    const get = vi.spyOn(COS.prototype, 'getObject');
    try {
      const key = 'mio/raw/中文 original/immutable';
      const ticket = createCosStorage(config).downloadTicket!(key, filename, contentType);
      const url = new URL(ticket.downloadUrl);
      const disposition = `attachment; filename="download.${suffix}"; filename*=UTF-8''${encoded}`;
      const query = {
        'response-content-disposition': disposition,
        'response-content-type': contentType,
      };
      expect(url.protocol).toBe('https:');
      expect(decodeURIComponent(url.pathname)).toBe('/' + key);
      expect(url.searchParams.get('response-content-disposition')).toBe(disposition);
      expect(url.searchParams.get('response-content-type')).toBe(contentType);
      expect(decodeURIComponent(disposition.split("filename*=UTF-8''")[1]!)).toBe(filename);
      expect(url.searchParams.get('q-url-param-list')).toBe(
        'response-content-disposition;response-content-type',
      );
      expect(signer).toHaveBeenCalledExactlyOnceWith({
        Bucket: config.bucket,
        Region: config.region,
        Key: key,
        Method: 'GET',
        Expires: 300,
        Query: query,
      });
      const signTime = url.searchParams.get('q-sign-time')!;
      const [from, to] = signTime.split(';').map(Number);
      expect(to! - from!).toBe(300);
      expect(ticket.expiresAt).toBe(new Date(to! * 1000).toISOString());
      const sign = (Query: Record<string, string>) =>
        new URLSearchParams(
          COS.getAuthorization({
            SecretId: config.secretId,
            SecretKey: config.secretKey,
            Bucket: config.bucket,
            Region: config.region,
            Key: key,
            Method: 'GET',
            KeyTime: signTime,
            Query,
          }),
        ).get('q-signature');
      expect(url.searchParams.get('q-signature')).toBe(sign(query));
      expect(url.searchParams.get('q-signature')).not.toBe(
        sign({ ...query, 'response-content-type': 'application/octet-stream' }),
      );
      expect(url.searchParams.get('q-signature')).not.toBe(
        sign({ ...query, 'response-content-disposition': 'attachment' }),
      );
      expect(head).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    } finally {
      signer.mockRestore();
      head.mockRestore();
      get.mockRestore();
    }
  },
);

it.each([undefined, 'synthetic+token=/&%#?'])(
  'renews each ticket from its actual 300-second SDK signing window with token %s',
  (sessionToken) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const signer = vi.spyOn(COS.prototype, 'getObjectUrl');
    try {
      const now = new Date('2026-11-27T12:00:00.789Z');
      vi.setSystemTime(now);
      const storage = createCosStorage({
        databaseURL: 'postgresql://example.invalid/media',
        bucket: 'mio-test-1234567890',
        region: 'ap-shanghai',
        secretId: 'example-id',
        secretKey: 'example-key',
        ...(sessionToken ? { sessionToken } : {}),
      });
      const filename = '界'.repeat(83) + 'ab.png';
      expect(Buffer.byteLength(filename, 'utf8')).toBe(255);
      const first = storage.downloadTicket!('mio/raw/known/original', filename, 'image/png');
      const firstUrl = new URL(first.downloadUrl);
      const original = signer.mock.results.at(-1)!.value as string;
      expect(first.downloadUrl).toBe(
        sessionToken
          ? original.replace(
              `&x-cos-security-token=${sessionToken}`,
              `&x-cos-security-token=${encodeURIComponent(sessionToken)}`,
            )
          : original,
      );
      expect(firstUrl.searchParams.get('x-cos-security-token')).toBe(sessionToken ?? null);
      expect(first.expiresAt).toBe('2026-11-27T12:05:00.000Z');
      expect(first.expiresAt).not.toBe(new Date(now.getTime() + 300_000).toISOString());
      expect(firstUrl.searchParams.get('response-content-disposition')).toContain(
        "filename*=UTF-8''" + encodeURIComponent(filename),
      );
      vi.setSystemTime(now.getTime() + 73_000);
      const second = storage.downloadTicket!('mio/raw/known/original', filename, 'image/png');
      const secondUrl = new URL(second.downloadUrl);
      expect(second.expiresAt).toBe('2026-11-27T12:06:13.000Z');
      for (const ticket of [first, second]) {
        const [from, to] = new URL(ticket.downloadUrl).searchParams
          .get('q-sign-time')!
          .split(';')
          .map(Number);
        expect(to! - from!).toBe(300);
        expect(ticket.expiresAt).toBe(new Date(to! * 1000).toISOString());
      }
      expect(secondUrl.searchParams.get('q-signature')).not.toBe(
        firstUrl.searchParams.get('q-signature'),
      );
      expect(secondUrl.searchParams.get('x-cos-security-token')).toBe(sessionToken ?? null);
      expect(signer).toHaveBeenCalledTimes(2);
    } finally {
      signer.mockRestore();
      vi.useRealTimers();
    }
  },
);

it.each([
  ['report\r\nX-Injected: yes.png', 'image/png'],
  ['report\n.png', 'image/png'],
  ['report\ud800.png', 'image/png'],
  ['report\udfff.png', 'image/png'],
  ['report.png', 'image/png\r\nX-Injected: yes'],
  ['report.png', 'image/png\r'],
  ['report.png', 'image/png\n'],
  ['report.png', 'image/png\r\n'],
  ['report.png', 'image/png; filename="evil"'],
  ['report.png', 'image/png"'],
  ['report.png', 'image/' + 'a'.repeat(128)],
])('rejects unsafe ticket input without signing or echoing it: %j, %j', (filename, contentType) => {
  const signer = vi.spyOn(COS.prototype, 'getObjectUrl');
  try {
    const storage = createCosStorage({
      databaseURL: 'postgresql://example.invalid/media',
      bucket: 'mio-test-1234567890',
      region: 'ap-shanghai',
      secretId: 'example-id',
      secretKey: 'example-key',
    });
    expect(() => storage.downloadTicket!('mio/raw/known/original', filename, contentType)).toThrow(
      /^COS_DOWNLOAD_TICKET_INPUT_INVALID$/,
    );
    expect(signer).not.toHaveBeenCalled();
  } finally {
    signer.mockRestore();
  }
});

it.each(['', '1', '1;nope', '1;2;3', '1;99999999999999999999'])(
  'fails closed when the SDK signing window is missing or invalid: %j',
  (signTime) => {
    const signer = vi
      .spyOn(COS.prototype, 'getObjectUrl')
      .mockReturnValue('https://example.invalid/original?q-sign-time=' + signTime);
    try {
      const storage = createCosStorage({
        databaseURL: 'postgresql://example.invalid/media',
        bucket: 'mio-test-1234567890',
        region: 'ap-shanghai',
        secretId: 'example-id',
        secretKey: 'example-key',
      });
      expect(() =>
        storage.downloadTicket!('mio/raw/known/original', 'photo.png', 'image/png'),
      ).toThrow(/^COS_DOWNLOAD_TICKET_EXPIRY_INVALID$/);
    } finally {
      signer.mockRestore();
    }
  },
);

it('signs a private HLS segment GET for inline MPEG-TS using the official SDK', () => {
  const storage = createCosStorage({
    databaseURL: 'postgresql://example.invalid/media',
    bucket: 'mio-test-1234567890',
    region: 'ap-shanghai',
    secretId: 'example-id',
    secretKey: 'example-key',
    sessionToken: 'synthetic+token=/&%#?',
  });
  const key = 'mio/media/example-job/example-attempt/seg-720-000.ts';
  const playback = new URL(storage.hlsSegmentUrl!(key, 1014));
  expect(playback.protocol).toBe('https:');
  expect(playback.pathname).toBe('/' + key);
  expect(playback.searchParams.get('response-content-disposition')).toBe('inline');
  expect(playback.searchParams.get('response-content-type')).toBe('video/mp2t');
  expect(playback.searchParams.get('x-cos-security-token')).toBe('synthetic+token=/&%#?');
  expect(playback.searchParams.get('q-signature')).toBeTruthy();
  const [start, end] = playback.searchParams.get('q-sign-time')!.split(';').map(Number);
  expect(end! - start!).toBe(1014);
});

it('passes conditional copy and non-overwrite headers to the official SDK', async () => {
  const copy = vi.spyOn(COS.prototype, 'putObjectCopy').mockResolvedValue({
    ETag: 'etag',
    CRC64: '',
    LastModified: '',
    VersionId: '',
    Location: '',
  });
  const head = vi.spyOn(COS.prototype, 'headObject').mockResolvedValue({
    ETag: 'etag',
    headers: { 'content-length': '17' },
  });
  try {
    const storage = createCosStorage({
      databaseURL: 'postgresql://example.invalid/media',
      bucket: 'mio-test-1234567890',
      region: 'ap-shanghai',
      secretId: 'example-id',
      secretKey: 'example-key',
    });
    expect(await storage.head('mio/staging/source')).toEqual({ etag: 'etag', size: 17 });
    await storage.copy('mio/staging/source', 'mio/raw/destination', 'etag');
    expect(copy).toHaveBeenCalledWith(
      expect.objectContaining({
        Bucket: 'mio-test-1234567890',
        Region: 'ap-shanghai',
        Key: 'mio/raw/destination',
        CopySource: 'mio-test-1234567890.cos.ap-shanghai.myqcloud.com/mio%2Fstaging%2Fsource',
        CopySourceIfMatch: 'etag',
        MetadataDirective: 'Replaced',
        Headers: { 'x-cos-forbid-overwrite': 'true' },
      }),
    );
  } finally {
    copy.mockRestore();
    head.mockRestore();
  }
});

it('aborts the SDK sender on oversized and cancelled image streams and forwards If-Match', async () => {
  const seen = Promise.withResolvers<string | undefined>();
  const disconnected = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    seen.resolve(request.headers['if-match']);
    response.on('close', () => disconnected.resolve());
    if (request.url?.includes('oversized')) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.write(Buffer.alloc(32));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST_SERVER_ADDRESS');
  const original = COS.prototype.getObject;
  const get = vi.spyOn(COS.prototype, 'getObject').mockImplementation(function (
    this: COS,
    ...args
  ) {
    const client = this as unknown as { options: { Domain: string; Protocol: string } };
    client.options.Domain = `http://127.0.0.1:${address.port}`;
    client.options.Protocol = 'http:';
    return original.apply(this, args);
  });
  try {
    const storage = createCosStorage({
      databaseURL: 'postgresql://example.invalid/media',
      bucket: 'mio-test-1234567890',
      region: 'ap-shanghai',
      secretId: 'example-id',
      secretKey: 'example-key',
    });
    const controller = new AbortController();
    await expect(
      storage.readImage!('oversized', '"fixture-etag"', 4, controller.signal),
    ).rejects.toThrow('ASSET_SIZE_MISMATCH');
    expect(await seen.promise).toBe('"fixture-etag"');
    await Promise.race([
      disconnected.promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('sender remained open')), 3000),
      ),
    ]);

    const already = new AbortController();
    already.abort();
    const calls = get.mock.calls.length;
    await expect(storage.readImage!('never-started', 'etag', 4, already.signal)).rejects.toThrow();
    expect(get).toHaveBeenCalledTimes(calls);
  } finally {
    get.mockRestore();
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
});

it('cancels an SDK image request while the server has not responded', async () => {
  const entered = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const server = createServer((_request, response) => {
    entered.resolve();
    response.on('close', () => disconnected.resolve());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST_SERVER_ADDRESS');
  const original = COS.prototype.getObject;
  const get = vi.spyOn(COS.prototype, 'getObject').mockImplementation(function (
    this: COS,
    ...args
  ) {
    const client = this as unknown as { options: { Domain: string; Protocol: string } };
    client.options.Domain = `http://127.0.0.1:${address.port}`;
    client.options.Protocol = 'http:';
    return original.apply(this, args);
  });
  try {
    const storage = createCosStorage({
      databaseURL: 'postgresql://example.invalid/media',
      bucket: 'mio-test-1234567890',
      region: 'ap-shanghai',
      secretId: 'example-id',
      secretKey: 'example-key',
    });
    const controller = new AbortController();
    const read = storage.readImage!('waiting', '"etag"', 4, controller.signal);
    await entered.promise;
    controller.abort();
    await expect(read).rejects.toThrow();
    await Promise.race([
      disconnected.promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('sender remained open')), 3000),
      ),
    ]);
  } finally {
    get.mockRestore();
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
});

it.each([
  [
    'longer than expected',
    '<Error><Code>PreconditionFailed</Code><Message>changed</Message></Error>',
  ],
  ['equal to expected', 'oops'],
  ['empty', ''],
])('preserves the SDK precondition failure when its body is %s', async (_name, body) => {
  const server = createServer((_request, response) => {
    response.writeHead(412, { 'content-type': 'application/xml' });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST_SERVER_ADDRESS');
  const original = COS.prototype.getObject;
  const get = vi.spyOn(COS.prototype, 'getObject').mockImplementation(function (
    this: COS,
    ...args
  ) {
    const client = this as unknown as { options: { Domain: string; Protocol: string } };
    client.options.Domain = `http://127.0.0.1:${address.port}`;
    client.options.Protocol = 'http:';
    return original.apply(this, args);
  });
  try {
    const storage = createCosStorage({
      databaseURL: 'postgresql://example.invalid/media',
      bucket: 'mio-test-1234567890',
      region: 'ap-shanghai',
      secretId: 'example-id',
      secretKey: 'example-key',
    });
    await expect(
      storage.readImage!('changed', '"old"', 4, new AbortController().signal),
    ).rejects.toMatchObject({ statusCode: 412 });
  } finally {
    get.mockRestore();
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
});

it('waits for SDK completion after the exact response bytes arrive', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const server = createServer((_request, response) => response.end('data'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST_SERVER_ADDRESS');
  const original = COS.prototype.getObject;
  const get = vi.spyOn(COS.prototype, 'getObject').mockImplementation(function (
    this: COS,
    ...args
  ) {
    const client = this as unknown as { options: { Domain: string; Protocol: string } };
    client.options.Domain = `http://127.0.0.1:${address.port}`;
    client.options.Protocol = 'http:';
    const values = args as unknown as [
      COS.GetObjectParams,
      (error: COS.CosError, result: COS.GetObjectResult) => void,
    ];
    const callback = values[1];
    values[1] = (error, result) => {
      entered.resolve();
      void release.promise.then(() => callback(error, result));
    };
    return original.apply(this, args);
  });
  try {
    const storage = createCosStorage({
      databaseURL: 'postgresql://example.invalid/media',
      bucket: 'mio-test-1234567890',
      region: 'ap-shanghai',
      secretId: 'example-id',
      secretKey: 'example-key',
    });
    let settled = false;
    const read = storage.readImage!('exact', '"etag"', 4, new AbortController().signal);
    void read.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await entered.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    release.resolve();
    expect(Buffer.from(await read).toString()).toBe('data');
  } finally {
    release.resolve();
    get.mockRestore();
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
});

it.each([
  ['short', 'ab'],
  ['long', 'abcdefgh'],
])('maps an actual SDK %s response to the asset size conflict', async (_name, body) => {
  const server = createServer((_request, response) => response.end(body));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST_SERVER_ADDRESS');
  const original = COS.prototype.getObject;
  const get = vi.spyOn(COS.prototype, 'getObject').mockImplementation(function (
    this: COS,
    ...args
  ) {
    const client = this as unknown as { options: { Domain: string; Protocol: string } };
    client.options.Domain = `http://127.0.0.1:${address.port}`;
    client.options.Protocol = 'http:';
    return original.apply(this, args);
  });
  const head = vi.spyOn(COS.prototype, 'headObject').mockResolvedValue({
    statusCode: 200,
    ETag: '"etag"',
    headers: { 'content-length': '4' },
  });
  const assetId = randomUUID();
  const store = {
    owned: async () => ({
      id: assetId,
      owner_id: 'owner',
      state: 'ready',
      raw_key: `mio/raw/${assetId}/${randomUUID()}`,
      content_type: 'image/png',
      size_bytes: '4',
    }),
    expiredStaging: async () => [],
    close: async () => {},
  } as unknown as AssetStore;
  const service = createAssetService(
    store,
    createCosStorage({
      databaseURL: 'postgresql://example.invalid/media',
      bucket: 'mio-test-1234567890',
      region: 'ap-shanghai',
      secretId: 'example-id',
      secretKey: 'example-key',
    }),
  );
  try {
    await expect(
      service.readVisionSource('owner', assetId, undefined, new AbortController().signal),
    ).rejects.toMatchObject({ status: 409, code: 'ASSET_SIZE_MISMATCH' });
  } finally {
    await service.close();
    head.mockRestore();
    get.mockRestore();
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
});

it('streams generated videos with explicit private access and non-overwrite metadata', async () => {
  const bytes = Buffer.from('generated video fixture');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const received: Buffer[] = [];
  const put = vi.spyOn(COS.prototype, 'putObject').mockImplementation(async (parameters) => {
    for await (const part of parameters.Body as Readable) received.push(Buffer.from(part));
    return { ETag: '"video-etag"', Location: '' };
  });
  const storage = createCosStorage({
    databaseURL: 'postgresql://example.invalid/media',
    bucket: 'mio-test-1234567890',
    region: 'ap-shanghai',
    secretId: 'fixture',
    secretKey: 'fixture',
  });
  try {
    const key = 'mio/raw/video-fixture/attempt';
    expect(
      await storage.putVideo!(
        key,
        Readable.from(bytes),
        bytes.length,
        sha256,
        AbortSignal.timeout(5000),
      ),
    ).toEqual({
      key,
      sizeBytes: bytes.length,
      sha256,
      etag: '"video-etag"',
      contentType: 'video/mp4',
    });
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({
        Key: key,
        ACL: 'private',
        ContentLength: bytes.length,
        ContentType: 'video/mp4',
        'x-cos-meta-sha256': sha256,
        Headers: { 'x-cos-forbid-overwrite': 'true' },
      }),
    );
    expect(Buffer.concat(received)).toEqual(bytes);
    await expect(
      storage.putVideo!(key, Readable.from(bytes), bytes.length, sha256, AbortSignal.abort()),
    ).rejects.toThrow();
    expect(put).toHaveBeenCalledTimes(1);
  } finally {
    put.mockRestore();
  }
});

it('writes private generation originals with MD5 and non-overwrite and returns the actual PUT receipt for adoption', async () => {
  const bytes = Buffer.from('original generated bytes');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const uploaded: Buffer[] = [];
  const put = vi.spyOn(COS.prototype, 'putObject').mockImplementation(async (parameters) => {
    const chunks: Buffer[] = [];
    for await (const chunk of parameters.Body as Readable) chunks.push(Buffer.from(chunk));
    uploaded.push(Buffer.concat(chunks));
    return { ETag: '"put-etag"', Location: '' };
  });
  const head = vi.spyOn(COS.prototype, 'headObject').mockResolvedValue({
    ETag: '"put-etag"',
    headers: { 'content-length': String(bytes.length), 'x-cos-meta-sha256': sha256 },
  });
  const storage = createCosStorage({
    databaseURL: 'postgresql://example.invalid/media',
    bucket: 'mio-test-1234567890',
    region: 'ap-shanghai',
    secretId: 'fixture',
    secretKey: 'fixture',
  });
  const key = 'mio/derived/job/images/0-file.png';
  try {
    expect(
      await storage.putImage!(key, bytes, 'png', sha256, new AbortController().signal),
    ).toEqual({
      key,
      sizeBytes: bytes.length,
      sha256,
      etag: '"put-etag"',
      contentType: 'image/png',
    });
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({
        Key: key,
        Body: expect.any(Readable),
        ContentLength: bytes.length,
        ContentType: 'image/png',
        ACL: 'private',
        'x-cos-meta-sha256': sha256,
        Headers: {
          'x-cos-forbid-overwrite': 'true',
          'Content-MD5': createHash('md5').update(bytes).digest('base64'),
        },
      }),
    );
    expect(uploaded).toEqual([bytes]);
    expect(head).not.toHaveBeenCalled();
    put.mockResolvedValueOnce({ ETag: '', Location: '' });
    await expect(
      storage.putImage!(key, bytes, 'png', sha256, new AbortController().signal),
    ).rejects.toThrow('IMAGE_OUTPUT_MISMATCH');
    await expect(
      storage.putImage!(key, bytes, 'png', '0'.repeat(64), new AbortController().signal),
    ).rejects.toThrow('IMAGE_OUTPUT_INVALID');
    const stopped = AbortSignal.abort();
    await expect(storage.putImage!(key, bytes, 'png', sha256, stopped)).rejects.toThrow();
    expect(put).toHaveBeenCalledTimes(2);
  } finally {
    put.mockRestore();
    head.mockRestore();
  }
});

it.each(['server error', 'connection reset'])(
  'makes one physical generation PUT on SDK %s',
  async (failure) => {
    const requests: { url: string; bytes: Buffer }[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push({ url: request.url!, bytes: Buffer.concat(chunks) });
      if (failure === 'connection reset') request.socket.destroy();
      else {
        response.writeHead(500, { 'content-type': 'application/xml' });
        response.end(
          '<Error><Code>InternalError</Code><Message>retryable fixture</Message></Error>',
        );
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('TEST_SERVER_ADDRESS');
    const original = COS.prototype.putObject;
    const put = vi.spyOn(COS.prototype, 'putObject').mockImplementation(function (
      this: COS,
      ...args
    ) {
      const client = this as unknown as { options: { Domain: string; Protocol: string } };
      client.options.Domain = `http://127.0.0.1:${address.port}`;
      client.options.Protocol = 'http:';
      return original.apply(this, args);
    });
    try {
      const bytes = Buffer.from('the exact generation original');
      const storage = createCosStorage({
        databaseURL: 'postgresql://example.invalid/media',
        bucket: 'mio-test-1234567890',
        region: 'ap-shanghai',
        secretId: 'fixture',
        secretKey: 'fixture',
      });
      const key = 'mio/derived/job/images/0-physical.png';
      await expect(
        storage.putImage!(
          key,
          bytes,
          'png',
          createHash('sha256').update(bytes).digest('hex'),
          new AbortController().signal,
        ),
      ).rejects.toBeTruthy();
      expect(put).toHaveBeenCalledTimes(1);
      expect(requests).toEqual([{ url: '/' + key, bytes }]);
    } finally {
      put.mockRestore();
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    }
  },
);

it('signs a separate600-second supplier GET without attachment and preserves session-token URL encoding', () => {
  const token = 'fixture+token=/&%#?';
  const signer = vi.spyOn(COS.prototype, 'getObjectUrl');
  try {
    const storage = createCosStorage({
      databaseURL: 'postgresql://fixture/media',
      bucket: 'mio-test-1234567890',
      region: 'ap-shanghai',
      secretId: 'fixture',
      secretKey: 'fixture',
      sessionToken: token,
    });
    const url = new URL(storage.materialUrl!('mio/raw/fixture/immutable'));
    expect(signer).toHaveBeenLastCalledWith(
      expect.objectContaining({ Method: 'GET', Expires: 600, Key: 'mio/raw/fixture/immutable' }),
    );
    expect(signer.mock.calls.at(-1)![0]).not.toHaveProperty('Query');
    expect(url.searchParams.has('response-content-disposition')).toBe(false);
    expect(url.searchParams.get('x-cos-security-token')).toBe(token);
    const [from, to] = url.searchParams.get('q-sign-time')!.split(';').map(Number);
    expect(to! - from!).toBe(600);
    const download = new URL(storage.downloadUrl('mio/raw/fixture/immutable'));
    expect(download.searchParams.get('response-content-disposition')).toBe('attachment');
  } finally {
    signer.mockRestore();
  }
});

it('signs the required private ACL for audio staging and applies it to audio copies and output PUTs', async () => {
  const storage = createCosStorage({
    databaseURL: 'postgresql://example.invalid/media',
    bucket: 'mio-test-1234567890',
    region: 'ap-shanghai',
    secretId: 'isolated-fixture',
    secretKey: 'isolated-secret',
  });
  const bytes = Buffer.from('fixture audio');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const put = vi
    .spyOn(COS.prototype, 'putObject')
    .mockResolvedValue({ ETag: '"audio"', Location: '' });
  const copy = vi.spyOn(COS.prototype, 'putObjectCopy').mockResolvedValue({
    ETag: '"audio"',
    CRC64: '',
    LastModified: '',
    VersionId: '',
    Location: '',
  });
  try {
    const plain = new URL(storage.uploadUrl('mio/staging/known', bytes.length));
    const privateUrl = new URL(storage.uploadUrl('mio/staging/known', bytes.length, 'private'));
    expect(plain.searchParams.get('q-header-list')).toBe('content-length;host');
    expect(privateUrl.searchParams.get('q-header-list')).toBe('content-length;host;x-cos-acl');
    expect(privateUrl.searchParams.get('q-signature')).not.toBe(
      plain.searchParams.get('q-signature'),
    );
    await storage.copy('mio/staging/known', 'mio/raw/known/copy', '"audio"', 'private');
    expect(copy).toHaveBeenCalledWith(
      expect.objectContaining({
        ACL: 'private',
        CopySourceIfMatch: '"audio"',
        Headers: { 'x-cos-forbid-overwrite': 'true' },
      }),
    );
    await storage.putAudio!(
      'mio/raw/known/result',
      bytes,
      'mp3',
      sha256,
      new AbortController().signal,
    );
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({
        ACL: 'private',
        'x-cos-meta-sha256': sha256,
        Headers: expect.objectContaining({ 'x-cos-forbid-overwrite': 'true' }),
      }),
    );
  } finally {
    copy.mockRestore();
    put.mockRestore();
  }
});

it('narrows the ACL only after identity checks and leaves an already-private object alone', async () => {
  const bytes = Buffer.from('audio checkpoint fixture');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const storage = createCosStorage({
    databaseURL: 'postgresql://example.invalid/media',
    bucket: 'mio-test-1234567890',
    region: 'ap-shanghai',
    secretId: 'isolated-fixture',
    secretKey: 'isolated-secret',
  });
  const head = vi.spyOn(COS.prototype, 'headObject').mockResolvedValue({
    ETag: '"frozen"',
    headers: { 'content-length': String(bytes.length), 'x-cos-meta-sha256': sha256 },
  });
  const acl = vi
    .spyOn(COS.prototype, 'getObjectAcl')
    .mockResolvedValueOnce({ ACL: 'default' } as COS.GetObjectAclResult)
    .mockResolvedValue({ ACL: 'private' } as COS.GetObjectAclResult);
  const write = vi
    .spyOn(COS.prototype, 'putObjectAcl')
    .mockResolvedValue({ statusCode: 200, headers: {} });
  try {
    const identity = { sizeBytes: bytes.length, etag: '"frozen"', sha256 };
    const signal = new AbortController().signal;
    await expect(
      storage.ensureAudioPrivate!(
        'mio/raw/known/result',
        { ...identity, etag: '"changed"' },
        signal,
      ),
    ).rejects.toMatchObject({ statusCode: 412 });
    expect(acl).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    await storage.ensureAudioPrivate!('mio/raw/known/result', identity, signal);
    await storage.ensureAudioPrivate!('mio/raw/known/result', identity, signal);
    expect(write).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        Key: 'mio/raw/known/result',
        ACL: 'private',
      }),
    );
  } finally {
    write.mockRestore();
    acl.mockRestore();
    head.mockRestore();
  }
});

it('returns the private upload header and conditionally publishes audio from only the owned staging key', async () => {
  const id = randomUUID();
  const actor = { userId: 'audio-owner', sessionId: 'audio-session' };
  const key = `mio/staging/${id}`;
  const row = {
    id,
    state: 'pending',
    staging_key: key,
    raw_key: null,
    source_etag: null,
    content_type: 'audio/wav',
    size_bytes: '12',
    created_at: new Date(),
  };
  const store = {
    create: async (created: string, owner: string, filename: string) => ({
      ...row,
      id: created,
      staging_key: `mio/staging/${created}`,
      owner_id: owner,
      filename,
    }),
    owned: async () => row,
    claim: async () => row,
    release: async () => {},
    commit: async (_id: string, _owner: string, _lease: string, rawKey: string) => ({
      ...row,
      raw_key: rawKey,
      state: 'ready',
    }),
    expiredStaging: async () => [],
    close: async () => {},
  } as unknown as AssetStore;
  const uploadUrl = vi.fn(() => 'https://example.invalid/upload');
  const ensureAudioPrivate = vi.fn(async () => {});
  const copy = vi.fn(async () => {});
  const service = createAssetService(store, {
    uploadUrl,
    downloadUrl: () => 'https://example.invalid/download',
    head: async () => ({ size: 12, etag: '"frozen"' }),
    ensureAudioPrivate,
    copy,
    delete: async () => {},
  });
  try {
    const receipt = await service.create(actor, 'sample.wav', 'audio/wav', 12);
    expect(receipt.uploadHeaders).toEqual({ 'x-cos-acl': 'private' });
    expect(uploadUrl).toHaveBeenCalledWith(`mio/staging/${receipt.assetId}`, 12, 'private');
    const image = await service.create(actor, 'image.png', 'image/png', 12);
    expect(image.uploadHeaders).toBeUndefined();
    expect(uploadUrl).toHaveBeenCalledWith(`mio/staging/${image.assetId}`, 12);
    row.staging_key = `mio/staging/${randomUUID()}`;
    await expect(service.complete(actor, id)).rejects.toMatchObject({ code: 'ASSET_UNAVAILABLE' });
    expect(ensureAudioPrivate).not.toHaveBeenCalled();
    row.staging_key = key;
    expect((await service.complete(actor, id)).status).toBe('ready');
    expect(ensureAudioPrivate).toHaveBeenCalledExactlyOnceWith(
      key,
      { sizeBytes: 12, etag: '"frozen"' },
      expect.any(AbortSignal),
    );
    expect(copy).toHaveBeenCalledExactlyOnceWith(
      key,
      expect.stringMatching(new RegExp(`^mio/raw/${id}/[a-f0-9-]{36}$`)),
      '"frozen"',
      'private',
    );
  } finally {
    await service.close();
  }
});
