import { openCompoundWordFile } from './compound-word-file.ts';
import { invalidImport, MAX_SCRIPT_BYTES, scriptTooLarge } from './limits.ts';

function invalid(): never {
  return invalidImport('DOC 的 Word 正文或片段表无效');
}

function pieceTable(clx: Buffer) {
  let location = 0;
  while (clx[location] === 1) {
    if (location + 3 > clx.length) invalid();
    location += 3 + clx.readUInt16LE(location + 1);
  }
  if (location + 5 > clx.length || clx[location] !== 2) invalid();
  const length = clx.readUInt32LE(location + 1);
  if (length < 16 || (length - 4) % 12 !== 0 || location + 5 + length !== clx.length) invalid();
  return clx.subarray(location + 5);
}

function visibleText(text: string) {
  const out: string[] = [];
  const fieldCodes: boolean[] = [];
  let hidden = 0;
  for (const char of text) {
    if (char === '\x13') {
      fieldCodes.push(true);
      hidden++;
    } else if (char === '\x14' && fieldCodes.at(-1)) {
      fieldCodes[fieldCodes.length - 1] = false;
      hidden--;
    } else if (char === '\x15' && fieldCodes.pop()) hidden--;
    else if (!hidden && /[\r\v\f\x07]/u.test(char)) out.push('\n');
    else if (!hidden && (char >= ' ' || char === '\t' || char === '\n')) out.push(char);
  }
  if (fieldCodes.length) invalid();
  // Word requires a trailing paragraph marker in every main document.
  return out.join('').replace(/\n$/u, '');
}

/** Extract the main document from an unencrypted Word binary file according to [MS-DOC]. */
export function readBinaryWordScript(bytes: Buffer): string {
  const stream = openCompoundWordFile(bytes);
  const word = stream('WordDocument');
  if (word.length < 34 || word.readUInt16LE(0) !== 0xa5ec || word.readUInt16LE(2) < 0x00c1)
    invalid();
  const flags = word.readUInt16LE(10);
  if ((flags & 0x8100) !== 0) invalidImport('DOC 文件已加密');
  const table = stream((flags & 0x0200) !== 0 ? '1Table' : '0Table');

  // FibRgLw97 follows FibRgW97; the CLX pair is entry 33 of FibRgFcLcb97.
  const lwSizeOffset = 34 + word.readUInt16LE(32) * 2;
  if (lwSizeOffset + 2 > word.length) invalid();
  const lw = lwSizeOffset + 2;
  const lwCount = word.readUInt16LE(lwSizeOffset);
  const fcLcbSizeOffset = lw + lwCount * 4;
  const clxPointer = fcLcbSizeOffset + 2 + 33 * 8;
  if (lwCount < 4 || clxPointer + 8 > word.length || word.readUInt16LE(fcLcbSizeOffset) <= 33)
    invalid();
  const wordBytes = word.readUInt32LE(lw);
  if (wordBytes > word.length || wordBytes < clxPointer + 8) invalid();
  const bodyLength = word.readUInt32LE(lw + 12);
  if (bodyLength > MAX_SCRIPT_BYTES) scriptTooLarge();
  const clxOffset = word.readUInt32LE(clxPointer);
  const clxBytes = word.readUInt32LE(clxPointer + 4);
  if (clxOffset + clxBytes > table.length) invalid();

  const pieces = pieceTable(table.subarray(clxOffset, clxOffset + clxBytes));
  const count = (pieces.length - 4) / 12;
  if (pieces.readUInt32LE(0) !== 0) invalid();
  const ansi = new TextDecoder('windows-1252');
  const chunks: string[] = [];
  let position = 0;
  for (let index = 0; index < count && position < bodyLength; index++) {
    const end = pieces.readUInt32LE((index + 1) * 4);
    if (end <= position) invalid();
    const characters = Math.min(end, bodyLength) - position;
    const location = pieces.readUInt32LE((count + 1) * 4 + index * 8 + 2);
    if ((location & 0x8000_0000) !== 0) invalid();
    const compressed = (location & 0x4000_0000) !== 0;
    const offset = location & 0x3fff_ffff;
    const start = compressed ? offset / 2 : offset;
    const size = compressed ? characters : characters * 2;
    if (!Number.isInteger(start) || start + size > wordBytes) invalid();
    const data = word.subarray(start, start + size);
    chunks.push(compressed ? ansi.decode(data) : data.toString('utf16le'));
    position += characters;
  }
  if (position !== bodyLength) invalid();
  return visibleText(chunks.join(''));
}
