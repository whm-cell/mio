import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import sharp from 'sharp';
import { epochMs } from '@mio/foundation/time';
import { MAX_PERSONAL_UPLOAD_BYTES } from '../../src/asset-library/personal-upload-files.ts';

export function assertPersonalFormatResolveDenied(items: unknown, assetIds: string[]) {
  assert.deepEqual(
    items,
    assetIds.map((assetId) => ({ assetId, available: false })),
    'LIVE_RESOLVE_DENIAL_SHAPE',
  );
}

export function assertPersonalFormatSignatureBudget(expiresAt: string) {
  // Cover the 10s preflight and 60s PUT before starting either request.
  assert(Date.parse(expiresAt) - epochMs() >= 70000, 'LIVE_UPLOAD_SIGNATURE_BUDGET');
}

export function personalFormatBoundaryMp4(source: Buffer) {
  assert(source.length >= 16 && source.toString('ascii', 4, 8) === 'ftyp', 'LIVE_SAMPLE_MP4');
  const remaining = MAX_PERSONAL_UPLOAD_BYTES - source.length;
  assert(remaining >= 8, 'LIVE_SAMPLE_MP4_SIZE');
  const bytes = Buffer.alloc(MAX_PERSONAL_UPLOAD_BYTES);
  source.copy(bytes);
  bytes.writeUInt32BE(remaining, source.length);
  bytes.write('free', source.length + 4, 'ascii');
  return bytes;
}

export async function personalFormatSamples(
  directory: string,
  host: NodeJS.ProcessEnv,
  runId: string,
) {
  const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#26384a' } })
    .png()
    .toBuffer();
  const jpeg = await sharp(png).jpeg().toBuffer();
  const make = (name: string, args: string[]) => {
    const result = spawnSync(
      'ffmpeg',
      ['-hide_banner', '-nostdin', '-v', 'error', '-n', ...args, resolve(directory, name)],
      { env: host, encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(result.status, 0, 'LIVE_SAMPLE_FFMPEG');
  };
  make('sample.mp4', [
    '-f',
    'lavfi',
    '-i',
    'color=blue:size=160x90:rate=10:duration=1',
    '-an',
    '-c:v',
    'libx264',
    '-threads',
    '2',
    '-pix_fmt',
    'yuv420p',
  ]);
  make('sample.mp3', [
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=22050:duration=0.25',
    '-c:a',
    'libmp3lame',
    '-b:a',
    '32k',
    '-threads',
    '2',
  ]);
  const mp4 = await readFile(resolve(directory, 'sample.mp4'));
  const mp3 = await readFile(resolve(directory, 'sample.mp3'));
  return [
    { filename: runId + '.jpg', mime: 'image/jpeg', reported: 'image/jpg', bytes: jpeg },
    { filename: runId + '.JPEG', mime: 'image/jpeg', reported: '', bytes: jpeg },
    {
      filename: runId + '.png',
      mime: 'image/png',
      reported: 'application/octet-stream',
      bytes: png,
    },
    { filename: runId + '.mp4', mime: 'video/mp4', reported: 'video/mp4', bytes: mp4 },
    { filename: runId + '.mp3', mime: 'audio/mpeg', reported: 'audio/mp3', bytes: mp3 },
    {
      filename: runId + '-20MiB.mp4',
      mime: 'video/mp4',
      reported: 'video/mp4',
      bytes: personalFormatBoundaryMp4(mp4),
    },
  ];
}
