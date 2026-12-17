import { randomUUID } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { checkWanMedia } from '../../src/generations/video/wan-media.ts';
import type { VideoJobCommand } from '../../src/generations/video/execution.ts';
import { mediaTemplateSeeds } from '../../src/admin/media-protocols.ts';
import { decodeVideoCreateRequest } from '../../src/generations/video/contracts.ts';
import { createVideoProtocol } from '../../src/integrations/onelink/video/index.ts';
import { validateModelRouteEntry } from '../../src/providers/onelink/router.ts';
import {
  diagnoseVideoParameters,
  validateVideoRouteConfig,
  videoRouteRuntimeAvailable,
} from '../../src/providers/onelink/video-route.ts';

const first = randomUUID(),
  last = randomUUID(),
  audio = randomUUID(),
  video = randomUUID();
const refs = {
  [first]: 'https://example.test/first.png',
  [last]: 'https://example.test/last.png',
  [video]: 'https://example.test/clip.mp4',
  [audio]: 'https://example.test/voice.mp3',
};
const signal = new AbortController().signal;
const key = 'fixture';
function decode(model: string, parameters: Record<string, unknown>) {
  return decodeVideoCreateRequest({
    requestId: randomUUID(),
    modelRef: 'onelink:video:' + model,
    expectedCapabilitiesVersion: '1',
    parameters,
  }).parameters;
}
function setup(model: string, submission: unknown, query: unknown) {
  const name = model === 'video-kling-v3-avatar' ? 'video-kling-avatar' : 'video-wanxiang-3';
  const declaration = mediaTemplateSeeds.find((item) => item.template_key === name)!.route_template;
  const entry = validateModelRouteEntry({ ...declaration, rawModelId: model });
  const route = validateVideoRouteConfig(entry)!;
  expect(videoRouteRuntimeAvailable(route)).toBe(true);
  const transport = vi
    .fn<typeof fetch>()
    .mockImplementation(async (_url, config) =>
      Response.json(config?.method === 'POST' ? submission : query),
    );
  const protocol = createVideoProtocol(route, model, transport);
  return { protocol, transport, entry, route };
}
const submitted = { output: { task_id: 'wan-task', task_status: 'PENDING' } };
const output = {
  task_id: 'wan-task',
  task_status: 'SUCCEEDED',
  video_url: 'https://example.test/output.mp4',
};
it.each(['wan3.0-video', 'wan3.0-video-prime'])(
  'submits %s once and checks the same task with the correct query path',
  async (model) => {
    const { protocol, transport } = setup(model, submitted, { output });
    const input = decode(model, {
      mode: 'full',
      prompt: '图1 视频1 音频1',
      references: [
        { assetId: first },
        { assetId: video, mediaType: 'video' },
        { assetId: audio, mediaType: 'audio' },
      ],
      durationSeconds: -1,
      ratio: '16:9',
      resolution: '480p',
      generateAudio: false,
      watermark: false,
    });
    expect(await protocol.submit(input, refs, key, signal)).toEqual({
      state: 'submitted',
      upstreamTaskId: 'wan-task',
    });
    expect(await protocol.query('wan-task', key, signal)).toEqual({
      state: 'returned',
      videos: [{ url: output.video_url }],
    });
    expect(transport.mock.calls.map(([url, opts]) => [opts!.method, String(url)])).toEqual([
      [
        'POST',
        'https://api.onelinkai.cloud/wanxiang/v1/services/aigc/video-generation/video-synthesis',
      ],
      ['GET', 'https://api.onelinkai.cloud/wanxiang/v1/tasks/wan-task'],
    ]);
    const req = transport.mock.calls[0]![1]!;
    expect(new Headers(req.headers).get('X-DashScope-Async')).toBe('enable');
    expect(JSON.parse(String(req.body))).toEqual({
      model,
      input: {
        prompt: input.prompt,
        media: [
          { type: 'reference_image', url: refs[first] },
          { type: 'reference_video', url: refs[video] },
          { type: 'reference_audio', url: refs[audio] },
        ],
      },
      parameters: {
        duration: -1,
        ratio: '16:9',
        resolution: '480P',
        audio: false,
        watermark: false,
      },
    });
  },
);
it.each(['text_to_video', 'first_frame', 'start_end', 'video_ref', 'video_edit'])(
  'packs Wan %s without leaking other modality fields',
  async (mode) => {
    const model = 'wan3.0-video';
    const { protocol, transport } = setup(model, submitted, { output });
    const useVideo = mode.startsWith('video_');
    const frames = mode === 'first_frame' || mode === 'start_end';
    const input = decode(model, {
      mode,
      prompt: 'test',
      durationSeconds: 2,
      ...(frames ? { firstFrame: { assetId: first } } : {}),
      ...(mode === 'start_end' ? { lastFrame: { assetId: last } } : {}),
      ...(useVideo ? { references: [{ mediaType: 'video', assetId: video }] } : {}),
    });
    expect(await protocol.submit(input, refs, key, signal)).toMatchObject({ state: 'submitted' });
    expect(JSON.parse(String(transport.mock.calls[0]![1]!.body))).toEqual({
      model,
      input: {
        prompt: 'test',
        ...(frames
          ? {
              media: [
                { type: 'first_frame', url: refs[first] },
                ...(mode === 'start_end' ? [{ type: 'last_frame', url: refs[last] }] : []),
              ],
            }
          : {}),
        ...(useVideo ? { media: [{ type: 'reference_video', url: refs[video] }] } : {}),
      },
      parameters: { duration: 2 },
    });
  },
);
it.each([
  ['RUNNING', 'processing'],
  ['PENDING', 'processing'],
  ['FAILED', 'failed'],
  ['CANCELED', 'failed'],
  ['UNKNOWN', 'unknown'],
])('handles %s without resubmitting', async (status, state) => {
  const { protocol, transport } = setup('wan3.0-video', submitted, {
    output: { ...output, task_status: status },
  });
  expect(await protocol.query('wan-task', key, signal)).toMatchObject({ state });
  expect(await protocol.query('another-id', key, signal)).toEqual({
    state: 'unknown',
    code: 'VIDEO_QUERY_IDENTITY_INVALID',
  });
  expect(transport.mock.calls.map(([, opts]) => opts!.method)).toEqual(['GET', 'GET']);
});
it('provides actionable diagnostics before reserving media for either video protocol', () => {
  const wan = setup('wan3.0-video', {}, {}).route;
  expect(diagnoseVideoParameters({ mode: 'full', prompt: 'test' }, wan)).toContain('参考素材');
  expect(
    diagnoseVideoParameters(
      {
        mode: 'video_ref',
        prompt: 'test',
        durationSeconds: 30,
        references: [{ assetId: video, mediaType: 'video' }],
      },
      wan,
    ),
  ).toContain('30 秒');
  const digital = setup(avatar, {}, {}).route;
  expect(
    diagnoseVideoParameters(decode(avatar, { ...portrait, generateAudio: true }), digital),
  ).toContain('上传的音频');
});

it('rejects invalid durations, mixed frames and unregistered model pairs', async () => {
  const model = 'wan3.0-video';
  const { protocol, transport, entry } = setup(model, submitted, { output });
  for (const durationSeconds of [1, 31])
    expect(
      await protocol.submit(
        { mode: 'text_to_video', prompt: 'test', durationSeconds },
        refs,
        key,
        signal,
      ),
    ).toMatchObject({ state: 'rejected' });
  expect(() =>
    decode(model, {
      mode: 'first_frame',
      prompt: 'test',
      firstFrame: { assetId: first },
      references: [{ assetId: last }],
    }),
  ).toThrow();
  expect(() => validateModelRouteEntry({ ...entry, rawModelId: 'happyhorse-1.0-t2v' })).toThrow(
    'ROUTE_INVALID',
  );
  expect(transport).not.toHaveBeenCalled();
});
const avatar = 'video-kling-v3-avatar';
const path = '/kling/v1/videos/avatar/image2video';
const portrait = {
  mode: 'avatar',
  prompt: '微笑',
  firstFrame: { assetId: first },
  references: [{ assetId: audio, mediaType: 'audio' }],
};
it('binds one authorized portrait and audio to the avatar-only submit and polling pair', async () => {
  const { protocol, transport } = setup(
    avatar,
    { code: 0, data: { task_id: 'task' } },
    {
      code: 0,
      data: {
        task_id: 'task',
        task_status: 'succeed',
        task_result: { videos: [{ url: output.video_url }] },
      },
    },
  );
  const token = JSON.stringify({ path, id: 'task' });
  expect(await protocol.submit(decode(avatar, portrait), refs, key, signal)).toEqual({
    state: 'submitted',
    upstreamTaskId: token,
  });
  expect(await protocol.query(token, key, signal)).toMatchObject({ state: 'returned' });
  expect(
    await protocol.query(
      JSON.stringify({ path: '/kling/v1/videos/image2video', id: 'task' }),
      key,
      signal,
    ),
  ).toMatchObject({ code: 'VIDEO_TASK_INVALID' });
  expect(transport.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    path,
    path + '/task',
  ]);
  expect(JSON.parse(String(transport.mock.calls[0]![1]!.body))).toEqual({
    image: refs[first],
    sound_file: refs[audio],
    mode: 'std',
    prompt: '微笑',
  });
});
it('rejects invalid avatar media and ordinary video options before a request', async () => {
  const { protocol, transport } = setup(avatar, {}, {});
  for (const patch of [
    { firstFrame: undefined },
    { lastFrame: { assetId: last } },
    { references: [] },
    { references: [{ assetId: first, mediaType: 'audio' }] },
    { references: [{ assetId: video, mediaType: 'video' }] },
    { references: [...portrait.references, ...portrait.references] },
  ])
    expect(() => decode(avatar, { ...portrait, ...patch })).toThrow();
  for (const patch of [{ durationSeconds: 5 }, { generateAudio: true }, { ratio: '1:1' }])
    expect(
      await protocol.submit(decode(avatar, { ...portrait, ...patch }), refs, key, signal),
    ).toMatchObject({ state: 'rejected' });
  expect(transport).not.toHaveBeenCalled();
});

it('checks verified per-kind and combined Wan durations, counting repeated slots but not re-probing them', async () => {
  const command: VideoJobCommand = {
    request: {
      requestId: randomUUID(),
      modelRef: 'onelink:video:wan3.0-video',
      expectedCapabilitiesVersion: 'v1',
      parameters: { mode: 'full', prompt: 'test', durationSeconds: 15 },
    },
    inputSnapshot: [
      { assetId: video, mediaType: 'video' },
      { assetId: audio, mediaType: 'audio' },
    ],
    inputObjects: {
      [video]: { key: 'clip', etag: 'video-etag' },
      [audio]: { key: 'sound', etag: 'audio-etag' },
    },
  };
  const media: NonNullable<Parameters<typeof checkWanMedia>[0]> = {
    sourceProbes: vi.fn(async () =>
      [video, audio].map((assetId) => ({
        assetId,
        state: 'succeeded' as const,
        etag: assetId === video ? 'video-etag' : 'audio-etag',
        probe: {
          durationSeconds: 15,
          hasVideo: assetId === video,
          hasAudio: assetId === audio,
          width: null,
          height: null,
          rotation: 0,
          sampleAspectRatio: '1:1',
          audioCodec: null,
          videoCodec: null,
          sampleRate: null,
          channels: null,
          fps: null,
          format: 'fixture',
        },
      })),
    ),
    createForBusiness: vi.fn(),
  };
  const check = () => checkWanMedia(media, 'owner', 'job', command, signal);
  await expect(check()).resolves.toBeUndefined();
  command.request.parameters.durationSeconds = 16;
  await expect(check()).rejects.toMatchObject({
    message: 'VIDEO_INPUT_INVALID',
    publicMessage: '万相参考视频和生成视频的总时长不能超过 30 秒',
  });
  command.request.parameters.durationSeconds = -1;
  await expect(check()).resolves.toBeUndefined();
  for (const mediaType of ['video', 'audio'] as const) {
    command.inputSnapshot.push({ assetId: mediaType === 'video' ? video : audio, mediaType });
    await expect(check()).rejects.toThrow('VIDEO_INPUT_INVALID');
    expect(vi.mocked(media.sourceProbes).mock.lastCall?.[1]).toHaveLength(2);
    command.inputSnapshot.pop();
  }
  command.inputObjects![video]!.etag = 'changed';
  await expect(check()).rejects.toThrow('VIDEO_INPUT_UNAVAILABLE');
  expect(media.createForBusiness).not.toHaveBeenCalled();
});
