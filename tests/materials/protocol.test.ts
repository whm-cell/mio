import { expect, it, vi } from 'vitest';
import { createMaterialUpstream } from '../../src/integrations/onelink/materials.ts';
import { envelope } from './fixture.ts';
const key = 'synthetic-protocol-private-key';
const group = 'group-20261120000000-abcde';
const asset = 'asset-20261120000000-abcde';
const signal = () => new AbortController().signal;

it('uses the exact fixed endpoint, plural nonempty group filter, one-based page and bounded page size', async () => {
  const transport = vi.fn(async () =>
    envelope('ListAssets', { Items: [], PageNumber: 2, PageSize: 100, TotalCount: 100 }),
  );
  const upstream = createMaterialUpstream(transport);
  expect(await upstream.listMaterials(key, group, 2, signal())).toEqual({
    items: [],
    hasMore: false,
  });
  expect(transport.mock.calls[0]).toEqual([
    expect.stringMatching(
      /^https:\/\/api\.onelinkai\.cloud\/volc\/openapi\?Action=ListAssets&Version=2024-01-01$/,
    ),
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify({ Filter: { GroupIds: [group] }, PageNumber: 2, PageSize: 100 }),
    }),
  ]);
  await expect(upstream.listMaterials(key, '', 1, signal())).rejects.toMatchObject({
    code: 'UPSTREAM_RESPONSE_INVALID',
  });
  await expect(upstream.listMaterials(key, group, 0, signal())).rejects.toMatchObject({
    code: 'UPSTREAM_RESPONSE_INVALID',
  });
  expect(transport).toHaveBeenCalledTimes(1);
});
it.each([
  [403, 'ResourceNotFound', 'PROVIDER_RESOURCE_FORBIDDEN'],
  [404, 'ResourceNotFound', 'UPSTREAM_RESOURCE_NOT_FOUND'],
  [404, 'Other', 'UPSTREAM_REJECTED'],
  [401, 'AuthRejected', 'PROVIDER_UNAVAILABLE'],
  [429, 'RateLimit', 'UPSTREAM_RATE_LIMITED'],
])('keeps exact resource error classification for %s/%s', async (status, code, expected) => {
  const upstream = createMaterialUpstream(async () =>
    envelope('GetAsset', {}, Number(status), String(code)),
  );
  await expect(upstream.getMaterial(key, asset, group, signal())).rejects.toMatchObject({
    code: expected,
  });
});
it.each([
  'wrong-group',
  'audio-type',
  'duplicate',
  'oversize-page',
  'missing-metadata',
  'key-echo',
  'unknown-action',
])('rejects malformed or unsafe upstream snapshot: %s', async (kind) => {
  const item = {
    Id: asset,
    GroupId: kind === 'wrong-group' ? 'group-20261120000001-abcde' : group,
    AssetType: kind === 'audio-type' ? 'Audio' : 'Image',
    Name: kind === 'key-echo' ? key : 'Name',
    Status: 'Active',
  };
  const result = {
    Items: kind === 'duplicate' ? [item, item] : [item],
    PageNumber: 1,
    PageSize: kind === 'oversize-page' ? 101 : 100,
    TotalCount: 1,
  };
  const upstream = createMaterialUpstream(async () =>
    kind === 'missing-metadata'
      ? Response.json({ Result: result })
      : envelope(kind === 'unknown-action' ? 'ListAssetGroups' : 'ListAssets', result),
  );
  await expect(upstream.listMaterials(key, group, 1, signal())).rejects.toMatchObject({
    code: 'UPSTREAM_RESPONSE_INVALID',
  });
});
it('rejects a response larger than the byte limit', async () => {
  const large = createMaterialUpstream(async () => new Response('x'.repeat(2 * 1024 * 1024 + 1)));
  await expect(large.getGroup(key, group, signal())).rejects.toMatchObject({
    code: 'UPSTREAM_RESPONSE_INVALID',
  });
});

it('rejects the request and cancels the body once when an in-progress read is aborted', async () => {
  const cancelled = vi.fn();
  const stop = new AbortController();
  const reading = Promise.withResolvers<void>();
  const waiting = createMaterialUpstream(
    async () =>
      new Response(
        new ReadableStream(
          { pull: () => reading.resolve(), cancel: cancelled },
          { highWaterMark: 0 },
        ),
      ),
  );
  const operation = waiting.getGroup(key, group, stop.signal);
  await reading.promise;
  stop.abort();
  await expect(operation).rejects.toMatchObject({
    code: 'UPSTREAM_RESULT_UNKNOWN',
    uncertain: true,
  });
  expect(cancelled).toHaveBeenCalledTimes(1);
});
it('enforces a twenty-second timeout even if the transport ignores cancellation, without retry', async () => {
  vi.useFakeTimers();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  try {
    const transport = vi.fn(() => new Promise<Response>(() => {}));
    const upstream = createMaterialUpstream(transport);
    const result = upstream.createGroup(key, 'Timeout', signal());
    const rejection = expect(result).rejects.toMatchObject({
      code: 'UPSTREAM_RESULT_UNKNOWN',
      uncertain: true,
    });
    await vi.advanceTimersByTimeAsync(20_000);
    await rejection;
    expect(timeout).toHaveBeenCalledWith(20_000);
    expect(transport).toHaveBeenCalledTimes(1);
  } finally {
    timeout.mockRestore();
    vi.useRealTimers();
  }
});

it('encodes fixed image registration and returns only the validated remote identity to its internal caller', async () => {
  const transport = vi.fn(async () => envelope('CreateAsset', { Id: asset }));
  const upstream = createMaterialUpstream(transport);
  expect(
    await upstream.createMaterial(
      key,
      group,
      'https://private.example/raw?signature=secret',
      'image',
      'Image',
      signal(),
    ),
  ).toMatchObject({ id: asset });
  expect(transport.mock.calls[0]).toEqual([
    expect.stringMatching(/Action=CreateAsset&Version=2024-01-01$/),
    expect.objectContaining({
      body: JSON.stringify({
        GroupId: group,
        URL: 'https://private.example/raw?signature=secret',
        AssetType: 'Image',
        Name: 'Image',
      }),
    }),
  ]);
});

it.each(['h5-host', 'h5-path', 'callback-target', 'missing-token', 'result-shape', 'group-type'])(
  'keeps auth protocol failclosed on %s',
  async (kind) => {
    const { createMaterialAuthUpstream } =
      await import('../../src/integrations/onelink/materials.ts');
    const callback =
      'https://materials.example.test/api/v1/materials/auth-sessions/11111111-1111-4111-8111-111111111111/complete';
    const transport = async (input: Parameters<typeof fetch>[0]) => {
      const action = new URL(String(input)).searchParams.get('Action')!;
      return envelope(
        action,
        action === 'CreateVisualValidateSession'
          ? {
              BytedToken: kind === 'missing-token' ? '' : 'synthetic-private-byted-token',
              H5Link: `https://${kind === 'h5-host' ? 'evil.example' : 'ark.volcengine.com'}${kind === 'h5-path' ? '/unexpected' : '/region:cn-beijing/mobile/livenees-face-manage/authorization'}?launch=opaque`,
              CallbackURL: `https://api.onelinkai.cloud/volc/callback?redirect_url=${encodeURIComponent(kind === 'callback-target' ? 'https://evil.example' : callback)}`,
            }
          : action === 'GetVisualValidateResult'
            ? { Status: 'success' }
            : { Id: group, GroupType: 'AIGC' },
      );
    };
    const client = createMaterialAuthUpstream(transport);
    if (kind === 'result-shape')
      await expect(
        client.result(key, 'synthetic-private-byted-token', signal()),
      ).rejects.toMatchObject({ code: 'UPSTREAM_RESPONSE_INVALID' });
    else if (kind === 'group-type')
      await expect(client.verifiedGroup(key, group, signal())).rejects.toMatchObject({
        code: 'UPSTREAM_RESPONSE_INVALID',
      });
    else
      await expect(client.create(key, callback, signal())).rejects.toMatchObject({
        code: 'UPSTREAM_RESPONSE_INVALID',
      });
  },
);

it('applies 60 seconds only to video CreateAsset, and keeps queries and image registration at 20 seconds', async () => {
  vi.useFakeTimers();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  try {
    const groupResult = envelope('GetAssetGroup', { Id: group });
    const imageResult = envelope('CreateAsset', { Id: asset });
    const transport = vi
      .fn()
      .mockResolvedValueOnce(groupResult)
      .mockResolvedValueOnce(imageResult)
      .mockImplementationOnce(() => new Promise<Response>(() => {}));
    const upstream = createMaterialUpstream(transport);
    const url = 'https://private.example/raw?signature=secret';
    await upstream.getGroup(key, group, signal());
    await upstream.createMaterial(key, group, url, 'image', 'Image', signal());
    const result = upstream.createMaterial(key, group, url, 'video', 'Video', signal());
    const rejected = expect(result).rejects.toMatchObject({
      code: 'UPSTREAM_RESULT_UNKNOWN',
      uncertain: true,
    });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(transport.mock.calls[2]![1]).toMatchObject({
      signal: expect.objectContaining({ aborted: false }),
      body: JSON.stringify({ GroupId: group, URL: url, AssetType: 'Video', Name: 'Video' }),
    });
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(timeout.mock.calls).toEqual([[20_000], [20_000], [60_000]]);
    expect(transport).toHaveBeenCalledTimes(3);
  } finally {
    timeout.mockRestore();
    vi.useRealTimers();
  }
});
