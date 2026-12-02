import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { GenerationFiles } from '../../src/generations/image/files.ts';
import { createImageDecoder } from '../../src/generations/image/decode.ts';

it('reads container dimensions without full image decoding and rejects invalid format or pixel bounds', async () => {
  const original = await sharp({
    create: { width: 4, height: 3, channels: 3, background: '#667788' },
  })
    .png()
    .toBuffer();
  const copy = Buffer.from(original);
  const decode = createImageDecoder();
  await expect(decode(original, 'png')).resolves.toEqual({ width: 4, height: 3 });
  const damaged = Buffer.from(original);
  const idat = damaged.indexOf(Buffer.from('IDAT'));
  damaged[idat + 4] = damaged[idat + 4]! ^ 255;
  expect((await sharp(damaged).metadata()).width).toBe(4);
  await expect(decode(damaged, 'png')).resolves.toEqual({ width: 4, height: 3 });
  const oversized = await sharp({
    create: { width: 8_001, height: 8_000, channels: 3, background: 'black' },
  })
    .png()
    .toBuffer();
  await expect(decode(oversized, 'png')).rejects.toThrow('IMAGE_OUTPUT_INVALID');
  await expect(decode(original, 'jpeg')).rejects.toThrow('IMAGE_OUTPUT_INVALID');
  expect(original).toEqual(copy);
});

it('verifies stored lengths and retains the previous checkpoint after a damaged recovery file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mio-generation-files-'));
  const files = new GenerationFiles(directory);
  const jobId = randomUUID();
  const commandId = randomUUID();
  try {
    await files.initialize();
    const receipt = await files.receive(
      jobId,
      commandId,
      2,
      [
        { base64: Buffer.from('first original bytes').toString('base64') },
        { base64: Buffer.from('second original bytes').toString('base64') },
      ],
      'png',
    );
    const first = receipt.checkpoint.images[0]!;
    const second = receipt.checkpoint.images[1]!;
    await writeFile(join(directory, second.file), 'corrupt');
    await expect(files.read(jobId, second)).rejects.toThrow('IMAGE_CHECKPOINT_INVALID');
    expect((await files.read(jobId, first)).toString()).toBe('first original bytes');
    expect((await files.load(jobId, commandId, 2, receipt.ref))!.checkpoint.images).toHaveLength(2);
    await writeFile(join(directory, 'blocked'), 'unavailable directory');
    await expect(new GenerationFiles(join(directory, 'blocked')).initialize()).rejects.toThrow();
    expect(receipt.ref.revision).toBe(2);
    expect((await files.read(jobId, first)).toString()).toBe('first original bytes');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
