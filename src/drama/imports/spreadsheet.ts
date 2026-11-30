import { posix } from 'node:path';
import { importTooLarge, invalidImport, MAX_EXPANDED_BYTES } from './limits.ts';
import { readXml, xmlChildren, xmlText } from './xml.ts';
import type { XmlElement } from './xml.ts';
import { openZip } from './zip.ts';

const SHEET_NAMESPACES = [
  'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  'http://purl.oclc.org/ooxml/spreadsheetml/main',
];
const DOCUMENT_RELATIONSHIPS = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
];
const PACKAGE_RELATIONSHIPS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const ROW_MAX = 1_048_576;
const COLUMN_MAX = 16_384;

interface WorkbookRelation {
  readonly type: string;
  readonly target: string;
  readonly external: boolean;
}

interface WorkbookRow {
  readonly number: number;
  readonly cells: ReadonlyMap<number, string | number>;
}

interface Worksheet {
  readonly name: string;
  readonly position: number;
  readonly rows: readonly WorkbookRow[];
}

function invalidWorkbook(): never {
  return invalidImport('Excel 工作簿结构无效或损坏');
}

function requireSheetPart(bytes: Buffer, element: string): XmlElement {
  const root = readXml(bytes);
  if (root.name !== element || !SHEET_NAMESPACES.includes(root.namespace)) return invalidWorkbook();
  return root;
}

function relations(bytes: Buffer): ReadonlyMap<string, WorkbookRelation> {
  const root = readXml(bytes);
  if (root.name !== 'Relationships' || root.namespace !== PACKAGE_RELATIONSHIPS)
    return invalidWorkbook();
  const result = new Map<string, WorkbookRelation>();
  for (const node of xmlChildren(root, 'Relationship')) {
    const id = node.attributes.get('Id');
    const type = node.attributes.get('Type');
    const target = node.attributes.get('Target');
    if (!id || !type || !target || result.has(id)) return invalidWorkbook();
    result.set(id, { type, target, external: node.attributes.get('TargetMode') === 'External' });
  }
  return result;
}

function relationTarget(relation: WorkbookRelation): string {
  const { target } = relation;
  if (relation.external || target.startsWith('//') || /[\\#?:]/u.test(target))
    return invalidWorkbook();
  const part = posix.normalize(target.startsWith('/') ? target.slice(1) : `xl/${target}`);
  if (part === '.' || part === '..' || part.startsWith('../')) return invalidWorkbook();
  return part;
}

function hasRelationType(relation: WorkbookRelation, type: string): boolean {
  return DOCUMENT_RELATIONSHIPS.some((namespace) => relation.type === `${namespace}/${type}`);
}

function spreadsheetText(value: string): string {
  const decoded = value.replace(/_x([A-Fa-f\d]{4})_/gu, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
  if (decoded.includes('\0') || !decoded.isWellFormed()) return invalidWorkbook();
  return decoded;
}

function richText(element: XmlElement): string {
  const parts: string[] = [];
  for (const child of element.children) {
    if (typeof child === 'string' || child.namespace !== element.namespace) continue;
    if (child.name === 't') parts.push(spreadsheetText(xmlText(child)));
    if (child.name === 'r') {
      for (const text of xmlChildren(child, 't')) parts.push(spreadsheetText(xmlText(text)));
    }
  }
  return parts.join('');
}

function cellValue(cell: XmlElement, strings: readonly string[]): string | number {
  const type = cell.attributes.get('t') ?? 'n';
  const inline = xmlChildren(cell, 'is');
  const values = xmlChildren(cell, 'v');
  if (type === 'inlineStr') {
    if (inline.length > 1 || values.length) return invalidWorkbook();
    const text = inline[0];
    return text ? richText(text) : '';
  }
  if (inline.length || values.length > 1) return invalidWorkbook();
  const value = values[0] ? xmlText(values[0]) : '';
  if ((!values.length || (type !== 'str' && !value)) && xmlChildren(cell, 'f').length) {
    return invalidImport('Excel 公式缺少已保存的计算结果，请在 Excel 计算并保存后再导入');
  }
  if (type === 's') {
    if (!values.length) return '';
    const index = value.trim();
    const shared = /^\d+$/u.test(index) ? strings[Number(index)] : undefined;
    if (shared === undefined) return invalidWorkbook();
    return shared;
  }
  if (type === 'n' && value.trim()) {
    const numeric = value.trim();
    const parsed = Number(numeric);
    if (
      !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(numeric) ||
      !Number.isFinite(parsed)
    ) {
      return invalidWorkbook();
    }
    return parsed;
  }
  if (type === 'str') return spreadsheetText(value);
  if (type === 'b') {
    if (value === '1') return 'TRUE';
    if (value === '0') return 'FALSE';
  }
  if (type === 'n' || type === 'd' || (type === 'b' && !value)) return value;
  if (type === 'e') return invalidImport('Excel 包含计算错误，请修正后再导入');
  return invalidWorkbook();
}

function coordinates(cell: XmlElement): { column: number; row: number } | null {
  const reference = cell.attributes.get('r');
  if (reference === undefined) return null;
  const location = /^([A-Z]{1,3})([1-9]\d{0,6})$/u.exec(reference);
  if (!location?.[1] || !location[2]) return invalidWorkbook();
  let column = 0;
  for (const letter of location[1]) column = column * 26 + letter.charCodeAt(0) - 64;
  return { column, row: Number(location[2]) };
}

function readWorksheet(
  bytes: Buffer,
  strings: readonly string[],
  remainingBytes: number,
): { rows: WorkbookRow[]; textBytes: number } {
  const root = requireSheetPart(bytes, 'worksheet');
  const sheetData = xmlChildren(root, 'sheetData');
  const content = sheetData[0];
  if (!content || sheetData.length !== 1) return invalidWorkbook();
  let previousRow = 0;
  let textBytes = 0;
  const rows: WorkbookRow[] = [];
  for (const row of xmlChildren(content, 'row')) {
    const cells = xmlChildren(row, 'c');
    const hint = cells.find((cell) => cell.attributes.has('r'));
    const implicit = (hint && coordinates(hint)?.row) ?? previousRow + 1;
    const number = Number(row.attributes.get('r') ?? implicit);
    if (!Number.isInteger(number) || number <= previousRow || number > ROW_MAX)
      return invalidWorkbook();
    previousRow = number;
    const result = new Map<number, string | number>();
    let previousColumn = 0;
    for (const cell of cells) {
      const position = coordinates(cell);
      const column = position?.column ?? previousColumn + 1;
      if (
        (position && position.row !== number) ||
        column <= previousColumn ||
        column > COLUMN_MAX
      ) {
        return invalidWorkbook();
      }
      previousColumn = column;
      const value = cellValue(cell, strings);
      const text = String(value);
      textBytes += Buffer.byteLength(text);
      if (textBytes > remainingBytes) importTooLarge('Excel 单元格文本超过 32 MiB');
      const cleaned = text
        .replace(/\u00a0/gu, ' ')
        .replace(/\r\n?/gu, '\n')
        .trim();
      if (cleaned) result.set(column, typeof value === 'number' ? value : cleaned);
    }
    if (result.size) rows.push({ number, cells: result });
  }
  return { rows, textBytes };
}

export function* readWorkbook(bytes: Buffer): Generator<Worksheet> {
  const zip = openZip(bytes);
  const workbook = requireSheetPart(zip.read('xl/workbook.xml'), 'workbook');
  const relationshipMap = relations(zip.read('xl/_rels/workbook.xml.rels'));
  const sharedRelations = [...relationshipMap.values()].filter((relation) =>
    hasRelationType(relation, 'sharedStrings'),
  );
  if (sharedRelations.length > 1) return invalidWorkbook();
  const shared = sharedRelations[0];
  const strings = shared
    ? xmlChildren(requireSheetPart(zip.read(relationTarget(shared)), 'sst'), 'si').map(richText)
    : [];

  const sheets = xmlChildren(workbook, 'sheets');
  const sheetList = sheets[0];
  if (!sheetList || sheets.length !== 1) return invalidWorkbook();
  let position = 0;
  let remainingBytes = MAX_EXPANDED_BYTES;
  const used = new Set<string>();
  for (const sheet of xmlChildren(sheetList, 'sheet')) {
    position += 1;
    const name = sheet.attributes.get('name');
    const relatedId = DOCUMENT_RELATIONSHIPS.map((namespace) =>
      sheet.attributes.get(`${namespace} id`),
    ).find(Boolean);
    const relation = relatedId ? relationshipMap.get(relatedId) : undefined;
    if (!name || !relation) return invalidWorkbook();
    if (hasRelationType(relation, 'chartsheet')) continue;
    if (!hasRelationType(relation, 'worksheet')) return invalidWorkbook();
    const part = relationTarget(relation);
    if (used.has(part)) return invalidWorkbook();
    used.add(part);
    const { rows, textBytes } = readWorksheet(zip.read(part), strings, remainingBytes);
    remainingBytes -= textBytes;
    yield { name: spreadsheetText(name), position, rows };
  }
}
