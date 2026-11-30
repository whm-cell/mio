import { inflateSync } from 'node:zlib';
import type { Inflate } from 'node:zlib';
import { inflatePart, importTooLarge, invalidImport, MAX_EXPANDED_BYTES } from './limits.ts';
import {
  invalidPdf,
  pdfArray,
  PdfBudget,
  pdfDictionary,
  pdfInteger,
  PdfReader,
  PdfReference,
} from './pdf-syntax.ts';
import type { PdfDictionary, PdfValue } from './pdf-syntax.ts';

const MAX_XREF_ENTRIES = 100_000;
const MAX_REVISIONS = 32;
const MAX_OBJECT_DEPTH = 48;
const MAX_DECODED_STREAMS = 4096;

type XrefEntry =
  | { type: 'free' }
  | { type: 'file'; offset: number; generation: number }
  | { type: 'compressed'; container: number; index: number };
type XrefSection = { entries: Map<number, XrefEntry>; trailer: PdfDictionary };
type ObjectLocation = { object: number; offset: number };
type ObjectStream = { source: string; locations: ObjectLocation[] };

export class PdfStream {
  readonly dictionary: PdfDictionary;
  readonly bytes: Buffer;

  constructor(dictionary: PdfDictionary, bytes: Buffer) {
    this.dictionary = dictionary;
    this.bytes = bytes;
  }
}

export class PdfDocument {
  readonly budget = new PdfBudget();
  readonly catalog: PdfDictionary;
  readonly #bytes: Buffer;
  readonly #source: string;
  readonly #xref = new Map<number, XrefEntry>();
  readonly #objects = new Map<number, PdfValue | PdfStream>();
  readonly #loading = new Set<number>();
  readonly #activeForms = new Set<PdfStream>();
  readonly #objectStreams = new Map<number, ObjectStream>();
  #remaining = MAX_EXPANDED_BYTES;
  #xrefEntries = 0;
  #streamCount = 0;

  constructor(bytes: Buffer) {
    this.#bytes = bytes;
    this.#source = bytes.toString('latin1');
    if (!/^%PDF-\d\.\d(?:\r|\n)/.test(this.#source)) invalidPdf();
    const end = /(?:^|[\r\n])startxref[\r\n\t ]+(\d+)[\r\n\t ]+%%EOF[\x00\r\n\t ]*$/.exec(
      this.#source.slice(-2048),
    );
    if (!end) invalidPdf();
    this.catalog = pdfDictionary(this.resolve(this.#readXrefs(pdfInteger(Number(end[1])))));
    if (this.catalog.get('/Type') !== '/Catalog') invalidPdf();
  }

  resolve(value: PdfValue | undefined): PdfValue | PdfStream | undefined {
    if (!(value instanceof PdfReference)) return value;
    const entry = this.#xref.get(value.object);
    if (!entry || entry.type === 'free') invalidPdf();
    if (value.generation !== (entry.type === 'file' ? entry.generation : 0)) invalidPdf();
    if (this.#loading.has(value.object)) invalidPdf();
    if (this.#loading.size >= MAX_OBJECT_DEPTH) importTooLarge('PDF 对象引用层级超限');
    const cached = this.#objects.get(value.object);
    if (cached !== undefined) return cached;

    this.#loading.add(value.object);
    const object =
      entry.type === 'file'
        ? this.#readObject(entry.offset, value)
        : this.#readCompressedObject(entry, value.object);
    this.#loading.delete(value.object);
    this.#objects.set(value.object, object);
    return object;
  }

  reader(bytes: Buffer): PdfReader {
    return new PdfReader(bytes, this.budget);
  }

  textStream(value: PdfValue | PdfStream): Buffer {
    const stream = value instanceof PdfStream ? value : this.resolve(value);
    if (!(stream instanceof PdfStream)) invalidPdf();
    if (this.#predictor(stream.dictionary) !== 1) invalidImport('PDF 文本流使用了不支持的解码参数');
    return this.#decode(stream);
  }

  readForm(stream: PdfStream, read: (content: Buffer) => void): void {
    if (this.#activeForms.has(stream)) invalidPdf();
    if (this.#activeForms.size >= MAX_OBJECT_DEPTH) importTooLarge('PDF 表单嵌套层级超限');
    this.#activeForms.add(stream);
    read(this.textStream(stream));
    this.#activeForms.delete(stream);
  }

  readInlineFlate(data: Buffer): number {
    this.#countStream();
    let result: { buffer: Buffer; engine: Inflate };
    try {
      // Node's info option returns the decoder with the compressed byte count.
      result = inflateSync(data, {
        info: true,
        maxOutputLength: Math.max(this.#remaining, 1),
      }) as unknown as typeof result;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
        importTooLarge('PDF 展开内容超过 32 MiB');
      }
      return invalidPdf();
    }
    this.#chargeExpanded(result.buffer.length);
    const consumed = result.engine.bytesWritten;
    if (consumed <= 0 || consumed > data.length) invalidPdf();
    return consumed;
  }

  #countStream(): void {
    if (++this.#streamCount > MAX_DECODED_STREAMS) importTooLarge('PDF 解码流数量超限');
  }

  #chargeExpanded(length: number): void {
    this.#remaining -= length;
    if (this.#remaining < 0) importTooLarge('PDF 展开内容超过 32 MiB');
  }

  #decode(stream: PdfStream): Buffer {
    this.#countStream();
    if (stream.dictionary.has('/F')) invalidImport('PDF 外部文件流不受支持');
    const filters = this.resolve(stream.dictionary.get('/Filter'));
    if (Array.isArray(filters) && filters.length > 1) invalidImport('PDF 流使用了不支持的过滤器');
    const filter = Array.isArray(filters) ? this.resolve(filters[0]) : filters;
    if (filter != null && filter !== '/FlateDecode') invalidImport('PDF 流使用了不支持的过滤器');
    const data =
      filter === '/FlateDecode' ? inflatePart(stream.bytes, this.#remaining) : stream.bytes;
    this.#chargeExpanded(data.length);
    return data;
  }

  #predictor(dictionary: PdfDictionary): number {
    const parameters = this.resolve(dictionary.get('/DecodeParms'));
    const parameter = Array.isArray(parameters) ? this.resolve(parameters[0]) : parameters;
    return parameter == null ? 1 : pdfInteger(pdfDictionary(parameter).get('/Predictor') ?? 1);
  }

  #readObject(offset: number, expected?: PdfReference): PdfValue | PdfStream {
    const reader = this.#readerAt(offset);
    const object = pdfInteger(reader.next());
    const generation = pdfInteger(reader.next());
    reader.expect('obj');
    if (expected && (object !== expected.object || generation !== expected.generation))
      invalidPdf();
    const value = reader.value();
    const end = reader.next();
    if (end === 'endobj') return value;
    if (end !== 'stream') invalidPdf();
    const dictionary = pdfDictionary(value);
    const start = reader.streamStart();
    const length = pdfInteger(this.resolve(dictionary.get('/Length')));
    if (length > this.#bytes.length - start) invalidPdf();
    const trailer = new PdfReader(this.#source, this.budget, start + length);
    trailer.expect('endstream');
    trailer.expect('endobj');
    return new PdfStream(dictionary, this.#bytes.subarray(start, start + length));
  }

  #readerAt(offset: number): PdfReader {
    if (offset >= this.#bytes.length) invalidPdf();
    return new PdfReader(this.#source, this.budget, offset);
  }

  #readXrefs(first: number): PdfReference {
    const seen = new Set<number>();
    let root: PdfValue | undefined;
    let offset: number | undefined = first;
    while (offset !== undefined) {
      if (seen.has(offset)) invalidPdf();
      if (seen.size >= MAX_REVISIONS) importTooLarge('PDF 修订数超限');
      seen.add(offset);
      const section: XrefSection = this.#source.startsWith('xref', offset)
        ? this.#readXrefTable(offset)
        : this.#readXrefStream(offset);
      if (section.trailer.has('/Encrypt')) invalidImport('加密 PDF 不受支持');
      root ??= section.trailer.get('/Root');
      const supplemental = section.trailer.get('/XRefStm');
      if (supplemental !== undefined) {
        const hybrid = this.#readXrefStream(pdfInteger(supplemental));
        if (hybrid.trailer.has('/Encrypt')) invalidImport('加密 PDF 不受支持');
        this.#mergeXref(hybrid.entries);
      }
      this.#mergeXref(section.entries);
      const previous: PdfValue | undefined = section.trailer.get('/Prev');
      offset = previous === undefined ? undefined : pdfInteger(previous);
    }
    if (!(root instanceof PdfReference)) invalidPdf();
    return root;
  }

  #mergeXref(entries: Map<number, XrefEntry>): void {
    for (const [object, entry] of entries) {
      if (!this.#xref.has(object)) this.#xref.set(object, entry);
    }
  }

  #countEntries(count: number): void {
    this.#xrefEntries += count;
    if (this.#xrefEntries > MAX_XREF_ENTRIES) importTooLarge('PDF 对象数超限');
  }

  #readXrefTable(offset: number): XrefSection {
    const reader = this.#readerAt(offset);
    reader.expect('xref');
    const entries = new Map<number, XrefEntry>();
    for (let start = reader.next(); start !== 'trailer'; start = reader.next()) {
      const first = pdfInteger(start);
      const count = pdfInteger(reader.next());
      this.#countEntries(count);
      for (let index = 0; index < count; index++) {
        const position = pdfInteger(reader.next());
        const generation = pdfInteger(reader.next());
        const type = reader.next();
        if (type !== 'n' && type !== 'f') invalidPdf();
        const object = pdfInteger(first + index);
        if (entries.has(object)) invalidPdf();
        entries.set(
          object,
          type === 'n' ? { type: 'file', offset: position, generation } : { type: 'free' },
        );
      }
    }
    return { entries, trailer: pdfDictionary(reader.value()) };
  }

  #readXrefStream(offset: number): XrefSection {
    const stream = this.#readObject(offset);
    if (!(stream instanceof PdfStream) || stream.dictionary.get('/Type') !== '/XRef') invalidPdf();
    const trailer = stream.dictionary;
    if (trailer.has('/Encrypt')) invalidImport('加密 PDF 不受支持');
    const widths = pdfArray(trailer.get('/W')).map(pdfInteger);
    if (widths.length !== 3 || widths.some((width) => width > 8)) invalidPdf();
    const [typeWidth = 0, second = 0, third = 0] = widths;
    const rowWidth = typeWidth + second + third;
    if (rowWidth === 0) invalidPdf();
    const size = pdfInteger(trailer.get('/Size'));
    const index = pdfArray(trailer.get('/Index') ?? [0, size]).map(pdfInteger);
    if (index.length % 2 !== 0) invalidPdf();

    const rowCount = index.reduce((count, value, i) => (i % 2 === 0 ? count : count + value), 0);
    this.#countEntries(rowCount);
    const data = this.#decode(stream);
    const predictor = this.#predictor(trailer);
    const rows = predictor === 1 ? data : decodeXrefPredictor(data, rowWidth, rowCount, predictor);
    if (rows.length !== rowCount * rowWidth) invalidPdf();

    const entries = new Map<number, XrefEntry>();
    let position = 0;
    for (let i = 0; i < index.length; i += 2) {
      const first = pdfInteger(index[i]);
      const count = pdfInteger(index[i + 1]);
      if (count > size - first) invalidPdf();
      for (let row = 0; row < count; row++) {
        const type = typeWidth === 0 ? 1 : readField(rows, position, typeWidth);
        const a = readField(rows, position + typeWidth, second);
        const b = readField(rows, position + typeWidth + second, third);
        if (entries.has(first + row)) invalidPdf();
        entries.set(first + row, xrefEntry(type, a, b));
        position += rowWidth;
      }
    }
    return { entries, trailer };
  }

  #readCompressedObject(
    entry: Extract<XrefEntry, { type: 'compressed' }>,
    object: number,
  ): PdfValue {
    const { source, locations } = this.#readObjectStream(entry.container);
    const location = locations[entry.index];
    if (location?.object !== object) invalidPdf();
    const reader = new PdfReader(
      source.slice(location.offset, locations[entry.index + 1]?.offset),
      this.budget,
    );
    const value = reader.value();
    if (reader.next() !== undefined || value instanceof PdfReference) invalidPdf();
    return value;
  }

  #readObjectStream(object: number): ObjectStream {
    const cached = this.#objectStreams.get(object);
    if (cached) return cached;
    if (this.#xref.get(object)?.type !== 'file') invalidPdf();
    const stream = this.resolve(new PdfReference(object, 0));
    if (!(stream instanceof PdfStream) || stream.dictionary.get('/Type') !== '/ObjStm')
      invalidPdf();
    if (this.#predictor(stream.dictionary) !== 1) invalidImport('PDF 对象流使用了不支持的解码参数');
    const source = this.#decode(stream).toString('latin1');
    const first = pdfInteger(stream.dictionary.get('/First'));
    const count = pdfInteger(stream.dictionary.get('/N'));
    if (first >= source.length) invalidPdf();
    this.budget.use(count);
    const index = new PdfReader(source.slice(0, first), this.budget);
    const locations: ObjectLocation[] = [];
    for (let i = 0; i < count; i++) {
      const id = pdfInteger(index.next());
      const offset = first + pdfInteger(index.next());
      if (offset >= source.length || offset <= (locations.at(-1)?.offset ?? -1)) invalidPdf();
      locations.push({ object: id, offset });
    }
    if (index.next() !== undefined) invalidPdf();
    const objects = { source, locations };
    this.#objectStreams.set(object, objects);
    return objects;
  }
}

function xrefEntry(type: number, a: number, b: number): XrefEntry {
  if (type === 1) return { type: 'file', offset: a, generation: b };
  if (type === 2) return { type: 'compressed', container: a, index: b };
  // Unrecognized xref entry types are treated as unavailable objects by PDF readers.
  return { type: 'free' };
}

function readField(bytes: Buffer, offset: number, width: number): number {
  let value = 0;
  for (let i = 0; i < width; i++) value = value * 256 + bytes.readUInt8(offset + i);
  return pdfInteger(value);
}

function decodeXrefPredictor(
  data: Buffer,
  width: number,
  count: number,
  predictor: number,
): Buffer {
  if (predictor < 10 || predictor > 15 || data.length !== (width + 1) * count) invalidPdf();
  const result = Buffer.alloc(width * count);
  for (let row = 0; row < count; row++) {
    const source = row * (width + 1);
    const target = row * width;
    const filter = data.readUInt8(source);
    if (filter > 4) invalidPdf();
    for (let column = 0; column < width; column++) {
      const left = column === 0 ? 0 : result.readUInt8(target + column - 1);
      const up = row === 0 ? 0 : result.readUInt8(target + column - width);
      const corner = row === 0 || column === 0 ? 0 : result.readUInt8(target + column - width - 1);
      result[target + column] =
        data.readUInt8(source + column + 1) + pngAdjustment(filter, left, up, corner);
    }
  }
  return result;
}

function pngAdjustment(filter: number, left: number, up: number, corner: number): number {
  if (filter === 0) return 0;
  if (filter === 1) return left;
  if (filter === 2) return up;
  if (filter === 3) return Math.floor((left + up) / 2);
  const estimate = left + up - corner;
  const leftDistance = Math.abs(estimate - left);
  const upDistance = Math.abs(estimate - up);
  const cornerDistance = Math.abs(estimate - corner);
  if (leftDistance <= upDistance && leftDistance <= cornerDistance) return left;
  return upDistance <= cornerDistance ? up : corner;
}
