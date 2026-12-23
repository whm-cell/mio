import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { VideoRequestParameters } from '../../src/generations/video/contracts.ts';
import { createVideoProtocol } from '../../src/integrations/onelink/video/index.ts';
import { customVideoTemplates } from '../../src/custom-providers/templates/video.ts';

const first = randomUUID();
const last = randomUUID();
const reference = randomUUID();
const refs = {
  [first]: 'https://media.fixture/first.png',
  [last]: 'https://media.fixture/last.png',
  [reference]: 'https://media.fixture/reference.mp4',
};

it.each(
  customVideoTemplates.flatMap((template) =>
    template.paramSpec.supportedModes.map((mode) => ({ template, mode })),
  ),
)(
  'encodes the declared $template.name / $mode without a OneLink model identity',
  async ({ template, mode }) => {
    const parameters: VideoRequestParameters = {
      mode,
      prompt: 'A frame containing [@hero]',
      durationSeconds: 8,
      ...(mode === 'first_frame' || mode === 'start_end' ? { firstFrame: { assetId: first } } : {}),
      ...(mode === 'last_frame' || mode === 'start_end' ? { lastFrame: { assetId: last } } : {}),
      ...(mode === 'video_ref' ? { references: [{ assetId: reference, mediaType: 'video' }] } : {}),
      ...(mode === 'full' ? { references: [{ assetId: first, mediaType: 'image' }] } : {}),
      ...(mode === 'reference_subjects'
        ? { subjects: [{ name: 'hero', images: [{ assetId: first }] }] }
        : {}),
    };
    const submitted =
      template.driver === 'kling-videos'
        ? { code: 0, data: { task_id: 'template-task' } }
        : template.driver === 'veo-videos'
          ? { name: 'operations/template-task' }
          : { id: 'template-task' };
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json(submitted));
    const protocol = createVideoProtocol(template, 'vendor/native-model', transport, {
      baseUrl: 'https://relay.fixture/version',
      authMode: 'token',
      allowLoopback: false,
    });
    expect(
      (await protocol.submit(parameters, refs, 'fixture-key', new AbortController().signal)).state,
    ).toBe('submitted');
    expect(transport).toHaveBeenCalledTimes(1);
    const [, options] = transport.mock.calls[0]!;
    expect(new Headers(options?.headers).get('authorization')).toBe('Token fixture-key');
    expect(options?.method).toBe('POST');
    expect(String(options?.body)).not.toContain('asset://');
    expect(template.paramSpec.parameters?.audioSettings).toEqual([]);
    expect(template.paramSpec.supportedModes).not.toContain('multiframe');
  },
);

it.each([4, 5, 6, 7, 8])(
  'admits and encodes custom Veo duration %s from the exact server template',
  async (durationSeconds) => {
    const template = customVideoTemplates.find(({ driver }) => driver === 'veo-videos')!;
    expect(template.paramSpec.parameters?.durations).toEqual([4, 5, 6, 7, 8]);
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ name: 'operations/duration-task' }));
    const protocol = createVideoProtocol(template, 'google/veo-3.1', transport, {
      baseUrl: 'https://veo.fixture/v1beta',
      authMode: 'bearer',
      allowLoopback: false,
    });
    expect(
      await protocol.submit(
        { mode: 'text_to_video', prompt: 'A bounded clip', durationSeconds },
        {},
        'fixture-key',
        new AbortController().signal,
      ),
    ).toEqual({ state: 'submitted', upstreamTaskId: '/operations/duration-task' });
    expect(JSON.parse(String(transport.mock.calls[0]![1]?.body))).toMatchObject({
      parameters: { durationSeconds },
    });
  },
);

it.each([3, 9])(
  'rejects custom Veo duration %s outside the server template before POST',
  async (durationSeconds) => {
    const template = customVideoTemplates.find(({ driver }) => driver === 'veo-videos')!;
    const transport = vi.fn<typeof fetch>();
    const protocol = createVideoProtocol(template, 'google/veo-3.1', transport, {
      baseUrl: 'https://veo.fixture/v1beta',
      authMode: 'bearer',
      allowLoopback: false,
    });
    expect(
      await protocol.submit(
        { mode: 'text_to_video', prompt: 'A bounded clip', durationSeconds },
        {},
        'fixture-key',
        new AbortController().signal,
      ),
    ).toEqual({
      state: 'rejected',
      code: 'VIDEO_INPUT_INVALID',
      publicMessage: `当前模型不支持 ${durationSeconds} 秒时长（可选：4、5、6、7、8 秒）`,
    });
    expect(transport).not.toHaveBeenCalled();
  },
);
