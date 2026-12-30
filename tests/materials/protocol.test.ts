import { expect, it, vi } from 'vitest';
import {
  createMaterialAuthUpstream,
  createMaterialUpstream,
} from '../../src/integrations/onelink/materials.ts';
import { envelope } from './fixture.ts';
const key = 'synthetic-protocol-private-key';
const group = 'group-20261120000000-abcde';
const asset = 'asset-20261120000000-abcde';
const signal = () => new AbortController().signal;

it('reads the flat key-supplier contract without forwarding site headers or parsing error bodies first', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 401 }));
  const upstream = createMaterialUpstream(transport);
  await expect(upstream.getKeySuppliers(key, signal())).rejects.toMatchObject({
    code: 'PROVIDER_UNAVAILABLE',
  });
  expect(transport).toHaveBeenCalledWith(
    'https://api.onelinkai.cloud/v1/key/suppliers',
    expect.objectContaining({
      method: 'GET',
      redirect: 'error',
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
    }),
  );
});

it.each([
  [10, 10_000],
  [0, 1_000],
] as const)(
  'propagates Retry-After %s as a bounded millisecond delay',
  async (seconds, expected) => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response('', { status: 429, headers: { 'Retry-After': String(seconds) } }),
      );
    await expect(
      createMaterialUpstream(transport).getKeySuppliers(key, signal()),
    ).rejects.toMatchObject({
      code: 'UPSTREAM_RATE_LIMITED',
      retryAfterMs: expected,
    });
  },
);

it('surfaces the key supplier IP restriction without treating it as an unavailable key', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 403 }));
  await expect(
    createMaterialUpstream(transport).getKeySuppliers(key, signal()),
  ).rejects.toMatchObject({
    status: 403,
    code: 'PROVIDER_IP_FORBIDDEN',
  });
});

it('accepts a key with no selected asset supplier for the runner guard', async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json({ asset_supplier_id: null, only_suppliers: { 'doubao-seedance-2-0': ['33'] } }),
    );
  await expect(createMaterialUpstream(transport).getKeySuppliers(key, signal())).resolves.toEqual({
    assetSupplierId: null,
    onlySuppliers: { 'doubao-seedance-2-0': ['33'] },
  });
});

it('validates the unwrapped key-supplier body and rejects key echoes', async () => {
  const invalid = [
    { asset_supplier_id: '33', only_suppliers: { model: [] } },
    { code: 0, data: { asset_supplier_id: '33', only_suppliers: { model: ['33'] } } },
    { asset_supplier_id: '33', only_suppliers: { model: ['33', '33'] } },
    { asset_supplier_id: '33', only_suppliers: { model: [key] } },
    { asset_supplier_id: '33', only_suppliers: { model: ['33'] }, extra: true },
  ];
  for (const body of invalid) {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json(body));
    await expect(
      createMaterialUpstream(transport).getKeySuppliers(key, signal()),
    ).rejects.toMatchObject({
      code: 'UPSTREAM_RESPONSE_INVALID',
    });
  }
});

it.each(['20261226060718-02gvpufdh', 'Z_9-', 'a'.repeat(128)])(
  'preserves opaque IDs across group creation, registration, listing, lookup and auth #%#',
  async (suffix) => {
    const Id = `asset-${suffix}`;
    const GroupId = `group-${suffix}`;
    const item = { Id, GroupId, AssetType: 'Image', Name: 'Photo', Status: 'Active' };
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(envelope('CreateAssetGroup', { Id: GroupId }))
      .mockResolvedValueOnce(envelope('CreateAsset', { Id }))
      .mockResolvedValueOnce(
        envelope('ListAssets', { Items: [item], PageNumber: 1, PageSize: 100, TotalCount: 1 }),
      )
      .mockResolvedValueOnce(envelope('GetAsset', item))
      .mockResolvedValueOnce(envelope('GetVisualValidateResult', { GroupId }));
    const upstream = createMaterialUpstream(transport);
    await expect(upstream.createGroup(key, 'Album', signal())).resolves.toMatchObject({
      id: GroupId,
    });
    await expect(
      upstream.createMaterial(
        key,
        GroupId,
        'https://private.example/raw',
        'image',
        'Photo',
        signal(),
      ),
    ).resolves.toMatchObject({ id: Id });
    const expected = {
      id: Id,
      groupId: GroupId,
      assetType: 'image',
      name: 'Photo',
      status: 'Active',
    };
    await expect(upstream.listMaterials(key, GroupId, 1, signal())).resolves.toEqual({
      items: [expected],
      hasMore: false,
    });
    await expect(upstream.getMaterial(key, Id, GroupId, signal())).resolves.toEqual(expected);
    await expect(
      createMaterialAuthUpstream(transport).result(key, token, signal()),
    ).resolves.toMatchObject({
      groupId: GroupId,
    });
  },
);

it.each([
  ...[
    'a/bc',
    'a?bc',
    'a#bc',
    'a:bc',
    'a.bc',
    'a bc',
    'a\u0000bc',
    'abcd\n',
    '_abc',
    '-abc',
    'abc',
    'a'.repeat(129),
  ].map((suffix) => [`asset-${suffix}`, `group-${suffix}`] as const),
  [group, asset] as const,
])('rejects unsafe, unbounded or swapped asset and group IDs #%#', async (badAsset, badGroup) => {
  const upstream = createMaterialUpstream(
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(envelope('CreateAsset', { Id: badAsset }))
      .mockResolvedValueOnce(envelope('CreateAssetGroup', { Id: badGroup })),
  );
  const invalid = { code: 'UPSTREAM_RESPONSE_INVALID' };
  await expect(
    upstream.createMaterial(key, group, 'https://private.example/raw', 'image', 'Photo', signal()),
  ).rejects.toMatchObject(invalid);
  await expect(upstream.createGroup(key, 'Album', signal())).rejects.toMatchObject(invalid);
});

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
  [404, 'NotFound.asset_id', 'UPSTREAM_RESOURCE_NOT_FOUND'],
  [404, 'NotFound.group_id', 'UPSTREAM_REJECTED'],
  [404, 'NotFound', 'UPSTREAM_REJECTED'],
  [404, 'Other', 'UPSTREAM_REJECTED'],
  [401, 'AuthRejected', 'PROVIDER_UNAVAILABLE'],
  [429, 'RateLimit', 'UPSTREAM_RATE_LIMITED'],
])(
  'keeps exact resource error classification for asset lookup %s/%s',
  async (status, code, expected) => {
    const upstream = createMaterialUpstream(async () =>
      envelope('GetAsset', {}, Number(status), String(code)),
    );
    await expect(upstream.getMaterial(key, asset, group, signal())).rejects.toMatchObject({
      code: expected,
    });
  },
);

it.each([
  [404, 'ResourceNotFound', 'UPSTREAM_RESOURCE_NOT_FOUND'],
  [404, 'NotFound.group_id', 'UPSTREAM_RESOURCE_NOT_FOUND'],
  [404, 'NotFound.asset_id', 'UPSTREAM_REJECTED'],
  [404, 'NotFound', 'UPSTREAM_REJECTED'],
])(
  'keeps exact resource error classification for group lookup %s/%s',
  async (status, code, expected) => {
    const upstream = createMaterialUpstream(async () =>
      envelope('GetAssetGroup', {}, Number(status), String(code)),
    );
    await expect(upstream.getGroup(key, group, signal())).rejects.toMatchObject({ code: expected });
  },
);

it.each([
  [400, 503, 'UPSTREAM_REJECTED', false],
  [401, 503, 'PROVIDER_UNAVAILABLE', false],
  [403, 403, 'PROVIDER_RESOURCE_FORBIDDEN', false],
  [404, 503, 'UPSTREAM_REJECTED', false],
  [408, 503, 'UPSTREAM_RESULT_UNKNOWN', true],
  [422, 503, 'UPSTREAM_REJECTED', false],
  [429, 503, 'UPSTREAM_RATE_LIMITED', false],
  [500, 503, 'UPSTREAM_REJECTED', true],
] as const)(
  'classifies gateway HTTP %i without accepting proof of absence',
  async (http, status, code, uncertain) => {
    const message = '请前往请求接口所使用的 API Key 编辑页面，设置只用供应商';
    const upstream = createMaterialUpstream(async () =>
      Response.json({ error: { message, type: 'ResourceNotFound' } }, { status: http }),
    );
    await expect(upstream.getMaterial(key, asset, group, signal())).rejects.toMatchObject({
      status,
      code,
      uncertain,
      message,
      publicMessage: message,
      request: undefined,
    });
  },
);

it('uses only the matching Ark error and keeps its audit and exact absence classification', async () => {
  const upstream = createMaterialUpstream(async () =>
    Response.json(
      {
        ResponseMetadata: {
          Action: 'GetAsset',
          Version: '2024-01-01',
          Service: 'ark',
          RequestId: 'ark-request',
          Error: { Code: 'ResourceNotFound', Message: '  素材\u0000不存在\r\n\t 请核对  ' },
        },
        error: { message: 'wrong envelope' },
      },
      { status: 404 },
    ),
  );
  await expect(upstream.getMaterial(key, asset, group, signal())).rejects.toMatchObject({
    status: 404,
    code: 'UPSTREAM_RESOURCE_NOT_FOUND',
    uncertain: false,
    request: { action: 'GetAsset', id: 'ark-request' },
    publicMessage: '素材不存在 请核对',
  });
});

it('preserves the Ark request id suffix in a public error on a matching HTTP 200 envelope', async () => {
  const message =
    '认证请求未通过。参见 https://docs.example/ark?lang=zh Request id: ark-request-123';
  const upstream = createMaterialAuthUpstream(async () =>
    Response.json({
      ResponseMetadata: {
        Action: 'CreateVisualValidateSession',
        Version: '2024-01-01',
        Service: 'ark',
        RequestId: 'ark-request-123',
        Error: { Code: 'InvalidParameter', Message: message },
      },
    }),
  );
  await expect(
    upstream.create(key, 'https://materials.example/complete', signal()),
  ).rejects.toMatchObject({
    code: 'UPSTREAM_REJECTED',
    publicMessage: message,
    request: { action: 'CreateVisualValidateSession', id: 'ark-request-123' },
  });
});

it.each([
  [200, JSON.stringify({ error: { message: 'not a rejection' } })],
  [400, JSON.stringify({ ResponseMetadata: null, error: { message: 'not a gateway' } })],
  [
    400,
    JSON.stringify({
      ResponseMetadata: { Action: 'GetAsset' },
      error: { message: 'bad metadata' },
    }),
  ],
  [400, JSON.stringify({ error: ['not an object'] })],
  [400, JSON.stringify({ error: { message: key } })],
  [
    400,
    JSON.stringify({ error: { message: 'unsafe' }, extra: key }).replace(
      'synthetic',
      '\\u0073ynthetic',
    ),
  ],
  [502, '<html>bad response</html>'],
] as const)('rejects untrusted response #%# with HTTP %i', async (status, raw) => {
  const upstream = createMaterialUpstream(async () => new Response(raw, { status }));
  await expect(upstream.getGroup(key, group, signal())).rejects.toMatchObject({
    code: 'UPSTREAM_RESPONSE_INVALID',
    uncertain: true,
    message: 'UPSTREAM_RESPONSE_INVALID',
  });
});

const token = 'synthetic-private-byted-token';
it.each([
  null,
  42,
  { Message: 'wrong field' },
  '\u0000 \t\r\n',
  'forbidden ' + token,
  'bEaReR\tprivate',
  '<!DOCTYPE html>',
  '<HTML lang="zh">',
  'invalid ' + group,
  'https://private.invalid/raw?signature=secret',
  'https://private.invalid/raw?q-sign-algorithm=sha1&q-signature=secret',
  'https://private.invalid/raw?x-cos-security-token=secret',
])('omits unsafe gateway text #%# without losing the HTTP rejection', async (message) => {
  const upstream = createMaterialAuthUpstream(async () =>
    Response.json({ error: { message } }, { status: 400 }),
  );
  await expect(upstream.result(key, token, signal())).rejects.toMatchObject({
    code: 'UPSTREAM_REJECTED',
    uncertain: false,
    message: 'UPSTREAM_REJECTED',
    publicMessage: undefined,
  });
});

it.each([300, 301])('bounds a %i-code-point reason without splitting a pair', async (size) => {
  const upstream = createMaterialAuthUpstream(async () =>
    Response.json({ error: { message: '😀'.repeat(size) } }, { status: 400 }),
  );
  await expect(upstream.result(key, token, signal())).rejects.toMatchObject({
    publicMessage: '😀'.repeat(300) + (size > 300 ? '…' : ''),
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
