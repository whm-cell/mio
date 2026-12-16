import { createServer } from 'node:http';
import { setImmediate } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { createAdminHandler } from '../../src/admin/http.ts';
import { createAdminService } from '../../src/admin/service.ts';
import { createAdminStore } from '../../src/admin/store.ts';
import { hashAdminPassword } from '../../src/auth/admin-password.ts';
import type { ModelTransport } from '../../src/integrations/onelink/models.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import {
  findFixtureRoute,
  makeChatRouteFixture,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { providerSqlFixture } from '../providers/fixtures/provider-sql-fixture.ts';
import { listenLoopback } from '../support/http-server.ts';

const origin = 'https://console.invalid';
const models = '/api/v1/admin/models';
const docs = models + '/fetch-input-formats';
const chat = { rawModelId: 'gpt-4o', operation: 'chat' };
const vision =
  '<table><tr><td>File types</td><td>PNG (.png), JPEG (.jpg or .jpeg), WEBP (.webp), and non-animated GIF (.gif)</td></tr></table>';
const video = `传入单张图片要求
格式：jpeg、png、webp、bmp、tiff、gif；Seedance-2.0 系列及以上模型版本额外支持 heic、heif。
传入单个视频要求
视频格式：mp4、mov；
传入单段音频要求
格式：wav、mp3`;

async function fixture() {
  const f = await providerSqlFixture([]);
  const password = 'fixture-password';
  await f.admin.bootstrapSuperAdmin(f.account.username, await hashAdminPassword(password), true);
  await f.service.importRoutes([
    {
      ...makeChatRouteFixture(chat.rawModelId, 'openai'),
      capabilityMetadata: {
        inputModalities: ['text', 'image'],
        allowedInputImageTypes: ['image/png'],
      },
    },
  ]);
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
  const base = 'http://127.0.0.1:' + port;
  let cookie = '';
  const post = (body: unknown, path = docs, headers: Record<string, string> = {}) =>
    fetch(base + path, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const login = await post({ username: f.account.username, password }, '/api/v1/admin/auth/login');
  expect(login.status).toBe(200);
  await login.body?.cancel();
  const cookies = login.headers.getSetCookie();
  const scoped = cookies[0];
  expect(scoped).toBeDefined();
  cookie = scoped!.split(';')[0]!;
  return { f, post, transport, cookies, cookie, base };
}

it('reuses the existing single admin cookie and validates distinct targets before any outbound request', async () => {
  const { post, transport, cookies, cookie, base } = await fixture();
  expect(cookies).toHaveLength(1);
  expect(cookies.some((item) => item.split('; ').includes('Path=/api/v1/admin'))).toBe(true);
  for (const item of cookies) {
    expect(item.split(';')[0]).toBe(cookie);
    expect(item).toContain('HttpOnly');
    expect(item).toContain('Secure');
  }
  const valid = { targets: [chat] };
  expect((await post(valid, docs, { cookie: '' })).status).toBe(401);
  expect((await post(valid, docs, { origin: 'https://other.invalid' })).status).toBe(403);
  const preflight = await fetch(base + docs, { method: 'OPTIONS', headers: { origin } });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
  const missing = Array.from({ length: 100 }, (_, i) => ({
    ...chat,
    rawModelId: 'org/missing-' + i,
  }));
  for (const body of [
    {},
    { targets: [] },
    { targets: [chat, chat] },
    { targets: [chat, ...missing] },
    { targets: [{ ...chat, rawModelId: '' }] },
    { targets: [{ ...chat, operation: 'music' }] },
    { targets: [{ ...chat, sourceUrl: 'https://other.invalid' }] },
    { ...valid, apiKey: 'unwanted' },
  ]) {
    const response = await post(body);
    expect(response.status).toBe(400);
    await response.body?.cancel();
  }
  const response = await post({ targets: missing });
  expect(response.status).toBe(200);
  expect((await response.json()).items).toMatchObject(
    missing.map((t) => ({ ...t, status: 'unsupported_vendor' })),
  );
  const logout = await post({}, '/api/v1/admin/auth/logout');
  expect(logout.status).toBe(200);
  expect(logout.headers.getSetCookie()).toHaveLength(1);
  expect(logout.headers.getSetCookie()[0]).toContain('Path=/api/v1/admin');
  expect(logout.headers.getSetCookie()[0]).toContain('Max-Age=0');
  expect((await post(valid)).status).toBe(401);
  expect(transport).not.toHaveBeenCalled();
});

it('selects fixed official documents by exact routes, intersects input formats and leaves routes and revisions untouched', async () => {
  const { f, post, transport } = await fixture();
  const routes = [
    findFixtureRoute('gpt-image-2', 'image.generate'),
    ...legacyVideoRouteEntries(['doubao-seedance-2.0']),
    findFixtureRoute('image-kling-v3', 'image.generate'),
    findFixtureRoute('image-kling-v3-omni', 'image.generate'),
    makeAudioRouteFixture('voice-clone', 'audio.clone'),
    makeChatRouteFixture('gpt-not-openai', 'deepseek'),
  ];
  await f.service.importRoutes(routes);
  const targets = [
    chat,
    ...routes.map(({ rawModelId, operation }) => ({ rawModelId, operation })),
    { ...chat, rawModelId: 'GPT-4O' },
    { ...chat, operation: 'image.generate' },
  ];
  const state = async () =>
    (
      await f.pool.query(`SELECT r.*,
    (SELECT count(*) FROM mio_provider_model_route_revisions) AS revisions
    FROM mio_provider_model_routes r ORDER BY raw_model_id,operation`)
    ).rows;
  const before = await state();
  let active = 0,
    maximum = 0;
  transport.mockImplementation(async (url) => {
    maximum = Math.max(maximum, ++active);
    await setImmediate();
    active--;
    if (url.includes('images-vision')) return new Response(vision);
    if (url.includes('images/methods/edit'))
      return new Response('each image should be a png, webp, or jpg file less than 50MB');
    if (url.includes('create-video-generation-task-api')) return new Response(video);
    if (/OmniImage|imageGeneration/i.test(url))
      return new Response('Supported image formats: .jpg / .jpeg / .png');
    throw new Error('Unexpected document URL');
  });
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const response = await post({ targets });
  expect(timeout).toHaveBeenCalledWith(10_000);
  timeout.mockRestore();
  expect(response.status).toBe(200);
  const { items } = await response.json();
  expect(items).toMatchObject(
    targets.map((t, i) =>
      i < 5
        ? {
            ...t,
            status: 'ok',
            source: expect.any(String),
            sourceVersion: expect.any(String),
            sourceUrl: expect.stringMatching(/^https:\/\//),
            ignoredUpstreamFormats: expect.any(Array),
            warnings: expect.any(Array),
          }
        : { ...t, status: 'unsupported_vendor' },
    ),
  );
  const images = ['image/jpeg', 'image/png', 'image/webp'];
  for (const i of [0, 1, 3, 4]) {
    expect(items[i].suggestedFormats).toEqual({
      image: i < 2 ? images : images.slice(0, 2),
      video: [],
      audio: [],
    });
  }
  expect(items[0].ignoredUpstreamFormats).toEqual(['image/gif']);
  expect(items[0].warnings).toContain('UPSTREAM_FORMATS_FILTERED');
  expect(items[2].suggestedFormats).toEqual({
    image: [...images, 'image/gif', 'image/tiff', 'image/bmp', 'image/heic', 'image/heif'],
    video: ['video/mp4', 'video/quicktime'],
    audio: ['audio/mpeg', 'audio/wav'],
  });
  expect(maximum).toBeLessThanOrEqual(4);
  expect(transport).toHaveBeenCalledTimes(5);
  for (const [url, init] of transport.mock.calls) {
    expect([
      'https://developers.openai.com',
      'https://docs.volcengine.com',
      'https://kling.ai',
    ]).toContain(new URL(url).origin);
    expect(init).toMatchObject({
      method: 'GET',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    const headers = new Headers(init.headers);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('cookie')).toBe(false);
  }
  expect(await state()).toEqual(before);
});

it('limits suggestions to input fields enabled for each model and rejects incomplete video references', async () => {
  const { f, post, transport } = await fixture();
  const routes = [
    {
      ...makeChatRouteFixture('doubao-vision', 'volcengine'),
      capabilityMetadata: {
        inputModalities: ['text', 'image'],
        allowedInputImageTypes: ['image/png'],
      },
    },
    findFixtureRoute('doubao-seedream-4.5', 'image.generate'),
    ...legacyVideoRouteEntries([
      'doubao-seedance-1.5-pro',
      'video-kling-v3',
      'video-kling-v3-omni',
    ]),
  ];
  await f.service.importRoutes(routes);
  transport.mockImplementation(async (url) => {
    if (url.includes('image-understanding'))
      return new Response('图片格式说明 | Content Type | image/jpeg | image/gif | image/tiff');
    if (url.includes('image-generation-tutorial'))
      return new Response('图片格式：jpeg、png、webp、gif、bmp。');
    if (url.includes('create-video-generation-task-api')) return new Response(video);
    if (url.includes('imageToVideo') || url.includes('OmniVideo'))
      return new Response('Supported image formats: JPG/PNG\nOutput format: mp4');
    throw new Error('Unexpected document URL');
  });
  const targets = routes.map(({ rawModelId, operation }) => ({ rawModelId, operation }));
  const response = await post({ targets });
  expect(response.status).toBe(200);
  const { items } = await response.json();
  expect(items).toMatchObject([
    { status: 'ok', suggestedFormats: { image: ['image/jpeg'], video: [], audio: [] } },
    {
      status: 'ok',
      suggestedFormats: { image: ['image/jpeg', 'image/png', 'image/webp'], video: [], audio: [] },
    },
    {
      status: 'ok',
      suggestedFormats: {
        image: ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/tiff', 'image/bmp'],
        video: [],
        audio: [],
      },
    },
    {
      status: 'ok',
      suggestedFormats: { image: ['image/jpeg', 'image/png'], video: [], audio: [] },
    },
    { status: 'parse_failed' },
  ]);
  transport.mockImplementation(
    async () => new Response('输出图片格式：png\nOutput image format: PNG'),
  );
  const outputOnly = await post({ targets: [targets[1], targets[3]] });
  expect((await outputOnly.json()).items).toMatchObject([
    { status: 'parse_failed' },
    { status: 'parse_failed' },
  ]);
});

it('distinguishes offline and HTTP errors from oversized or unparseable content without retrying', async () => {
  const { post, transport } = await fixture();
  transport
    .mockRejectedValueOnce(new TypeError('private network diagnostic'))
    .mockResolvedValueOnce(new Response('private upstream diagnostic', { status: 503 }))
    .mockResolvedValueOnce(Response.redirect('https://elsewhere.invalid/'))
    .mockResolvedValueOnce(new Response(vision.padEnd(512 * 1024 + 1)))
    .mockResolvedValueOnce(new Response('Output file types: PNG, JPEG, WEBP'))
    .mockResolvedValueOnce(new Response(vision.padEnd(512 * 1024)));
  for (const status of [
    'upstream_unreachable',
    'upstream_unreachable',
    'upstream_unreachable',
    'parse_failed',
    'parse_failed',
    'ok',
  ]) {
    const response = await post({ targets: [chat] });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.items).toMatchObject([{ ...chat, status }]);
    expect(JSON.stringify(result)).not.toContain('private');
  }
  expect(transport).toHaveBeenCalledTimes(6);
});
