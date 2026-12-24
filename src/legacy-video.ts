import type { ServerResponse } from 'node:http';
import { HTTP_STATUS } from '@mio/foundation/http-status';

// The old player seeks with a single byte range. Ignore unsupported multipart
// ranges and send a full representation, including when no Range was supplied.
export function startMediaRange(
  response: ServerResponse,
  size: number,
  mime: string,
  range?: string,
) {
  const match = range?.match(/^bytes=(\d*)-(\d*)$/i);
  response.setHeader('content-type', mime);
  response.setHeader('cross-origin-resource-policy', 'same-origin');
  response.setHeader('accept-ranges', 'bytes');
  if (!match || (!match[1] && !match[2])) {
    response.writeHead(HTTP_STATUS.OK, { 'content-length': size });
    return { start: 0, end: size - 1 };
  }
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start > end || start >= size) {
    response.writeHead(416, { 'content-range': 'bytes */' + size });
    response.end();
    return;
  }
  response.writeHead(206, {
    'content-length': end - start + 1,
    'content-range': `bytes ${start}-${end}/${size}`,
  });
  return { start, end };
}
export function sendLegacyVideo(response: ServerResponse, bytes: Buffer, range?: string) {
  const slice = startMediaRange(response, bytes.length, 'video/mp4', range);
  if (slice) response.end(bytes.subarray(slice.start, slice.end + 1));
}
