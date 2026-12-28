import { randomUUID } from 'node:crypto';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  compositeInpaint,
  inpaintWeights,
  prepareInpaint,
} from '../../src/generations/image/mask.ts';
import type { GenerationTransports } from '../../src/generations/image/runner.ts';
import {
  bindImageSceneFixture,
  findFixtureRoute,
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

it('maps a preview to the EXIF-oriented source by nearest neighbor and splits alpha at 128', async () => {
  const original = await sharp({
    create: { width: 8, height: 6, channels: 3, background: '#123456' },
  })
    .withMetadata({ orientation: 6 })
    .png()
    .toBuffer();
  const alpha = [127, 128, 255, 0, 254, 126];
  const preview = await maskPng(3, 2, (x, y) => alpha[y * 3 + x]!);
  const prepared = (await prepareInpaint(original, preview, '换色'))!;
  expect(prepared.context).toMatchObject({ width: 6, height: 8, hasAlpha: false });
  const { data, info } = await sharp(prepared.maskPng).raw().toBuffer({ resolveWithObject: true });
  expect(info).toMatchObject({ width: 6, height: 8, channels: 4 });
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 6; x++) {
      const edit = alpha[Math.floor(y / 4) * 3 + Math.floor(x / 2)]! < 128;
      const i = y * 6 + x;
      expect(data.readUInt32BE(4 * i)).toBe(edit ? 0xffffff00 : 0x000000ff);
      expect(prepared.context.editable[i]).toBe(edit ? 255 : 0);
    }
  }
});

it.each([3, 4] as const)(
  'preserves every outside byte with %i channels and feathers only inside',
  async (channels) => {
    const width = 40;
    const height = 32;
    const source = Buffer.alloc(width * height * channels);
    for (let i = 0; i < source.length; i++) source[i] = i % 251;
    if (channels === 4) source[3] = 0;
    const original = await sharp(source, { raw: { width, height, channels } }).png().toBuffer();
    const stroke = (x: number, y: number) => x === 35 && y >= 9 && y <= 18;
    const rectangle = (x: number, y: number) => x >= 6 && x < 26 && y >= 6 && y < 26;
    const mask = await maskPng(width, height, (x, y) =>
      stroke(x, y) || rectangle(x, y) ? 0 : 255,
    );
    const { context } = (await prepareInpaint(original, mask, '修改'))!;
    const weight = await inpaintWeights(context);
    const blurred = await sharp(context.editable, { raw: { width, height, channels: 1 } })
      .blur(2)
      .greyscale()
      .raw()
      .toBuffer();
    const edge = 16 * width + 6;
    expect(weight[edge]).toBeGreaterThan(0);
    expect(weight[edge]).toBeLessThan(weight[edge + 1]!);
    expect(weight[edge + 1]).toBeLessThan(255);
    expect(weight[edge + 2]).toBe(255);
    const edited = await sharp({
      create: {
        width: width + 1,
        height: height - 1,
        channels: channels === 3 ? 4 : 3,
        background: '#fedcba',
      },
    })
      .png()
      .toBuffer();
    const output = await compositeInpaint(context, weight, edited);
    const { data, info } = await sharp(output).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width, height, channels });
    const color = [254, 220, 186, 255];
    const expected = Buffer.from(source);
    for (let i = 0; i < width * height; i++) {
      const x = i % width;
      const y = Math.floor(i / width);
      if (!rectangle(x, y) && !stroke(x, y)) continue;
      const core = x >= 8 && x < 24 && y >= 8 && y < 24;
      const w = core || stroke(x, y) ? 255 : blurred[i]!;
      for (let c = 0; c < channels; c++) {
        const j = i * channels + c;
        expected[j] = Math.round((w * color[c]! + (255 - w) * source[j]!) / 255);
      }
    }
    expect(data).toEqual(expected);
    expect(context.source).toEqual(source);
  },
);

it.each([1, 2] as const)(
  'expands a %i-channel grayscale source and aligns the returned alpha',
  async (channels) => {
    const gray = (samples: number[], count: 1 | 2) =>
      sharp(Buffer.from(samples), { raw: { width: 2, height: 1, channels: count } })
        .toColourspace('b-w')
        .png()
        .toBuffer();
    const original = channels === 1 ? await gray([40, 60], 1) : await gray([40, 17, 60, 0], 2);
    const edited = channels === 1 ? await gray([10, 100, 210, 180], 2) : await gray([10, 210], 1);
    expect((await sharp(original).metadata()).channels).toBe(channels);
    const mask = await maskPng(2, 1, (x) => (x === 1 ? 0 : 255));
    const { context } = (await prepareInpaint(original, mask, '重绘'))!;
    const output = await compositeInpaint(context, await inpaintWeights(context), edited);
    const { data, info } = await sharp(output).raw().toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(channels + 2);
    expect([...data]).toEqual(
      channels === 1 ? [40, 40, 40, 210, 210, 210] : [40, 40, 40, 17, 210, 210, 210, 255],
    );
  },
);

it('rotates the returned image before compositing, including its alpha', async () => {
  const original = await maskPng(1, 2, () => 255);
  const { context } = (await prepareInpaint(original, await maskPng(1, 2, () => 0), '重绘'))!;
  const pixels = Buffer.from([8, 16, 24, 0, 32, 48, 64, 120]);
  const edited = await sharp(pixels, { raw: { width: 2, height: 1, channels: 4 } })
    .withMetadata({ orientation: 6 })
    .png()
    .toBuffer();
  const output = await compositeInpaint(context, await inpaintWeights(context), edited);
  expect(await sharp(output).raw().toBuffer()).toEqual(pixels);
});

const prompt = '蒙版处换为女性';

async function inpaintFixture(download?: GenerationTransports['download']) {
  const f = await generationFixture();
  onTestFinished(() => f.close());
  const target = { kind: 'scene', sceneKey: 'image.inpaint' } as const;
  await bindImageSceneFixture(f.pool, f.provider, target.sceneKey, [
    { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: 'fixture-masked' },
  ]);
  const service = await f.start({ transport: f.transport, ...(download ? { download } : {}) });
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
  return { f, edit };
}

it('checks a full-size workbench selection before admission and composites in display coordinates', async () => {
  const { f } = await inpaintFixture();
  const source = await f.addImageSource(
    await sharp(f.bytes).withMetadata({ orientation: 6 }).png().toBuffer(),
  );
  const target = { kind: 'scene', sceneKey: 'image.inpaint' } as const;
  const submit = (maskAssetId: string) =>
    f.service.createImage(
      f.actor,
      randomUUID(),
      target,
      { prompt: '消除选区并填充背景', imageAssetId: source.assetId, maskAssetId },
      { editPrompt: '' },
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
  const red = await sharp({ create: { width: 2, height: 3, channels: 3, background: '#ff0000' } })
    .png()
    .toBuffer();
  f.transport.mockResolvedValueOnce(
    Response.json({ data: [{ b64_json: red.toString('base64') }] }),
  );
  const { jobId } = await submit(mask.assetId);
  await expect
    .poll(() => f.service.getImage(f.actor, jobId), { timeout: 6000 })
    .toMatchObject({ status: 'completed' });
  const form = f.transport.mock.calls[0]![1]!.body as FormData;
  const sent = Buffer.from(await (form.get('mask') as File).arrayBuffer());
  expect(await sharp(sent).extractChannel('alpha').raw().toBuffer()).toEqual(
    Buffer.from([255, 0, 255, 255, 255, 255]),
  );
  const { rows } = await f.pool.query(
    `SELECT h.source_snapshot,h.display_prompt,h.width,h.height,a.raw_key FROM mio_asset_history h
       JOIN mio_assets a ON a.id=h.asset_id WHERE h.business_task_id=$1 AND h.context_type='workbench'`,
    [jobId],
  );
  expect(rows).toMatchObject([
    {
      source_snapshot: { sceneKey: target.sceneKey, parameters: { prompt: '' } },
      display_prompt: null,
      width: 2,
      height: 3,
    },
  ]);
  const pixels = await sharp(f.stored.get(rows[0].raw_key)!.bytes).raw().toBuffer();
  const expected = await sharp(f.bytes).raw().toBuffer();
  expected.writeUInt32BE(0xff0000ff, 4);
  expect(pixels).toEqual(expected);
});

it('rejects empty, corrupt and over-limit inputs before submitting or sending anything', async () => {
  const { f, edit } = await inpaintFixture();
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
  expect(f.transport).not.toHaveBeenCalled();
  expect(f.objects.putImage).not.toHaveBeenCalled();
});

it('recovers a composite receipt from base64 and bounded downloads with sparse invalid indices', async () => {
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
  expect(form.get('prompt')).toBe(
    prompt +
      '\n\n严格仅在蒙版透明区域内执行上述修改，使修改内容在尺寸、透视、光影与材质上和原图自然协调；蒙版外的所有区域（包括画面的其他人物、视角与背景）必须与原图保持完全一致，不得改动。',
  );
  expect(form.get('input_fidelity')).toBe('high');
  const sent = Buffer.from(await (form.get('mask') as File).arrayBuffer());
  const row = Buffer.from([0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0, 255]);
  expect(await sharp(sent).raw().toBuffer()).toEqual(Buffer.concat([row, row]));
  const {
    rows: [stored],
  } = await f.pool.query('SELECT command FROM mio_image_jobs WHERE id=$1', [job.jobId]);
  expect(stored.command.input.prompt).toBe(prompt);
  expect(stored.command.input).not.toHaveProperty('input_fidelity');
  const { checkpoint } = (await f.files.load(job.jobId, stored.command.messageId, 5))!;
  expect(checkpoint.invalidIndices).toEqual([1, 3, 4]);
  expect(checkpoint.images.map(({ index }) => index)).toEqual([0, 2]);
  const expected = Buffer.from([119, 153, 187, 255, 229, 64, 40, 255, 119, 153, 187, 255]);
  for (const image of checkpoint.images) {
    const png = await f.files.read(job.jobId, image);
    expect(image.format).toBe('png');
    expect(await sharp(png).raw().toBuffer()).toEqual(Buffer.concat([expected, expected]));
    expect(f.stored.get(checkpoint.outputs[image.index]!.key)!.bytes).toEqual(png);
  }
});

it('uses the very same hard 5px expansion for the edit and feathered composite, without clearing the source', async () => {
  const width = 802;
  const height = 768;
  const original = await sharp({ create: { width, height, channels: 3, background: '#123456' } })
    .png()
    .toBuffer();
  const selection = await maskPng(width, height, (x, y) =>
    (x >= 25 && x <= 44 && y >= 27 && y <= 40) || (x === 100 && y === 2) ? 0 : 255,
  );
  const { context, maskPng: sent } = (await prepareInpaint(
    original,
    selection,
    'placeholder',
    true,
    'erase',
  ))!;
  const weights = await inpaintWeights(context);
  const mask = await sharp(sent).raw().toBuffer();
  const changed = await sharp({ create: { width, height, channels: 3, background: '#ffffff' } })
    .png()
    .toBuffer();
  const output = await sharp(await compositeInpaint(context, weights, changed))
    .raw()
    .toBuffer();
  const expected = Buffer.from(context.source);
  let mismatches = 0;
  for (let i = 0; i < weights.length; i++) {
    const x = i % width,
      y = Math.floor(i / width);
    const selected = (x >= 20 && x <= 49 && y >= 22 && y <= 45) || (x >= 95 && x <= 105 && y <= 7);
    if (mask.readUInt32BE(i * 4) !== (selected ? 0xffffff00 : 0x000000ff)) mismatches++;
    if (!selected && weights[i] !== 0) mismatches++;
    if (selected)
      for (let c = 0; c < 3; c++) {
        const j = 3 * i + c;
        expected[j] = Math.round((weights[i]! * 255 + (255 - weights[i]!) * expected[j]!) / 255);
      }
  }
  expect(mismatches).toBe(0);
  expect(weights[30 * width + 20]).toBeGreaterThan(0);
  expect(weights[30 * width + 20]).toBeLessThan(255);
  expect(weights[30 * width + 25]).toBe(255);
  expect(weights[2 * width + 100]).toBe(255);
  expect(output.equals(expected)).toBe(true);
  expect(context.source.equals(await sharp(original).raw().toBuffer())).toBe(true);
});

it.each([false, true])(
  'skips mask echoes and stops at the first complete edit with source alpha=%s',
  async (alpha) => {
    const download = vi.fn();
    const { f, edit } = await inpaintFixture(async (url) => {
      download(url);
      throw new Error('unexpected download');
    });
    const original = alpha ? f.bytes : await sharp(f.bytes).removeAlpha().png().toBuffer();
    const echo = await maskPng(3, 2, (x) => (x === 1 ? 0 : 255));
    const edited = await sharp({
      create: { width: 3, height: 2, channels: 4, background: '#ff0000' },
    })
      .png()
      .toBuffer();
    const layer = { b64_json: echo.toString('base64') };
    f.transport
      .mockResolvedValueOnce(
        Response.json({
          data: [
            layer,
            { b64_json: edited.toString('base64') },
            { url: 'https://fixture.invalid/unused' },
          ],
        }),
      )
      .mockResolvedValueOnce(Response.json({ data: [layer, layer] }));
    const good = await edit(original, echo);
    await expect.poll(good.view).toMatchObject({ status: 'completed', outputs: [{ index: 0 }] });
    const saved = vi.mocked(f.objects.putImage!).mock.calls[0]![1];
    const line = Buffer.from(
      alpha
        ? [119, 153, 187, 255, 255, 0, 0, 255, 119, 153, 187, 255]
        : [119, 153, 187, 255, 0, 0, 119, 153, 187],
    );
    expect(await sharp(saved).raw().toBuffer()).toEqual(Buffer.concat([line, line]));
    const bad = await edit(original, echo);
    await expect
      .poll(bad.view)
      .toMatchObject({ status: 'failed', errorCode: 'IMAGE_OUTPUT_INVALID', outputs: [] });
    expect(download).not.toHaveBeenCalled();
    expect(f.transport).toHaveBeenCalledTimes(2);
    expect(f.objects.putImage).toHaveBeenCalledTimes(2);
  },
);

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

it('retains the earlier composite when a later download fails without re-fetching it', async () => {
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
  const row = Buffer.from([119, 153, 187, 255, 255, 0, 0, 255, 119, 153, 187, 255]);
  expect(await sharp(saved).raw().toBuffer()).toEqual(Buffer.concat([row, row]));
  expect(downloads).toEqual(['/failing']);
  expect(f.transport).toHaveBeenCalledOnce();
  expect(f.objects.putImage).toHaveBeenCalledTimes(2);
  expect(vi.mocked(f.objects.putImage!).mock.calls.map(([key]) => key.split('/')[1])).toEqual([
    'derived',
    'thumbnails',
  ]);
});
