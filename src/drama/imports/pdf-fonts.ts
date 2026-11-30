import { invalidImport } from './limits.ts';
import type { PdfDocument } from './pdf-document.ts';
import { invalidPdf, isPdfName, pdfInteger } from './pdf-syntax.ts';
import type { PdfDictionary, PdfReader, PdfValue } from './pdf-syntax.ts';

type Append = (text: string) => void;
export type PdfTextDecoder = (bytes: Buffer, append: Append) => void;
const UTF16 = new TextDecoder('utf-16be', { fatal: true, ignoreBOM: true });
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAC_ROMAN = new TextDecoder('macintosh');
const WIN_ANSI = new TextDecoder('windows-1252');
const PDF_DOC_DIACRITICS = '˘ˇˆ˙˝˛˚˜';
const PDF_DOC_SYMBOLS = '•†‡…—–ƒ⁄‹›−‰„“”‘’‚™ﬁﬂŁŒŠŸŽıłœšž';
const CODE_WIDTH = 2 ** 32;

export function actualPdfText(bytes: Buffer): string {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return decodeUnicode(UTF16, bytes.subarray(2));
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return decodeUnicode(UTF8, bytes.subarray(3));
  }
  return bytes.toString('latin1').replace(/[\x18-\x1f\x7f-\xa0\xad]/g, (character) => {
    const code = character.charCodeAt(0);
    if (code < 32) return PDF_DOC_DIACRITICS.charAt(code - 0x18);
    if (code === 0xa0) return '€';
    if (code === 0x7f || code === 0x9f || code === 0xad) invalidPdf();
    return PDF_DOC_SYMBOLS.charAt(code - 0x80);
  });
}

export function readPdfFont(document: PdfDocument, dictionary: PdfDictionary): PdfTextDecoder {
  const mapping = dictionary.get('/ToUnicode');
  if (mapping != null) return readCmap(document, mapping);

  const subtype = dictionary.get('/Subtype');
  if (subtype !== '/Type1' && subtype !== '/MMType1' && subtype !== '/TrueType') {
    return invalidImport('PDF 字体缺少可用的 Unicode 映射');
  }
  const encoding = document.resolve(dictionary.get('/Encoding'));
  if (encoding instanceof Map) return readSimpleEncoding(document, encoding);
  if (encoding == null || isPdfName(encoding)) return simpleDecoder(encoding);
  return invalidPdf();
}

function readSimpleEncoding(
  document: PdfDocument,
  encoding: Map<string, PdfValue>,
): PdfTextDecoder {
  const base = document.resolve(encoding.get('/BaseEncoding'));
  if (base != null && !isPdfName(base)) invalidPdf();
  const decode = simpleDecoder(base);
  const differences = document.resolve(encoding.get('/Differences'));
  if (differences == null) return decode;
  if (!Array.isArray(differences)) invalidPdf();

  const overrides = new Set<number>();
  let code = -1;
  for (const value of differences) {
    if (typeof value === 'number') {
      code = pdfInteger(value);
    } else {
      if (code < 0 || code > 255 || !isPdfName(value)) invalidPdf();
      overrides.add(code++);
    }
  }
  return (bytes, append) => {
    if (bytes.some((value) => overrides.has(value)))
      invalidImport('PDF 字体使用了不支持的自定义字符编码');
    decode(bytes, append);
  };
}

function simpleDecoder(encoding: string | null | undefined): PdfTextDecoder {
  if (encoding === '/MacRomanEncoding') return (bytes, append) => append(MAC_ROMAN.decode(bytes));
  if (encoding === '/WinAnsiEncoding') return (bytes, append) => append(WIN_ANSI.decode(bytes));
  if (encoding == null || encoding === '/StandardEncoding') {
    return (bytes, append) => {
      if (bytes.some((code) => code > 126)) invalidImport('PDF 字体缺少可用的 Unicode 映射');
      append(bytes.toString('ascii'));
    };
  }
  return invalidImport('PDF 字体使用了不支持的字符编码');
}

function readCmap(document: PdfDocument, stream: PdfValue): PdfTextDecoder {
  const reader = document.reader(document.textStream(stream));
  const mappings = new Map<number, string>();
  let last: unknown;
  for (let token = reader.next(); token !== undefined; token = reader.next()) {
    if (token === 'usecmap') invalidImport('PDF 字体使用了外部 Unicode 映射');
    if (token === 'beginbfchar') {
      const count = pdfInteger(last);
      document.budget.use(count);
      for (let i = 0; i < count; i++) {
        const source = readCode(reader.next());
        addMapping(document, mappings, source, reader.next());
      }
      reader.expect('endbfchar');
    } else if (token === 'beginbfrange') {
      const count = pdfInteger(last);
      document.budget.use(count);
      for (let i = 0; i < count; i++) addRange(document, reader, mappings);
      reader.expect('endbfrange');
    }
    last = token;
  }
  if (mappings.size === 0) invalidPdf();
  return (bytes, append) => showMappedText(mappings, bytes, append);
}

function addRange(document: PdfDocument, reader: PdfReader, mappings: Map<number, string>): void {
  const first = readCode(reader.next());
  const last = readCode(reader.next());
  if (last < first || Math.floor(first / CODE_WIDTH) !== Math.floor(last / CODE_WIDTH))
    invalidPdf();
  const count = last - first + 1;
  document.budget.use(count);
  const target = reader.next();
  if (target === '[') {
    for (let code = first; code <= last; code++)
      addMapping(document, mappings, code, reader.next());
    reader.expect(']');
    return;
  }
  if (!Buffer.isBuffer(target) || target.length < 2 || target.length > 512) invalidPdf();
  const part = target.length - 1;
  const start = target.readUInt8(part);
  if (start + count > 256) invalidPdf();
  for (let i = 0; i < count; i++) {
    target[part] = start + i;
    addMapping(document, mappings, first + i, target);
  }
}

function readCode(value: unknown): number {
  if (!Buffer.isBuffer(value) || value.length < 1 || value.length > 4) invalidPdf();
  return value.length * CODE_WIDTH + value.readUIntBE(0, value.length);
}

function addMapping(
  document: PdfDocument,
  mappings: Map<number, string>,
  code: number,
  value: unknown,
): void {
  if (!Buffer.isBuffer(value) || value.length > 512 || value.length % 2 !== 0) invalidPdf();
  document.budget.use(8 + value.length);
  mappings.set(code, decodeUnicode(UTF16, value));
}

function showMappedText(mappings: Map<number, string>, bytes: Buffer, append: Append): void {
  // Code spaces in a CMap are prefix-disjoint. The width also distinguishes leading zeroes.
  let code = 0;
  let width = 0;
  for (const byte of bytes) {
    code = code * 256 + byte;
    width++;
    const text = mappings.get(width * CODE_WIDTH + code);
    if (text !== undefined) {
      append(text);
      code = 0;
      width = 0;
    } else if (width === 4) {
      invalidImport('PDF 字符缺少可用的 Unicode 映射');
    }
  }
  if (width !== 0) invalidImport('PDF 字符缺少可用的 Unicode 映射');
}

function decodeUnicode(decoder: TextDecoder, value: Buffer): string {
  try {
    return decoder.decode(value);
  } catch {
    return invalidPdf();
  }
}
