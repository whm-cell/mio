import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { generationFixture } from './fixture.ts';
import { createGenerationAdmission } from '../../src/generations/image/admission.ts';
import type { ImageBusinessHistory } from '../../src/generations/image/execution.ts';

it('keeps trusted business prompts private, hashes metadata into replay, and preserves ordinary image behavior', async () => {
  const f = await generationFixture();
  try {
    const service = await f.start();
    const requestId = randomUUID();
    const parameters = { prompt: 'PRIVATE_PROVIDER_PROMPT', n: 1 };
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
    expect(await service.findImage(f.actor, requestId)).toEqual(result);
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
          `SELECT display_prompt,context_id,source_snapshot FROM mio_asset_history WHERE business_task_id=$1`,
          [job.jobId],
        )
      ).rows,
    ).toEqual([
      {
        display_prompt: history.displayPrompt,
        context_id: history.context.contextId,
        source_snapshot: history.sourceSnapshot,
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
          'SELECT display_prompt FROM mio_asset_history WHERE business_task_id=$1',
          [edit.jobId],
        )
      ).rows,
    ).toEqual([{ display_prompt: null }]);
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
      createGenerationAdmission(f.store, f.files, f.objects.head, () => f.provider)(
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
