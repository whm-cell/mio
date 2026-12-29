import { randomUUID } from 'node:crypto';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { expect, it, onTestFinished, vi } from 'vitest';
import { maskedEditPreviews } from '../../src/generations/image/mask.ts';
import { createPromptRuntime } from '../../src/prompts/runner.ts';
import type { PromptModelCaller } from '../../src/prompts/contracts.ts';
import type { GenerationTransports } from '../../src/generations/image/runner.ts';
import {
  bindImageSceneFixture,
  findFixtureRoute,
  makeChatRouteFixture,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { generationFixture } from './fixture.ts';

function maskPng(width: number, height: number, alpha: (x: number, y: number) => number) {
  const rgba = Buffer.alloc(width * height * 4, 63);
  for (let i = 0; i < width * height; i++)
    rgba[i * 4 + 3] = alpha(i % width, Math.floor(i / width));
  return sharp(rgba, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
}

it('maps a preview to the EXIF-oriented source and expands only alpha below 128', async () => {
  const original = await sharp({
    create: { width: 120, height: 90, channels: 3, background: '#123456' },
  })
    .withMetadata({ orientation: 6 })
    .png()
    .toBuffer();
  const alpha = [127, 128, 255, 0, 254, 126];
  const mask = await maskPng(3, 2, (x, y) => alpha[y * 3 + x]!);
  const previews = (await maskedEditPreviews(original, mask))!;
  expect(previews).toHaveLength(2);
  const [plain, marked] = await Promise.all(
    previews.map(async (image) => {
      expect(image).toMatchObject({ mediaType: 'image/jpeg', width: 90, height: 120 });
      return sharp(image.data).raw().toBuffer();
    }),
  );
  for (const [index, a] of alpha.entries()) {
    const pixel = ((Math.floor(index / 3) * 60 + 30) * 90 + (index % 3) * 30 + 15) * 3;
    const delta = marked![pixel]! - plain![pixel]!;
    if (a < 128) expect(delta).toBeGreaterThan(60);
    else expect(Math.abs(delta)).toBeLessThan(5);
  }
  // The outline extends two pixels past the first 30px cell.
  expect(marked![(30 * 90 + 31) * 3]).toBeGreaterThan(210);
  expect(marked![(30 * 90 + 35) * 3]).toBeLessThan(40);
});

const prompt = '换成一把木椅';
const instruction = '将左侧整盆绿植替换为一把木椅。';

async function inpaintFixture(download?: GenerationTransports['download']) {
  const f = await generationFixture();
  onTestFinished(() => f.close());
  const target = { kind: 'scene', sceneKey: 'image.inpaint' } as const;
  await bindImageSceneFixture(f.pool, f.provider, target.sceneKey, [
    { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: 'fixture-masked' },
  ]);
  await bindImageSceneFixture(f.pool, f.provider, 'chat.vision_understand', [
    {
      ...makeChatRouteFixture('anchor-model', 'openai'),
      capabilityMetadata: {
        inputModalities: ['text', 'image'],
        maxOutputTokens: 1024,
        allowedInputImageTypes: ['image/jpeg'],
      },
    },
  ]);
  const vision = vi.fn<PromptModelCaller>(async ({ observe }) => {
    const observation = { status: 200, finish: 'stop' };
    await observe(observation);
    return {
      status: 'succeeded',
      observation,
      text: JSON.stringify({ ambiguous: false, edit_instruction: instruction }),
    };
  });
  const prompts = createPromptRuntime({ callModel: vision, recordVerification: async () => {} });
  onTestFinished(() => prompts.close());
  const service = await f.start({
    transport: f.transport,
    prompts,
    ...(download ? { download } : {}),
  });
  const edit = async (sourceBytes: typeof f.bytes, maskBytes: typeof f.bytes, n = 1) => {
    const source = await f.addImageSource(sourceBytes);
    const mask = await f.addImageSource(maskBytes);
    const { jobId } = await service.createBusinessImage(
      f.actor,
      randomUUID(),
      target,
      { prompt, imageAssetId: source.assetId, maskAssetId: mask.assetId, n },
      {
        displayPrompt: null,
        context: { contextType: 'drama_subject', projectId: randomUUID(), contextId: randomUUID() },
        sourceLabel: '局部重绘',
        sourceSnapshot: { name: 'fixture' },
      },
    );
    return { jobId, mask, view: () => f.service.getImage(f.actor, jobId) };
  };
  return { f, edit, vision };
}

it('checks EXIF-oriented workbench inputs and transfers both holders to history on completion', async () => {
  const { f, vision } = await inpaintFixture();
  const source = await f.addImageSource(
    await sharp(f.bytes).withMetadata({ orientation: 6 }).png().toBuffer(),
  );
  const target = { kind: 'scene', sceneKey: 'image.inpaint' } as const;
  const submit = (maskAssetId: string) =>
    f.service.createImage(
      f.actor,
      randomUUID(),
      target,
      { prompt, imageAssetId: source.assetId, maskAssetId },
      { editPrompt: prompt },
    );
  const invalid = [
    [await maskPng(3, 2, () => 0), '蒙版与原图尺寸不符'],
    [await maskPng(2, 3, () => 255), '选择编辑区域'],
    [await maskPng(2, 3, () => 128), '选择编辑区域'],
    [await sharp(f.bytes).rotate(90).removeAlpha().png().toBuffer(), '选择编辑区域'],
    [await sharp(f.bytes).jpeg().toBuffer(), 'PNG'],
  ] as const;
  for (const [bytes, message] of invalid) {
    const mask = await f.addImageSource(bytes);
    await expect(submit(mask.assetId)).rejects.toMatchObject({
      status: 400,
      code: 'IMAGE_INPUT_INVALID',
      publicMessage: expect.stringContaining(message),
    });
  }
  const wrongType = await f.addImageSource(await sharp(f.bytes).jpeg().toBuffer(), 'image/jpeg');
  await expect(submit(wrongType.assetId)).rejects.toMatchObject({
    status: 400,
    code: 'IMAGE_INPUT_INVALID',
  });
  expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rows).toEqual([]);
  expect(f.transport).not.toHaveBeenCalled();

  // EXIF 6 moves the top-left pixel of the encoded mask to the top right on display.
  const mask = await f.addImageSource(
    await sharp(await maskPng(3, 2, (x, y) => (x === 0 && y === 0 ? 127 : 255)))
      .withMetadata({ orientation: 6 })
      .png()
      .toBuffer(),
  );
  const red = await sharp({ create: { width: 19, height: 21, channels: 3, background: '#ff0000' } })
    .png()
    .toBuffer();
  const release = Promise.withResolvers<void>();
  f.transport.mockImplementationOnce(async () => {
    await release.promise;
    return Response.json({ data: [{ b64_json: red.toString('base64') }] });
  });
  const { jobId } = await submit(mask.assetId);
  const held = async (kind: string, id: string) =>
    (
      await f.pool.query(
        'SELECT asset_id FROM mio_asset_holders WHERE holder_type=$1 AND holder_id=$2 ORDER BY asset_id',
        [kind, id],
      )
    ).rows.map((row) => row.asset_id);
  const ids = [source.assetId, mask.assetId].sort();
  try {
    await vi.waitFor(() => expect(f.transport).toHaveBeenCalledOnce());
    expect(await held('image_input', jobId)).toEqual(ids);
    const job = (await f.pool.query('SELECT command FROM mio_image_jobs WHERE id=$1', [jobId]))
      .rows[0].command;
    expect(job.input).not.toHaveProperty('mask');
    expect(job.sceneRouting).toMatchObject({
      maskMode: 'inpaint',
      mask: { assetId: mask.assetId },
      resolvedErasePrompt: instruction,
    });
  } finally {
    release.resolve();
  }
  await expect
    .poll(() => f.service.getImage(f.actor, jobId), { timeout: 6000 })
    .toMatchObject({ status: 'completed' });
  expect(vision).toHaveBeenCalledOnce();
  // The live regression placed the original potted plant on the requested chair.
  // Check what the compiler asks the VLM to do, independently of the supplier fixture.
  const visualInput = vision.mock.calls[0]![0].input;
  expect(visualInput.prompt).toContain(
    '<mio_material name="edit-intent">换成一把木椅</mio_material>',
  );
  expect(visualInput.prompt).toContain('原位置只放置新物体');
  expect(visualInput.prompt).toContain('花盆和整株绿植一起移除');
  expect(visualInput.prompt).toContain('禁止把原盆栽搬到新家具上');
  expect(visualInput.prompt).toContain('只换花盆或修改材质');
  expect(visualInput.images).toMatchObject([
    { width: 2, height: 3 },
    { width: 2, height: 3 },
  ]);
  expect(await held('image_input', jobId)).toEqual([]);
  const form = f.transport.mock.calls[0]![1]!.body as FormData;
  expect(form.get('prompt')).toBe(instruction);
  expect(form.has('mask')).toBe(false);
  expect(form.has('input_fidelity')).toBe(false);
  expect(form.has('size')).toBe(false);
  const { rows } = await f.pool.query(
    `SELECT h.id,h.source_snapshot,h.display_prompt,h.width,h.height,a.raw_key,a.size_bytes FROM mio_asset_history h
       JOIN mio_assets a ON a.id=h.asset_id WHERE h.business_task_id=$1 AND h.context_type='workbench'`,
    [jobId],
  );
  expect(rows).toMatchObject([
    {
      source_snapshot: { sceneKey: target.sceneKey, parameters: { prompt } },
      display_prompt: null,
      width: 19,
      height: 21,
    },
  ]);
  expect(await held('history_input', rows[0].id)).toEqual(ids);
  expect(Number(rows[0].size_bytes)).toBe(red.length);
  expect(f.stored.get(rows[0].raw_key)!.bytes).toEqual(red);
  expect(JSON.stringify(rows)).not.toContain(instruction);
});

it('rejects empty, corrupt and over-limit inputs before submitting or sending anything', async () => {
  const { f, edit, vision } = await inpaintFixture();
  const submitting = vi.spyOn(f.store, 'submitting');
  const corrupt = f.bytes.subarray(0, 16);
  const large = Buffer.from(f.bytes);
  // Change only IHDR and its CRC, without allocating a 64 MP fixture.
  large.writeUInt32BE(8001, 16);
  large.writeUInt32BE(8000, 20);
  large.writeUInt32BE(crc32(large.subarray(12, 29)), 29);
  const mask = await maskPng(2, 1, () => 0);
  for (const [source, selection] of [
    [f.bytes, f.bytes],
    [f.bytes, await sharp(f.bytes).removeAlpha().png().toBuffer()],
    [f.bytes, await maskPng(1, 1, () => 128)],
    [f.bytes, corrupt],
    [corrupt, mask],
    [large, mask],
    [f.bytes, large],
  ] as const) {
    const job = await edit(source, selection);
    await expect
      .poll(job.view)
      .toMatchObject({ status: 'rejected', errorCode: 'IMAGE_INPUT_INVALID' });
  }
  expect(submitting).not.toHaveBeenCalled();
  expect(vision).not.toHaveBeenCalled();
  expect(f.transport).not.toHaveBeenCalled();
  expect(f.objects.putImage).not.toHaveBeenCalled();
});

it('recovers an unmodified receipt from base64 and bounded downloads with sparse invalid indices', async () => {
  const cancel = vi.fn();
  const chunk = new Uint8Array(1024 * 1024);
  const edited = await sharp({
    create: { width: 4, height: 3, channels: 3, background: '#e54028' },
  })
    .png()
    .toBuffer();
  const { f, edit } = await inpaintFixture(async (url, _signal, consume) => {
    if (url.pathname === '/too-large') {
      let chunks = 0;
      return consume(
        new Response(
          new ReadableStream({
            pull(controller) {
              if (++chunks > 130) return controller.close();
              controller.enqueue(chunk);
            },
            cancel,
          }),
        ),
      );
    }
    return consume(new Response(edited));
  });
  const preview = await maskPng(3, 1, (x) => (x === 1 ? 0 : 255));
  const damaged = f.bytes.subarray(0, 16);
  f.transport.mockResolvedValueOnce(
    Response.json({
      data: [
        { b64_json: edited.toString('base64') },
        { b64_json: damaged.toString('base64') },
        { url: 'https://fixture.invalid/edited' },
        { url: 'https://fixture.invalid/too-large' },
        {
          b64_json: Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"/>',
          ).toString('base64'),
        },
      ],
    }),
  );
  // Interrupt after the receipt is durable but before PostgreSQL records its location.
  const checkpointWrite = vi.spyOn(f.store, 'checkpoint').mockResolvedValueOnce(false);
  const job = await edit(f.bytes, preview, 5);
  await vi.waitFor(() => expect(checkpointWrite).toHaveBeenCalledOnce());
  expect(f.objects.putImage).not.toHaveBeenCalled();
  await f.stop();
  await f.start();
  await expect
    .poll(job.view, { timeout: 6000 })
    .toMatchObject({ status: 'partial', recoverable: false });
  expect((await job.view()).outputs.map(({ index }) => index)).toEqual([0, 2]);
  expect(cancel).toHaveBeenCalledOnce();
  expect(f.transport).toHaveBeenCalledOnce();
  expect(f.objects.readImage).toHaveBeenCalledTimes(2);
  expect(f.stored.get(job.mask.key)!.bytes).toEqual(preview);
  const form = f.transport.mock.calls[0]![1]?.body as FormData;
  expect(form.get('prompt')).toBe(instruction);
  expect(form.get('n')).toBe('5');
  expect(form.has('mask')).toBe(false);
  expect(form.has('input_fidelity')).toBe(false);
  const {
    rows: [stored],
  } = await f.pool.query('SELECT command FROM mio_image_jobs WHERE id=$1', [job.jobId]);
  expect(stored.command.input.prompt).toBe(prompt);
  expect(stored.command.input).not.toHaveProperty('input_fidelity');
  const { checkpoint } = (await f.files.load(job.jobId, stored.command.messageId, 5))!;
  // The bounded download is rejected on receive, damaged base64 during materialization.
  expect(checkpoint.invalidIndices).toEqual([3, 1, 4]);
  expect(checkpoint.images.map(({ index }) => index)).toEqual([0, 1, 2, 4]);
  expect(Object.keys(checkpoint.outputs)).toEqual(['0', '2']);
  for (const image of checkpoint.images) {
    const png = await f.files.read(job.jobId, image);
    expect(image.format).toBe('png');
    if (image.index === 1) {
      expect(png).toEqual(damaged);
      continue;
    }
    if (image.index === 4) {
      expect(png.toString()).toBe('<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"/>');
      continue;
    }
    expect(png).toEqual(edited);
    expect(f.stored.get(checkpoint.outputs[image.index]!.key)!.bytes).toEqual(png);
  }
});

it('persists a semantic JPEG response in its original format without rescaling', async () => {
  const { f, edit } = await inpaintFixture();
  const jpeg = await sharp(f.bytes).resize(33, 19, { fit: 'fill' }).jpeg().toBuffer();
  f.transport.mockResolvedValueOnce(
    Response.json({ data: [{ b64_json: jpeg.toString('base64') }] }),
  );
  const job = await edit(f.bytes, await maskPng(3, 2, () => 0));
  await expect.poll(job.view).toMatchObject({ status: 'completed' });
  const { rows } = await f.pool.query(
    `SELECT a.raw_key,a.content_type,h.width,h.height FROM mio_asset_history h
       JOIN mio_assets a ON a.id=h.asset_id WHERE h.business_task_id=$1`,
    [job.jobId],
  );
  expect(rows).toMatchObject([{ content_type: 'image/jpeg', width: 33, height: 19 }]);
  expect(f.stored.get(rows[0].raw_key)!.bytes).toEqual(jpeg);
});

it('stops before the image POST when the local edit position is ambiguous or malformed', async () => {
  const { f, edit, vision } = await inpaintFixture();
  for (const [text, status, errorCode] of [
    ['{"ambiguous":true}', 'rejected', 'IMAGE_INPUT_INVALID'],
    ['{"ambiguous":false,"edit_instruction":""}', 'failed', 'MODEL_OUTPUT_INVALID'],
  ] as const) {
    vision.mockImplementationOnce(async ({ observe }) => {
      const observation = { status: 200, finish: 'stop' };
      await observe(observation);
      return { status: 'succeeded', text, observation };
    });
    const job = await edit(f.bytes, await maskPng(3, 2, () => 0));
    await expect.poll(job.view).toMatchObject({ status, errorCode, outputs: [] });
    expect(
      (
        await f.pool.query(
          "SELECT 1 FROM mio_asset_holders WHERE holder_id=$1 AND holder_type='image_input'",
          [job.jobId],
        )
      ).rows,
    ).toEqual([]);
  }
  expect(vision).toHaveBeenCalledTimes(2);
  expect(f.transport).not.toHaveBeenCalled();
});

it('reports an unavailable download without publishing any image or resubmitting', async () => {
  const { f, edit } = await inpaintFixture(async (_url, _signal, consume) =>
    consume(new Response(null, { status: 503 })),
  );
  f.transport.mockResolvedValueOnce(
    Response.json({ data: [{ url: 'https://fixture.invalid/missing' }] }),
  );
  const job = await edit(f.bytes, await maskPng(1, 1, () => 0));
  await expect
    .poll(job.view)
    .toMatchObject({ status: 'failed', errorCode: 'IMAGE_DOWNLOAD_FAILED' });
  expect(f.objects.putImage).not.toHaveBeenCalled();
  expect(f.transport).toHaveBeenCalledOnce();
});

it('retains the earlier original output when a later download fails without re-fetching it', async () => {
  const downloads: string[] = [];
  const { f, edit } = await inpaintFixture(async (url, _signal, consume) => {
    downloads.push(url.pathname);
    return consume(new Response(null, { status: 503 }));
  });
  const red = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#ff0000' } })
    .png()
    .toBuffer();
  f.transport.mockResolvedValueOnce(
    Response.json({
      data: [
        { b64_json: red.toString('base64') },
        { url: 'https://fixture.invalid/failing' },
        { url: 'https://fixture.invalid/not-reached' },
      ],
    }),
  );
  const job = await edit(f.bytes, await maskPng(3, 1, (x) => (x === 1 ? 0 : 255)), 3);
  await expect.poll(job.view, { timeout: 6000 }).toMatchObject({
    status: 'materialization_failed',
    outputs: [{ index: 0 }],
  });
  const {
    rows: [stored],
  } = await f.pool.query('SELECT command FROM mio_image_jobs WHERE id=$1', [job.jobId]);
  const { checkpoint } = (await f.files.load(job.jobId, stored.command.messageId, 3))!;
  expect(checkpoint).toMatchObject({
    receivedAll: false,
    images: [{ index: 0, format: 'png' }],
    invalidIndices: [],
  });
  const saved = await f.files.read(job.jobId, checkpoint.images[0]!);
  expect(saved).toEqual(red);
  expect(downloads).toEqual(['/failing']);
  expect(f.transport).toHaveBeenCalledOnce();
  expect(f.objects.putImage).toHaveBeenCalledTimes(2);
  expect(vi.mocked(f.objects.putImage!).mock.calls.map(([key]) => key.split('/')[1])).toEqual([
    'derived',
    'thumbnails',
  ]);
});
