import { createLogger } from '@mio/foundation/logging';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { mediaProtocols, mediaTemplateSeeds } from '../../src/admin/media-protocols.ts';
import { createGenerationAdmission } from '../../src/generations/image/admission.ts';
import { IMAGE_MAX_MESSAGE_BYTES } from '../../src/generations/image/contracts.ts';
import type {
  GenerationRequest,
  ImageBusinessHistory,
} from '../../src/generations/image/execution.ts';
import type { ModelRouteInput } from '../../src/providers/contracts.ts';
import { validateModelRouteEntry } from '../../src/providers/onelink/router.ts';
import {
  bindImageSceneFixture,
  findFixtureRoute,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { generationFixture } from './fixture.ts';

const target = { kind: 'scene', sceneKey: 'image.inpaint' } as const;
const primary = 'scene-inpaint-primary (代理)';
const backup = 'scene-inpaint-backup';
const scope =
  '\n\n严格仅在蒙版透明区域内执行上述修改，使修改内容在尺寸、透视、光影与材质上和原图自然协调；蒙版外的所有区域（包括画面的其他人物、视角与背景）必须与原图保持完全一致，不得改动。';
const sourcePixels = Buffer.from([10, 20, 30, 0, 40, 50, 60, 255]);
const maskPixels = Buffer.from([255, 255, 255, 0, 0, 0, 0, 255]);

async function addMaskedSource(f: Awaited<ReturnType<typeof generationFixture>>) {
  const png = await sharp(sourcePixels, { raw: { width: 2, height: 1, channels: 4 } })
    .png()
    .toBuffer();
  return f.addImageSource(png);
}

async function expectMaskedForm(form: FormData, prompt: string) {
  expect(form.get('input_fidelity')).toBe('high');
  expect(form.get('prompt')).toBe(prompt + scope);
  for (const [field, pixels] of [
    ['image', sourcePixels],
    ['mask', maskPixels],
  ] as const) {
    const bytes = Buffer.from(await (form.get(field) as File).arrayBuffer());
    expect(await sharp(bytes).raw().toBuffer()).toEqual(pixels);
  }
}

const gpt = findFixtureRoute('gpt-image-2', 'image.generate');
const generateOnly = {
  ...gpt,
  editPath: null,
  paramSpec: {
    ...gpt.paramSpec,
    supportedOperations: ['generate'],
    maxReferenceImages: 0,
    allowedInputImageTypes: [],
    allowMaskPng: false,
  },
};
const asyncGpt = {
  ...gpt,
  queryPathTemplate: '/v1/images/tasks/{task_id}',
  paramSpec: {
    ...gpt.paramSpec,
    async: { operations: ['generate', 'edit'], maxQueries: 2, maxAgeSeconds: 60 },
  },
};

it('redacts unsafe identifiers only in the serialized scene fallback event', () => {
  const sink = vi.fn<(line: string) => void>();
  const logger = createLogger('app', 'generation-executor', sink);
  const jobId = randomUUID();
  const context = {
    jobId,
    sceneKey: target.sceneKey,
    fromModelId: 'https://fixture.invalid/?signature=private',
    toModelId: 'fixture\nprivate',
    errorCode: 'IMAGE_LIMITED',
  };
  logger.warn('IMAGE_SCENE_FALLBACK', context);
  logger.warn('OTHER_EVENT', context);
  expect(JSON.parse(sink.mock.calls[0]![0])).toMatchObject({
    jobId,
    sceneKey: target.sceneKey,
    fromModelId: '[redacted]',
    toModelId: '[redacted]',
  });
  expect(sink.mock.calls[1]![0]).not.toMatch(/sceneKey|fromModelId|toModelId/);
  expect(sink.mock.calls.map(([line]) => line).join('')).not.toContain('private');
});

async function configureScene(
  f: Awaited<ReturnType<typeof generationFixture>>,
  routes: readonly ModelRouteInput[] = [
    { ...generateOnly, rawModelId: primary },
    { ...gpt, rawModelId: backup },
  ],
  sceneKey: string = target.sceneKey,
) {
  await bindImageSceneFixture(f.pool, f.provider, sceneKey, routes, 4);
}

function history(): ImageBusinessHistory {
  return {
    displayPrompt: null,
    context: { projectId: randomUUID(), contextType: 'drama_subject', contextId: randomUUID() },
    sourceLabel: '局部重绘',
    sourceSnapshot: { name: 'fixture-subject' },
  };
}

async function storedJob(f: Awaited<ReturnType<typeof generationFixture>>, id: string) {
  const { rows } = await f.pool.query<{
    command: GenerationRequest;
    admitted: Record<string, unknown>;
    snapshot: Record<string, unknown> | null;
    route_snapshot: GenerationRequest['route'];
    async_max_queries: number | null;
    async_deadline: Date | null;
  }>(
    `SELECT j.command,j.admitted,e.snapshot,j.route_snapshot,j.async_max_queries,j.async_deadline
      FROM mio_image_jobs j JOIN mio_image_executions e ON e.job_id=j.id WHERE j.id=$1`,
    [id],
  );
  return rows[0]!;
}

it('writes the registered scene label and scene identity for workbench history', async () => {
  const f = await generationFixture();
  try {
    await configureScene(f);
    const source = await addMaskedSource(f);
    const admit = createGenerationAdmission(f.store, f.objects.head, () => f.provider);
    const parameters = {
      prompt: 'fixture edit',
      size: '1024x1024',
      imageAssetId: source.assetId,
      maskAssetId: source.assetId,
    };
    const { jobId } = await admit(f.actor, randomUUID(), target, parameters, undefined, history());
    // Exercise the history writer independently of the workbench HTTP scene allowlist.
    await f.pool.query(
      `UPDATE mio_image_jobs SET command=(command - 'history') || '{"source":"workbench"}'::jsonb WHERE id=$1`,
      [jobId],
    );
    const service = await f.start();
    await vi.waitFor(async () => {
      expect(await service.getImage(f.actor, jobId)).toMatchObject({ status: 'completed' });
    });
    const { rows } = await f.pool.query(
      "SELECT display_name,source_snapshot FROM mio_asset_history WHERE business_task_id=$1 AND context_type='workbench'",
      [jobId],
    );
    expect(rows).toEqual([
      {
        display_name: expect.stringContaining('局部涂抹重绘'),
        source_snapshot: {
          sceneKey: target.sceneKey,
          parameters: {
            prompt: parameters.prompt,
            size: parameters.size,
            imageAssetIds: [source.assetId],
          },
        },
      },
    ]);
  } finally {
    await f.close();
  }
});

it('freezes a hidden scene, reads a shared source and mask once, and replays after binding changes', async () => {
  const f = await generationFixture(undefined, { discover: false });
  try {
    await configureScene(f);
    const {
      rows: [model],
    } = await f.pool.query<{ model_key: string }>(
      'SELECT model_key FROM mio_provider_catalog_models WHERE raw_model_id=$1',
      [primary],
    );
    const source = await addMaskedSource(f);
    const badMask = await f.addImageSource(f.bytes, 'image/jpeg');
    const admit = createGenerationAdmission(f.store, f.objects.head, () => f.provider);
    const settings = { prompt: 'fixture scene prompt', size: '1024x1024', n: 1 };
    const jobHistory = history();
    const requestId = randomUUID();
    const input = { ...settings, imageAssetId: source.assetId, maskAssetId: source.assetId };
    await expect(
      admit(
        f.actor,
        randomUUID(),
        target,
        { ...settings, imageAssetId: source.assetId },
        undefined,
        jobHistory,
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: 'IMAGE_INPUT_INVALID',
      publicMessage: '局部重绘需要提供编辑蒙版',
    });
    await expect(
      admit(
        f.actor,
        randomUUID(),
        target,
        {
          ...input,
          operation: 'outpaint',
          geometry: { left: 16, top: 0, right: 0, bottom: 0 },
        },
        undefined,
        jobHistory,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'IMAGE_INPUT_INVALID' });
    await expect(
      admit(f.actor, randomUUID(), `onelink:model:${model!.model_key}`, input),
    ).rejects.toMatchObject({
      status: 409,
      code: 'MODEL_HIDDEN',
    });
    await expect(
      admit(
        f.actor,
        randomUUID(),
        target,
        {
          ...settings,
          imageAssetId: badMask.assetId,
          maskAssetId: badMask.assetId,
        },
        undefined,
        jobHistory,
      ),
    ).rejects.toMatchObject({
      status: 404,
      code: 'ASSET_NOT_FOUND',
      publicMessage: '局部重绘蒙版必须为 PNG 格式',
    });
    expect(f.objects.head).not.toHaveBeenCalled();

    const inputReads = vi.spyOn(f.store, 'imageInputs');
    const accepted = await admit(f.actor, requestId, target, input, undefined, jobHistory);
    expect(inputReads.mock.calls).toEqual([[f.actor.userId, [source.assetId]]]);
    expect(vi.mocked(f.objects.head).mock.calls.map(([key]) => key)).toEqual([source.key]);
    const row = await storedJob(f, accepted.jobId);
    expect(row.command.sceneRouting).toMatchObject({
      sceneKey: target.sceneKey,
      sceneRevision: 4,
      candidateIndex: 0,
      candidates: [primary, backup].map((modelId) => ({
        modelId,
        input: {
          model: modelId,
          operation: 'edit',
          size: settings.size,
          n: settings.n,
        },
      })),
    });
    expect(row.command.input).toMatchObject({
      ...settings,
      operation: 'edit',
      image: { assetId: source.assetId, etag: source.etag, contentType: 'image/png' },
      mask: { assetId: source.assetId, etag: source.etag, contentType: 'image/png' },
    });
    expect(row.command.route).toEqual(row.route_snapshot);
    expect(row.route_snapshot).toMatchObject({
      editPath: '/v1/images/edits',
      paramSpec: {
        supportedOperations: ['generate', 'edit'],
        maxReferenceImages: 1,
        allowMaskPng: true,
      },
    });
    expect(row.admitted).toMatchObject({
      providerKind: 'onelink',
      modelId: primary,
      modelKey: model!.model_key,
      operation: 'image.edit',
    });
    expect(JSON.stringify([row.command, row.admitted])).not.toMatch(
      /ciphertext|masterKeyId|initial-image-key/,
    );
    expect(Object.keys(row.snapshot!).sort()).toEqual([
      'credential',
      'credentialVersion',
      'providerConfigId',
      'providerKind',
    ]);

    await f.pool.query(
      "UPDATE mio_provider_scene_bindings SET enabled=false,revision=5 WHERE scene_key='image.inpaint'",
    );
    await f.pool.query(
      "DELETE FROM mio_provider_scene_binding_models WHERE scene_key='image.inpaint'",
    );
    const service = await f.start();
    const replay = await service.createBusinessImage(f.actor, requestId, target, input, jobHistory);
    expect(replay.jobId).toBe(accepted.jobId);
    await expect
      .poll(async () => (await service.getImage(f.actor, accepted.jobId)).status)
      .toBe('completed');
    expect(f.transport).toHaveBeenCalledOnce();
    expect(new URL(String(f.transport.mock.calls[0]![0])).pathname).toBe('/v1/images/edits');
    const form = f.transport.mock.calls[0]![1]?.body as FormData;
    expect(form.get('model')).toBe(primary);
    expect(form.get('size')).toBe(input.size);
    await expectMaskedForm(form, settings.prompt);
    expect(f.objects.readImage).toHaveBeenCalledOnce();
    expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(
      f.stored.get(source.key)!.bytes,
    );
    const output = vi.mocked(f.objects.putImage!).mock.calls[0]![1];
    expect(await sharp(output).raw().toBuffer()).toEqual(
      Buffer.from([119, 153, 187, 255, 40, 50, 60, 255]),
    );
  } finally {
    await f.close();
  }
});

it('persists an invalid inpaint mask explanation before submitting to any candidate', async () => {
  const f = await generationFixture();
  try {
    await configureScene(f);
    const source = await f.addImageSource();
    const service = await f.start();
    const job = await service.createBusinessImage(
      f.actor,
      randomUUID(),
      target,
      { prompt: '局部重绘', imageAssetId: source.assetId, maskAssetId: source.assetId },
      history(),
    );
    await expect
      .poll(() => service.getImage(f.actor, job.jobId))
      .toMatchObject({
        status: 'rejected',
        errorCode: 'IMAGE_INPUT_INVALID',
        errorMessage: '编辑蒙版或原图尺寸无效，请重新绘制蒙版后重试',
      });
    expect(f.transport).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it('rejects maskless protocols before reading assets or submitting a job, even with edit flags', async () => {
  const f = await generationFixture();
  try {
    const routes = ['doubao-seedream-4.5', 'image-kling-v3', 'image-vidu-q2'].map((id) => {
      const route = findFixtureRoute(id, 'image.generate');
      return {
        ...route,
        paramSpec: {
          ...route.paramSpec,
          supportedOperations: ['generate', 'edit'],
          allowMaskPng: true,
        },
      };
    });
    await configureScene(f, [
      ...routes,
      { ...asyncGpt, paramSpec: { ...asyncGpt.paramSpec, requiresAsync: true } },
    ]);
    const service = await f.start();
    const image = await addMaskedSource(f);
    const requestId = randomUUID();
    await expect(
      service.createBusinessImage(
        f.actor,
        requestId,
        target,
        {
          prompt: 'preserve the mask',
          imageAssetId: image.assetId,
          maskAssetId: image.assetId,
        },
        history(),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'IMAGE_OPERATION_UNSUPPORTED' });
    expect(await service.findImage(f.actor, requestId)).toBeNull();
    expect(f.objects.head).not.toHaveBeenCalled();
    expect(f.transport).not.toHaveBeenCalled();
    expect(f.asyncTransport.submit).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it('drops only incompatible declarations and preserves the requested edit parameters', async () => {
  const f = await generationFixture();
  try {
    await configureScene(f, [
      {
        ...gpt,
        rawModelId: primary,
        paramSpec: { ...gpt.paramSpec, allowedSizes: ['1024x1024'], allowCustomDimensions: false },
      },
      { ...gpt, rawModelId: backup },
    ]);
    const [image, mask] = await Promise.all([f.addImageSource(), addMaskedSource(f)]);
    const input = {
      prompt: 'keep wire size',
      imageAssetId: image.assetId,
      maskAssetId: mask.assetId,
    };
    const admit = createGenerationAdmission(f.store, f.objects.head, () => f.provider);
    await expect(
      admit(
        f.actor,
        randomUUID(),
        target,
        { ...input, geometry: { left: 1, top: 0, right: 0, bottom: 0 } },
        undefined,
        history(),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'IMAGE_OPERATION_UNSUPPORTED' });
    await expect(
      admit(
        f.actor,
        randomUUID(),
        target,
        { ...input, size: 'invalid-size' },
        undefined,
        history(),
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: 'IMAGE_OPERATION_UNSUPPORTED',
      publicMessage: '当前场景没有模型支持这组参数，请调整尺寸、比例或参考图',
    });
    expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rows).toEqual([]);
    vi.mocked(f.objects.head).mockClear();
    const job = await admit(
      f.actor,
      randomUUID(),
      target,
      { ...input, size: '1536x1024' },
      undefined,
      history(),
    );
    expect(
      vi
        .mocked(f.objects.head)
        .mock.calls.map(([key]) => key)
        .sort(),
    ).toEqual([image.key, mask.key].sort());
    expect((await storedJob(f, job.jobId)).command.sceneRouting).toMatchObject({
      candidateIndex: 0,
      candidates: [{ modelId: backup, input: { size: '1536x1024' } }],
    });
  } finally {
    await f.close();
  }
});

it('filters scene candidates by reference format while keeping the PNG mask independent', async () => {
  const f = await generationFixture();
  try {
    await configureScene(f, [
      {
        ...gpt,
        rawModelId: primary,
        paramSpec: { ...gpt.paramSpec, allowedInputImageTypes: ['image/webp'] },
      },
      {
        ...gpt,
        rawModelId: backup,
        paramSpec: { ...gpt.paramSpec, allowedInputImageTypes: ['image/jpeg'] },
      },
    ]);
    const mask = await addMaskedSource(f);
    const jpeg = await f.addImageSource(await sharp(f.bytes).jpeg().toBuffer(), 'image/jpeg');
    const admit = createGenerationAdmission(f.store, f.objects.head, () => f.provider);
    const select = (imageAssetId: string) =>
      admit(
        f.actor,
        randomUUID(),
        target,
        { prompt: 'change masked area', imageAssetId, maskAssetId: mask.assetId },
        undefined,
        history(),
      );
    await expect(select(mask.assetId)).rejects.toMatchObject({
      status: 400,
      code: 'IMAGE_INPUT_INVALID',
    });
    expect(f.objects.head).not.toHaveBeenCalled();
    const job = await select(jpeg.assetId);
    expect((await storedJob(f, job.jobId)).command).toMatchObject({
      sceneRouting: { candidates: [{ modelId: backup }] },
      input: {
        model: backup,
        image: { assetId: jpeg.assetId, contentType: 'image/jpeg' },
        mask: { assetId: mask.assetId, contentType: 'image/png' },
      },
    });
  } finally {
    await f.close();
  }
});

it('stores a long prompt once across six candidates and restores each fallback’s own options', async () => {
  const f = await generationFixture();
  try {
    const ids = Array.from({ length: 6 }, (_, index) => `bounded-inpaint-${index}`);
    const tiers = ['small', 'medium', 'large', 'small', 'medium', 'large'];
    const sizes = ['1024x1024', '1536x1536', '2048x2048', '1024x1024', '1536x1536', '2048x2048'];
    await configureScene(
      f,
      ids.map((rawModelId, index) => ({
        ...gpt,
        rawModelId,
        paramSpec: {
          ...gpt.paramSpec,
          allowedSizes: [tiers[index]],
          allowedAspectRatios: ['1:1'],
          resolutionSizeMap: { [tiers[index]!]: { '1:1': sizes[index] } },
        },
        requestDefaults: { ...gpt.requestDefaults, defaultSize: tiers[index]! },
      })),
    );
    const asset = await addMaskedSource(f);
    const prompt = '涂'.repeat(8000);
    const admit = createGenerationAdmission(f.store, f.objects.head, () => f.provider);
    const { jobId } = await admit(
      f.actor,
      randomUUID(),
      target,
      {
        prompt,
        imageAssetId: asset.assetId,
        maskAssetId: asset.assetId,
        aspect_ratio: '1:1',
      },
      undefined,
      history(),
    );
    const before = (await storedJob(f, jobId)).command;
    expect(before.sceneRouting?.candidates).toHaveLength(6);
    const serialized = JSON.stringify(before);
    expect(serialized.split(prompt)).toHaveLength(2);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(IMAGE_MAX_MESSAGE_BYTES);
    expect(vi.mocked(f.objects.head).mock.calls.map(([key]) => key)).toEqual([asset.key]);
    f.transport
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    const service = await f.start();
    await expect
      .poll(() => service.getImage(f.actor, jobId))
      .toMatchObject({ status: 'completed' });
    const sent = f.transport.mock.calls.map(([, options]) => options?.body as FormData);
    expect(sent.map((form) => form.get('model'))).toEqual(ids.slice(0, 3));
    expect(sent.map((form) => form.get('size'))).toEqual(sizes.slice(0, 3));
    for (const form of sent) await expectMaskedForm(form, prompt);
    const after = (await storedJob(f, jobId)).command;
    expect(after.input).not.toHaveProperty('input_fidelity');
    expect(after).toMatchObject({
      sceneRouting: { candidateIndex: 2 },
      input: {
        model: ids[2],
        prompt,
        size: tiers[2],
        image: before.input.image,
        mask: before.input.mask,
      },
    });
    expect(Buffer.byteLength(JSON.stringify(after), 'utf8')).toBeLessThanOrEqual(
      IMAGE_MAX_MESSAGE_BYTES,
    );
  } finally {
    await f.close();
  }
});

it('clears stale image errors on scene fallback and keeps only the final refusal', async () => {
  const f = await generationFixture();
  try {
    await configureScene(f);
    const image = await addMaskedSource(f);
    const admit = createGenerationAdmission(f.store, f.objects.head, () => f.provider);
    const { jobId } = await admit(
      f.actor,
      randomUUID(),
      target,
      {
        prompt: 'scene fallback',
        imageAssetId: image.assetId,
        maskAssetId: image.assetId,
      },
      undefined,
      history(),
    );
    await f.pool.query(
      "UPDATE mio_image_jobs SET error_code='IMAGE_LIMITED',error_message='stale' WHERE id=$1",
      [jobId],
    );
    let nextAdmission: Awaited<ReturnType<typeof f.store.imageGet>> | undefined;
    f.transport
      .mockResolvedValueOnce(Response.json({ message: 'first refusal' }, { status: 429 }))
      .mockImplementationOnce(async () => {
        nextAdmission = await f.store.imageGet(f.actor.userId, jobId);
        return Response.json({ message: 'final refusal' }, { status: 422 });
      });
    const service = await f.start();
    await expect
      .poll(() => service.getImage(f.actor, jobId))
      .toMatchObject({
        status: 'rejected',
        errorCode: 'IMAGE_REJECTED',
        errorMessage: 'final refusal',
      });
    expect(nextAdmission).toMatchObject({
      status: 'accepted',
      errorCode: null,
      errorMessage: null,
    });
    expect(f.transport).toHaveBeenCalledTimes(2);
  } finally {
    await f.close();
  }
});

it.each([
  [429, {}, 'IMAGE_LIMITED'],
  [
    404,
    { error: { code: 'model_not_found', message: 'fixture-private-upstream-body' } },
    'IMAGE_MODEL_NOT_FOUND',
  ],
] as const)(
  'advances from upstream %s and verifies only the frozen fallback',
  async (status, body, errorCode) => {
    const f = await generationFixture();
    const logs = vi.spyOn(process.stderr, 'write');
    try {
      await configureScene(f);
      const image = await addMaskedSource(f);
      f.transport.mockResolvedValueOnce(
        Response.json(body, {
          status,
          headers: { 'x-request-id': 'fixture-private-upstream-request' },
        }),
      );
      const service = await f.start();
      const { jobId } = await service.createBusinessImage(
        f.actor,
        randomUUID(),
        target,
        {
          prompt: 'fixture-private-prompt',
          imageAssetId: image.assetId,
          maskAssetId: image.assetId,
        },
        history(),
      );
      await expect
        .poll(async () => (await service.getImage(f.actor, jobId)).status)
        .toBe('completed');
      const calls = f.transport.mock.calls.map(([, options]) => options?.body as FormData);
      expect(calls.map((form) => form.get('model'))).toEqual([primary, backup]);
      expect(calls.every((form) => form.get('mask') instanceof File)).toBe(true);
      const row = await storedJob(f, jobId);
      expect(row.command.sceneRouting?.candidateIndex).toBe(1);
      expect(row.command.input.model).toBe(backup);
      expect(row.route_snapshot).toEqual(row.command.sceneRouting?.candidates[1]?.route);
      expect(row.admitted).toMatchObject({ modelId: backup });
      expect(row.snapshot).toBeNull();
      await expect
        .poll(
          async () =>
            (
              await f.pool.query(
                'SELECT raw_model_id,verification_status FROM mio_provider_model_verifications',
              )
            ).rows,
        )
        .toEqual([{ raw_model_id: backup, verification_status: 'verified' }]);
      const logged = logs.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('"event":"IMAGE_SCENE_FALLBACK"'));
      expect(logged).toHaveLength(1);
      expect(JSON.parse(logged[0]!)).toEqual({
        timestamp: expect.any(String),
        level: 'warn',
        service: 'app',
        component: 'generation-executor',
        event: 'IMAGE_SCENE_FALLBACK',
        jobId,
        sceneKey: target.sceneKey,
        fromModelId: primary,
        toModelId: backup,
        httpStatus: status,
        errorCode,
      });
    } finally {
      logs.mockRestore();
      await f.close();
    }
  },
);

it.each([
  ['bare 503', () => new Response(null, { status: 503 }), 'unknown', 'IMAGE_SUBMISSION_UNKNOWN'],
  ['bare 404', () => new Response(null, { status: 404 }), 'unknown', 'IMAGE_SUBMISSION_UNKNOWN'],
  ['bad input', () => new Response(null, { status: 400 }), 'rejected', 'IMAGE_REJECTED'],
  ['unprocessable input', () => new Response(null, { status: 422 }), 'rejected', 'IMAGE_REJECTED'],
  ['bad credential', () => new Response(null, { status: 401 }), 'rejected', 'IMAGE_AUTH'],
  ['denied credential', () => new Response(null, { status: 403 }), 'rejected', 'IMAGE_AUTH'],
  ['incomplete success receipt', () => Response.json({}), 'unknown', 'IMAGE_SUBMISSION_UNKNOWN'],
  [
    'network loss',
    () => {
      throw new Error('connection lost');
    },
    'unknown',
    'IMAGE_SUBMISSION_UNKNOWN',
  ],
  [
    'network timeout',
    () => {
      throw new DOMException('timed out', 'TimeoutError');
    },
    'unknown',
    'IMAGE_SUBMISSION_UNKNOWN',
  ],
] as const)('does not submit a fallback after %s', async (_name, response, status, errorCode) => {
  const f = await generationFixture();
  try {
    await configureScene(f);
    const image = await addMaskedSource(f);
    f.transport.mockImplementationOnce(async () => response());
    const service = await f.start();
    const { jobId } = await service.createBusinessImage(
      f.actor,
      randomUUID(),
      target,
      {
        prompt: 'single dispatch',
        imageAssetId: image.assetId,
        maskAssetId: image.assetId,
      },
      history(),
    );
    await expect.poll(() => service.getImage(f.actor, jobId)).toMatchObject({ status, errorCode });
    expect(f.transport).toHaveBeenCalledOnce();
    expect((f.transport.mock.calls[0]![1]?.body as FormData).get('mask')).toBeInstanceOf(File);
    expect((await storedJob(f, jobId)).command.sceneRouting?.candidateIndex).toBe(0);
  } finally {
    await f.close();
  }
});

const upscale = { kind: 'scene', sceneKey: 'image.smart_upscale' } as const;

function geminiRoute(rawModelId: string) {
  const rule = mediaProtocols.find((item) => item.modelIds.includes(rawModelId))!;
  const seed = mediaTemplateSeeds.find((item) => item.template_key === rule.templateKey)!;
  return validateModelRouteEntry({ ...seed.route_template, rawModelId });
}

const flash = geminiRoute('gemini-2.5-flash-image');
const pro = geminiRoute('gemini-3-pro-image-preview');
const preview = geminiRoute('gemini-3.1-flash-image-preview');

it.each([
  { first: gpt, second: flash, size: '3K', expected: [gpt] },
  { first: gpt, second: pro, size: '3K', expected: [gpt] },
  { first: pro, second: gpt, size: '3K', expected: [gpt] },
  { first: gpt, second: preview, size: '3K', expected: [gpt] },
  { first: pro, second: preview, size: '2K', expected: [pro, preview] },
])(
  'freezes only compatible $size candidates for $first.rawModelId then $second.rawModelId',
  async ({ first, second, size, expected }) => {
    const f = await generationFixture();
    try {
      await configureScene(f, [first, second], upscale.sceneKey);
      const { assetId } = await f.addImageSource();
      const admit = createGenerationAdmission(f.store, f.objects.head, () => f.provider);
      const { jobId } = await admit(
        f.actor,
        randomUUID(),
        upscale,
        { prompt: 'upscale', imageAssetId: assetId, size },
        undefined,
        'workbench',
      );
      expect((await storedJob(f, jobId)).command).toMatchObject({
        input: { model: expected[0]!.rawModelId, size },
        sceneRouting: {
          candidateIndex: 0,
          candidates: expected.map(({ rawModelId }) => ({ modelId: rawModelId, input: { size } })),
        },
      });
    } finally {
      await f.close();
    }
  },
);

it.each([
  { model: flash, sizes: ['2K', '3K', '4K'] },
  { model: pro, sizes: ['3K'] },
  { model: preview, sizes: ['3K'] },
])(
  'rejects unsupported upscale tiers for $model.rawModelId before asset lookup',
  async ({ model, sizes }) => {
    const f = await generationFixture();
    try {
      await configureScene(f, [model], upscale.sceneKey);
      const { assetId } = await f.addImageSource();
      const lookup = vi.spyOn(f.store, 'imageInputs');
      const admit = createGenerationAdmission(f.store, f.objects.head, () => f.provider);
      for (const size of sizes) {
        await expect(
          admit(
            f.actor,
            randomUUID(),
            upscale,
            { prompt: 'upscale', imageAssetId: assetId, size },
            undefined,
            'workbench',
          ),
        ).rejects.toMatchObject({ status: 409, code: 'IMAGE_OPERATION_UNSUPPORTED' });
      }
      expect(lookup).not.toHaveBeenCalled();
      expect(f.objects.head).not.toHaveBeenCalled();
      expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rows).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

it('enables native async per upscale candidate and skips a declaration without its default transport', async () => {
  const f = await generationFixture(undefined, { discover: false });
  try {
    const scene = { kind: 'scene', sceneKey: 'image.smart_upscale' } as const;
    const klingFixture = findFixtureRoute('image-kling-v3', 'image.generate');
    const kling = {
      ...klingFixture,
      paramSpec: {
        ...klingFixture.paramSpec,
        maxReferenceImages: 0,
        allowedInputImageTypes: [],
        allowGenerateReferences: false,
      },
      requestDefaults: {},
    };
    const omni = {
      ...findFixtureRoute('image-kling-v3-omni', 'image.generate'),
      paramSpec: { ...kling.paramSpec, requiresAsync: false, allowedAspectRatios: ['1:1'] },
      requestDefaults: {},
    };
    const viduFixture = findFixtureRoute('image-vidu-q2', 'image.generate');
    const vidu = {
      ...viduFixture,
      rawModelId: 'image-vidu-upscale',
      paramSpec: {
        ...viduFixture.paramSpec,
        requiresAsync: false,
        allowedSizes: ['1080p'],
        maxReferenceImages: 0,
        allowedInputImageTypes: [],
        allowGenerateReferences: false,
      },
    };
    const unsupported = {
      ...asyncGpt,
      rawModelId: 'upscale-unsupported-async',
      paramSpec: { ...asyncGpt.paramSpec, allowedSizes: ['2K'], requiresAsync: true },
    };
    await configureScene(f, [unsupported, kling, omni, vidu], scene.sceneKey);
    f.transport
      .mockResolvedValueOnce(Response.json({}, { status: 429 }))
      .mockResolvedValueOnce(Response.json({}, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ task_id: 'fixture-vidu-task' }));
    const service = await f.start({ transport: f.transport });
    const source = await f.addImageSource();
    const parameters = {
      prompt: 'upscale a source asynchronously',
      size: '2K',
      aspect_ratio: '16:9',
      imageAssetId: source.assetId,
    } as const;
    const jobHistory = history();
    const { jobId } = await service.createBusinessImage(
      f.actor,
      randomUUID(),
      scene,
      parameters,
      jobHistory,
    );
    await expect
      .poll(() => service.getImage(f.actor, jobId))
      .toMatchObject({ status: 'submitted' });
    const row = await storedJob(f, jobId);
    expect(row.command.sceneRouting).toMatchObject({
      sceneKey: scene.sceneKey,
      candidateIndex: 2,
      candidates: [kling, omni, vidu].map(({ rawModelId, driver }) => ({
        modelId: rawModelId,
        route: { driver },
        input: { model: rawModelId, operation: 'generate', async: true },
      })),
    });
    expect(row.command.input).not.toHaveProperty('mask');
    expect(row.command.input.images?.map(({ assetId }) => assetId)).toEqual([source.assetId]);
    const submissions = f.transport.mock.calls.filter(([, options]) => options?.method === 'POST');
    expect(submissions.map(([url]) => new URL(String(url)).pathname)).toEqual([
      kling.submitPath,
      omni.submitPath,
      vidu.submitPath,
    ]);
    const encoded = f.bytes.toString('base64');
    expect(submissions.map(([, options]) => JSON.parse(String(options?.body)))).toEqual([
      {
        model_name: kling.rawModelId,
        prompt: parameters.prompt,
        n: 1,
        resolution: '2k',
        aspect_ratio: '16:9',
        image: encoded,
      },
      {
        model_name: omni.rawModelId,
        prompt: parameters.prompt,
        n: 1,
        resolution: '2k',
        image_list: [{ image: encoded }],
      },
      {
        model: vidu.rawModelId,
        prompt: parameters.prompt,
        resolution: '2K',
        images: 'data:image/png;base64,' + encoded,
      },
    ]);

    await f.pool.query(
      'DELETE FROM mio_provider_scene_binding_models WHERE scene_key=$1 AND priority>0',
      [scene.sceneKey],
    );
    const rejectedId = randomUUID();
    await expect(
      service.createBusinessImage(f.actor, rejectedId, scene, parameters, jobHistory),
    ).rejects.toMatchObject({ status: 409, code: 'IMAGE_OPERATION_UNSUPPORTED' });
    expect(await service.findImage(f.actor, rejectedId)).toBeNull();
  } finally {
    await f.close();
  }
});

it('does not change a model after an async task is submitted and its query fails', async () => {
  const f = await generationFixture();
  try {
    await configureScene(f, [
      { ...asyncGpt, rawModelId: primary },
      { ...asyncGpt, rawModelId: backup },
    ]);
    const image = await addMaskedSource(f);
    const requestId = randomUUID();
    const parameters = {
      prompt: 'async edit',
      imageAssetId: image.assetId,
      maskAssetId: image.assetId,
      async: true,
    };
    const jobHistory = history();
    const withoutAsync = await f.start({ transport: f.transport });
    await expect(
      withoutAsync.createBusinessImage(f.actor, requestId, target, parameters, jobHistory),
    ).rejects.toMatchObject({ status: 409, code: 'IMAGE_OPERATION_UNSUPPORTED' });
    expect(await withoutAsync.findImage(f.actor, requestId)).toBeNull();
    await f.stop();
    f.asyncTransport.query.mockResolvedValueOnce({ state: 'failed', code: 'IMAGE_QUERY_FAILED' });
    const service = await f.start();
    const { jobId } = await service.createBusinessImage(
      f.actor,
      requestId,
      target,
      parameters,
      jobHistory,
    );
    await expect
      .poll(async () => (await service.getImage(f.actor, jobId)).status)
      .toBe('submitted');
    const row = await storedJob(f, jobId);
    expect(row.async_max_queries).toBe(2);
    expect(row.async_deadline?.getTime()).toBe(row.command.expiresAt);
    await f.pool.query('UPDATE mio_image_jobs SET next_query_at=now() WHERE id=$1', [jobId]);
    await expect
      .poll(() => service.getImage(f.actor, jobId))
      .toMatchObject({ status: 'failed', errorCode: 'IMAGE_QUERY_FAILED' });
    expect(f.asyncTransport.submit).toHaveBeenCalledOnce();
    expect(f.asyncTransport.query).toHaveBeenCalledOnce();
    expect(f.transport).not.toHaveBeenCalled();
    expect((await storedJob(f, jobId)).command.sceneRouting?.candidateIndex).toBe(0);
  } finally {
    await f.close();
  }
});
