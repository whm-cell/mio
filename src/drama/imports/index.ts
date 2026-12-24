import { extname } from 'node:path';
import {
  countCodePoints,
  IMPORT_MAX_BYTES,
  importTooLarge,
  invalidImport,
  MAX_SCRIPT_CODE_POINTS,
  normalizeScriptText,
  scriptTooLarge,
} from './limits.ts';
import { readPdfScript } from './pdf.ts';
import type { ImportedEpisode } from './shot-fields.ts';
import { readStoryboardWorkbook } from './storyboard.ts';
import { readWordScript } from './word.ts';

export { IMPORT_MAX_BYTES, SCRIPT_IMPORT_MAX_BYTES } from './limits.ts';
export { STORYBOARD_SHOT_FIELDS, workbookShotFields } from './shot-fields.ts';
export type {
  ImportedEpisode,
  ImportedShot,
  WorkbookRowLocation,
  WorkbookShot,
} from './shot-fields.ts';

function readPlainScript(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return invalidImport('文本文件须使用 UTF-8 编码');
  }
}

export function parseScriptDocument(filename: string, bytes: Buffer): string {
  if (!bytes.length) invalidImport('原文件为空');
  const extension = extname(filename).toLowerCase();
  let content: string;
  switch (extension) {
    case '.txt':
    case '.md':
    case '.markdown':
      content = readPlainScript(bytes);
      break;
    case '.docx':
      content = readWordScript(bytes);
      break;
    case '.pdf':
      content = readPdfScript(bytes);
      break;
    default:
      return invalidImport(
        '剧本须使用 TXT、Markdown、DOCX 或 PDF 格式，旧版 Word 请先转换为 .docx',
      );
  }
  const text = normalizeScriptText(content);
  if (countCodePoints(text) > MAX_SCRIPT_CODE_POINTS) scriptTooLarge();
  if (!text.isWellFormed() || text.includes('\0') || !text.trim()) {
    return invalidImport('未读取到有效剧本正文');
  }
  return text;
}

export function parseStoryboardWorkbook(
  bytes: Buffer,
  scope: 'project' | 'episode',
): readonly ImportedEpisode[] {
  if (bytes.length > IMPORT_MAX_BYTES) importTooLarge('原文件超过 16 MiB');
  if (!bytes.length) invalidImport('原文件为空');
  return readStoryboardWorkbook(bytes, scope);
}
