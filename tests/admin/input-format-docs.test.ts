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
    if (url.includes('/api/image/3-0-omni/') && url.endsWith('.md'))
      return new Response(
        '- `contents[].type.refer_image`: Supported image formats: .jpg/.jpeg/.png.',
      );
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
      redirect: 'manual',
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
    if (url.includes('/api/video/3-0-omni/') && url.endsWith('.md'))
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
    { status: 'parse_failed', reason: 'INPUT_FORMATS_MISSING: video' },
  ]);
  transport.mockImplementation(
    async () => new Response('输出图片格式：png\nOutput image format: PNG'),
  );
  const outputOnly = await post({ targets: [targets[1], targets[3]] });
  expect((await outputOnly.json()).items).toMatchObject([
    { status: 'parse_failed', reason: 'INPUT_FORMATS_MISSING: image' },
    { status: 'parse_failed', reason: 'INPUT_FORMATS_MISSING: image' },
  ]);
});

it('distinguishes offline and HTTP errors from oversized or unparseable content without retrying', async () => {
  const { post, transport } = await fixture();
  transport
    .mockRejectedValueOnce(new TypeError('private network diagnostic'))
    .mockResolvedValueOnce(new Response('private upstream diagnostic', { status: 503 }))
    .mockResolvedValueOnce(Response.redirect('https://elsewhere.invalid/'))
    .mockResolvedValueOnce(new Response(vision.padEnd(2 * 1024 * 1024 + 1)))
    .mockResolvedValueOnce(new Response('Output file types: PNG, JPEG, WEBP'))
    .mockResolvedValueOnce(new Response(vision.padEnd(2 * 1024 * 1024)));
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

it('uses the Ark video protocol for new models and applies the documented version threshold', async () => {
  const { f, post, transport } = await fixture();
  const route = legacyVideoRouteEntries(['doubao-seedance-2.0'])[0]!;
  const targets = ['doubao-seedance-3-0-260601', 'doubao-seedance-2.0'].map((rawModelId) => ({
    rawModelId,
    operation: route.operation,
  }));
  await f.service.importRoutes(targets.map((target) => ({ ...route, ...target })));
  transport.mockImplementation(
    async () =>
      new Response(
        '> **传入单张图片要求**\n\n* > **格式**：`jpeg`、`png`。\nSeedance\\-2.5 系列及以上模型版本额外支持 heic、heif。输出图片格式：WebP。\n' +
          '视频格式：mp4、mov。\n传入单段音频要求\n格式：wav、mp3。',
      ),
  );
  const response = await post({ targets });
  expect(response.status).toBe(200);
  const { items } = await response.json();
  expect(items).toMatchObject(
    targets.map((target, index) => ({
      ...target,
      status: 'ok',
      sourceUrl: 'https://docs.volcengine.com/docs/zh/ark/create-video-generation-task-api.md',
      suggestedFormats: {
        image:
          index === 0
            ? ['image/jpeg', 'image/png', 'image/heic', 'image/heif']
            : ['image/jpeg', 'image/png'],
        video: ['video/mp4', 'video/quicktime'],
        audio: ['audio/mpeg', 'audio/wav'],
      },
      ignoredUpstreamFormats: [],
      warnings: [],
    })),
  );
});

it('recognizes all registered extensions and separates unsupported media from prose by modality', async () => {
  const { f, post, transport } = await fixture();
  const routes = legacyVideoRouteEntries(['doubao-seedance-2.0']);
  await f.service.importRoutes(routes);
  const targets = routes.map(({ rawModelId, operation }) => ({ rawModelId, operation }));
  transport.mockResolvedValueOnce(
    new Response(
      [
        '传入单张图片要求',
        '格式：JPG, jpeg, png, webp, gif, tif, tiff, bmp, heic, heif, ico, pdf。',
        '视频格式：mp4, mov, webm, mkv, avi, wmv, flv, ts, 3gp。',
        '传入单段音频要求',
        '格式：mp3, wav, m4a, flac, aac, ogg, wma, opus, amr, pcm, aiff。',
      ].join('\n'),
    ),
  );
  const response = await post({ targets });
  expect((await response.json()).items).toMatchObject([
    {
      status: 'ok',
      suggestedFormats: {
        image: [
          'image/jpeg',
          'image/png',
          'image/webp',
          'image/gif',
          'image/tiff',
          'image/bmp',
          'image/heic',
          'image/heif',
        ],
        video: [
          'video/mp4',
          'video/quicktime',
          'video/webm',
          'video/x-matroska',
          'video/x-msvideo',
        ],
        audio: ['audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/flac', 'audio/aac', 'audio/ogg'],
      },
      ignoredUpstreamFormats: [
        'ico',
        'pdf',
        'wmv',
        'flv',
        'ts',
        '3gp',
        'wma',
        'opus',
        'amr',
        'pcm',
        'aiff',
      ],
      warnings: ['UPSTREAM_FORMATS_FILTERED'],
    },
  ]);
  transport.mockResolvedValueOnce(new Response('传入单张图片要求\n格式：jpeg。'));
  const incomplete = await post({ targets });
  expect((await incomplete.json()).items).toEqual([
    {
      ...targets[0],
      status: 'parse_failed',
      reason: 'INPUT_FORMATS_MISSING: video, audio',
    },
  ]);
});

it('combines Kling input declarations in Markdown tables and lists without output settings', async () => {
  const { f, post, transport } = await fixture();
  const routes = legacyVideoRouteEntries(['video-kling-v3-omni']);
  await f.service.importRoutes(routes);
  transport.mockResolvedValueOnce(
    new Response(
      [
        '| image | Supported image formats: JPG/PNG |',
        '- `contents[].type.first_frame / last_frame`: Image format support: .png, .webp.',
        '- `contents[].type.feature_video / base_video`: Video format: .mp4, .mov.',
        'Output image format: GIF',
      ].join('\n'),
    ),
  );
  const targets = routes.map(({ rawModelId, operation }) => ({ rawModelId, operation }));
  const response = await post({ targets });
  expect((await response.json()).items).toMatchObject([
    {
      status: 'ok',
      suggestedFormats: {
        image: ['image/jpeg', 'image/png', 'image/webp'],
        video: ['video/mp4', 'video/quicktime'],
        audio: [],
      },
      ignoredUpstreamFormats: [],
      warnings: [],
    },
  ]);
});

it('ignores prose but reports known unsupported formats and unregistered media MIME types', async () => {
  const { post, transport } = await fixture();
  const prose =
    '| File types | only static formats JPG/PNG or IMAGE/WEBP and non-animated images, max size up to 5 MB';
  transport
    .mockResolvedValueOnce(new Response(prose + ' |'))
    .mockResolvedValueOnce(new Response(prose + ' / avif / SVG / image/svg+xml / avif |'));
  for (const ignored of [[], ['avif', 'svg', 'image/svg+xml']]) {
    const response = await post({ targets: [chat] });
    expect(response.status).toBe(200);
    expect((await response.json()).items).toMatchObject([
      {
        ...chat,
        status: 'ok',
        suggestedFormats: {
          image: ['image/jpeg', 'image/png', 'image/webp'],
          video: [],
          audio: [],
        },
        ignoredUpstreamFormats: ignored,
        warnings: ignored.length ? ['UPSTREAM_FORMATS_FILTERED'] : [],
      },
    ]);
  }
});

it('follows at most three same-vendor redirects with a single deadline and checks every origin', async () => {
  const { post, transport } = await fixture();
  const redirect = (status: number, location: string) =>
    new Response(null, { status, headers: { location } });
  transport
    .mockResolvedValueOnce(redirect(301, '/canonical'))
    .mockResolvedValueOnce(redirect(302, 'https://platform.openai.com/guide'))
    .mockResolvedValueOnce(redirect(307, '?redirect=1'))
    .mockResolvedValueOnce(new Response(vision));
  const response = await post({ targets: [chat] });
  expect((await response.json()).items).toMatchObject([
    {
      ...chat,
      status: 'ok',
      suggestedFormats: { image: ['image/jpeg', 'image/png', 'image/webp'] },
    },
  ]);
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    'https://developers.openai.com/api/docs/guides/images-vision?api-mode=chat',
    'https://developers.openai.com/canonical',
    'https://platform.openai.com/guide',
    'https://platform.openai.com/guide?redirect=1',
  ]);
  for (const [, options] of transport.mock.calls) {
    expect(options.signal).toBe(transport.mock.calls[0]![1].signal);
    expect(options.redirect).toBe('manual');
  }
  for (const location of [
    'https://developers.openai.com.evil.invalid/',
    'https://kling.ai/',
    'http://developers.openai.com/',
    'https://user@platform.openai.com/',
    'https://platform.openai.com:8080/',
  ]) {
    transport
      .mockClear()
      .mockResolvedValueOnce(redirect(301, '/step'))
      .mockResolvedValueOnce(redirect(302, location));
    const blocked = await post({ targets: [chat] });
    expect((await blocked.json()).items).toMatchObject([
      { ...chat, status: 'upstream_unreachable' },
    ]);
    expect(transport).toHaveBeenCalledTimes(2);
  }
  transport.mockClear().mockImplementation(async () => redirect(302, '/loop'));
  const loop = await post({ targets: [chat] });
  expect((await loop.json()).items).toMatchObject([{ ...chat, status: 'upstream_unreachable' }]);
  expect(transport).toHaveBeenCalledTimes(4);
});
