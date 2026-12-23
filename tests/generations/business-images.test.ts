import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { generationFixture } from './fixture.ts';
import { findFixtureRoute } from '../providers/fixtures/onelink-routes-fixture.ts';
import { sha256Utf8 } from '@mio/foundation/hash';
import { canonicalImageValue } from '../../src/generations/image/contracts.ts';
import {
  createGenerationAdmission,
  preflightBusinessImageRoute,
} from '../../src/generations/image/admission.ts';
import type { ImageBusinessHistory } from '../../src/generations/image/execution.ts';

it('keeps trusted business prompts private, hashes metadata into replay, and preserves ordinary image behavior', async () => {
  const f = await generationFixture();
  try {
    const service = await f.start();
    const requestId = randomUUID();
    const parameters = { prompt: 'PRIVATE_PROVIDER_PROMPT', n: 1 };
    await f.pool.query(
      "UPDATE mio_provider_models SET display_name='我的画图模型' WHERE raw_model_id='gpt-image-2'",
    );
    const catalog = await f.provider.catalog(f.actor);
    expect(catalog.items.find((item) => item.modelRef === f.modelRef)?.name).toBe('我的画图模型');
    const history: ImageBusinessHistory = {
      displayPrompt: '蓝衣角色',
      context: { projectId: randomUUID(), contextType: 'drama_subject', contextId: randomUUID() },
      sourceLabel: '主体生图',
      sourceSnapshot: { name: '角色' },
    };
    const job = await service.createBusinessImage(
      f.actor,
      requestId,
      f.modelRef,
      parameters,
      history,
    );
    await vi.waitFor(
      async () => expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    expect(JSON.parse(String(f.transport.mock.calls[0]![1]?.body)).prompt).toBe(parameters.prompt);
    const result = await service.getImage(f.actor, job.jobId);
    expect(JSON.stringify(result)).not.toContain(parameters.prompt);
    expect(result).not.toHaveProperty('execution');
    expect(result.outputs).toEqual([{ index: 0, assetId: result.assetIds[0] }]);
    expect(await service.findImage(f.actor, requestId)).toEqual(result);
    await f.pool.query(
      "UPDATE mio_provider_models SET display_name='' WHERE raw_model_id='gpt-image-2'",
    );
    expect((await f.provider.snapshotImage(f.actor, f.modelRef)).modelName).toBe('');
    const { rows } = await f.pool.query<{ created_at: Date }>(
      'SELECT created_at FROM mio_assets WHERE id=$1',
      [result.assetIds[0]],
    );
    expect(await service.getBusinessImage(f.actor, job.jobId)).toEqual({
      jobId: job.jobId,
      status: 'completed',
      errorCode: null,
      errorMessage: null,
      execution: { modelRef: f.modelRef, modelName: '我的画图模型', ratio: null, resolution: null },
      outputs: [
        { index: 0, assetId: result.assetIds[0], completedAt: rows[0]!.created_at.toISOString() },
      ],
    });
    await expect(
      service.getBusinessImage({ userId: randomUUID() }, job.jobId),
    ).rejects.toMatchObject({ code: 'JOB_NOT_FOUND' });
    expect(
      await service.createBusinessImage(f.actor, requestId, f.modelRef, parameters, history),
    ).toEqual(result);
    await expect(
      service.createBusinessImage(f.actor, requestId, f.modelRef, parameters, {
        ...history,
        displayPrompt: '异参',
      }),
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    await expect(
      service.createBusinessImage(f.actor, requestId, f.modelRef, parameters, {
        ...history,
        context: { ...history.context, contextId: randomUUID() },
      }),
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    await expect(
      service.createImage(f.actor, requestId, f.modelRef, parameters),
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    expect(
      (
        await f.pool.query(
          `SELECT display_prompt,context_id,source_snapshot,completed_at FROM mio_asset_history WHERE business_task_id=$1`,
          [job.jobId],
        )
      ).rows,
    ).toEqual([
      {
        display_prompt: history.displayPrompt,
        context_id: history.context.contextId,
        source_snapshot: { ...history.sourceSnapshot, modelRef: f.modelRef, parameters: { n: 1 } },
        completed_at: rows[0]!.created_at,
      },
    ]);
    const edit = await service.createBusinessImage(
      f.actor,
      randomUUID(),
      f.modelRef,
      {
        prompt: 'PRIVATE_EDIT_PROMPT',
        operation: 'edit',
        imageAssetId: result.assetIds[0]!,
      },
      { ...history, displayPrompt: 'must be ignored for edits' },
    );
    await vi.waitFor(
      async () => expect((await service.getImage(f.actor, edit.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    expect(
      (
        await f.pool.query(
          'SELECT display_prompt,source_snapshot FROM mio_asset_history WHERE business_task_id=$1',
          [edit.jobId],
        )
      ).rows,
    ).toEqual([
      {
        display_prompt: null,
        source_snapshot: { ...history.sourceSnapshot, modelRef: f.modelRef, parameters: { n: 1 } },
      },
    ]);
    const ordinary = await service.createImage(f.actor, randomUUID(), f.modelRef, {
      prompt: '普通生图',
    });
    await vi.waitFor(
      async () =>
        expect((await service.getImage(f.actor, ordinary.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    expect(
      (
        await f.pool.query(
          'SELECT display_prompt,context_id FROM mio_asset_history WHERE business_task_id=$1',
          [ordinary.jobId],
        )
      ).rows,
    ).toEqual([{ display_prompt: '普通生图', context_id: null }]);
    await expect(
      createGenerationAdmission(f.store, f.objects.head, () => f.provider)(
        f.actor,
        randomUUID(),
        f.modelRef,
        { ...parameters, history } as typeof parameters,
      ),
    ).rejects.toMatchObject({ code: 'IMAGE_INPUT_INVALID' });
    expect(f.transport).toHaveBeenCalledTimes(3);
  } finally {
    await f.close();
  }
});

it.each([
  ['image-vidu-q2', 'drama_subject'],
  ['image-kling-v3', 'drama_shot'],
  ['image-vidu-q2', 'canvas'],
] as const)(
  'keeps native reference generation and the original %s hash for %s',
  async (model, contextType) => {
    const f = await generationFixture(model);
    try {
      const kling = model === 'image-kling-v3';
      const task = { task_id: 'reference-job' };
      const outputs = [{ url: 'https://cdn.example/result.png' }];
      f.transport
        .mockResolvedValueOnce(Response.json(kling ? { code: 0, data: task } : task))
        .mockResolvedValueOnce(
          Response.json(
            kling
              ? {
                  code: 0,
                  data: { ...task, task_status: 'success', task_result: { images: outputs } },
                }
              : { ...task, state: 'success', creations: outputs },
          ),
        );
      const service = await f.start({
        transport: f.transport,
        download: async (_url, _signal, consume) => consume(new Response(f.bytes)),
      });
      const source = await f.addImageSource();
      const requestId = randomUUID();
      const intent = {
        prompt: 'private reference prompt',
        operation: 'generate' as const,
        imageAssetIds: [source.assetId],
        n: 1,
      };
      const history = {
        displayPrompt: '参考图生图',
        context: { projectId: randomUUID(), contextType, contextId: randomUUID() },
        sourceLabel: '生图',
        sourceSnapshot: { name: '角色' },
      };
      const execution =
        contextType === 'canvas' ? { signal: new AbortController().signal } : undefined;
      if (execution && model === 'image-vidu-q2') {
        await expect(
          service.createBusinessImage(
            f.actor,
            requestId,
            f.asyncModelRef,
            { ...intent, n: 2 },
            history,
            execution,
          ),
        ).rejects.toMatchObject({ status: 400, code: 'IMAGE_INPUT_INVALID' });
        expect(f.objects.head).not.toHaveBeenCalled();
      }
      const job = await service.createBusinessImage(
        f.actor,
        requestId,
        f.asyncModelRef,
        intent,
        history,
        execution,
      );
      await vi.waitFor(
        async () => expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
        { timeout: 7000 },
      );
      const [url, options] = f.transport.mock.calls[0]!;
      expect(new URL(String(url)).pathname).toBe(
        kling ? '/kling/v1/images/generations' : '/vidu/ent/v2/reference2image',
      );
      const bytes = f.bytes.toString('base64');
      expect(JSON.parse(String(options?.body))).toEqual(
        kling
          ? { model_name: model, prompt: intent.prompt, n: 1, image: bytes }
          : { model, prompt: intent.prompt, images: 'data:image/png;base64,' + bytes },
      );
      // Canvas historically hashes tool defaults. Drama hashes the original intent.
      const parameters = execution ? { ...intent, async: true } : intent;
      const { rows } = await f.pool.query(
        'SELECT input_hash,command,admitted FROM mio_image_jobs WHERE id=$1',
        [job.jobId],
      );
      expect(rows[0].input_hash).toBe(
        sha256Utf8(
          JSON.stringify([
            f.asyncModelRef,
            canonicalImageValue(parameters),
            canonicalImageValue(history),
          ]),
        ),
      );
      expect(rows[0].command.input).toEqual({
        model,
        operation: 'generate',
        async: true,
        prompt: intent.prompt,
        images: [source],
        ...(kling ? { n: 1 } : {}),
      });
      expect(rows[0].admitted.operation).toBe('image.generate');
      expect(
        (
          await f.pool.query(
            'SELECT source_snapshot FROM mio_asset_history WHERE business_task_id=$1',
            [job.jobId],
          )
        ).rows,
      ).toEqual([
        {
          source_snapshot: {
            ...history.sourceSnapshot,
            modelRef: f.asyncModelRef,
            parameters: { n: 1 },
          },
        },
      ]);

      const replay = createGenerationAdmission(f.store, f.objects.head, () => undefined);
      await expect(
        replay(f.actor, requestId, f.asyncModelRef, intent, execution, history),
      ).resolves.toMatchObject({ jobId: job.jobId, status: 'completed' });
      await expect(
        replay(
          f.actor,
          requestId,
          f.asyncModelRef,
          { ...intent, operation: 'edit' },
          execution,
          history,
        ),
      ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
      expect(f.transport.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET']);
    } finally {
      await f.close();
    }
  },
);

it('diagnoses direct image requests and business preflight without submitting a generation', async () => {
  const f = await generationFixture();
  try {
    const service = await f.start();
    const snapshot = await f.provider.snapshotImage(f.actor, f.modelRef);
    const error = { status: 400, code: 'IMAGE_INPUT_INVALID' };
    expect(() => preflightBusinessImageRoute(snapshot, { aspect_ratio: '16:9' }, 1)).toThrow(
      expect.objectContaining({ ...error, publicMessage: '当前图片编辑模型不支持所选画面比例' }),
    );
    const parameters = { background: 'transparent', output_format: 'jpeg' } as const;
    const encoding = {
      ...error,
      publicMessage: '透明背景不支持 JPEG 输出格式，请改选 PNG 或 WebP',
    };
    expect(() => preflightBusinessImageRoute(snapshot, parameters, 0)).toThrow(
      expect.objectContaining(encoding),
    );
    await expect(
      service.createImage(f.actor, randomUUID(), f.modelRef, { prompt: 'fixture', ...parameters }),
    ).rejects.toMatchObject(encoding);
    await expect(
      service.createImage(f.actor, randomUUID(), f.modelRef, {
        prompt: 'fixture',
        operation: 'edit',
      }),
    ).rejects.toMatchObject({ ...error, publicMessage: '图片编辑至少需要 1 张原图' });
    expect(f.transport).not.toHaveBeenCalled();
    expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rows).toEqual([]);
  } finally {
    await f.close();
  }
});

it('rejects unsupported references before asset reads and preserves explicit protocol operations', async () => {
  const f = await generationFixture('doubao-seedream-4.0');
  try {
    const admit = createGenerationAdmission(f.store, f.objects.head, () => f.provider);
    const history: ImageBusinessHistory = {
      displayPrompt: '原图',
      context: { projectId: randomUUID(), contextType: 'drama_shot', contextId: randomUUID() },
      sourceLabel: '镜头生图',
      sourceSnapshot: { shotNumber: 1 },
    };
    const intent = {
      prompt: 'reference',
      imageAssetIds: [randomUUID()],
      operation: 'generate' as const,
    };
    const unsupported = { code: 'IMAGE_OPERATION_UNSUPPORTED', status: 409 };
    await expect(
      admit(f.actor, randomUUID(), f.asyncModelRef, intent, undefined, history),
    ).rejects.toMatchObject(unsupported);
    await expect(
      admit(f.actor, randomUUID(), f.modelRef, intent, { signal: new AbortController().signal }),
    ).rejects.toMatchObject(unsupported);
    expect(f.objects.head).not.toHaveBeenCalled();
    expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rows).toEqual([]);
  } finally {
    await f.close();
  }
});

it.each([
  ['image-vidu-q2', 'canvas'],
  ['image-kling-v3', 'drama_subject'],
] as const)(
  'uses %s reference generation for %s when edit cannot run asynchronously',
  async (model, contextType) => {
    const f = await generationFixture(model);
    try {
      const route = findFixtureRoute(model, 'image.generate');
      await f.provider.importRoutes([
        {
          ...route,
          paramSpec: { ...route.paramSpec, supportedOperations: ['generate', 'edit'] },
        },
      ]);
      const admit = createGenerationAdmission(f.store, f.objects.head, () => f.provider);
      const source = await f.addImageSource();
      const history = {
        displayPrompt: '参考图生图',
        context: { projectId: randomUUID(), contextType, contextId: randomUUID() },
        sourceLabel: '生图',
        sourceSnapshot: {},
      };
      const execution =
        contextType === 'canvas' ? { signal: new AbortController().signal } : undefined;
      const parameters = {
        prompt: 'reference',
        imageAssetIds: [source.assetId],
        ...(contextType === 'drama_subject' ? { async: true } : {}),
      };
      await expect(
        admit(
          f.actor,
          randomUUID(),
          f.asyncModelRef,
          { ...parameters, operation: 'edit' },
          execution,
          history,
        ),
      ).rejects.toMatchObject({
        code: 'IMAGE_OPERATION_UNSUPPORTED',
        status: 409,
      });
      const job = await admit(
        f.actor,
        randomUUID(),
        f.asyncModelRef,
        { ...parameters, operation: 'generate' },
        execution,
        history,
      );
      const { rows } = await f.pool.query('SELECT command FROM mio_image_jobs WHERE id=$1', [
        job.jobId,
      ]);
      expect(rows[0].command).toMatchObject({
        route: {
          paramSpec: {
            supportedOperations: ['generate', 'edit'],
            async: { operations: ['generate'] },
          },
        },
        input: { operation: 'generate', async: true, images: [source] },
      });
    } finally {
      await f.close();
    }
  },
);
