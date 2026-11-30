import { importTooLarge, invalidImport } from './limits.ts';

const MAX_XML_DEPTH = 128;
const MAX_XML_NODES = 300_000;
const MAX_XML_ATTRIBUTES = 128;
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
const XML_CHARACTERS = /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u;
const ENTITIES = new Map([
  ['amp', '&'],
  ['apos', "'"],
  ['gt', '>'],
  ['lt', '<'],
  ['quot', '"'],
]);

export interface XmlElement {
  readonly name: string;
  readonly namespace: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: (XmlElement | string)[];
}

interface XmlFrame {
  readonly qualifiedName: string;
  readonly namespaces: ReadonlyMap<string, string>;
  readonly element: XmlElement;
}

function invalidXml(): never {
  return invalidImport('Office 文件 XML 损坏或含不支持的声明');
}

function decodeEntities(value: string): string {
  return value.replace(/&([^&;]{1,16});|&/gu, (_whole, entity: string | undefined) => {
    if (!entity) return invalidXml();
    const named = ENTITIES.get(entity);
    if (named !== undefined) return named;
    const hex = /^#x([a-f\d]+)$/iu.exec(entity)?.[1];
    const decimal = /^#(\d+)$/u.exec(entity)?.[1];
    if (!hex && !decimal) return invalidXml();
    const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return invalidXml();
    const char = String.fromCodePoint(code);
    if (XML_CHARACTERS.test(char)) return invalidXml();
    return char;
  });
}

function readSource(bytes: Buffer): string {
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes).replace(/\r\n?/gu, '\n');
  } catch {
    return invalidXml();
  }
}

function qualifiedName(name: string): readonly [string, string] {
  const separator = name.indexOf(':');
  if (separator < 0) return ['', name];
  return [name.slice(0, separator), name.slice(separator + 1)];
}

function openElement(
  name: string,
  rawAttributes: ReadonlyMap<string, string>,
  inherited: ReadonlyMap<string, string>,
): XmlFrame {
  let declarations: Map<string, string> | undefined;
  const attributes = new Map<string, string>();
  for (const [key, value] of rawAttributes) {
    if (key === 'xmlns' || key.startsWith('xmlns:')) {
      declarations ??= new Map(inherited);
      declarations.set(key === 'xmlns' ? '' : key.slice(6), value);
    }
  }
  const namespaces = declarations ?? inherited;
  for (const [key, value] of rawAttributes) {
    if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
    const [prefix, attr] = qualifiedName(key);
    const namespace = prefix && namespaces.get(prefix);
    if (prefix && !namespace) return invalidXml();
    const attributeKey = namespace ? `${namespace} ${attr}` : attr;
    if (attributes.has(attributeKey)) return invalidXml();
    attributes.set(attributeKey, value);
  }
  const [prefix, local] = qualifiedName(name);
  const namespace = namespaces.get(prefix);
  if (prefix && !namespace) return invalidXml();
  return {
    qualifiedName: name,
    namespaces,
    element: { name: local, namespace: namespace ?? '', attributes, children: [] },
  };
}

class XmlReader {
  readonly source: string;
  readonly space = /[ \t\n]*/uy;
  readonly name = /[\p{L}_][\p{L}\p{N}\p{M}_.\-]*(?::[\p{L}_][\p{L}\p{N}\p{M}_.\-]*)?/uy;
  readonly attribute = /[ \t\n]*=[ \t\n]*(?:"([^"<]*)"|'([^'<]*)')/uy;
  readonly stack: XmlFrame[] = [];
  readonly rootNamespaces = new Map([['xml', XML_NAMESPACE]]);
  cursor = 0;
  count = 0;
  root: XmlElement | undefined;

  constructor(source: string) {
    this.source = source;
  }

  read(): XmlElement {
    while (this.cursor < this.source.length) {
      const start = this.cursor;
      if (this.source.startsWith('</', start)) this.close();
      else if (this.source.startsWith('<!--', start)) this.section(4, '-->');
      else if (this.source.startsWith('<?', start)) this.section(2, '?>');
      else if (this.source.startsWith('<![CDATA[', start)) this.addText(this.section(9, ']]>'));
      else if (this.source[start] === '<') this.open();
      else this.readText();
    }
    if (!this.root || this.stack.length) return invalidXml();
    return this.root;
  }

  private take(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.cursor;
    const match = pattern.exec(this.source);
    if (match) this.cursor = pattern.lastIndex;
    return match;
  }

  private section(openingLength: number, closing: string): string {
    const start = this.cursor + openingLength;
    const end = this.source.indexOf(closing, start);
    if (end < 0) return invalidXml();
    this.cursor = end + closing.length;
    return this.source.slice(start, end);
  }

  private readText(): void {
    const next = this.source.indexOf('<', this.cursor);
    const end = next < 0 ? this.source.length : next;
    const text = this.source.slice(this.cursor, end);
    this.cursor = end;
    if (text.includes(']]>')) return invalidXml();
    this.addText(decodeEntities(text));
  }

  private addText(value: string): void {
    const parent = this.stack.at(-1);
    if (parent && value) {
      this.countNodes(1);
      parent.element.children.push(value);
    } else if (/[^ \n\t]/u.test(value)) invalidXml();
  }

  private countNodes(amount: number): void {
    this.count += amount;
    if (this.count > MAX_XML_NODES) importTooLarge('Office 文件 XML 节点超过解析上限');
  }

  private close(): void {
    this.cursor += 2;
    const name = this.take(this.name)?.[0];
    this.take(this.space);
    if (name !== this.stack.pop()?.qualifiedName || !name || this.source[this.cursor] !== '>') {
      return invalidXml();
    }
    this.cursor += 1;
  }

  private open(): void {
    this.cursor += 1;
    const name = this.take(this.name)?.[0];
    if (!name) return invalidXml();
    const rawAttributes = this.readAttributes();
    const selfClosing = this.source.startsWith('/>', this.cursor);
    this.cursor += selfClosing ? 2 : 1;
    this.countNodes(1 + rawAttributes.size);
    if (this.stack.length === MAX_XML_DEPTH) importTooLarge('Office 文件 XML 深度超过解析上限');
    const parent = this.stack.at(-1);
    const frame = openElement(name, rawAttributes, parent?.namespaces ?? this.rootNamespaces);
    if (parent) parent.element.children.push(frame.element);
    else if (!this.root) this.root = frame.element;
    else return invalidXml();
    if (!selfClosing) this.stack.push(frame);
  }

  private readAttributes(): ReadonlyMap<string, string> {
    const attributes = new Map<string, string>();
    while (true) {
      const previous = this.cursor;
      this.take(this.space);
      if (this.source[this.cursor] === '>' || this.source.startsWith('/>', this.cursor))
        return attributes;
      const key = this.cursor !== previous && this.take(this.name)?.[0];
      const match = this.take(this.attribute);
      if (!key || !match || attributes.has(key)) return invalidXml();
      attributes.set(key, decodeEntities((match[1] ?? match[2] ?? '').replace(/[\t\n]/gu, ' ')));
      if (attributes.size > MAX_XML_ATTRIBUTES) importTooLarge('Office 文件 XML 属性超过解析上限');
    }
  }
}

export function readXml(bytes: Buffer): XmlElement {
  const source = readSource(bytes);
  if (XML_CHARACTERS.test(source)) return invalidXml();
  return new XmlReader(source).read();
}

export function xmlChildren(element: XmlElement, name: string): XmlElement[] {
  return element.children.filter(
    (child): child is XmlElement =>
      typeof child !== 'string' && child.namespace === element.namespace && child.name === name,
  );
}

export function xmlText(element: XmlElement): string {
  if (element.children.some((child) => typeof child !== 'string')) return invalidXml();
  return element.children.join('');
}
