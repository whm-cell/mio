import { crc32 } from 'node:zlib';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';

const LOCAL_HEADER_BYTES = 30;
const DIRECTORY_HEADER_BYTES = 46;
const END_RECORD_BYTES = 22;
const ZIP_VERSION = 20;
const UTF8 = 0x0800;
const DOS_DATE = 33; // 1980-01-01, the earliest DOS date.

export type JianyingZipFile = {
  readonly path: string;
  readonly sizeBytes: number;
} & (
  | { readonly read: () => Uint8Array | Promise<Uint8Array> }
  | { readonly entries: readonly JianyingZipFile[] }
);

export function jianyingZipLayout(
  files: readonly Pick<JianyingZipFile, 'path' | 'sizeBytes'>[],
  maxBytes: number,
) {
  let directoryStart = 0;
  let directorySize = 0;
  for (const { path, sizeBytes } of files) {
    const nameBytes = Buffer.byteLength(path);
    directoryStart += LOCAL_HEADER_BYTES + nameBytes + sizeBytes;
    directorySize += DIRECTORY_HEADER_BYTES + nameBytes;
  }
  const total = directoryStart + directorySize + END_RECORD_BYTES;
  if (total > maxBytes)
    throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'JIANYING_EXPORT_TOO_LARGE');
  return { directoryStart, directorySize, total };
}

const ORIGINAL_READ_CONCURRENCY = 4;

/** Complete each bounded batch before handing its bytes off in archive order. */
export async function* readArchiveInOrder<Item, Value>(
  items: readonly Item[],
  read: (item: Item) => Value | Promise<Value>,
) {
  for (let start = 0; start < items.length; start += ORIGINAL_READ_CONCURRENCY) {
    const batch = items.slice(start, start + ORIGINAL_READ_CONCURRENCY);
    const results = await Promise.allSettled(batch.map(async (item) => read(item)));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      yield [batch[index]!, result.value] as const;
    }
  }
}

async function fillArchive(
  archive: Buffer,
  files: readonly JianyingZipFile[],
  layout: ReturnType<typeof jianyingZipLayout>,
): Promise<void> {
  const { directoryStart, directorySize } = layout;
  let local = 0;
  let directory = directoryStart;
  for await (const [file, data] of readArchiveInOrder(files, (entry) =>
    'read' in entry ? entry.read() : undefined,
  )) {
    const { sizeBytes } = file;
    const name = Buffer.from(file.path);
    const start = local + LOCAL_HEADER_BYTES + name.length;
    if ('entries' in file) {
      const nested = jianyingZipLayout(file.entries, sizeBytes);
      if (nested.total !== sizeBytes)
        throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');
      // Write the inner ZIP in its outer payload to keep one archive allocation.
      await fillArchive(archive.subarray(start, start + sizeBytes), file.entries, nested);
    } else {
      if (data?.byteLength !== sizeBytes)
        throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');
      archive.set(data, start);
    }
    const checksum = crc32(archive.subarray(start, start + sizeBytes));

    archive.writeUInt32LE(0x04034b50, local);
    archive.writeUInt16LE(ZIP_VERSION, local + 4);
    archive.writeUInt16LE(UTF8, local + 6);
    archive.writeUInt16LE(DOS_DATE, local + 12);
    archive.writeUInt32LE(checksum, local + 14);
    archive.writeUInt32LE(sizeBytes, local + 18);
    archive.writeUInt32LE(sizeBytes, local + 22);
    archive.writeUInt16LE(name.length, local + 26);
    name.copy(archive, local + LOCAL_HEADER_BYTES);

    archive.writeUInt32LE(0x02014b50, directory);
    archive.writeUInt16LE(ZIP_VERSION, directory + 4);
    archive.writeUInt16LE(ZIP_VERSION, directory + 6);
    archive.writeUInt16LE(UTF8, directory + 8);
    archive.writeUInt16LE(DOS_DATE, directory + 14);
    archive.writeUInt32LE(checksum, directory + 16);
    archive.writeUInt32LE(sizeBytes, directory + 20);
    archive.writeUInt32LE(sizeBytes, directory + 24);
    archive.writeUInt16LE(name.length, directory + 28);
    archive.writeUInt32LE(local, directory + 42);
    name.copy(archive, directory + DIRECTORY_HEADER_BYTES);
    local += LOCAL_HEADER_BYTES + name.length + sizeBytes;
    directory += DIRECTORY_HEADER_BYTES + name.length;
  }

  archive.writeUInt32LE(0x06054b50, directory);
  archive.writeUInt16LE(files.length, directory + 8);
  archive.writeUInt16LE(files.length, directory + 10);
  archive.writeUInt32LE(directorySize, directory + 12);
  archive.writeUInt32LE(directoryStart, directory + 16);
}

/** STORE keeps the encoded originals intact and bounds the final allocation exactly. */
export async function writeJianyingZip(
  files: readonly JianyingZipFile[],
  maxBytes: number,
): Promise<Buffer> {
  const layout = jianyingZipLayout(files, maxBytes);
  const archive = Buffer.alloc(layout.total);
  await fillArchive(archive, files, layout);
  return archive;
}
