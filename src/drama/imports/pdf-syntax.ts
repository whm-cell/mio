import { importTooLarge, invalidImport } from './limits.ts';

const MAX_PDF_OPERATIONS = 2_000_000;
const MAX_VALUE_DEPTH = 48;
const MAX_STRING_BYTES = 4 * 1024 * 1024;
const SPACE = /[\x00\t\n\f\r ]*/y;
const COMMENT = /%[^\r\n]*/y;
const WORD = /[^\x00\t\n\f\r ()<>[\]{}/%]+/y;
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const EOL = /\r\n?|\n/y;
const WHITE_BYTE = /^[\x00\t\n\f\r ]$/;
const INLINE_HEX = /[0-9A-Fa-f\x00\t\n\f\r ]*>/y;
const INLINE_ASCII85 = /[!-uz\x00\t\n\f\r ]*~>/y;
const LITERAL_ESCAPE = new Map([
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['b', '\b'],
  ['f', '\f'],
  ['\n', ''],
  ['\r', ''],
  ['\r\n', ''],
]);

export class PdfBudget {
  #remaining = MAX_PDF_OPERATIONS;

  use(count = 1): void {
    this.#remaining -= count;
    if (this.#remaining < 0) importTooLarge('PDF 结构超限');
  }
}

export class PdfReference {
  readonly object: number;
  readonly generation: number;

  constructor(object: number, generation: number) {
    this.object = object;
    this.generation = generation;
  }
}

export type PdfDictionary = Map<string, PdfValue>;
export type PdfValue =
  string | number | boolean | null | Buffer | PdfReference | PdfValue[] | PdfDictionary;
type PdfToken = string | number | Buffer;
type Scanned = { value: PdfToken; end: number };

export function invalidPdf(): never {
  return invalidImport('PDF 结构无效或损坏');
}

export function pdfInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalidPdf();
  return value;
}

export function isPdfName(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/');
}

export function pdfDictionary(value: unknown): PdfDictionary {
  if (!(value instanceof Map)) invalidPdf();
  return value as PdfDictionary;
}

export function pdfArray(value: PdfValue | undefined): PdfValue[] {
  if (!Array.isArray(value)) invalidPdf();
  return value;
}

export class PdfReader {
  readonly #source: string;
  readonly #bytes: Buffer | undefined;
  readonly #budget: PdfBudget;
  readonly #pending: Scanned[] = [];
  #position: number;

  constructor(source: string | Buffer, budget: PdfBudget, position = 0) {
    this.#source = typeof source === 'string' ? source : source.toString('latin1');
    this.#bytes = typeof source === 'string' ? undefined : source;
    this.#budget = budget;
    this.#position = position;
  }

  next(): PdfToken | undefined {
    const token = this.#pending.shift() ?? this.#scan(this.#position);
    if (token) this.#position = token.end;
    return token?.value;
  }

  expect(value: string): void {
    if (this.next() !== value) invalidPdf();
  }

  streamStart(): number {
    // The line delimiter is not part of a stream's declared byte length.
    EOL.lastIndex = this.#position;
    if (!EOL.exec(this.#source)) invalidPdf();
    return EOL.lastIndex;
  }

  inlineImageDictionary(): PdfDictionary {
    return this.#dictionary(false, 0, 'ID');
  }

  skipInlineImageData(boundary: number | '>' | '~>' | ((data: Buffer) => number)): void {
    if (typeof boundary === 'string') {
      const encoded = boundary === '>' ? INLINE_HEX : INLINE_ASCII85;
      encoded.lastIndex = this.#position;
      if (!encoded.exec(this.#source)) invalidPdf();
      this.#position = encoded.lastIndex;
    } else {
      // Exactly one byte separates ID from raw or binary-compressed image data.
      if (!this.#bytes || !WHITE_BYTE.test(this.#source[this.#position] ?? '')) invalidPdf();
      const start = this.#position + 1;
      const length =
        typeof boundary === 'number' ? boundary : boundary(this.#bytes.subarray(start));
      const end = start + length;
      if (!WHITE_BYTE.test(this.#source[end] ?? '')) invalidPdf();
      this.#position = end;
    }
    this.expect('EI');
  }

  value(start = this.next(), references = true, depth = 0): PdfValue {
    if (depth > MAX_VALUE_DEPTH) importTooLarge('PDF 对象嵌套层级超限');
    if (start === '<<') return this.#dictionary(references, depth);
    if (start === '[') return this.#array(references, depth);
    if (start === 'null') return null;
    if (start === 'true' || start === 'false') return start === 'true';
    if (Buffer.isBuffer(start) || isPdfName(start)) return start;
    if (typeof start === 'number') return references ? this.#numberOrReference(start) : start;
    return invalidPdf();
  }

  #peek(index: number): PdfToken | undefined {
    while (this.#pending.length <= index) {
      const token = this.#scan(this.#pending.at(-1)?.end ?? this.#position);
      if (!token) return undefined;
      this.#pending.push(token);
    }
    return this.#pending[index]?.value;
  }

  #numberOrReference(object: number): number | PdfReference {
    const generation = this.#peek(0);
    if (typeof generation !== 'number' || this.#peek(1) !== 'R') return object;
    this.next();
    this.next();
    return new PdfReference(pdfInteger(object), pdfInteger(generation));
  }

  #dictionary(references: boolean, depth: number, close = '>>'): PdfDictionary {
    const result: PdfDictionary = new Map();
    for (let key = this.next(); key !== close; key = this.next()) {
      if (!isPdfName(key) || result.has(key)) invalidPdf();
      result.set(key, this.value(this.next(), references, depth + 1));
    }
    return result;
  }

  #array(references: boolean, depth: number): PdfValue[] {
    const result: PdfValue[] = [];
    for (let next = this.next(); next !== ']'; next = this.next()) {
      result.push(this.value(next, references, depth + 1));
    }
    return result;
  }

  #scan(offset: number): Scanned | undefined {
    const start = this.#skipSpace(offset);
    const char = this.#source[start];
    if (char === undefined) return undefined;
    this.#budget.use();
    if (char === '(') return readLiteral(this.#source, start + 1);
    if (char === '<' && this.#source[start + 1] !== '<') return readHex(this.#source, start + 1);
    const pair = this.#source.slice(start, start + 2);
    if (pair === '<<' || pair === '>>') return { value: pair, end: start + 2 };
    WORD.lastIndex = char === '/' ? start + 1 : start;
    const word = WORD.exec(this.#source)?.[0];
    if (char === '/')
      return { value: `/${decodeName(word ?? '')}`, end: start + 1 + (word?.length ?? 0) };
    if (!word) return { value: char, end: start + 1 };
    if (word.length > 4096) importTooLarge('PDF 标记长度超限');
    if (!NUMBER.test(word)) return { value: word, end: WORD.lastIndex };
    const number = Number(word);
    if (!Number.isFinite(number)) invalidPdf();
    return { value: number, end: WORD.lastIndex };
  }

  #skipSpace(offset: number): number {
    let position = offset;
    for (;;) {
      SPACE.lastIndex = position;
      SPACE.exec(this.#source);
      position = SPACE.lastIndex;
      if (this.#source[position] !== '%') return position;
      COMMENT.lastIndex = position;
      COMMENT.exec(this.#source);
      position = COMMENT.lastIndex;
    }
  }
}

function decodeName(word: string): string {
  if (word.length > 4096) importTooLarge('PDF 名称长度超限');
  return word.replace(/#([\da-fA-F]{2})/g, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function readHex(source: string, start: number): Scanned {
  const end = source.indexOf('>', start);
  if (end < 0) invalidPdf();
  if (end - start > MAX_STRING_BYTES) importTooLarge('PDF 字符串长度超限');
  const hex = source.slice(start, end).replace(/[\x00\t\n\f\r ]/g, '');
  if (/[^\da-fA-F]/.test(hex)) invalidPdf();
  const value = Buffer.from(hex.length % 2 === 0 ? hex : `${hex}0`, 'hex');
  return { value, end: end + 1 };
}

function readLiteral(source: string, start: number): Scanned {
  const symbols = /[()\\]/g;
  symbols.lastIndex = start;
  let depth = 1;
  for (let match = symbols.exec(source); match; match = symbols.exec(source)) {
    if (match.index - start > MAX_STRING_BYTES) importTooLarge('PDF 字符串长度超限');
    if (match[0] === '\\') {
      symbols.lastIndex++;
    } else if (match[0] === '(') {
      depth++;
    } else if (--depth === 0) {
      const value = source
        .slice(start, match.index)
        .replace(
          /\\(?:([0-7]{1,3})|(\r\n|[\s\S]))|\r\n?/g,
          (_whole, octal: string | undefined, escaped: string | undefined) => {
            if (octal !== undefined) return String.fromCharCode(Number.parseInt(octal, 8) & 255);
            if (escaped !== undefined) return LITERAL_ESCAPE.get(escaped) ?? escaped;
            return '\n';
          },
        );
      return { value: Buffer.from(value, 'latin1'), end: match.index + 1 };
    }
  }
  return invalidPdf();
}
