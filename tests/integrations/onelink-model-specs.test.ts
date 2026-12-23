import { expect, it, vi } from 'vitest';
import {
  fetchModelSpecs,
  fetchOneLinkAutofillSpecs,
} from '../../src/integrations/onelink/model-specs.ts';
import { ONELINK_ORIGIN } from '../../src/integrations/onelink/models.ts';
import type { ModelTransport } from '../../src/integrations/onelink/models.ts';

function paddedResponse(value: unknown, size: number, cancel?: () => void): Response {
  const json = new TextEncoder().encode(JSON.stringify(value));
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(json);
        controller.enqueue(new Uint8Array(size - json.byteLength).fill(0x20));
        if (!cancel) controller.close();
      },
      cancel() {
        cancel?.();
      },
    }),
  );
}

it('ignores malformed pricing without changing valid specs or extending the batch response', async () => {
  const broken = [
    { status: 1 },
    { status: 1, priceSetting: null },
    { status: 1, priceSetting: { rules: 'invalid' } },
    {
      status: 1,
      priceSetting: {
        rules: [
          null,
          { conditions: {} },
          {
            conditions: [
              null,
              { key: 'resolution', values: '720p' },
              { key: 'size', values: ['4k'] },
              {
                key: 'quality',
                values: [null, 720, ['720p'], 'HD', '72p', '10800p', '2.5k', ' 4k'],
              },
            ],
          },
        ],
      },
    },
  ];
  const transport = vi.fn<ModelTransport>(async (url) => {
    const modelId = url.endsWith('/mixed') ? 'mixed' : 'missing';
    const valid = {
      status: 1,
      priceSetting: { rules: [{ conditions: [{ key: 'quality', values: ['1080P'] }] }] },
    };
    return Response.json({
      code: 0,
      data: {
        modelId,
        contextWindow: 128,
        contextWindowUnit: 'k',
        resources: modelId === 'mixed' ? [...broken, valid] : broken,
      },
    });
  });
  const ids = ['mixed', 'missing'];
  const signal = new AbortController().signal;
  const batch = await fetchModelSpecs(ids, signal, transport);
  expect(batch).toEqual(
    ids.map((rawModelId) => ({
      rawModelId,
      status: 'ok',
      contextWindow: 128_000,
      maxOutputTokens: null,
      supportsVision: null,
      contextRange: null,
      maxOutputRange: null,
      activeChannelCount: rawModelId === 'mixed' ? 5 : 4,
      warnings: ['MAX_OUTPUT_MISSING'],
    })),
  );
  expect(await fetchOneLinkAutofillSpecs(ids, new Set(), signal, transport)).toEqual([
    { ...batch[0], resolutions: ['1080p'] },
    batch[1],
  ]);
  expect(transport).toHaveBeenCalledTimes(4);
});

it('counts streamed UTF-8 bytes, accepts the exact detail ceiling and cancels an overflow', async () => {
  const limit = 512 * 1024;
  const cancelled = vi.fn();
  const transport: ModelTransport = async (url) => {
    const modelId = url.endsWith('/exact') ? 'exact' : 'oversize';
    return paddedResponse(
      {
        code: 0,
        data: {
          modelId,
          contextWindow: 128,
          contextWindowUnit: 'k',
          resources: [],
          description: '模型',
        },
      },
      modelId === 'exact' ? limit : limit + 1,
      modelId === 'exact' ? undefined : cancelled,
    );
  };
  const results = await fetchModelSpecs(
    ['exact', 'oversize'],
    new AbortController().signal,
    transport,
  );
  expect(results).toMatchObject([
    {
      rawModelId: 'exact',
      status: 'ok',
      contextWindow: 128_000,
      activeChannelCount: 0,
      supportsVision: null,
    },
    { rawModelId: 'oversize', status: 'failed', errorCode: 'UPSTREAM_RESPONSE_INVALID' },
  ]);
  expect(cancelled).toHaveBeenCalledOnce();
});

it('gives the single list lookup its own 4 MiB streamed byte ceiling', async () => {
  const limit = 4 * 1024 * 1024;
  const listURL = ONELINK_ORIGIN + '/api/v1/models?listRequest.getAll=true';
  const cancelled = vi.fn();
  let size = limit;
  const transport = vi.fn<ModelTransport>(async (url) => {
    if (url === listURL) {
      return paddedResponse(
        {
          code: 0,
          data: {
            models: [{ modelId: 'missing-window', contextWindow: 1, contextWindowUnit: 'm' }],
          },
        },
        size,
        size > limit ? cancelled : undefined,
      );
    }
    return Response.json({ code: 0, data: { modelId: 'missing-window', resources: [] } });
  });
  expect(
    await fetchModelSpecs(['missing-window'], new AbortController().signal, transport),
  ).toMatchObject([{ rawModelId: 'missing-window', status: 'ok', contextWindow: 1_000_000 }]);
  size = limit + 1;
  expect(
    await fetchModelSpecs(['missing-window'], new AbortController().signal, transport),
  ).toEqual([
    { rawModelId: 'missing-window', status: 'failed', errorCode: 'UPSTREAM_RESPONSE_INVALID' },
  ]);
  expect(transport.mock.calls.filter(([url]) => url === listURL)).toHaveLength(2);
  expect(cancelled).toHaveBeenCalledOnce();
});

it('distinguishes invalid UTF-8 from an interrupted response body', async () => {
  const transport: ModelTransport = async (url) => {
    if (url.endsWith('/utf8')) {
      return new Response(
        Buffer.concat([
          Buffer.from(
            '{"code":0,"data":{"modelId":"utf8","resources":[],"contextWindow":128,"contextWindowUnit":"k","description":"',
          ),
          Buffer.from([0xff]),
          Buffer.from('"}}'),
        ]),
      );
    }
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error('transport closed during read'));
        },
      }),
    );
  };
  expect(
    await fetchModelSpecs(['utf8', 'broken-stream'], new AbortController().signal, transport),
  ).toEqual([
    { rawModelId: 'utf8', status: 'failed', errorCode: 'UPSTREAM_RESPONSE_INVALID' },
    { rawModelId: 'broken-stream', status: 'failed', errorCode: 'UPSTREAM_UNAVAILABLE' },
  ]);
});
