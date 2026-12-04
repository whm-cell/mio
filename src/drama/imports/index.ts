import { extname } from 'node:path';
import {
  IMPORT_MAX_BYTES,
  importTooLarge,
  invalidImport,
  MAX_SCRIPT_BYTES,
  scriptTooLarge,
} from './limits.ts';
import { readPdfScript } from './pdf.ts';
import type { ImportedEpisode } from './shot-fields.ts';
import { readStoryboardWorkbook } from './storyboard.ts';
import { readWordScript } from './word.ts';
import { readBinaryWordScript } from './word-binary.ts';

export { IMPORT_MAX_BYTES } from './limits.ts';
export { STORYBOARD_SHOT_FIELDS, workbookShotFields } from './shot-fields.ts';
export type {
  ImportedEpisode,
  ImportedShot,
  WorkbookRowLocation,
  WorkbookShot,
} from './shot-fields.ts';

function requireBytes(bytes: Buffer): void {
  if (bytes.length > IMPORT_MAX_BYTES) importTooLarge('原文件超过 16 MiB');
  if (!bytes.length) invalidImport('原文件为空');
}

function readPlainScript(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return invalidImport('文本文件须使用 UTF-8 编码');
  }
}

export function parseScriptDocument(filename: string, bytes: Buffer): string {
  requireBytes(bytes);
  const extension = extname(filename).toLowerCase();
  let content: string;
  switch (extension) {
    case '.txt':
    case '.md':
    case '.markdown':
      content = readPlainScript(bytes);
      break;
    case '.doc':
      content = readBinaryWordScript(bytes);
      break;
    case '.docx':
      content = readWordScript(bytes);
      break;
    case '.pdf':
      content = readPdfScript(bytes);
      break;
    default:
      return invalidImport('剧本须使用 TXT、Markdown、Word DOC／DOCX 或 PDF 格式');
  }
  const text = content.replace(/\r\n?/gu, '\n');
  if (Buffer.byteLength(text) > MAX_SCRIPT_BYTES) return scriptTooLarge();
  if (!text.isWellFormed() || text.includes('\0') || !text.trim()) {
    return invalidImport('未读取到有效剧本正文');
  }
  return text;
}

export function parseStoryboardWorkbook(
  bytes: Buffer,
  scope: 'project' | 'episode',
): readonly ImportedEpisode[] {
  requireBytes(bytes);
  return readStoryboardWorkbook(bytes, scope);
}
