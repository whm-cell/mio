import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type {
  VideoDriver,
  VideoMode,
  VideoRequestParameters,
} from '../../src/generations/video/contracts.ts';
import {
  isCustomVideoProtocolModelId,
  isVideoProtocolModelId,
} from '../../src/generations/video/driver-capabilities.ts';
import type { CustomProviderEndpoint, VideoRouteConfig } from '../../src/providers/contracts.ts';
import { createVideoProtocol } from '../../src/integrations/onelink/video/index.ts';
import { operationPath } from '../../src/integrations/onelink/video/shared.ts';

const first = randomUUID();
const last = randomUUID();
const video = randomUUID();
const refs = {
  [first]: 'https://media.fixture/first.png',
  [last]: 'https://media.fixture/last.png',
  [video]: 'https://media.fixture/reference.mp4',
};
const signal = new AbortController().signal;
const endpoint: CustomProviderEndpoint = {
  baseUrl: 'https://video.fixture/versioned/v1',
  authMode: 'bearer',
  allowLoopback: false,
};
const key = 'fixture-custom-key';

function route(driver: VideoDriver, omni = false): VideoRouteConfig {
  const submitPath = {
    'volcengine-ark-videos': '/contents/generations/tasks',
    'kling-videos': omni ? '/videos/omni-video' : '/videos/text2video',
    'vidu-videos': '/text2video',
    'veo-videos': '/models/{model}:predictLongRunning',
    'wanxiang-videos': '/unused',
    'happyhorse-videos': '/unused',
  }[driver];
  return {
    driver,
    vendor: 'custom',
    submitPath,
    queryPathTemplate:
      driver === 'vidu-videos'
        ? '/tasks/{task_id}/creations'
        : driver === 'veo-videos'
          ? '/operations/{task_id}'
          : submitPath + '/{task_id}',
    paramSpec: {
      supportedModes: [
        'text_to_video',
        'first_frame',
        'start_end',
        'reference_subjects',
        'video_ref',
        'full',
      ],
      parameters: {
        ratios: ['16:9'],
        resolutions: ['720P'],
        durations: [4],
        maxPromptCodepoints: 5000,
        maxImages: 7,
        maxVideos: 1,
        maxAudios: 0,
        maxInputs: 8,
        maxSubjects: 1,
        maxSubjectImages: 1,
        generateAudio: true,
        watermark: true,
        offPeak: true,
        audioSettings: [],
        requiresResolution: false,
        referenceAudioRequiresVisual: false,
        referenceDurations: [],
      },
    },
    requestDefaults: {},
    outputSpec: {},
  };
}

function parameters(mode: VideoMode): VideoRequestParameters {
  return {
    mode,
    prompt: 'A scene with [@hero]',
    durationSeconds: 4,
    ...(mode === 'first_frame' || mode === 'start_end' ? { firstFrame: { assetId: first } } : {}),
    ...(mode === 'start_end' ? { lastFrame: { assetId: last } } : {}),
    ...(mode === 'reference_subjects'
      ? { subjects: [{ name: 'hero', images: [{ assetId: first }] }] }
      : {}),
    ...(mode === 'video_ref' ? { references: [{ assetId: video, mediaType: 'video' }] } : {}),
  };
}

function transport(submitted: unknown, queried: unknown) {
  return vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(submitted))
    .mockResolvedValueOnce(Response.json(queried));
}

function body(fetcher: ReturnType<typeof transport>) {
  return JSON.parse(String(fetcher.mock.calls[0]![1]?.body)) as Record<string, unknown>;
}

describe('custom video protocol over a frozen endpoint', () => {
  it('keeps custom HTTP 421 details private without changing POST or GET disposition', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        Response.json({ message: 'gateway detail' }, { status: 421 }),
      );
    const protocol = createVideoProtocol(
      route('volcengine-ark-videos'),
      'vendor/ark-model',
      fetcher,
      endpoint,
    );
    expect(await protocol.submit(parameters('text_to_video'), {}, key, signal)).toStrictEqual({
      state: 'unknown',
      code: 'VIDEO_SUBMISSION_UNKNOWN',
    });
    expect(await protocol.query('original', key, signal)).toStrictEqual({
      state: 'failed',
      code: 'VIDEO_REJECTED',
      httpStatus: 421,
    });
    expect(fetcher.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET']);
  });

  it('uses Ark relative paths and ordinary references without materials', async () => {
    const fetcher = transport({ id: 'ark-1' }, { id: 'ark-1', status: 'running' });
    const protocol = createVideoProtocol(
      route('volcengine-ark-videos'),
      'vendor/ark-model',
      fetcher,
      endpoint,
    );
    const input: VideoRequestParameters = {
      ...parameters('full'),
      references: [{ assetId: first, mediaType: 'image' }],
    };
    expect(await protocol.submit(input, refs, key, signal)).toEqual({
      state: 'submitted',
      upstreamTaskId: 'ark-1',
    });
    expect(body(fetcher)).toMatchObject({
      model: 'vendor/ark-model',
      content: [
        { type: 'text', text: input.prompt },
        { type: 'image_url', image_url: { url: refs[first] }, role: 'reference_image' },
      ],
    });
    expect(await protocol.query('ark-1', key, signal)).toEqual({ state: 'processing' });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      endpoint.baseUrl + '/contents/generations/tasks',
      endpoint.baseUrl + '/contents/generations/tasks/ark-1',
    ]);
  });

  it.each(['text_to_video', 'first_frame', 'start_end'] as const)(
    'keeps standard Kling %s distinct from a OneLink Omni model name',
    async (mode) => {
      const fetcher = transport(
        { code: 0, data: { task_id: 'kling-1' } },
        { code: 0, data: { task_id: 'kling-1', task_status: 'processing' } },
      );
      const protocol = createVideoProtocol(
        route('kling-videos'),
        'video-kling-v3-omni',
        fetcher,
        endpoint,
      );
      const submitted = await protocol.submit(parameters(mode), refs, key, signal);
      expect(submitted.state).toBe('submitted');
      if (submitted.state !== 'submitted') throw new Error('expected submission');
      expect(body(fetcher)).toMatchObject({
        model_name: 'video-kling-v3-omni',
        prompt: 'A scene with [@hero]',
      });
      expect(body(fetcher)).not.toHaveProperty('contents');
      expect(await protocol.query(submitted.upstreamTaskId, key, signal)).toEqual({
        state: 'processing',
      });
      const path = '/videos/' + (mode === 'text_to_video' ? 'text2video' : 'image2video');
      expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
        endpoint.baseUrl + path,
        endpoint.baseUrl + path + '/kling-1',
      ]);
    },
  );

  it.each(['text_to_video', 'first_frame', 'start_end', 'video_ref'] as const)(
    'selects Omni %s from the frozen template path with an arbitrary model ID',
    async (mode) => {
      const fetcher = transport(
        { code: 0, data: { task_id: 'omni-1' } },
        { code: 0, data: { task_id: 'omni-1', task_status: 'processing' } },
      );
      const protocol = createVideoProtocol(
        route('kling-videos', true),
        'vendor/omni-native',
        fetcher,
        endpoint,
      );
      const submitted = await protocol.submit(parameters(mode), refs, key, signal);
      if (submitted.state !== 'submitted') throw new Error('expected submission');
      expect(body(fetcher)).toMatchObject({
        model_name: 'vendor/omni-native',
        contents: expect.arrayContaining([{ type: 'prompt', text: 'A scene with [@hero]' }]),
      });
      const contents = body(fetcher).contents;
      expect(contents).toHaveLength(mode === 'start_end' ? 3 : mode === 'text_to_video' ? 1 : 2);
      if (mode === 'first_frame' || mode === 'start_end')
        expect(contents).toContainEqual({ type: 'first_frame', url: refs[first] });
      if (mode === 'start_end')
        expect(contents).toContainEqual({ type: 'last_frame', url: refs[last] });
      if (mode === 'video_ref')
        expect(contents).toContainEqual({ type: 'feature_video', url: refs[video], id: 'video_1' });
      expect(await protocol.query(submitted.upstreamTaskId, key, signal)).toEqual({
        state: 'processing',
      });
      expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
        endpoint.baseUrl + '/videos/omni-video',
        endpoint.baseUrl + '/videos/omni-video/omni-1',
      ]);
    },
  );

  it.each([
    ['text_to_video', '/text2video'],
    ['first_frame', '/img2video'],
    ['start_end', '/start-end2video'],
    ['reference_subjects', '/reference2video'],
  ] as const)('submits Vidu %s and queries creations with Token auth', async (mode, path) => {
    const fetcher = transport(
      { task_id: 'vidu-1' },
      {
        task_id: 'vidu-1',
        state: 'success',
        creations: [{ url: 'https://media.fixture/output.mp4' }],
      },
    );
    const protocol = createVideoProtocol(route('vidu-videos'), 'vendor/vidu-native', fetcher, {
      ...endpoint,
      authMode: 'token',
    });
    expect(await protocol.submit(parameters(mode), refs, key, signal)).toEqual({
      state: 'submitted',
      upstreamTaskId: 'vidu-1',
    });
    expect(await protocol.query('vidu-1', key, signal)).toEqual({
      state: 'returned',
      videos: [{ url: 'https://media.fixture/output.mp4' }],
    });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      endpoint.baseUrl + path,
      endpoint.baseUrl + '/tasks/vidu-1/creations',
    ]);
    for (const [, options] of fetcher.mock.calls)
      expect(new Headers(options?.headers).get('authorization')).toBe('Token ' + key);
  });

  it('does not apply the OneLink Vidu Q2 or Kling Turbo model branches to custom models', async () => {
    const fetcher = transport({ task_id: 'vidu-1' }, {});
    const protocol = createVideoProtocol(route('vidu-videos'), 'video-vidu-q2', fetcher, endpoint);
    await protocol.submit(
      {
        ...parameters('text_to_video'),
        resolution: '720P',
        watermark: true,
        offPeak: true,
        generateAudio: true,
      },
      refs,
      key,
      signal,
    );
    expect(body(fetcher)).toMatchObject({
      resolution: '720p',
      watermark: true,
      off_peak: true,
      audio: true,
    });
    const kling = transport({ code: 0, data: { task_id: 'kling-1' } }, {});
    await createVideoProtocol(route('kling-videos'), 'kling-v2-5-turbo', kling, endpoint).submit(
      parameters('text_to_video'),
      refs,
      key,
      signal,
    );
    expect(body(kling)).toMatchObject({ model_name: 'kling-v2-5-turbo' });
    expect(body(kling)).not.toHaveProperty('sound');
    expect(body(kling)).not.toHaveProperty('settings');
  });

  it.each(['bearer', 'token', 'x-api-key'] as const)(
    'uses %s for both authenticated requests',
    async (authMode) => {
      const fetcher = transport({ id: 'ark-1' }, { id: 'ark-1', status: 'running' });
      const protocol = createVideoProtocol(
        route('volcengine-ark-videos'),
        'vendor/model',
        fetcher,
        { ...endpoint, authMode },
      );
      await protocol.submit(parameters('text_to_video'), refs, key, signal);
      await protocol.query('ark-1', key, signal);
      for (const [, options] of fetcher.mock.calls) {
        const headers = new Headers(options?.headers);
        expect(headers.get(authMode === 'x-api-key' ? 'x-api-key' : 'authorization')).toBe(
          authMode === 'x-api-key' ? key : (authMode === 'token' ? 'Token ' : 'Bearer ') + key,
        );
        expect(headers.has(authMode === 'x-api-key' ? 'authorization' : 'x-api-key')).toBe(false);
      }
    },
  );

  it.each(['operations/veo-1', '/v1beta/operations/veo-1', 'models/veo-3.1/operations/veo-1'])(
    'keeps Veo operation %s relative to the versioned base URL',
    async (name) => {
      const fetcher = transport({ name }, { name, done: false });
      const target = { ...endpoint, baseUrl: 'https://video.fixture/v1beta' };
      const protocol = createVideoProtocol(route('veo-videos'), 'vendor/veo-3.1', fetcher, target);
      const submitted = await protocol.submit(parameters('start_end'), refs, key, signal);
      if (submitted.state !== 'submitted') throw new Error('expected submission');
      expect(await protocol.query(submitted.upstreamTaskId, key, signal)).toEqual({
        state: 'processing',
      });
      expect(String(fetcher.mock.calls[0]![0])).toBe(
        target.baseUrl + '/models/vendor%2Fveo-3.1:predictLongRunning',
      );
      expect(String(fetcher.mock.calls[1]![0])).toBe(
        target.baseUrl + '/' + name.replace(/^\//, '').replace(/^v1beta\//, ''),
      );
    },
  );

  it.each([
    { name: 'models/other/operations/op-1', done: true },
    { name: 'models/google%2Fveo/operations/other', done: true },
    { name: 'operations/op-1', done: false },
    { name: '/v1beta/operations/other' },
    { name: null, done: true, error: {} },
    { name: {}, done: false },
    { name: '', done: true },
    { name: 'https://other.fixture/operations/op-1', done: true },
    { name: 'models/google%ZZveo/operations/op-1', done: true },
  ])('checks Veo identity before status, errors and media for %j', async (query) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        ...query,
        response: { generatedVideos: [{ video: { uri: 'https://media.fixture/veo.mp4' } }] },
      }),
    );
    const protocol = createVideoProtocol(route('veo-videos'), 'google/veo', fetcher, endpoint);
    const task = '/models/google%2Fveo/operations/op-1';
    expect(await protocol.query(task, key, signal)).toEqual({
      state: 'unknown',
      code: 'VIDEO_QUERY_IDENTITY_INVALID',
    });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(String(fetcher.mock.calls[0]![0])).toBe(endpoint.baseUrl + task);
  });

  it.each([
    [
      'https://video.fixture/files/output.mp4',
      { state: 'failed', code: 'VIDEO_AUTHENTICATED_RESULT_UNSUPPORTED' },
    ],
    [
      'https://media.fixture/output.mp4',
      { state: 'returned', videos: [{ url: 'https://media.fixture/output.mp4' }] },
    ],
  ])('checks Veo result origin against the current custom channel: %s', async (uri, expected) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ done: true, response: { generatedVideos: [{ video: { uri } }] } }),
      );
    const protocol = createVideoProtocol(route('veo-videos'), 'vendor/veo', fetcher, {
      ...endpoint,
      baseUrl: 'https://video.fixture/v1beta',
    });
    expect(await protocol.query('operations/veo-1', key, signal)).toEqual(expected);
  });

  it('rejects custom materials before creating any upstream intent', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const protocol = createVideoProtocol(
      route('volcengine-ark-videos'),
      'vendor/ark',
      fetcher,
      endpoint,
    );
    expect(
      await protocol.submit(parameters('full'), refs, key, signal, [
        { index: 0, materialId: first, upstreamAssetId: 'asset-20261130000000-Cert1' },
      ]),
    ).toEqual({ state: 'rejected', code: 'VIDEO_INPUT_INVALID' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects foreign Kling paths and absolute Veo operation URLs before transport', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const kling = createVideoProtocol(
      route('kling-videos', true),
      'vendor/omni',
      fetcher,
      endpoint,
    );
    expect(
      await kling.query(JSON.stringify({ path: '/videos/text2video', id: 'task-1' }), key, signal),
    ).toEqual({ state: 'failed', code: 'VIDEO_TASK_INVALID' });
    const veo = createVideoProtocol(route('veo-videos'), 'vendor/veo', fetcher, endpoint);
    expect(await veo.query('https://evil.fixture/operations/task-1', key, signal)).toEqual({
      state: 'failed',
      code: 'VIDEO_TASK_INVALID',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    '',
    ' ',
    '..',
    'vendor/../model',
    '/model',
    'model/',
    'model\nname',
    'model\x7fname',
    'model\u0085name',
  ])('rejects unsafe custom model ID %j', (model) => {
    expect(isCustomVideoProtocolModelId(model)).toBe(false);
    expect(() =>
      createVideoProtocol(route('veo-videos'), model, vi.fn<typeof fetch>(), endpoint),
    ).toThrow('VIDEO_ROUTE_INVALID');
  });

  it('admits prefixed custom models while keeping the OneLink model whitelist unchanged', () => {
    expect(isCustomVideoProtocolModelId('vendor/team/model-v1')).toBe(true);
    expect(isVideoProtocolModelId('vendor/model')).toBe(false);
    expect(isVideoProtocolModelId('video-kling-v3-omni')).toBe(true);
    const oneLink = {
      ...route('veo-videos'),
      submitPath: '/v1beta/models/{model}:predictLongRunning',
      queryPathTemplate: '/v1beta/operations/{task_id}',
    };
    expect(() => createVideoProtocol(oneLink, 'vendor/model', vi.fn<typeof fetch>())).toThrow(
      'VIDEO_ROUTE_INVALID',
    );
  });
});

it.each([
  'models/google/veo-3.1/operations/op-1',
  'models/google%2Fveo-3.1/operations/op-1',
  '/v1beta/models/google/veo-3.1/operations/op-1',
  '/v1beta/models/google%2Fveo-3.1/operations/op-1',
])(
  'keeps custom Veo operation %s across submit, omitted-done processing, and completion',
  async (name) => {
    const fetcher = transport({ name }, { name }).mockResolvedValueOnce(
      Response.json({
        name,
        done: true,
        response: { generatedVideos: [{ video: { uri: 'https://media.fixture/veo.mp4' } }] },
      }),
    );
    const target = { ...endpoint, baseUrl: 'https://video.fixture/v1beta' };
    const protocol = createVideoProtocol(route('veo-videos'), 'google/veo-3.1', fetcher, target);
    const submitted = await protocol.submit(parameters('text_to_video'), refs, key, signal);
    const path = '/' + name.replace(/^\//, '').replace(/^v1beta\//, '');
    expect(submitted).toEqual({ state: 'submitted', upstreamTaskId: path });
    expect(await protocol.query(path, key, signal)).toEqual({ state: 'processing' });
    expect(await protocol.query(path, key, signal)).toEqual({
      state: 'returned',
      videos: [{ url: 'https://media.fixture/veo.mp4' }],
    });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      target.baseUrl + '/models/google%2Fveo-3.1:predictLongRunning',
      target.baseUrl + path,
      target.baseUrl + path,
    ]);
  },
);

it.each([
  'models/google//veo/operations/op-1',
  'models//google/operations/op-1',
  'models/google//operations/op-1',
  'models/google/../veo/operations/op-1',
  'models/google%2F..%2Fveo/operations/op-1',
  'models/google%2F%2Fveo/operations/op-1',
  'models/google%2F/operations/op-1',
  'models/%2Fgoogle/operations/op-1',
  'models/google/veo/operations/..',
  'operations/..',
  'models/google/veo/operations/op..1',
  'models/google/veo/operations/op-1/',
  'models/google%ZZveo/operations/op-1',
  'models/google%2/operations/op-1',
  'models/google%C0%AFveo/operations/op-1',
  'models/google%0Aveo/operations/op-1',
  'models/google%C2%85veo/operations/op-1',
  'models/google/veo?query/operations/op-1',
  'models/google/veo#hash/operations/op-1',
  'models/google%3Fquery/operations/op-1',
  'models/google%23hash/operations/op-1',
  'models/google%5Cveo/operations/op-1',
  '//operations/op-1',
])('rejects unsafe custom operation %j before any query request', async (name) => {
  expect(operationPath(name, 'custom')).toBeUndefined();
  const fetcher = vi.fn<typeof fetch>();
  const protocol = createVideoProtocol(route('veo-videos'), 'google/veo-3.1', fetcher, endpoint);
  expect(await protocol.query(name, key, signal)).toEqual({
    state: 'failed',
    code: 'VIDEO_TASK_INVALID',
  });
  expect(fetcher).not.toHaveBeenCalled();
});

it('retains the original OneLink operation grammar', () => {
  expect(operationPath('operations/op-1')).toBe('/v1beta/operations/op-1');
  expect(operationPath('models/veo-3.1/operations/op-1')).toBe(
    '/v1beta/models/veo-3.1/operations/op-1',
  );
  expect(operationPath('models/google/veo-3.1/operations/op-1', 'onelink')).toBeUndefined();
  expect(operationPath('models/google%2Fveo-3.1/operations/op-1', 'onelink')).toBeUndefined();
});

it.each(
  [false, true].flatMap((omni) =>
    [undefined, true, false].map((generateAudio) => ({ omni, generateAudio })),
  ),
)(
  'serializes only explicit custom Kling audio: omni=$omni generateAudio=$generateAudio',
  async ({ omni, generateAudio }) => {
    const fetcher = transport({ code: 0, data: { task_id: 'audio-task' } }, {});
    const protocol = createVideoProtocol(
      route('kling-videos', omni),
      'vendor/kling',
      fetcher,
      endpoint,
    );
    expect(
      (
        await protocol.submit(
          {
            ...parameters('text_to_video'),
            ...(generateAudio === undefined ? {} : { generateAudio }),
          },
          refs,
          key,
          signal,
        )
      ).state,
    ).toBe('submitted');
    const submitted = body(fetcher);
    if (generateAudio === undefined) {
      expect(submitted).not.toHaveProperty('sound');
      expect(submitted).not.toHaveProperty('settings.audio');
    } else {
      expect(submitted).toMatchObject({ settings: { audio: generateAudio ? 'native' : 'off' } });
      if (!omni) expect(submitted).toHaveProperty('sound', generateAudio ? 'on' : 'off');
    }
    if (omni) expect(submitted).not.toHaveProperty('sound');
  },
);

it.each([false, true])('keeps OneLink default native audio for omni=%s', async (omni) => {
  const path = omni ? '/kling/v1/videos/omni-video' : '/kling/v1/videos/text2video';
  const selected = {
    ...route('kling-videos', omni),
    submitPath: path,
    queryPathTemplate: path + '/{task_id}',
  };
  const fetcher = transport({ code: 0, data: { task_id: 'onelink-audio-task' } }, {});
  const protocol = createVideoProtocol(
    selected,
    omni ? 'video-kling-v3-omni' : 'kling-v3',
    fetcher,
  );
  expect((await protocol.submit(parameters('text_to_video'), refs, key, signal)).state).toBe(
    'submitted',
  );
  expect(body(fetcher)).toMatchObject({ settings: { audio: 'native' } });
  if (!omni) expect(body(fetcher)).toHaveProperty('sound', 'on');
  expect(String(fetcher.mock.calls[0]![0])).toBe('https://api.onelinkai.cloud' + path);
});
