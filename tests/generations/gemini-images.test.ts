import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  GEMINI_IMAGE_MODELS,
  GEMINI_IMAGE_SUBMIT_PATH,
  geminiImageLimits,
  validateImageRouteConfig,
} from '../../src/generations/image/contracts.ts';
import type { ImageRouteConfig, ImageAssetRef } from '../../src/generations/image/contracts.ts';
import {
  createRoutedImageProtocol,
  defaultRouteAsyncTransport,
} from '../../src/integrations/onelink/router.ts';
import { validateModelRouteEntry } from '../../src/providers/onelink/router.ts';
import { findFixtureRoute } from '../providers/fixtures/onelink-routes-fixture.ts';
import { generationFixture } from './fixture.ts';

const flash = 'gemini-2.5-flash-image';
const pro = 'gemini-3-pro-image-preview';
const preview = 'gemini-3.1-flash-image-preview';
const prompt = 'A blue vase';
const key = 'fixture-credential';
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const picture = { inlineData: { mimeType: 'image/png', data: png } };

function route(model: string): ImageRouteConfig {
  return {
    driver: 'gemini-images',
    vendor: 'google',
    submitPath: GEMINI_IMAGE_SUBMIT_PATH,
    requiresAsync: false,
    paramSpec: {
      ...geminiImageLimits(model)!,
      supportedOperations: ['generate', 'edit'],
      requiresAsync: false,
      maxN: 1,
      allowCustomDimensions: false,
      allowGenerateReferences: true,
      allowedInputImageTypes: ['image/png', 'image/jpeg', 'image/webp'],
      allowMaskPng: false,
      allowOutpaintGeometry: false,
      allowedQualities: [],
      allowedBackgrounds: [],
      allowedModerations: [],
      allowedOutputFormats: [],
      allowWatermarkOverride: false,
      async: null,
    },
    requestDefaults: { defaultSize: '1K' },
    outputSpec: { fixedOutputFormat: null },
  };
}

function declaration(rawModelId: string) {
  const { driver, vendor, submitPath, paramSpec, outputSpec, requestDefaults } = route(rawModelId);
  return {
    driver,
    vendor,
    submitPath,
    paramSpec,
    outputSpec,
    requestDefaults,
    rawModelId,
    operation: 'image.generate',
    classification: 'image',
    sourceKind: 'protocol-reference',
    source: 'OneLink Gemini',
    sourceVersion: 'fixture',
  };
}

function output(...parts: unknown[]) {
  return { candidates: [{ finishReason: 'STOP', content: { parts } }] };
}

it('binds only the three named models and their protocol ceilings to the OneLink Gemini path', () => {
  expect(GEMINI_IMAGE_MODELS).toEqual([flash, pro, preview]);
  for (const model of GEMINI_IMAGE_MODELS) {
    expect(validateModelRouteEntry(declaration(model))).toMatchObject({
      driver: 'gemini-images',
      editPath: null,
      queryPathTemplate: null,
      capabilityMetadata: {
        image: { modes: ['generate', 'edit'], references: { maxImages: model === flash ? 3 : 14 } },
      },
    });
    expect(validateImageRouteConfig(route(model), 'custom')).toBe(false);
    expect(defaultRouteAsyncTransport(route(model), vi.fn())).toBeUndefined();
  }
  expect(() => validateModelRouteEntry({ ...declaration(preview), rawModelId: pro })).toThrow();
  expect(() => validateModelRouteEntry({ ...declaration(pro), rawModelId: flash })).toThrow();
  expect(() =>
    validateModelRouteEntry({ ...declaration(flash), rawModelId: 'unlisted' }),
  ).toThrow();
  const other = findFixtureRoute('gpt-image-2', 'image.generate');
  expect(() => validateModelRouteEntry({ ...other, rawModelId: pro })).toThrow();
  const original = route(preview);
  for (const extra of [
    { submitPath: '/v1beta/models/other:generateContent' },
    { submitPath: GEMINI_IMAGE_SUBMIT_PATH + '?key=test' },
    { editPath: GEMINI_IMAGE_SUBMIT_PATH },
    { requestDefaults: { watermark: true } },
    { outputSpec: { fixedOutputFormat: 'png' } },
    { paramSpec: { ...original.paramSpec, maxN: 2 } },
    { paramSpec: { ...original.paramSpec, maxReferenceImages: 15 } },
    { paramSpec: { ...original.paramSpec, allowMaskPng: true } },
    { paramSpec: { ...original.paramSpec, allowedSizes: ['8K'] } },
  ])
    expect(validateImageRouteConfig({ ...original, ...extra })).toBe(false);
});

it.each([
  [flash, '1K', '1:1'],
  [pro, '4K', '16:9'],
  [preview, '512', '1:8'],
] as const)(
  'sends exactly one authenticated generateContent request for %s',
  async (model, size, ratio) => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        {
          ...output({ ...picture, thought: true }, { text: 'result' }, picture),
          usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 1000, totalTokenCount: 1006 },
        },
        { headers: { 'x-request-id': 'gemini-test' } },
      ),
    );
    const result = await createRoutedImageProtocol(route(model), 'generate', transport).submit(
      { model, prompt, n: 1, size, aspect_ratio: ratio },
      key,
    );
    expect(result).toEqual({
      state: 'returned',
      images: [{ base64: png, format: 'png' }],
      observation: {
        requestId: 'gemini-test',
        inputTokens: 6,
        outputTokens: 1000,
        totalTokens: 1006,
      },
    });
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, options] = transport.mock.calls[0]!;
    expect(url).toBe('https://api.onelinkai.cloud/v1beta/models/' + model + ':generateContent');
    expect(options).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    });
    expect(JSON.parse(String(options?.body))).toEqual({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
        imageConfig: { aspectRatio: ratio, ...(model === flash ? {} : { imageSize: size }) },
      },
    });
  },
);

it('rejects incompatible bindings or invalid reference bytes before the first POST', async () => {
  const transport = vi.fn<typeof fetch>();
  const reader = vi.fn(async () => Buffer.from(png, 'base64'));
  const id = randomUUID();
  const image: ImageAssetRef = {
    assetId: id,
    key: 'mio/raw/' + id + '/' + randomUUID(),
    sizeBytes: Buffer.byteLength(png, 'base64'),
    etag: 'etag',
    contentType: 'image/png',
  };
  const protocol = createRoutedImageProtocol(route(flash), 'edit', transport, reader);
  const intent = { operation: 'edit' as const, prompt, model: flash, image };
  for (const fields of [
    { model: '../other' },
    { model: '__proto__' },
    { size: '2K' },
    { aspect_ratio: '1:8' },
    { n: 2 },
    { image: { ...image, sizeBytes: 16 * 1024 * 1024 + 1 } },
    { image: { ...image, key: 'wrong' } },
  ])
    await expect(protocol.submit({ ...intent, ...fields }, key)).resolves.toMatchObject({
      code: 'IMAGE_INPUT_INVALID',
    });
  expect(reader).not.toHaveBeenCalled();
  for (const invalid of [
    { ...image, contentType: 'image/jpeg' as const },
    { ...image, sizeBytes: 10 },
  ])
    await expect(protocol.submit({ ...intent, image: invalid }, key)).resolves.toMatchObject({
      code: 'IMAGE_INPUT_INVALID',
    });
  expect(reader).toHaveBeenCalledTimes(2);
  expect(transport).not.toHaveBeenCalled();
});

it.each([
  [{ promptFeedback: { blockReason: 'SAFETY' } }, 'IMAGE_REJECTED'],
  [{ candidates: [{ finishReason: 'IMAGE_SAFETY' }] }, 'IMAGE_REJECTED'],
  [output({ text: 'no image' }), 'IMAGE_REJECTED'],
  [output({ ...picture, thought: true }), 'IMAGE_REJECTED'],
  [output({ inlineData: { mimeType: 'image/jpeg', data: png } }), 'IMAGE_SUBMISSION_UNKNOWN'],
  [output({ inlineData: { mimeType: 'image/png', data: 'bad!' } }), 'IMAGE_SUBMISSION_UNKNOWN'],
  [output(picture, picture), 'IMAGE_SUBMISSION_UNKNOWN'],
  [{ data: [{ b64_json: png }] }, 'IMAGE_SUBMISSION_UNKNOWN'],
] as const)('does not publish invalid or filtered results %#', async (payload, code) => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json(payload));
  const protocol = createRoutedImageProtocol(route(pro), 'generate', transport);
  await expect(protocol.submit({ model: pro, prompt }, key)).resolves.toMatchObject({ code });
  expect(transport).toHaveBeenCalledTimes(1);
});

it.each([
  [
    { promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: '  请修改\n 描述  ' } },
    '请修改 描述',
  ],
  [
    { promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: key } },
    '提示词未通过安全检查，请调整后重试',
  ],
  [{ candidates: [{ finishReason: 'IMAGE_SAFETY', finishMessage: '更换图片' }] }, '更换图片'],
  [
    { candidates: [{ finishReason: 'IMAGE_SAFETY', finishMessage: 'Bearer secret' }] },
    '图片未通过安全检查，请调整提示词或参考图',
  ],
  [
    {
      candidates: [
        { finishReason: 'NO_IMAGE', finishMessage: 'https://example.invalid/?signature=secret' },
      ],
    },
    '模型未生成图片，请调整提示词后重试',
  ],
  [
    output({ text: 'secret free text' }, { thought: true, text: 'secret thought' }),
    '模型未生成图片，请调整提示词后重试',
  ],
] as const)(
  'publishes only the Gemini rejection field or closed reason %#',
  async (payload, publicMessage) => {
    const protocol = createRoutedImageProtocol(route(pro), 'generate', async () =>
      Response.json(payload),
    );
    const result = await protocol.submit({ model: pro, prompt }, key);
    expect(result).toMatchObject({ state: 'rejected', code: 'IMAGE_REJECTED', publicMessage });
    expect(JSON.stringify(result)).not.toMatch(/secret|fixture-credential/);
  },
);

it('never retries an ambiguous submission and sanitizes rejection details', async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error(key))
    .mockResolvedValueOnce(
      Response.json({ error: { message: 'rejected ' + key } }, { status: 403 }),
    );
  const protocol = createRoutedImageProtocol(route(flash), 'generate', transport);
  await expect(protocol.submit({ model: flash, prompt }, key)).resolves.toMatchObject({
    state: 'unknown',
    code: 'IMAGE_SUBMISSION_UNKNOWN',
  });
  expect(transport).toHaveBeenCalledTimes(1);
  const rejected = await protocol.submit({ model: flash, prompt }, key);
  expect(rejected).toMatchObject({ state: 'rejected', code: 'IMAGE_AUTH' });
  expect(JSON.stringify(rejected)).not.toContain(key);
  expect(transport).toHaveBeenCalledTimes(2);
});

it('imports the three models, edits scoped references and materializes the asset once on replay', async () => {
  const f = await generationFixture();
  try {
    await f.provider.importRoutes(GEMINI_IMAGE_MODELS.map(declaration));
    const refresh = await f.providerStore.beginRefresh(f.actor.userId);
    await f.providerStore.finishRefresh(
      f.actor.userId,
      refresh,
      {
        credentialVersion: refresh.credential_version,
        refreshSeq: refresh.latest_refresh_seq,
        checkedAt: new Date().toISOString(),
        scope: 'models-only',
        status: 'connected',
        ids: [...GEMINI_IMAGE_MODELS],
        error: null,
      },
      GEMINI_IMAGE_MODELS.map((id) => ({ id, metadata: { id } })),
    );
    const catalog = await f.provider.catalog(f.actor);
    const modelRef = catalog.items.find((item) => item.modelId === pro)!.modelRef;
    const source = await f.addImageSource();
    const privateImage = await f.addImageSource();
    await f.pool.query('UPDATE mio_assets SET owner_id=$1 WHERE id=$2', [
      randomUUID(),
      privateImage.assetId,
    ]);
    const data = f.bytes.toString('base64');
    f.transport.mockImplementation(async () =>
      Response.json(output({ inlineData: { mimeType: 'image/png', data } })),
    );
    const service = await f.start();
    await expect(
      service.createImage(
        f.actor,
        randomUUID(),
        modelRef,
        { prompt, imageAssetIds: [privateImage.assetId] },
        'workbench',
      ),
    ).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
    expect(f.transport).not.toHaveBeenCalled();
    const requestId = randomUUID();
    const edit = () =>
      service.createImage(
        f.actor,
        requestId,
        modelRef,
        { prompt, imageAssetIds: [source.assetId] },
        'workbench',
      );
    const job = await edit();
    await vi.waitFor(
      async () => expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    expect((await edit()).jobId).toBe(job.jobId);
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(f.transport.mock.calls[0]![1]?.body))).toEqual({
      contents: [
        {
          role: 'user',
          parts: [{ text: prompt }, { inlineData: { mimeType: 'image/png', data } }],
        },
      ],
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { imageSize: '1K' } },
    });
    expect(
      vi
        .mocked(f.objects.putImage!)
        .mock.calls.map(([path, , , , , acl]) => [path.split('/')[1], acl]),
    ).toEqual([
      ['derived', 'private'],
      ['thumbnails', 'private'],
    ]);
    expect((await service.getImage(f.actor, job.jobId)).assetIds).toHaveLength(1);
    expect(f.asyncTransport.submit).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
