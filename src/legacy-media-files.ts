import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { ServerResponse } from 'node:http';
import { startMediaRange } from './legacy-video.ts';
import { join } from 'node:path';

export const validDigest = /^[0-9a-f]{64}$/;

function mediaType(bytes: Buffer) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP')
    return 'image/webp';
  if (bytes.toString('latin1', 4, 12) === 'ftypavif') return 'image/avif';
  if (
    bytes.toString('latin1', 4, 8) === 'ftyp' &&
    ['isom', 'mp41', 'mp42', 'avc1'].includes(bytes.toString('latin1', 8, 12))
  )
    return 'video/mp4';
  if (bytes.toString('latin1', 0, 3) === 'ID3') return 'audio/mpeg';
  return null;
}

// Only a preverified, read-only rehearsal directory. No URL or request path enters the filename.
export async function readRehearsalMedia(root: string, hash: string) {
  if (!validDigest.test(hash)) return null;
  const file = await open(
    join(root, hash),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return null;
    const bytes = await file.readFile();
    if (createHash('sha256').update(bytes).digest('hex') !== hash) return null;
    const mime = mediaType(bytes);
    return mime ? { bytes, mime } : null;
  } finally {
    await file.close();
  }
}

// Verify the entire immutable copy before sending even a partial response.
// Keep the descriptor open across both passes so a pathname swap cannot redirect the read.
export async function streamRehearsalAsset(
  root: string,
  hash: string,
  size: number,
  mime: string,
  response: ServerResponse,
  range?: string,
) {
  if (!validDigest.test(hash) || !Number.isSafeInteger(size) || size < 1) return false;
  const file = await open(
    join(root, hash),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== size) return false;
    const header = Buffer.alloc(12);
    await file.read(header, 0, 12, 0);
    if (mediaType(header) !== mime) return false;
    const digest = createHash('sha256');
    for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) {
      if (response.destroyed) return false;
      digest.update(chunk);
    }
    if (digest.digest('hex') !== hash) return false;
    const slice = startMediaRange(response, size, mime, range);
    if (slice) await pipeline(file.createReadStream({ ...slice, autoClose: false }), response);
    return true;
  } finally {
    await file.close();
  }
}
