import { invalidImport } from './limits.ts';

const signature = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const endOfChain = 0xffff_fffe;
const freeSector = 0xffff_ffff;
const entryBytes = 128;
const miniSectorBytes = 64;
const miniStreamCutoff = 4096;

function invalid(): never {
  return invalidImport('DOC 的复合文件目录或扇区链无效');
}

function readChain(
  first: number,
  sectorCount: number,
  next: (id: number) => number,
  read: (id: number) => Buffer,
  bytes?: number,
): Buffer {
  const visited = new Set<number>();
  const sectors: Buffer[] = [];
  let total = 0;
  for (let id = first; id !== endOfChain; id = next(id)) {
    if (id >= sectorCount || visited.has(id) || (bytes !== undefined && total >= bytes)) invalid();
    visited.add(id);
    const sector = read(id);
    sectors.push(sector);
    total += sector.length;
  }
  if (bytes !== undefined && total < bytes) invalid();
  return Buffer.concat(sectors, bytes ?? total);
}

/** Read only root-level Word streams from the bounded [MS-CFB] container. */
export function openCompoundWordFile(bytes: Buffer): (name: string) => Buffer {
  if (bytes.length < 512 || !bytes.subarray(0, signature.length).equals(signature)) invalid();
  const version = bytes.readUInt16LE(26);
  const sectorShift = bytes.readUInt16LE(30);
  if (
    bytes.readUInt16LE(28) !== 0xfffe ||
    !((version === 3 && sectorShift === 9) || (version === 4 && sectorShift === 12)) ||
    bytes.readUInt16LE(32) !== 6 ||
    bytes.readUInt32LE(56) !== miniStreamCutoff
  )
    invalid();

  const sectorBytes = 1 << sectorShift;
  if (bytes.length % sectorBytes !== 0) invalid();
  const sectorCount = bytes.length / sectorBytes - 1;
  const readSector = (id: number) => bytes.subarray((id + 1) * sectorBytes, (id + 2) * sectorBytes);
  const fatCount = bytes.readUInt32LE(44);
  const difatCount = bytes.readUInt32LE(72);
  if (fatCount === 0 || fatCount > sectorCount || difatCount > sectorCount) invalid();

  const fatIds = new Set<number>();
  function collectFat(entryBlock: Buffer) {
    for (let offset = 0; offset < entryBlock.length && fatIds.size < fatCount; offset += 4) {
      const id = entryBlock.readUInt32LE(offset);
      if (id === freeSector) continue;
      if (id >= sectorCount || fatIds.has(id)) invalid();
      fatIds.add(id);
    }
  }
  collectFat(bytes.subarray(76, 512));
  const extra = new Set<number>();
  let difat = bytes.readUInt32LE(68);
  for (let index = 0; index < difatCount; index++) {
    if (difat >= sectorCount || extra.has(difat)) invalid();
    extra.add(difat);
    const sector = readSector(difat);
    collectFat(sector.subarray(0, -4));
    difat = sector.readUInt32LE(sectorBytes - 4);
  }
  if (fatIds.size !== fatCount || (difatCount > 0 && difat !== endOfChain)) invalid();
  const fat = [...fatIds].map(readSector);
  const fatNext = (id: number) => {
    const offset = id * 4;
    const sector = fat[Math.floor(offset / sectorBytes)];
    return sector?.readUInt32LE(offset % sectorBytes) ?? invalid();
  };
  const normalStream = (first: number, length?: number) =>
    readChain(first, sectorCount, fatNext, readSector, length);

  const directory = normalStream(bytes.readUInt32LE(48));
  if (directory.length < entryBytes || directory[66] !== 5) invalid();
  const nameToEntry = new Map<string, Buffer>();
  const unvisited = [directory.readUInt32LE(76)];
  const visited = new Set<number>();
  while (unvisited.length) {
    const id = unvisited.pop()!;
    if (id === freeSector) continue;
    const offset = id * entryBytes;
    if (id === 0 || offset >= directory.length || visited.has(id)) invalid();
    visited.add(id);
    const entry = directory.subarray(offset, offset + entryBytes);
    unvisited.push(entry.readUInt32LE(68), entry.readUInt32LE(72));
    if (entry[66] !== 2) continue;
    const nameBytes = entry.readUInt16LE(64);
    if (nameBytes < 2 || nameBytes > 64 || nameBytes % 2 !== 0) invalid();
    const name = entry.toString('utf16le', 0, nameBytes - 2).toLowerCase();
    if (nameToEntry.has(name)) invalid();
    nameToEntry.set(name, entry);
  }

  const streamSize = (entry: Buffer) => {
    const size = version === 4 ? entry.readBigUInt64LE(120) : BigInt(entry.readUInt32LE(120));
    if (size > BigInt(bytes.length)) invalid();
    return Number(size);
  };
  let mini: { readonly fat: Buffer; readonly stream: Buffer } | undefined;
  return (name) => {
    const entry = nameToEntry.get(name.toLowerCase());
    if (!entry) return invalid();
    const length = streamSize(entry);
    const first = entry.readUInt32LE(116);
    if (length === 0) return Buffer.alloc(0);
    if (length >= miniStreamCutoff) return normalStream(first, length);

    mini ??= {
      fat: normalStream(bytes.readUInt32LE(60), bytes.readUInt32LE(64) * sectorBytes),
      stream: normalStream(directory.readUInt32LE(116), streamSize(directory)),
    };
    const { fat, stream } = mini;
    const miniCount = Math.min(fat.length / 4, Math.ceil(stream.length / miniSectorBytes));
    return readChain(
      first,
      miniCount,
      (id) => fat.readUInt32LE(id * 4),
      (id) => stream.subarray(id * miniSectorBytes, (id + 1) * miniSectorBytes),
      length,
    );
  };
}
