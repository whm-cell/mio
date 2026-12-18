import { createServer } from 'node:http';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { AdminModelAutofillResult } from '../../src/admin/contracts.ts';
import { createAdminHandler } from '../../src/admin/http.ts';
import { createAdminService } from '../../src/admin/service.ts';
import { createAdminStore } from '../../src/admin/store.ts';
import { hashAdminPassword } from '../../src/auth/admin-password.ts';
import { ONELINK_ORIGIN } from '../../src/integrations/onelink/models.ts';
import type { ModelTransport } from '../../src/integrations/onelink/models.ts';
import { makeChatRouteFixture } from '../providers/fixtures/onelink-routes-fixture.ts';
import { providerSqlFixture } from '../providers/fixtures/provider-sql-fixture.ts';
import { listenLoopback } from '../support/http-server.ts';

const origin = 'https://console.invalid';
const path = '/models/autofill';
const detail = ONELINK_ORIGIN + '/api/v1/models/';
const visionPage = 'https://developers.openai.com/api/docs/guides/images-vision?api-mode=chat';
const imagePage =
  'https://developers.openai.com/api/reference/python/resources/images/methods/edit';
const videoPage = 'https://docs.volcengine.com/docs/zh/ark/create-video-generation-task-api.md';
const chat = { rawModelId: 'chat-vision', operation: 'chat' };
const chatDraft = { vendor: 'openai', driver: 'openai-chat', submitPath: '/v1/chat/completions' };
const imageDraft = {
  vendor: 'openai',
  driver: 'openai-images',
  submitPath: '/v1/images/generations',
  acceptsReferences: true,
};
const videoDraft = {
  vendor: 'volcengine',
  driver: 'volcengine-ark-videos',
  submitPath: '/volc/api/v3/contents/generations/tasks',
  videoMediaKinds: ['image', 'video', 'audio'],
};
const channel = {
  status: 1,
  contextWindow: 128,
  contextWindowUnit: 'k',
  maxOutputTokens: 8,
  maxOutputTokensUnit: 'k',
};

async function fixture() {
  const f = await providerSqlFixture([]);
  // Stop the fixture's unused refresh timers. Its SQL teardown owns the shared pool.
  const close = vi.spyOn(f.admin, 'close').mockResolvedValueOnce(undefined);
  await f.adminService.close();
  close.mockRestore();
  const password = 'fixture-password';
  await f.admin.bootstrapSuperAdmin(f.account.username, await hashAdminPassword(password), true);
  const transport = vi.fn<ModelTransport>();
  const store = await createAdminStore({ databaseURL: f.database.url, allowedOrigins: [origin] });
  const service = createAdminService(store, f.service, f.config, transport);
  const handler = createAdminHandler(service, [origin]);
  const server = createServer((req, res) => void handler(req, res));
  onTestFinished(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await service.close();
  });
  const { port } = await listenLoopback(server);
  let cookie = '';
  const post = (body: unknown, endpoint = path, headers: Record<string, string> = {}) =>
    fetch('http://127.0.0.1:' + port + '/api/v1/admin' + endpoint, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const login = await post({ username: f.account.username, password }, '/auth/login');
  expect(login.status).toBe(200);
  await login.body?.cancel();
  cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  async function autofill(targets: unknown[]) {
    const response = await post({ targets });
    expect(response.status).toBe(200);
    const result = (await response.json()) as AdminModelAutofillResult;
    expect(result.fetchedAt).toEqual(expect.any(String));
    return result.items;
  }
  return { f, store, post, transport, autofill };
}

function model(modelId: string, resources: unknown[], extra: Record<string, unknown> = {}) {
  return Response.json({ code: 0, data: { modelId, resources, ...extra } });
}

it('authenticates, bounds and validates the whole request before contacting any source', async () => {
  const { post, transport } = await fixture();
  const valid = { targets: [{ ...chat, draft: chatDraft }] };
  expect((await post(valid, path, { cookie: '' })).status).toBe(401);
  expect((await post(valid, path, { origin: origin + '.attacker.invalid' })).status).toBe(403);
  expect((await post(valid, path + '?format=json')).status).toBe(400);
  expect((await post({ targets: ['x'.repeat(65_536)] })).status).toBe(413);
  const targets = Array.from({ length: 100 }, (_, i) => ({
    ...chat,
    rawModelId: 'model-' + i,
    draft: chatDraft,
  }));
  for (const body of [
    {},
    { targets: [] },
    { targets: [chat, ...targets] },
    { ...valid, url: 'https://other.invalid' },
    { targets: [chat, { ...chat, draft: chatDraft }] },
    { targets: [{ ...chat, operation: 'unknown' }] },
    { targets: [{ ...chat, rawModelId: '..' }] },
    { targets: [{ ...chat, rawModelId: '\ud800' }] },
    { targets: [{ ...chat, sourceUrl: 'https://other.invalid' }] },
    ...[
      null,
      [],
      {},
      { ...chatDraft, url: 'https://other.invalid' },
      { ...chatDraft, vendor: 'other.invalid' },
      { ...chatDraft, driver: 'OpenAI' },
      { ...chatDraft, submitPath: 'https://other.invalid/path' },
      { ...chatDraft, submitPath: '//other.invalid' },
      { ...chatDraft, submitPath: 'v1beta/models/{model}:generateContent' },
      { ...chatDraft, submitPath: '/v1beta//models/{model}:generateContent' },
      { ...chatDraft, submitPath: '/v1beta/./{model}:predictLongRunning' },
      { ...chatDraft, submitPath: '/a/../b' },
      { ...chatDraft, submitPath: '/v1?q=1' },
      { ...chatDraft, submitPath: '/' + 'p'.repeat(256) },
      { ...imageDraft, acceptsReferences: 1 },
      { ...videoDraft, videoMediaKinds: 'audio' },
      { ...videoDraft, videoMediaKinds: ['text'] },
      { ...videoDraft, videoMediaKinds: ['image', 'image'] },
    ].map((draft) => ({ targets: [chat, { ...chat, rawModelId: 'second', draft }] })),
  ]) {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'ADMIN_INPUT_INVALID' } });
  }
  expect(transport).not.toHaveBeenCalled();
  transport.mockImplementation(async (url) =>
    model(url.slice(detail.length), [{ ...channel, supportsImageRecognition: false }]),
  );
  const response = await post({ targets });
  expect(response.status).toBe(200);
  expect((await response.json()).items).toHaveLength(100);
  expect(transport).toHaveBeenCalledTimes(100);
});

it('accepts Gemini and Veo action paths without ever using them as document URLs', async () => {
  const { autofill, transport } = await fixture();
  transport.mockImplementation(async () => Response.json({ code: 50301, data: null }));
  const items = await autofill([
    {
      rawModelId: 'gemini',
      operation: 'image.generate',
      draft: {
        vendor: 'google',
        driver: 'gemini-images',
        submitPath: '/v1beta/models/{model}:generateContent',
        acceptsReferences: true,
      },
    },
    {
      rawModelId: 'veo',
      operation: 'video.generate',
      draft: {
        vendor: 'google',
        driver: 'veo-videos',
        submitPath: '/v1beta/models/{model}:predictLongRunning',
        videoMediaKinds: ['image'],
      },
    },
  ]);
  expect(transport.mock.calls.map(([url]) => url)).toEqual([detail + 'gemini', detail + 'veo']);
  for (const item of items)
    expect(item).toMatchObject({
      status: 'failed',
      fields: {},
      officialDocs: { status: 'unsupported_vendor', reason: 'DOCUMENT_NOT_SUPPORTED' },
      warnings: [],
    });
});

it('uses the current chat switch when OneLink has no verdict, and flags only adopted document fields', async () => {
  const { autofill, transport } = await fixture();
  transport.mockImplementation(async (url) => {
    if (url === visionPage) return new Response('| File types | PNG, GIF |');
    if (url === imagePage) return new Response('Supply up to 16 input images.');
    if (url === detail + 'empty') return model('empty', [channel], { inputMethods: [] });
    if (url === detail + 'failure') return new Response(null, { status: 503 });
    return Response.json({ code: 50301, data: null });
  });
  const [unset, off, on, image] = await autofill([
    { ...chat, draft: chatDraft },
    { ...chat, rawModelId: 'empty', draft: { ...chatDraft, acceptsReferences: false } },
    { ...chat, rawModelId: 'failure', draft: { ...chatDraft, acceptsReferences: true } },
    { rawModelId: 'unknown-image', operation: 'image.generate', draft: imageDraft },
  ]);
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    detail + chat.rawModelId,
    detail + 'empty',
    detail + 'failure',
    detail + 'unknown-image',
    visionPage,
    imagePage,
  ]);
  expect(unset).toMatchObject({ status: 'failed', fields: {}, onelink: { status: 'not_found' } });
  expect(off?.fields).toEqual({ contextWindow: 128_000, maxOutputTokens: 8_000 });
  for (const item of [unset, off]) {
    expect(item?.officialDocs).toEqual({ status: 'unsupported_vendor', reason: 'NO_MEDIA_INPUT' });
    expect(item?.warnings).toEqual([]);
    expect(item).not.toHaveProperty('ignoredFormats');
  }
  expect(on?.fields).toEqual({ inputFormats: { image: ['image/png'], video: [], audio: [] } });
  expect(on?.onelink.status).toBe('failed');
  expect(on?.warnings).toEqual(
    expect.arrayContaining(['ONELINK_UNCONFIRMED', 'UPSTREAM_FORMATS_FILTERED']),
  );
  expect(on?.ignoredFormats).toEqual(['image/gif']);
  expect(image).toMatchObject({
    fields: { maxReferenceImages: 16 },
    onelink: { status: 'not_found' },
    officialDocs: { status: 'parse_failed' },
    warnings: ['ONELINK_UNCONFIRMED'],
  });
});

it('uses unsaved drafts and edited protocols without looking up saved routes, deduplicating OneLink by ID', async () => {
  const { f, store, transport, autofill } = await fixture();
  await f.service.importRoutes([makeChatRouteFixture(chat.rawModelId, 'volcengine')]);
  const routes = vi.spyOn(store, 'modelRoutes');
  transport.mockImplementation(async (url) => {
    if (url === visionPage) return new Response('| File types | PNG, JPEG |');
    if (url === imagePage)
      return new Response('Supply up to 16 input images. Each must be a PNG, WebP, or JPEG file.');
    return model(
      url.slice(detail.length),
      [
        { ...channel, supportsImageRecognition: true },
        { ...channel, contextWindow: 64, maxOutputTokens: 4, supportsImageRecognition: true },
      ],
      { inputMethods: ['text', 'image'], featureReasoning: true },
    );
  });
  const items = await autofill([
    { ...chat, draft: chatDraft },
    { ...chat, operation: 'image.generate', draft: imageDraft },
    { rawModelId: 'new-chat', operation: 'chat', draft: chatDraft },
    {
      ...chat,
      operation: 'audio.clone',
      draft: { vendor: 'minimax', driver: 'minimax-clone', submitPath: '/v1/voice_clone' },
    },
  ]);
  expect(routes).not.toHaveBeenCalled();
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    detail + chat.rawModelId,
    detail + 'new-chat',
    visionPage,
    imagePage,
    visionPage,
  ]);
  expect(items[0]?.fields).toEqual({
    contextWindow: 64_000,
    maxOutputTokens: 4_000,
    reasoningSupported: true,
    inputModalities: ['text', 'image'],
    inputFormats: { image: ['image/jpeg', 'image/png'], video: [], audio: [] },
  });
  expect(items[2]?.fields).toEqual(items[0]?.fields);
  expect(items[1]?.fields).toEqual({
    maxReferenceImages: 16,
    inputFormats: { image: ['image/jpeg', 'image/png', 'image/webp'], video: [], audio: [] },
  });
  expect(items[3]).toMatchObject({
    status: 'failed',
    fields: {},
    officialDocs: { status: 'unsupported_vendor' },
    warnings: ['ONELINK_REJECTS_AUDIO'],
  });
  expect(items[1]?.warnings).toEqual([]);
  for (const index of [1, 3]) {
    expect(items[index]).not.toHaveProperty('contextRange');
    expect(items[index]).not.toHaveProperty('maxOutputRange');
  }
  for (const item of items) {
    expect(item).not.toHaveProperty('sources');
    expect(item).not.toHaveProperty('draft');
  }
  expect((await f.pool.query('SELECT vendor FROM mio_provider_model_routes')).rows).toEqual([
    { vendor: 'volcengine' },
  ]);
});

it('fills vision and formats together for a saved text-only route, without publishing or changing the batch API', async () => {
  const { f, transport, autofill, post } = await fixture();
  await f.service.importRoutes([
    {
      ...makeChatRouteFixture(chat.rawModelId, 'openai'),
      capabilityMetadata: { inputModalities: ['text'] },
    },
  ]);
  const state = async () =>
    (
      await f.pool.query(
        'SELECT r.*, (SELECT count(*) FROM mio_provider_model_route_revisions) AS revisions FROM mio_provider_model_routes r',
      )
    ).rows;
  const before = await state();
  transport.mockImplementation(async (url) =>
    url === visionPage
      ? new Response('| File types | PNG, JPEG |')
      : model(chat.rawModelId, [{ ...channel, supportsImageRecognition: true }], {
          inputMethods: ['text'],
        }),
  );
  const items = await autofill([chat]);
  expect(items[0]).toMatchObject({
    status: 'ok',
    fields: {
      inputModalities: ['text', 'image'],
      inputFormats: { image: ['image/jpeg', 'image/png'] },
    },
    warnings: [],
  });
  expect(transport.mock.calls.map(([url]) => url)).toEqual([detail + chat.rawModelId, visionPage]);
  expect(await state()).toEqual(before);
  const batch = await post({ targets: [chat] }, '/models/fetch-input-formats');
  expect((await batch.json()).items).toEqual([
    { ...chat, status: 'unsupported_vendor', reason: 'NO_MEDIA_INPUT' },
  ]);
  expect(transport).toHaveBeenCalledTimes(2);
  const oldDraft = await post(
    { targets: [{ ...chat, draft: chatDraft }] },
    '/models/fetch-input-formats',
  );
  expect(oldDraft.status).toBe(400);
});

it('skips documents for channel or model vetoes and relays all four chat warnings with only non-null ranges', async () => {
  const { transport, autofill } = await fixture();
  transport.mockImplementation(async (url) => {
    const id = url.slice(detail.length);
    if (id === 'missing')
      return model(
        id,
        [{ status: 1, contextWindow: 8, contextWindowUnit: 'k', supportsImageRecognition: false }],
        { inputMethods: ['image'] },
      );
    if (id === 'exceeds')
      return model(id, [{ ...channel, contextWindow: 32, maxOutputTokens: 33 }], {
        inputMethods: ['text'],
      });
    return model(id, [
      { ...channel, supportsImageRecognition: false },
      { ...channel, contextWindow: 96, maxOutputTokens: 12 },
    ]);
  });
  const items = await autofill(
    ['missing', 'exceeds', 'diverged'].map((rawModelId) => ({
      ...chat,
      rawModelId,
      draft: chatDraft,
    })),
  );
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    detail + 'missing',
    detail + 'exceeds',
    detail + 'diverged',
  ]);
  for (const item of items) {
    expect(item).toMatchObject({
      officialDocs: { status: 'skipped', reason: 'VISION_DISABLED_BY_ONELINK' },
      fields: { inputModalities: ['text'] },
    });
    expect(item.fields).not.toHaveProperty('inputFormats');
  }
  expect(items[0]?.warnings).toEqual([
    'MAX_OUTPUT_MISSING',
    'CONTEXT_UNIT_SUSPECT',
    'VISION_DISABLED_BY_ONELINK',
  ]);
  expect(items[0]).not.toHaveProperty('contextRange');
  expect(items[1]?.warnings).toEqual(['MAX_OUTPUT_EXCEEDS_CONTEXT', 'VISION_DISABLED_BY_ONELINK']);
  expect(items[1]?.fields).not.toHaveProperty('maxOutputTokens');
  expect(items[1]).not.toHaveProperty('maxOutputRange');
  expect(items[2]).toMatchObject({
    warnings: ['CHANNEL_LIMITS_DIVERGED', 'VISION_DISABLED_BY_ONELINK'],
    contextRange: [96_000, 128_000],
    maxOutputRange: [8_000, 12_000],
  });
});

it('derives Seedance resolutions from the same detail as the input declarations, independently of the official limits', async () => {
  const { transport, autofill } = await fixture();
  const current = 'doubao-seedance-2-5-260628';
  const previous = 'doubao-seedance-2.0';
  const quality = (...values: string[]) => ({ conditions: [{ key: 'quality', values }] });
  const full = {
    status: 1,
    priceSetting: { rules: [quality('1080P', '720p'), quality('480p', '720P')] },
  };
  const fourK = { status: 1, priceSetting: { rules: [quality('4K', '1080p', '480p', '720p')] } };
  transport.mockImplementation(async (url) => {
    if (url === videoPage)
      return new Response(
        [
          'Seedance-2.5：参考图片 0–30 张、参考视频 0–10 个、参考音频 0–10 段。支持 4k。',
          '传入单张图片要求 格式：png',
        ].join('\n'),
      );
    const id = url.slice(detail.length);
    const resources =
      id === current
        ? [
            full,
            { status: 1, priceSetting: { rules: [quality('720p', '1080p')] } },
            { ...fourK, status: 0 },
            full,
            { status: 1 },
          ]
        : [fourK];
    return model(id, resources, { inputMethods: ['image', 'video', 'audio'] });
  });
  const [newer, older] = await autofill(
    [current, previous].map((rawModelId) => ({
      rawModelId,
      operation: 'video.generate',
      draft: { ...videoDraft, videoMediaKinds: ['image'] },
    })),
  );
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    detail + current,
    detail + previous,
    videoPage,
    videoPage,
  ]);
  expect(newer).toMatchObject({
    status: 'ok',
    onelink: { status: 'ok' },
    officialDocs: { status: 'ok' },
    fields: { resolutions: ['480p', '720p', '1080p'], inputFormats: { image: ['image/png'] } },
    videoReferences: { maxImages: 30, maxVideos: 10, maxAudios: 10 },
    commonResolutions: ['720p', '1080p'],
    warnings: ['CHANNEL_RESOLUTIONS_DIVERGED'],
  });
  expect(older?.fields.resolutions).toEqual(['480p', '720p', '1080p', '4k']);
  expect(older).not.toHaveProperty('commonResolutions');
  expect(older?.warnings).toEqual([]);
});

it('returns both Seedance limit tiers, opening inputs from zero and zeroing rejected media without chat data', async () => {
  const { transport, autofill } = await fixture();
  transport.mockImplementation(async (url) => {
    if (url === videoPage)
      return new Response(
        [
          'Seedance-2.0 系列：参考图片（0-9 张）+ 参考视频（0-3 个）+ 参考音频（0-3 个）。',
          'Seedance-2.5：参考图片 0–30 张、参考视频 0–10 个、参考音频 0–10 段。',
          'Seedance-2.5-flash：参考图片 0–10 张、参考视频 0–5 个、参考音频 0–5 段。',
          '传入单张图片要求 格式：jpeg、png；Seedance-2.0 系列及以上额外支持 heic。',
          '视频格式：mp4',
          '传入单段音频要求 格式：wav',
        ].join('\n'),
      );
    const id = url.slice(detail.length);
    return model(id, [{ status: 1, contextWindow: 128, contextWindowUnit: 'k' }], {
      featureReasoning: true,
      inputMethods: id.endsWith('limited')
        ? ['text', 'video']
        : ['text', 'image', 'video', 'audio'],
    });
  });
  const ids = [
    'seedance-v2-0',
    'seedance-2-5-flash-261115',
    'seedance-2.5',
    'seedance-2.0-limited',
  ];
  const items = await autofill(
    ids.map((rawModelId, i) => ({
      rawModelId,
      operation: 'video.generate',
      draft: i === 0 ? { ...videoDraft, videoMediaKinds: [] } : videoDraft,
    })),
  );
  expect(items.map((item) => item.videoReferences)).toEqual([
    { maxImages: 9, maxVideos: 3, maxAudios: 3 },
    { maxImages: 10, maxVideos: 5, maxAudios: 5 },
    { maxImages: 30, maxVideos: 10, maxAudios: 10 },
    { maxImages: 0, maxVideos: 3, maxAudios: 0 },
  ]);
  for (const item of items.slice(0, 3)) {
    expect(item.fields).toEqual({
      inputFormats: {
        image: ['image/jpeg', 'image/png', 'image/heic'],
        video: ['video/mp4'],
        audio: ['audio/wav'],
      },
    });
    expect(item.warnings).toEqual([]);
  }
  expect(items[3]?.warnings).toEqual(['ONELINK_REJECTS_IMAGE', 'ONELINK_REJECTS_AUDIO']);
  expect(items[3]?.fields).toEqual({
    inputFormats: { image: [], video: ['video/mp4'], audio: [] },
  });
  expect(transport).toHaveBeenCalledTimes(8);
});

it('reads only enabled inputs for unconfirmed Seedance and skips denied or unrelated empty routes', async () => {
  const { autofill, transport } = await fixture();
  transport.mockImplementation(async (url) => {
    if (url === videoPage)
      return new Response(
        'Seedance 2.5 Pro Fast：参考图片 9 张、参考视频 2 个、参考音频 1 段。\n传入单张图片要求 格式：png。\n视频格式：mp4',
      );
    const id = url.slice(detail.length);
    return model(id, [], { inputMethods: id.startsWith('seedance') ? [] : ['text'] });
  });
  const items = await autofill([
    {
      rawModelId: 'seedance-2-5-pro-fast',
      operation: 'video.generate',
      draft: { ...videoDraft, videoMediaKinds: ['image'] },
    },
    {
      rawModelId: 'seedance-2-0',
      operation: 'video.generate',
      draft: { ...videoDraft, videoMediaKinds: [] },
    },
    {
      rawModelId: 'vega-1.5-pro',
      operation: 'video.generate',
      draft: { ...videoDraft, videoMediaKinds: ['image'] },
    },
    { rawModelId: 'image-denied', operation: 'image.generate', draft: imageDraft },
  ]);
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    ...items.map(({ rawModelId }) => detail + rawModelId),
    videoPage,
  ]);
  expect(items[0]).toMatchObject({
    status: 'ok',
    fields: { inputFormats: { image: ['image/png'], video: [], audio: [] } },
    videoReferences: { maxImages: 9, maxVideos: 2, maxAudios: 1 },
    warnings: ['ONELINK_UNCONFIRMED'],
  });
  for (const item of items.slice(1)) {
    expect(item).toMatchObject({
      status: 'failed',
      fields: {},
      officialDocs: { status: 'unsupported_vendor', reason: 'NO_MEDIA_INPUT' },
    });
    expect(item).not.toHaveProperty('videoReferences');
  }
  expect(items.slice(1).map(({ warnings }) => warnings)).toEqual([
    [],
    ['ONELINK_REJECTS_IMAGE'],
    ['ONELINK_REJECTS_IMAGE'],
  ]);
});
