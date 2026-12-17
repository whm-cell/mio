import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { requireVideoParameters } from '../../src/generations/video/business.ts';
import {
  decodeVideoCreateRequest,
  videoRequestHash,
  VIDEO_MAX_PROMPT_CODEPOINTS,
} from '../../src/generations/video/contracts.ts';

const modelRef = `onelink:model:${randomUUID()}`;

function request(parameters: Record<string, unknown>, requestId = randomUUID()) {
  return decodeVideoCreateRequest({
    requestId,
    modelRef,
    expectedCapabilitiesVersion: 'cap-v1',
    parameters,
  });
}

describe('video request contract', () => {
  it('counts Unicode code points without expanding the prompt into an array', () => {
    const prompt = '😀'.repeat(VIDEO_MAX_PROMPT_CODEPOINTS);
    expect(request({ mode: 'text_to_video', prompt }).parameters.prompt).toBe(prompt);
    expect(() => request({ mode: 'text_to_video', prompt: `${prompt}😀` })).toThrowError(
      expect.objectContaining({
        code: 'VIDEO_INPUT_INVALID',
        publicMessage:
          '视频提示词共 5001 字，超出单次最高 5000 字上限（当前所选模型上限可能更低，请精简后重试）',
      }),
    );
  });

  it('explains missing or mixed media for each video mode', () => {
    const image = { assetId: randomUUID() };
    const subject = { name: '船长', images: [image] };
    for (const [parameters, publicMessage] of [
      [{ mode: 'text_to_video', durationSeconds: 0 }, '请设置大于 0 秒的视频时长或选择自动时长'],
      [{ mode: 'text_to_video', ratio: '' }, '请选择有效的视频比例'],
      [{ mode: 'text_to_video', resolution: '' }, '请选择有效的视频分辨率'],
      [
        { mode: 'reference_subjects', subjects: [{ ...subject, name: '  ' }] },
        '请填写参考主体名称',
      ],
      [
        { mode: 'full', multiShot: true },
        '多镜头仅支持文生视频或首帧生视频，请切换模式或关闭多镜头',
      ],
      [{ mode: 'first_frame' }, '首帧生视频需要 1 张首帧图，且不能同时传入尾帧或参考素材'],
      [{ mode: 'last_frame' }, '尾帧生视频需要 1 张尾帧图，且不能同时传入首帧或参考素材'],
      [
        { mode: 'start_end', firstFrame: image },
        '首尾帧生视频需要同时提供首帧和尾帧图片，且不能同时传入其他参考素材',
      ],
      [{ mode: 'text_to_video', references: [image] }, '文生视频模式不支持传入首尾帧或参考素材'],
      [{ mode: 'full', lastFrame: image }, '全能参考模式仅支持参考素材，不能同时传入首尾帧或主体'],
      [
        { mode: 'reference_subjects', subjects: [] },
        '参考主体模式需要提供主体参考图，且不能同时传入首尾帧或其他参考素材',
      ],
      [
        { mode: 'reference_subjects', subjects: [subject, { ...subject, name: ' 船长 ' }] },
        '参考主体名称不能重复',
      ],
      [
        { mode: 'reference_subjects', subjects: [{ ...subject, images: [] }] },
        '每个参考主体至少需要 1 张参考图',
      ],
      [
        {
          mode: 'reference_subjects',
          subjects: Array.from({ length: 17 }, (_, i) => ({ ...subject, name: String(i) })),
        },
        '参考主体数量（17 个）超出上限（最多 16 个）',
      ],
      [
        {
          mode: 'reference_subjects',
          subjects: [{ ...subject, images: Array.from({ length: 17 }, () => image) }],
        },
        '单个主体参考图数量（17 张）超出上限（最多 16 张）',
      ],
      [
        { mode: 'video_ref', references: [image] },
        '当前模式至少需要 1 个参考视频，且不能同时传入首尾帧或主体',
      ],
      [{ mode: 'video_edit' }, '当前模式至少需要 1 个参考视频，且不能同时传入首尾帧或主体'],
    ] as const)
      expect(() => request({ ...parameters, prompt: '航行' })).toThrowError(
        expect.objectContaining({ status: 400, code: 'VIDEO_INPUT_INVALID', publicMessage }),
      );
  });

  it('rejects unknown fields and mode-specific input residue', () => {
    expect(() =>
      decodeVideoCreateRequest({
        requestId: randomUUID(),
        modelRef,
        expectedCapabilitiesVersion: 'cap-v1',
        ownerId: randomUUID(),
        parameters: { mode: 'text_to_video', prompt: 'hello' },
      }),
    ).toThrowError(expect.objectContaining({ code: 'VIDEO_INPUT_INVALID' }));

    expect(() =>
      request({
        mode: 'first_frame',
        prompt: 'hello',
        firstFrame: { assetId: randomUUID() },
        references: [{ assetId: randomUUID(), mediaType: 'image' }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'VIDEO_INPUT_INVALID' }));
  });

  it('accepts full mode with omitted or empty references without rewriting the request', () => {
    const text = { mode: 'full', prompt: 'hello' };
    expect(request(text).parameters).toStrictEqual(text);
    const empty = { ...text, references: [] };
    expect(request(empty).parameters).toStrictEqual(empty);
  });

  it.each([
    { prompt: '' },
    { prompt: '   ' },
    { prompt: 'hello', firstFrame: { assetId: randomUUID() } },
  ])('rejects invalid full mode parameters %j', (parameters) => {
    expect(() => request({ mode: 'full', ...parameters })).toThrowError(
      expect.objectContaining({ status: 400, code: 'VIDEO_INPUT_INVALID' }),
    );
  });

  it('still requires visual media with Seedance 2.0 full mode audio references', () => {
    const model = 'doubao-seedance-2-0';
    const route = { ...legacyVideoRouteEntries([model])[0]!, requestDefaults: {}, outputSpec: {} };
    const { parameters } = request({
      mode: 'full',
      prompt: 'hello',
      references: [{ assetId: randomUUID(), mediaType: 'audio' }],
    });
    expect(() => requireVideoParameters(parameters, route, model)).toThrowError(
      expect.objectContaining({ status: 400, code: 'VIDEO_INPUT_INVALID' }),
    );
  });

  it('bounds total references across fields and retains input order in the request identity', () => {
    const references = Array.from({ length: 16 }, () => ({
      assetId: randomUUID(),
      mediaType: 'image',
      role: 'reference',
    }));
    const accepted = request({ mode: 'full', prompt: 'hello', references });
    expect(accepted.parameters.references).toHaveLength(16);
    expect(() =>
      request({
        mode: 'full',
        prompt: 'hello',
        references: [...references, { assetId: randomUUID(), mediaType: 'image' }],
      }),
    ).toThrowError(
      expect.objectContaining({
        code: 'VIDEO_INPUT_INVALID',
        publicMessage: '参考素材总数（17 个）超出上限（最多 16 个）',
      }),
    );
    expect(() =>
      request({
        mode: 'first_frame',
        prompt: 'hello',
        references,
        firstFrame: { assetId: randomUUID() },
      }),
    ).toThrowError(
      expect.objectContaining({
        code: 'VIDEO_INPUT_INVALID',
        publicMessage: '参考素材总数（17 个）超出上限（最多 16 个）',
      }),
    );

    const requestId = randomUUID();
    const parameters = { mode: 'full', prompt: 'hello', references: references.slice(0, 2) };
    const first = request(parameters, requestId);
    const sameOrder = request(structuredClone(parameters), requestId);
    const reversed = request(
      { ...parameters, references: parameters.references.toReversed() },
      requestId,
    );
    const hash = videoRequestHash(first);
    expect(videoRequestHash(sameOrder)).toBe(hash);
    expect(videoRequestHash(reversed)).not.toBe(hash);
  });

  it.each([
    [undefined, 'd07ca2e2c1ddf66382a1d50dd695b1f2bb9189e3850906494383b00789a116f4'],
    [true, '249348d3bcb5ab084258204f84e224cf76cf81f557d74b84692d79b49f112183'],
    [false, 'a04b1a370cbf1ddb4da095bc4bd217840b4450175628baf69050ea7e130d7bdd'],
  ])('keeps persisted request hash bytes for generateAudio=%s', (generateAudio, hash) => {
    const decoded = decodeVideoCreateRequest({
      parameters: {
        prompt: 'Sail past the reeds.',
        ...(generateAudio !== undefined ? { generateAudio } : {}),
        durationSeconds: 8,
        ratio: '16:9',
        mode: 'text_to_video',
      },
      expectedCapabilitiesVersion: 'cap-v1',
      modelRef: 'onelink:model:00000000-0000-4000-8000-000000000036',
      requestId: '00000000-0000-4000-8000-000000000032',
    });
    expect(videoRequestHash(decoded)).toBe(hash);
  });

  it('requires an explicitly typed video reference for video reference modes', () => {
    expect(() =>
      request({
        mode: 'video_edit',
        prompt: 'edit this',
        references: [{ assetId: randomUUID(), mediaType: 'image' }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'VIDEO_INPUT_INVALID' }));
    expect(
      request({
        mode: 'video_edit',
        prompt: 'edit this',
        references: [{ assetId: randomUUID(), mediaType: 'video' }],
      }).parameters.mode,
    ).toBe('video_edit');
  });
});
