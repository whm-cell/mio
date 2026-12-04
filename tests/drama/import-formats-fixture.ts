import { crc32, deflateRawSync, gunzipSync } from 'node:zlib';

const DOC_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const XML = '<?xml version="1.0" encoding="UTF-8"?>';

function officeZip(parts: Readonly<Record<string, string>>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  let centralBytes = 0;
  for (const [name, xml] of Object.entries(parts)) {
    const filename = Buffer.from(name);
    const contents = Buffer.from(xml);
    const method = name === 'word/document.xml' ? 0 : 8;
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

export function wordDocument(body: string): Buffer {
  return officeZip({
    '[Content_Types].xml': contentTypes({ 'word/document.xml': 'wordprocessingml.document.main' }),
    '_rels/.rels': originalPart('word/document.xml'),
    'word/document.xml': `${XML}<w:document xmlns:w="${WORD}"><w:body>${body}</w:body></w:document>`,
  });
}

// LibreOffice Writer exported these synthetic paragraphs using the MS Word 97 filter.
const classicWordFixture =
  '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';

export const classicWordText =
  '旧版 Word 剧本\n第一场：阿青走进山城。\nOld Word ending: the copper key returns.';

export function classicWordDocument() {
  return gunzipSync(Buffer.from(classicWordFixture, 'base64'));
}
