import COS from 'cos-nodejs-sdk-v5';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it, vi, onTestFinished } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createVersionedCosGcStorage } from '../../src/integrations/cos.ts';

it('the actual SDK sends immutable version IDs for HEAD and DELETE and refuses a missing version', async () => {
  const requests: { method: string; version: string | null }[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://fixture.invalid');
    requests.push({ method: request.method!, version: url.searchParams.get('versionId') });
    if (request.method === 'DELETE') response.writeHead(204).end();
    else
      response
        .writeHead(200, {
          etag: '"original"',
          'content-length': '3',
          'x-cos-version-id': 'v1+exact/version',
        })
        .end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture port');
  const endpoint = 'http://127.0.0.1:' + address.port;
  const redirect = (client: COS) => {
    const options = (client as unknown as { options: { Domain: string; Protocol: string } })
      .options;
    options.Domain = endpoint;
    options.Protocol = 'http:';
  };
  const head = COS.prototype.headObject,
    remove = COS.prototype.deleteObject;
  const headSpy = vi.spyOn(COS.prototype, 'headObject').mockImplementation(function (
    this: COS,
    ...args
  ) {
    redirect(this);
    return head.apply(this, args);
  });
  const deleteSpy = vi.spyOn(COS.prototype, 'deleteObject').mockImplementation(function (
    this: COS,
    ...args
  ) {
    redirect(this);
    return remove.apply(this, args);
  });
  onTestFinished(async () => {
    headSpy.mockRestore();
    deleteSpy.mockRestore();
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });
  const storage = createVersionedCosGcStorage({
    bucket: 'mio-test-1234567890',
    region: 'ap-shanghai',
    secretId: 'fixture',
    secretKey: 'fixture-secret',
  });
  expect(await storage.head('mio/raw/fixture', 'v1+exact/version')).toEqual({
    etag: '"original"',
    size: 3,
    versionId: 'v1+exact/version',
  });
  await storage.deleteVersion('mio/raw/fixture', 'v1+exact/version');
  await expect(storage.deleteVersion('mio/raw/fixture', 'null')).rejects.toThrow(
    'GC_VERSIONED_OBJECT_REQUIRED',
  );
  expect(requests).toEqual([
    { method: 'HEAD', version: 'v1+exact/version' },
    { method: 'DELETE', version: 'v1+exact/version' },
  ]);
});

it('the fixture operator rejects execution before loading configuration without explicit opt in', () => {
  const result = spawnSync(
    process.execPath,
    [
      'scripts/service/collect-asset-fixture.ts',
      '--resume-fixture',
      '00000000-0000-4000-8000-000000000001',
    ],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    },
  );
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stderr)).toMatchObject({ errorCode: 'GC_FIXTURE_OPT_IN_REQUIRED' });
});
