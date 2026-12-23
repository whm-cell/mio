import { inflateRawSync, inflateSync } from 'node:zlib';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from '../contracts.ts';

export const IMPORT_MAX_BYTES = 16 * 1024 * 1024;
export const MAX_EXPANDED_BYTES = 32 * 1024 * 1024;
export const MAX_SCRIPT_BYTES = 256 * 1024;

export function invalidImport(message: string): never {
  throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'IMPORT_INVALID', message, {
    publicMessage: message,
  });
}

export function importTooLarge(message: string): never {
  throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'IMPORT_TOO_LARGE', message, {
    publicMessage: message,
  });
}

export function scriptTooLarge(): never {
  const message = '剧本正文超过 256 KiB';
  throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'SCRIPT_TOO_LARGE', message, {
    publicMessage: message,
  });
}

export function inflatePart(bytes: Buffer, remaining: number, raw = false): Buffer {
  const inflate = raw ? inflateRawSync : inflateSync;
  let expanded: Buffer;
  try {
    expanded = inflate(bytes, { maxOutputLength: Math.max(remaining, 1) });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      importTooLarge('文件解压内容超过 32 MiB');
    }
    return invalidImport('压缩内容损坏');
  }
  if (expanded.length > remaining) importTooLarge('文件解压内容超过 32 MiB');
  return expanded;
}
