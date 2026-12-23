import {
  importTooLarge,
  invalidImport,
  MAX_EXTRACTED_SCRIPT_UNITS,
  scriptTooLarge,
} from './limits.ts';
import { PdfStream } from './pdf-document.ts';
import type { PdfDocument } from './pdf-document.ts';
import { actualPdfText, readPdfFont } from './pdf-fonts.ts';
import type { PdfTextDecoder } from './pdf-fonts.ts';
import { invalidPdf, isPdfName, pdfDictionary, pdfInteger } from './pdf-syntax.ts';
import type { PdfDictionary, PdfReader, PdfValue } from './pdf-syntax.ts';

const MAX_STATE_DEPTH = 48;
type Matrix = readonly [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

type Graphics = { font: PdfDictionary | undefined; leading: number; matrix: Matrix };
type Replacement = { bytes: Buffer; shown: boolean };
const INLINE_COMPONENTS = new Map([
  ['/G', 1],
  ['/DeviceGray', 1],
  ['/RGB', 3],
  ['/DeviceRGB', 3],
  ['/CMYK', 4],
  ['/DeviceCMYK', 4],
  ['/I', 1],
  ['/Indexed', 1],
]);

export class PdfScriptText {
  readonly #parts: string[] = [];
  #units = 0;
  #pending = '';
  #endsInWhitespace = true;

  append(text: string): void {
    if (text.length === 0) return;
    const separator = this.#pending === ' ' && /^\s/.test(text) ? '' : this.#pending;
    this.#units += text.length + separator.length;
    if (this.#units > MAX_EXTRACTED_SCRIPT_UNITS) scriptTooLarge();
    if (separator) this.#parts.push(separator);
    this.#parts.push(text);
    this.#endsInWhitespace = /\s$/.test(text);
    this.#pending = '';
  }

  newline(): void {
    if (this.#units > 0) this.#pending = '\n';
  }

  wordSpace(): void {
    if (!this.#endsInWhitespace && !this.#pending) this.#pending = ' ';
  }

  result(): string {
    const text = this.#parts.join('');
    if (!text.trim() || text.includes('\0')) invalidImport('PDF 没有可提取的剧本文字');
    return text;
  }
}

export class PdfPageText {
  readonly #document: PdfDocument;
  readonly #resources: PdfDictionary | undefined;
  readonly #output: PdfScriptText;
  readonly #fontCache: Map<PdfDictionary, PdfTextDecoder>;
  readonly #stack: Graphics[] = [];
  readonly #marked: (Replacement | undefined)[] = [];
  #replacement: Replacement | undefined;
  #graphics: Graphics = { font: undefined, leading: 0, matrix: IDENTITY };
  #inText = false;
  #line: Matrix = IDENTITY;
  #lastBaseline: number | undefined;

  constructor(
    document: PdfDocument,
    resources: PdfDictionary | undefined,
    output: PdfScriptText,
    fontCache: Map<PdfDictionary, PdfTextDecoder>,
  ) {
    this.#document = document;
    this.#resources = resources;
    this.#output = output;
    this.#fontCache = fontCache;
  }

  read(content: Buffer): void {
    const reader = this.#document.reader(content);
    let operands: PdfValue[] = [];
    for (let token = reader.next(); token !== undefined; token = reader.next()) {
      if (isOperator(token)) {
        this.#operator(token, operands, reader);
        operands = [];
      } else {
        operands.push(reader.value(token, false));
      }
    }
    if (operands.length > 0 || this.#inText || this.#marked.length > 0 || this.#stack.length > 0) {
      invalidPdf();
    }
  }

  #operator(operator: string, args: PdfValue[], reader: PdfReader): void {
    switch (operator) {
      case 'BI':
        if (this.#inText || args.length !== 0) invalidPdf();
        this.#skipInlineImage(reader);
        return;
      case 'ID':
      case 'EI':
        invalidPdf();
      case 'Do':
        this.#drawObject(args);
        return;
      case 'q':
        if (this.#stack.length >= MAX_STATE_DEPTH) importTooLarge('PDF 图形状态层级超限');
        this.#stack.push({ ...this.#graphics });
        return;
      case 'Q': {
        const state = this.#stack.pop();
        if (!state) invalidPdf();
        this.#graphics = state;
        return;
      }
      case 'cm':
        this.#graphics.matrix = multiply(this.#graphics.matrix, readMatrix(args));
        return;
      case 'BDC':
      case 'BMC':
        this.#mark(args[1]);
        return;
      case 'EMC':
        if (this.#marked.length === 0) invalidPdf();
        this.#replacement = this.#marked.pop();
        return;
      case 'BT':
        if (this.#inText) invalidPdf();
        this.#inText = true;
        this.#line = IDENTITY;
        return;
      case 'ET':
        if (!this.#inText) invalidPdf();
        this.#inText = false;
        return;
    }
    if (this.#inText) this.#textOperator(operator, args);
  }

  #textOperator(operator: string, args: PdfValue[]): void {
    switch (operator) {
      case 'Tf': {
        const font = args[0];
        if (args.length !== 2 || !isPdfName(font) || typeof args[1] !== 'number') invalidPdf();
        this.#graphics.font = pdfDictionary(this.#resource('/Font', font));
        return;
      }
      case 'TL':
        this.#graphics.leading = operandNumber(args[0]);
        return;
      case 'Tm':
        this.#line = readMatrix(args);
        return;
      case 'Td':
      case 'TD': {
        const x = operandNumber(args[0]);
        const y = operandNumber(args[1]);
        if (operator === 'TD') this.#graphics.leading = -y;
        this.#move(x, y);
        return;
      }
      case 'T*':
        this.#nextLine();
        return;
      case "'":
      case '"':
        this.#nextLine();
        this.#show(args[operator === "'" ? 0 : 2]);
        return;
      case 'Tj':
        this.#show(args[0]);
        return;
      case 'TJ':
        if (!Array.isArray(args[0])) invalidPdf();
        for (const part of args[0]) {
          if (typeof part !== 'number') this.#show(part);
          else if (part <= -200 && !this.#replacement) this.#output.wordSpace();
        }
    }
  }

  #drawObject(args: PdfValue[]): void {
    const name = args[0];
    if (this.#inText || args.length !== 1 || !isPdfName(name)) invalidPdf();
    const stream = this.#resource('/XObject', name);
    if (!(stream instanceof PdfStream)) invalidPdf();
    const subtype = stream.dictionary.get('/Subtype');
    if (subtype === '/Image' || subtype === '/PS') return;
    if (subtype !== '/Form') invalidPdf();
    if (stream.dictionary.get('/Subtype2') === '/PS') return;

    const declared = this.#document.resolve(stream.dictionary.get('/Resources'));
    const resources = declared == null ? this.#resources : pdfDictionary(declared);
    const transform = this.#document.resolve(stream.dictionary.get('/Matrix'));
    if (transform != null && !Array.isArray(transform)) invalidPdf();
    const matrix = transform == null ? IDENTITY : readMatrix(transform);
    const child = new PdfPageText(this.#document, resources, this.#output, this.#fontCache);
    child.#graphics = { ...this.#graphics, matrix: multiply(this.#graphics.matrix, matrix) };
    child.#lastBaseline = this.#lastBaseline;
    child.#replacement = this.#replacement;
    this.#document.readForm(stream, (content) => child.read(content));
    this.#lastBaseline = child.#lastBaseline;
  }

  #skipInlineImage(reader: PdfReader): void {
    const image = reader.inlineImageDictionary();
    const filters = image.get('/Filter') ?? image.get('/F');
    const filter = Array.isArray(filters) ? filters[0] : filters;
    if (filter === '/ASCIIHexDecode' || filter === '/AHx') return reader.skipInlineImageData('>');
    if (filter === '/ASCII85Decode' || filter === '/A85') return reader.skipInlineImageData('~>');
    if (filter === '/FlateDecode' || filter === '/Fl') {
      return reader.skipInlineImageData((data) => this.#document.readInlineFlate(data));
    }
    if (filter != null) invalidImport('PDF 内嵌图像使用了不支持的首层过滤器');

    const width = pdfInteger(image.get('/Width') ?? image.get('/W'));
    const height = pdfInteger(image.get('/Height') ?? image.get('/H'));
    const mask = image.get('/ImageMask') ?? image.get('/IM');
    const bits = pdfInteger(
      image.get('/BitsPerComponent') ?? image.get('/BPC') ?? (mask === true ? 1 : undefined),
    );
    if (!width || !height || ![1, 2, 4, 8, 16].includes(bits) || (mask === true && bits !== 1))
      invalidPdf();
    const space = image.get('/ColorSpace') ?? image.get('/CS');
    const components = mask === true ? 1 : this.#inlineComponents(space);
    const length = pdfInteger(Math.ceil((width * bits * components) / 8) * height);
    reader.skipInlineImageData(length);
  }

  #inlineComponents(space: PdfValue | undefined): number {
    const direct = inlineComponents(space);
    if (direct !== undefined) return direct;
    if (isPdfName(space)) {
      const named = inlineComponents(this.#resource('/ColorSpace', space));
      if (named !== undefined) return named;
    }
    return invalidImport('PDF 内嵌图像使用了不支持的色彩空间');
  }

  #mark(properties: PdfValue | undefined): void {
    if (this.#marked.length >= MAX_STATE_DEPTH) importTooLarge('PDF 标记内容层级超限');
    this.#marked.push(this.#replacement);
    if (this.#replacement || properties === undefined) return;
    const resolved = isPdfName(properties) ? this.#resource('/Properties', properties) : properties;
    const actual = this.#document.resolve(pdfDictionary(resolved).get('/ActualText'));
    if (actual == null) return;
    if (!Buffer.isBuffer(actual)) invalidPdf();
    this.#replacement = { bytes: actual, shown: false };
  }

  #nextLine(): void {
    this.#move(0, -this.#graphics.leading);
    if (!this.#replacement?.shown) this.#output.newline();
  }

  #move(x: number, y: number): void {
    const [a, b, c, d, e, f] = this.#line;
    this.#line = [a, b, c, d, a * x + c * y + e, b * x + d * y + f];
  }

  #show(value: PdfValue | undefined): void {
    if (!Buffer.isBuffer(value)) invalidPdf();
    if (this.#replacement?.shown || (value.length === 0 && !this.#replacement)) return;
    const [, b, , d, , f] = this.#graphics.matrix;
    const baseline = b * this.#line[4] + d * this.#line[5] + f;
    if (!Number.isFinite(baseline)) invalidPdf();
    if (this.#lastBaseline !== undefined && Math.abs(this.#lastBaseline - baseline) > 0.5) {
      this.#output.newline();
    }
    this.#lastBaseline = baseline;

    if (this.#replacement) {
      this.#output.append(actualPdfText(this.#replacement.bytes));
      this.#replacement.shown = true;
      return;
    }
    const font = this.#graphics.font;
    if (!font) invalidPdf();
    let decode = this.#fontCache.get(font);
    if (!decode) {
      decode = readPdfFont(this.#document, font);
      this.#fontCache.set(font, decode);
    }
    decode(value, (text) => this.#output.append(text));
  }

  #resource(category: string, name: string): PdfValue | PdfStream | undefined {
    const entries = pdfDictionary(this.#document.resolve(this.#resources?.get(category)));
    return this.#document.resolve(entries.get(name));
  }
}

function inlineComponents(space: PdfValue | PdfStream | undefined): number | undefined {
  const name = Array.isArray(space) ? space[0] : space;
  return isPdfName(name) ? INLINE_COMPONENTS.get(name) : undefined;
}

function isOperator(value: string | number | Buffer): value is string {
  return (
    typeof value === 'string' &&
    !isPdfName(value) &&
    value !== '[' &&
    value !== ']' &&
    value !== '<<' &&
    value !== '>>' &&
    value !== 'null' &&
    value !== 'true' &&
    value !== 'false'
  );
}

function operandNumber(value: PdfValue | undefined): number {
  if (typeof value !== 'number') invalidPdf();
  return value;
}

function readMatrix(args: PdfValue[]): Matrix {
  if (args.length !== 6) invalidPdf();
  const [a, b, c, d, e, f] = args;
  return [
    operandNumber(a),
    operandNumber(b),
    operandNumber(c),
    operandNumber(d),
    operandNumber(e),
    operandNumber(f),
  ];
}

function multiply([a, b, c, d, e, f]: Matrix, [g, h, i, j, k, l]: Matrix): Matrix {
  return [
    a * g + c * h,
    b * g + d * h,
    a * i + c * j,
    b * i + d * j,
    a * k + c * l + e,
    b * k + d * l + f,
  ];
}
