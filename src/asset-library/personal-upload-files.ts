import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createImageDecoder } from '../generations/decode.ts';
import { normalized } from './personal-folders.ts';

export const MAX_PERSONAL_UPLOAD_BYTES = 20 * 1024 * 1024;
export class PersonalUploadError extends HttpError {}
const types = new Map<string, string>([
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['png', 'image/png'],
  ['mp4', 'video/mp4'],
  ['mp3', 'audio/mpeg'],
]);
const decodeImage = createImageDecoder(true);

export function personalUploadFile(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new PersonalUploadError(HTTP_STATUS.BAD_REQUEST, 'UPLOAD_INPUT_INVALID');
  const file = value as Record<string, unknown>;
  if (Object.keys(file).some((key) => !['filename', 'contentType', 'size'].includes(key)))
    throw new PersonalUploadError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  let filename: string;
  try {
    if (typeof file.filename !== 'string') throw new Error();
    filename = normalized(file.filename).name;
  } catch {
    throw new PersonalUploadError(HTTP_STATUS.BAD_REQUEST, 'UPLOAD_NAME_INVALID');
  }
  const contentType = filename.includes('.')
    ? types.get(filename.slice(filename.lastIndexOf('.') + 1).toLowerCase())
    : undefined;
  const reported =
    typeof file.contentType === 'string' ? file.contentType.trim().toLowerCase() : file.contentType;
  if (
    !contentType ||
    (reported !== undefined &&
      reported !== '' &&
      reported !== 'application/octet-stream' &&
      reported !== contentType &&
      !(contentType === 'audio/mpeg' && reported === 'audio/mp3') &&
      !(contentType === 'image/jpeg' && reported === 'image/jpg'))
  )
    throw new PersonalUploadError(HTTP_STATUS.BAD_REQUEST, 'UPLOAD_TYPE_INVALID');
  if (
    typeof file.size !== 'number' ||
    !Number.isSafeInteger(file.size) ||
    file.size < 1 ||
    file.size > MAX_PERSONAL_UPLOAD_BYTES
  )
    throw new PersonalUploadError(HTTP_STATUS.BAD_REQUEST, 'UPLOAD_SIZE_INVALID');
  return { filename, contentType, size: file.size };
}

/** Only bounded container/header checks; no MP4 tracks or MP3 duration/codec probing. */
export async function validatePersonalUpload(bytes: Uint8Array, contentType: string) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let valid = false;
  if (contentType.startsWith('image/')) {
    try {
      await decodeImage(data, contentType === 'image/png' ? 'png' : 'jpeg');
      valid = true;
    } catch {
      /* Map decode errors to the upload boundary. */
    }
  } else if (contentType === 'video/mp4') {
    valid =
      data.length >= 16 &&
      data.toString('ascii', 4, 8) === 'ftyp' &&
      data.readUInt32BE(0) >= 16 &&
      data.readUInt32BE(0) <= data.length;
  } else if (contentType === 'audio/mpeg') {
    let start = 0;
    if (data.toString('ascii', 0, 3) === 'ID3') {
      if (
        data.length < 10 ||
        ![2, 3, 4].includes(data[3]!) ||
        data.subarray(6, 10).some((byte) => byte > 127)
      )
        throw new PersonalUploadError(HTTP_STATUS.BAD_REQUEST, 'UPLOAD_FILE_INVALID');
      start =
        10 +
        ((data[6]! << 21) | (data[7]! << 14) | (data[8]! << 7) | data[9]!) +
        (data[3] === 4 && data[5]! & 16 ? 10 : 0);
    }
    for (let offset = start; offset + 4 <= Math.min(data.length, start + 4096); offset++) {
      const b = data[offset + 1]!,
        c = data[offset + 2]!;
      if (
        data[offset] === 255 &&
        (b & 224) === 224 &&
        ((b >> 3) & 3) !== 1 &&
        ((b >> 1) & 3) === 1 &&
        c >> 4 !== 15 &&
        ((c >> 2) & 3) !== 3
      ) {
        valid = true;
        break;
      }
    }
  }
  if (!valid) throw new PersonalUploadError(HTTP_STATUS.BAD_REQUEST, 'UPLOAD_FILE_INVALID');
}
