import { crc32 } from 'node:zlib';
import { importTooLarge, inflatePart, invalidImport, MAX_EXPANDED_BYTES } from './limits.ts';

const MAX_ZIP_ENTRIES = 4096;
const ZIP_ENCRYPTION = 0x41;
const DATA_DESCRIPTOR = 0x08;
const ZIP64_SIZE = 0xffffffff;

interface ZipEntry {
  readonly localOffset: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly checksum: number;
  readonly method: number;
  readonly flags: number;
  readonly nameBytes: Buffer;
}

function invalidZip(): never {
  return invalidImport('Office 压缩包无效、损坏或已加密');
}

function zipDirectoryEnd(bytes: Buffer): number {
  // The comment can contain signatures, so only accept one whose comment ends at EOF.
  const latest = bytes.length - 22;
  for (let offset = latest; offset >= Math.max(0, latest - 0xffff); offset -= 1) {
    if (
      bytes.readUInt32LE(offset) === 0x06054b50 &&
      bytes.readUInt16LE(offset + 20) === latest - offset
    ) {
      return offset;
    }
  }
  return invalidZip();
}

function zipDirectory(bytes: Buffer): { offset: number; entries: ReadonlyMap<string, ZipEntry> } {
  const end = zipDirectoryEnd(bytes);
  const count = bytes.readUInt16LE(end + 10);
  const offset = bytes.readUInt32LE(end + 16);
  if (
    bytes.readUInt32LE(end + 4) !== 0 ||
    bytes.readUInt16LE(end + 8) !== count ||
    offset + bytes.readUInt32LE(end + 12) !== end
  ) {
    return invalidZip();
  }
  if (count > MAX_ZIP_ENTRIES) importTooLarge('Office 压缩包条目超过 4096 项');

  const entries = new Map<string, ZipEntry>();
  let cursor = offset;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50) return invalidZip();
    const nameSize = bytes.readUInt16LE(cursor + 28);
    const flags = bytes.readUInt16LE(cursor + 8);
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameSize);
    const name = nameBytes.toString(flags & 0x800 ? 'utf8' : 'latin1');
    const next =
      cursor + 46 + nameSize + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32);
    if (
      next > end ||
      !name ||
      entries.has(name) ||
      flags & ZIP_ENCRYPTION ||
      bytes.readUInt16LE(cursor + 34)
    ) {
      return invalidZip();
    }
    const entry = {
      localOffset: bytes.readUInt32LE(cursor + 42),
      compressedSize: bytes.readUInt32LE(cursor + 20),
      size: bytes.readUInt32LE(cursor + 24),
      checksum: bytes.readUInt32LE(cursor + 16),
      method: bytes.readUInt16LE(cursor + 10),
      flags,
      nameBytes,
    };
    if (
      entry.localOffset + 30 > offset ||
      entry.compressedSize === ZIP64_SIZE ||
      entry.size === ZIP64_SIZE
    ) {
      return invalidZip();
    }
    entries.set(name, entry);
    cursor = next;
  }
  if (cursor !== end) return invalidZip();
  return { offset, entries };
}

function compressedEntry(bytes: Buffer, entry: ZipEntry, directoryOffset: number): Buffer {
  const { localOffset, flags, method, nameBytes, compressedSize, size, checksum } = entry;
  if (
    bytes.readUInt32LE(localOffset) !== 0x04034b50 ||
    bytes.readUInt16LE(localOffset + 6) !== flags ||
    bytes.readUInt16LE(localOffset + 8) !== method ||
    (method !== 0 && method !== 8)
  ) {
    return invalidZip();
  }
  const nameStart = localOffset + 30;
  const nameEnd = nameStart + bytes.readUInt16LE(localOffset + 26);
  const start = nameEnd + bytes.readUInt16LE(localOffset + 28);
  if (
    start + compressedSize > directoryOffset ||
    !nameBytes.equals(bytes.subarray(nameStart, nameEnd))
  ) {
    return invalidZip();
  }
  if (!(flags & DATA_DESCRIPTOR)) {
    const localCompressed = bytes.readUInt32LE(localOffset + 18);
    const localSize = bytes.readUInt32LE(localOffset + 22);
    if (
      bytes.readUInt32LE(localOffset + 14) !== checksum ||
      (localCompressed !== compressedSize && localCompressed !== ZIP64_SIZE) ||
      (localSize !== size && localSize !== ZIP64_SIZE)
    ) {
      return invalidZip();
    }
  }
  return bytes.subarray(start, start + compressedSize);
}

export function openZip(bytes: Buffer): { read(name: string): Buffer } {
  const { offset, entries } = zipDirectory(bytes);
  let remaining = MAX_EXPANDED_BYTES;
  return {
    read(name) {
      const entry = entries.get(name);
      if (!entry) return invalidImport('Office 文件缺少必需部件');
      if (entry.size > remaining) importTooLarge('Office 解压内容超过 32 MiB');
      const data = compressedEntry(bytes, entry, offset);
      const expanded = entry.method === 8 ? inflatePart(data, remaining, true) : data;
      if (expanded.length !== entry.size || crc32(expanded) !== entry.checksum) return invalidZip();
      remaining -= expanded.length;
      return expanded;
    },
  };
}
