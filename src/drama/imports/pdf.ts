import { IMPORT_MAX_BYTES, importTooLarge } from './limits.ts';
import { PdfPageText, PdfScriptText } from './pdf-content.ts';
import { PdfDocument } from './pdf-document.ts';
import type { PdfTextDecoder } from './pdf-fonts.ts';
import { invalidPdf, pdfDictionary, PdfReference } from './pdf-syntax.ts';
import type { PdfDictionary, PdfValue } from './pdf-syntax.ts';

const MAX_PAGE_DEPTH = 48;
const MAX_PAGES = 2048;
type PageEntry = {
  reference: PdfValue | undefined;
  resources: PdfDictionary | undefined;
  depth: number;
};

export function readPdfScript(bytes: Buffer): string {
  if (bytes.length > IMPORT_MAX_BYTES) importTooLarge('导入文件超过 16 MiB');
  const document = new PdfDocument(bytes);
  const output = new PdfScriptText();
  const fontCache = new Map<PdfDictionary, PdfTextDecoder>();
  const visited = new Set<number>();
  const pages: PageEntry[] = [
    { reference: document.catalog.get('/Pages'), resources: undefined, depth: 0 },
  ];
  let pageCount = 0;

  while (pages.length > 0) {
    const entry = pages.pop();
    if (!entry || !(entry.reference instanceof PdfReference)) invalidPdf();
    if (visited.has(entry.reference.object)) invalidPdf();
    if (entry.depth > MAX_PAGE_DEPTH) importTooLarge('PDF 页树层级超限');
    visited.add(entry.reference.object);
    const page = pdfDictionary(document.resolve(entry.reference));
    const declared = document.resolve(page.get('/Resources'));
    const resources = declared == null ? entry.resources : pdfDictionary(declared);
    const type = page.get('/Type');
    if (type === '/Pages') {
      const children = document.resolve(page.get('/Kids'));
      if (!Array.isArray(children)) invalidPdf();
      if (pages.length + children.length > MAX_PAGES) importTooLarge('PDF 页树规模超限');
      for (let i = children.length - 1; i >= 0; i--) {
        pages.push({ reference: children[i], resources, depth: entry.depth + 1 });
      }
      continue;
    }
    if (type !== '/Page' || entry.depth === 0) invalidPdf();
    if (++pageCount > MAX_PAGES) importTooLarge('PDF 页数超限');
    const contents = page.get('/Contents');
    const resolved = document.resolve(contents);
    if (contents == null || resolved == null) continue;

    const streams = Array.isArray(resolved) ? resolved : [contents];
    const parts = streams.map((stream) => document.textStream(stream));
    output.newline();
    const content = parts.length === 1 ? parts[0] : Buffer.concat(parts);
    if (content) new PdfPageText(document, resources, output, fontCache).read(content);
  }

  return output.result();
}
