import { invalidImport, MAX_SCRIPT_BYTES, scriptTooLarge } from './limits.ts';
import { readXml, xmlChildren, xmlText } from './xml.ts';
import type { XmlElement } from './xml.ts';
import { openZip } from './zip.ts';

const WORD_NAMESPACES = [
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
];

export function readWordScript(bytes: Buffer): string {
  const root = readXml(openZip(bytes).read('word/document.xml'));
  const bodies = xmlChildren(root, 'body');
  const body = bodies[0];
  if (
    root.name !== 'document' ||
    !WORD_NAMESPACES.includes(root.namespace) ||
    !body ||
    bodies.length !== 1
  ) {
    return invalidImport('Word 文件正文结构无效');
  }
  const parts: string[] = [];
  let textBytes = 0;
  const append = (text: string) => {
    textBytes += Buffer.byteLength(text);
    // The final paragraph terminator is removed below.
    if (textBytes > MAX_SCRIPT_BYTES + 1) scriptTooLarge();
    parts.push(text);
  };
  const visit = (node: XmlElement, parent?: XmlElement) => {
    const wordNode = node.namespace === root.namespace;
    if (wordNode && (node.name === 'del' || node.name === 'moveFrom')) return;
    if (wordNode && parent?.namespace === root.namespace && parent.name === 'r') {
      if (node.name === 't') append(xmlText(node));
      if (node.name === 'tab') append('\t');
      if (node.name === 'br' || node.name === 'cr') append('\n');
    }
    for (const child of node.children) {
      if (typeof child !== 'string') visit(child, node);
    }
    if (wordNode && node.name === 'p') append('\n');
  };
  visit(body);
  return parts.join('').replace(/\n$/u, '');
}
