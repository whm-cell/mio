import { deflateSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { parseScriptDocument } from '../../src/drama/imports/index.ts';
import { readPdfScript } from '../../src/drama/imports/pdf.ts';

type ObjectBody = string | Buffer;
const heading = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1');
const latinFont =
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';

function stream(content: ObjectBody, options: { flate?: boolean; entries?: string } = {}): Buffer {
  const raw = Buffer.from(content);
  const data = options.flate ? deflateSync(raw) : raw;
  const filter = options.flate ? '/Filter [/FlateDecode]' : '';
  return Buffer.concat([
    Buffer.from(`<< /Length ${data.length} ${filter} ${options.entries ?? ''} >>\nstream\n`),
    data,
    Buffer.from('\nendstream'),
  ]);
}

function object(id: number, body: ObjectBody): Buffer {
  return Buffer.concat([
    Buffer.from(`${id} 0 obj\n`),
    Buffer.from(body),
    Buffer.from('\nendobj\n'),
  ]);
}

function tablePdf(objects: ObjectBody[], trailer = ''): Buffer {
  const buffers: Buffer[] = [heading];
  const rows = ['0000000000 65535 f \n'];
  let offset = heading.length;
  for (const [index, value] of objects.entries()) {
    rows.push(`${String(offset).padStart(10, '0')} 00000 n \n`);
    const buffer = object(index + 1, value);
    buffers.push(buffer);
    offset += buffer.length;
  }
  const xref = `xref\n0 ${rows.length}\n${rows.join('')}trailer\n<< /Size ${rows.length} /Root 1 0 R ${trailer} >>`;
  return Buffer.concat([...buffers, Buffer.from(`${xref}\nstartxref\n${offset}\n%%EOF\n`)]);
}

function singlePage(content: ObjectBody, extra: ObjectBody[] = [], trailer = ''): Buffer {
  return tablePdf(
    [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Count 1 /Kids [3 0 R] /MediaBox [0 0 612 792] >>',
      '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      stream(content),
      latinFont,
      ...extra,
    ],
    trailer,
  );
}

it('extracts text in page-tree order with inherited fonts, continued content and line breaks', () => {
  const pdf = tablePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [4 0 R 3 0 R] /Resources << /Font << /F1 8 0 R >> >> /MediaBox [0 0 612 792] >>',
    '<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>',
    '<< /Type /Page /Parent 2 0 R /Contents [5 0 R 6 0 R] >>',
    stream(String.raw`% BT (unrelated comment) Tj ET
BT /F1 12 Tf 16 TL 1 0 0 1 72 700 Tm (Act \050One\051) Tj T* [(Night) -245 `),
    stream(String.raw`(falls)] TJ (Hero\222s line) ' 0 0 (End of act.) " ET`, { flate: true }),
    stream('BT /F1 12 Tf 1 0 0 1 72 700 Tm (Act Two) Tj 0 -16 Td (Dawn.) Tj ET'),
    latinFont,
  ]);

  expect(readPdfScript(pdf)).toBe(
    'Act (One)\nNight falls\nHero’s line\nEnd of act.\nAct Two\nDawn.',
  );
});

it('uses each font’s ToUnicode mappings and applies ActualText across same-line text objects', () => {
  const content = stream(
    `q BT 12 0 0 12 60 676 Tm /C1 1 Tf <0001> Tj ET
/Span << /ActualText <FEFF4E00> >> BDC
BT 12 0 0 12 72 676 Tm /C1 1 Tf <0002> Tj <0002> Tj ET EMC
BT 12 0 0 12 84 676 Tm /C1 1 Tf [<00030004> 0 <00300031>] TJ ET
BT 12 0 0 12 60 652 Tm /C2 1 Tf <000181> Tj ET Q`,
    { flate: true },
  );
  const cmap = (body: string) => stream(`begincmap\n${body}\nendcmap`, { flate: true });
  const pdf = tablePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] /MediaBox [0 0 612 792] >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /C1 5 0 R /C2 6 0 R >> >> /Contents 4 0 R >>',
    content,
    '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 7 0 R >>',
    '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 8 0 R >>',
    cmap(`1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange
2 beginbfchar\n<0001> <7B2C>\n<0002> <2F00>\nendbfchar
2 beginbfrange\n<0003> <0004> [<96C6> <FF1A>]\n<0030> <0031> <0041>\nendbfrange`),
    cmap(`2 begincodespacerange\n<00 00> <00 FF>\n<81> <81>\nendcodespacerange
2 beginbfchar\n<0001> <8239>\n<81> <D83CDF19>\nendbfchar`),
  ]);

  expect(readPdfScript(pdf)).toBe('第一集：AB\n船🌙');
});

it('reads page dictionaries from an object stream and PNG-predicted cross-reference stream', () => {
  const dictionaries = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] /MediaBox [0 0 612 792] >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 6 0 R >> >> /Contents 4 0 R >>',
  ];
  const offsets: string[] = [];
  let body = '';
  for (const [index, dictionary] of dictionaries.entries()) {
    offsets.push(`${index + 1} ${body.length}`);
    body += `${dictionary}\n`;
  }
  const index = `${offsets.join(' ')} `;
  const content = object(4, stream('BT /F1 12 Tf (Object stream) Tj ET'));
  const compressed = object(
    5,
    stream(index + body, {
      flate: true,
      entries: `/Type /ObjStm /N 3 /First ${index.length}`,
    }),
  );
  const font = object(6, latinFont);
  const xref = heading.length + content.length + compressed.length + font.length;
  const rows = [
    [0, 0, 255],
    [2, 5, 0],
    [2, 5, 1],
    [2, 5, 2],
    [1, heading.length, 0],
    [1, heading.length + content.length, 0],
    [1, xref - font.length, 0],
    [1, xref, 0],
  ];
  const predicted = Buffer.alloc(rows.length * 7);
  let previous = Buffer.alloc(6);
  for (const [index, [type = 0, location = 0, generation = 0]] of rows.entries()) {
    const row = Buffer.alloc(6);
    row[0] = type;
    row.writeUInt32BE(location, 1);
    row[5] = generation;
    predicted[index * 7] = 2;
    for (let column = 0; column < 6; column++) {
      predicted[index * 7 + column + 1] = row.readUInt8(column) - previous.readUInt8(column);
    }
    previous = row;
  }
  const xrefObject = object(
    7,
    stream(predicted, {
      flate: true,
      entries:
        '/Type /XRef /Root 1 0 R /Size 8 /W [1 4 1] /DecodeParms [<< /Predictor 12 /Columns 6 >>]',
    }),
  );
  const pdf = Buffer.concat([
    heading,
    content,
    compressed,
    font,
    xrefObject,
    Buffer.from(`startxref\n${xref}\n%%EOF\n`),
  ]);

  expect(readPdfScript(pdf)).toBe('Object stream');
});

it('reads nested form text in the invoking graphics state and skips an image XObject', () => {
  const pdf = tablePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] /MediaBox [0 0 612 792] >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 9 0 R >> /XObject << /Scene 5 0 R >> >> /Contents 4 0 R >>',
    stream(
      'BT /F1 12 Tf 1 0 0 1 72 700 Tm (Page ) Tj ET q 1 0 0 1 0 600 cm /Scene Do Q BT 1 0 0 1 72 660 Tm (Tail) Tj ET',
    ),
    stream('BT /F1 12 Tf 1 0 0 1 100 80 Tm (A) Tj ET /Nested Do q 6 0 0 6 120 76 cm /Art Do Q', {
      flate: true,
      entries:
        '/Type /XObject /Subtype /Form /BBox [0 0 612 140] /Matrix [1 0 0 1 0 20] /Resources << /Font << /F1 7 0 R >> /XObject << /Nested 6 0 R /Art 10 0 R >> >>',
    }),
    stream('BT /F1 12 Tf 1 0 0 1 112 80 Tm (B) Tj ET', {
      entries: '/Type /XObject /Subtype /Form /BBox [0 0 612 140]',
    }),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 8 0 R >>',
    stream(
      'begincmap\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n2 beginbfchar\n<41> <7532>\n<42> <4E59>\nendbfchar\nendcmap',
    ),
    latinFont,
    stream(Buffer.from([42]), {
      entries:
        '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8',
    }),
  ]);

  expect(readPdfScript(pdf)).toBe('Page 甲乙\nTail');
});

it.each([
  { name: 'raw pixels', filter: '', width: 4, data: Buffer.from(' EI ') },
  { name: 'FlateDecode', filter: '/F /Fl', width: 1, data: deflateSync(Buffer.from([42])) },
  { name: 'ASCIIHexDecode', filter: '/F /AHx', width: 1, data: Buffer.from('2A>') },
  { name: 'ASCII85Decode', filter: '/F /A85', width: 4, data: Buffer.from('z~>') },
])('retains text before and after an inline image with $name', ({ filter, width, data }) => {
  const content = Buffer.concat([
    Buffer.from(
      `BT /F1 12 Tf 1 0 0 1 72 700 Tm (Before) Tj ET q BI /W ${width} /H 1 /CS /G /BPC 8 ${filter} ID `,
    ),
    data,
    Buffer.from('\nEI Q BT 1 0 0 1 72 670 Tm (After) Tj ET'),
  ]);

  expect(readPdfScript(singlePage(content))).toBe('Before\nAfter');
});

it('returns an invalid import for an image-only PDF, damaged content and an encrypted trailer', () => {
  const imageOnly = tablePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] /MediaBox [0 0 612 792] >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Scan 5 0 R >> >> /Contents 4 0 R >>',
    stream('q 612 0 0 792 0 0 cm /Scan Do Q'),
    stream(Buffer.from([0]), {
      entries:
        '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8',
    }),
  ]);
  const valid = singlePage('BT /F1 12 Tf (Scene) Tj ET');
  const encrypted = singlePage(
    'BT /F1 12 Tf (Scene) Tj ET',
    ['<< /Filter /Standard >>'],
    '/Encrypt 6 0 R',
  );
  for (const pdf of [
    imageOnly,
    valid.subarray(0, valid.length - 8),
    singlePage('BT (Scene) Tj'),
    encrypted,
  ]) {
    expect(() => readPdfScript(pdf)).toThrow(
      expect.objectContaining({ status: 400, code: 'IMPORT_INVALID' }),
    );
  }
});

it('applies the script limit to normal uncompressed text', () => {
  expect(
    parseScriptDocument('稿.pdf', singlePage(`BT /F1 12 Tf (${'a'.repeat(300_000)}) Tj ET`)),
  ).toHaveLength(300_000);
  const pdf = singlePage(`BT /F1 12 Tf (${'a'.repeat(300_001)}) Tj ET`);
  expect(() => parseScriptDocument('稿.pdf', pdf)).toThrow(
    expect.objectContaining({ status: 413, code: 'SCRIPT_TOO_LARGE' }),
  );
});

function compressedTextPdf(text: string) {
  const hex = Buffer.from(text, 'utf16le').swap16().toString('hex');
  return tablePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] /MediaBox [0 0 612 792] >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    stream(`/Span << /ActualText <feff${hex}> >> BDC BT /F1 12 Tf (Text) Tj ET EMC`, {
      flate: true,
    }),
    latinFont,
  ]);
}

it('extracts 90,000 Chinese characters from a compressed PDF under 256 KiB', () => {
  const text = '山'.repeat(90_000);
  const pdf = compressedTextPdf(text);
  expect(pdf.length).toBeLessThan(256 * 1024);
  expect(parseScriptDocument('稿.pdf', pdf)).toBe(text);
});

it('counts PDF code points after removing the leading BOM and normalizing CRLF', () => {
  const read = (body: string) =>
    parseScriptDocument('稿.pdf', compressedTextPdf('\ufeff' + body + '\r\n尾'));
  for (const size of [299_999, 300_000]) {
    const body = '🌙'.repeat(size - 2);
    expect(read(body)).toBe(body + '\n尾');
  }
  expect(() => read('🌙'.repeat(299_999))).toThrow(
    expect.objectContaining({
      status: 413,
      code: 'SCRIPT_TOO_LARGE',
      publicMessage: '剧本正文超过 30 万字符，请精简内容后重试。',
    }),
  );
});

it('applies the resource limit to a deeply nested regular PDF value', () => {
  const pdf = singlePage(
    'BT /F1 12 Tf (Scene) Tj ET',
    [],
    `/Extra ${'['.repeat(64)}0${']'.repeat(64)}`,
  );
  expect(() => readPdfScript(pdf)).toThrow(
    expect.objectContaining({ status: 413, code: 'IMPORT_TOO_LARGE' }),
  );
});
