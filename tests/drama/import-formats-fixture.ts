import { crc32, deflateRawSync } from 'node:zlib';

const DOC_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const XML = '<?xml version="1.0" encoding="UTF-8"?>';

function officeZip(parts: Readonly<Record<string, string>>, compressWord = false): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  let centralBytes = 0;
  for (const [name, xml] of Object.entries(parts)) {
    const filename = Buffer.from(name);
    const contents = Buffer.from(xml);
    const method = name === 'word/document.xml' && !compressWord ? 0 : 8;
    const payload = method === 0 ? contents : deflateRawSync(contents);
    const checksum = crc32(contents);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0x21, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(contents.length, 22);
    localHeader.writeUInt16LE(filename.length, 26);
    local.push(localHeader, filename, payload);

    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(method, 10);
    directory.writeUInt16LE(0x21, 14);
    directory.writeUInt32LE(checksum, 16);
    directory.writeUInt32LE(payload.length, 20);
    directory.writeUInt32LE(contents.length, 24);
    directory.writeUInt16LE(filename.length, 28);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, filename);
    offset += localHeader.length + filename.length + payload.length;
    centralBytes += directory.length + filename.length;
  }

  const count = Object.keys(parts).length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(centralBytes, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function relationshipXml(entries: readonly string[]): string {
  return `${XML}<Relationships xmlns="${PACKAGE_REL}">${entries.join('')}</Relationships>`;
}

function originalPart(part: string): string {
  return relationshipXml([
    `<Relationship Id="rId1" Type="${DOC_REL}/officeDocument" Target="${part}"/>`,
  ]);
}

function contentTypes(parts: Readonly<Record<string, string>>): string {
  const overrides = Object.entries(parts).map(
    ([name, type]) =>
      `<Override PartName="/${name}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`,
  );
  return `${XML}<Types xmlns="${CONTENT_TYPES}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`;
}

type Cell = string | number | null | { readonly runs: readonly string[] };

interface SheetFixture {
  readonly name: string;
  readonly rows: readonly (readonly Cell[] | null)[];
  readonly rowNumbers?: readonly number[];
}

export const storyboardHeaders = [
  '分镜号',
  '画面描述',
  '景别',
  '运镜',
  '拍摄角度',
  '构图',
  '光影',
  '环境音',
  '台词分配',
  '分镜时长',
] as const;
export const storyboardShotRow = [
  1,
  '小雨站在路口',
  '中景',
  '固定机位',
  '平视拍摄',
  '中心构图',
  '路灯',
  '风声',
  '小雨：到了',
  '4s',
] as const;

function workbookCell(
  column: number,
  row: number,
  cell: Exclude<Cell, null>,
  strings?: Map<string, number>,
): string {
  // These fixtures use columns A through J, plus K to test the template boundary.
  const reference = `${String.fromCharCode(65 + column)}${row}`;
  if (typeof cell === 'number') return `<c r="${reference}"><v>${cell}</v></c>`;
  if (cell === '' && !strings) return `<c r="${reference}" t="inlineStr"/>`;
  const text = (part: string) => `<t xml:space="preserve">${escapeXml(part)}</t>`;
  const markup =
    typeof cell === 'string' ? text(cell) : cell.runs.map((run) => `<r>${text(run)}</r>`).join('');
  if (!strings) return `<c r="${reference}" t="inlineStr"><is>${markup}</is></c>`;
  const index = strings.get(markup) ?? strings.size;
  strings.set(markup, index);
  return `<c r="${reference}" t="s"><v>${index}</v></c>`;
}

export function storyboardWorkbook(
  sheets: readonly SheetFixture[],
  storage: 'inline' | 'shared' = 'inline',
): Buffer {
  const shared = storage === 'shared' ? new Map<string, number>() : undefined;
  const parts: Record<string, string> = { '_rels/.rels': originalPart('xl/workbook.xml') };
  const types: Record<string, string> = { 'xl/workbook.xml': 'spreadsheetml.sheet.main' };
  const tabEntries: string[] = [];
  const relationships: string[] = [];
  sheets.forEach((sheet, index) => {
    const id = (sheets.length - index) * 3;
    const target = `xl/worksheets/tab${id}.xml`;
    const relative = index % 2 === 0 ? `/${target}` : target.slice(3);
    tabEntries.push(`<sheet name="${escapeXml(sheet.name)}" sheetId="${id}" link:id="rId${id}"/>`);
    relationships.unshift(
      `<Relationship Id="rId${id}" Type="${DOC_REL}/worksheet" Target="${relative}"/>`,
    );
    const rows = sheet.rows.map((row, rowIndex) => {
      if (!row) return '';
      const number = sheet.rowNumbers?.[rowIndex] ?? rowIndex + 1;
      const cells = row.map((cell, column) =>
        cell === null ? '' : workbookCell(column, number, cell, shared),
      );
      return `<row r="${number}">${cells.join('')}</row>`;
    });
    parts[target] =
      `${XML}<worksheet xmlns="${SHEET}"><sheetData>${rows.join('')}</sheetData></worksheet>`;
    types[target] = 'spreadsheetml.worksheet';
  });
  if (shared) {
    const target = 'xl/strings.xml';
    const items = [...shared.keys()].map((value) => `<si>${value}</si>`);
    parts[target] =
      `${XML}<sst xmlns="${SHEET}" uniqueCount="${shared.size}">${items.join('')}</sst>`;
    relationships.push(
      `<Relationship Id="rIdStrings" Type="${DOC_REL}/sharedStrings" Target="strings.xml"/>`,
    );
    types[target] = 'spreadsheetml.sharedStrings';
  }
  parts['[Content_Types].xml'] = contentTypes(types);
  parts['xl/workbook.xml'] =
    `${XML}<workbook xmlns="${SHEET}" xmlns:link="${DOC_REL}"><sheets>${tabEntries.join('')}</sheets></workbook>`;
  parts['xl/_rels/workbook.xml.rels'] = relationshipXml(relationships);
  return officeZip(parts);
}

export function wordDocument(body: string, compress = false): Buffer {
  return officeZip(
    {
      '[Content_Types].xml': contentTypes({
        'word/document.xml': 'wordprocessingml.document.main',
      }),
      '_rels/.rels': originalPart('word/document.xml'),
      'word/document.xml': `${XML}<w:document xmlns:w="${WORD}"><w:body>${body}</w:body></w:document>`,
    },
    compress,
  );
}
