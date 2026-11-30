import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DownloadError, downloadFilename } from './download-contracts.ts';

export type DownloadPathNode =
  | { kind: 'folder'; id: string; parentId: string | null; name: string }
  | { kind: 'file'; id: string; parentId: string | null; name: string; contentType: string };

type NamedNode = { node: DownloadPathNode; name: string; key: string; order: string };
const device = /^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)[ ]*(?:\.|$)/iu;

// Upper/lower expansion also covers sharp-s, ligatures and final sigma. Dotless i stays distinct.
function folded(value: string) {
  return Array.from(value.normalize('NFC'), (char) =>
    char === '\u0131' ? char : char.toUpperCase().toLowerCase(),
  )
    .join('')
    .normalize('NFC');
}

function clipped(value: string, budget: number) {
  let result = '';
  let bytes = 0;
  for (const char of value) {
    bytes += Buffer.byteLength(char);
    if (bytes > budget) break;
    result += char;
  }
  return result.replace(/[.\s]+$/gu, '');
}

function component(stem: string, extension: string, number = 1) {
  const suffix = (number === 1 ? '' : ` (${number})`) + extension;
  const budget = 255 - Buffer.byteLength(suffix);
  let prefix = clipped(stem, budget);
  if (device.test(prefix)) prefix = '_' + clipped(prefix, budget - 1);
  return prefix + suffix;
}

function named(node: DownloadPathNode): NamedNode {
  const label = node.name.toWellFormed().normalize('NFC');
  const safe = (node.kind === 'file' ? downloadFilename(label, node.contentType) : label)
    .replace(/[\p{Cc}\p{Cf}/\\:<>"|?*]/gu, '_')
    .replace(/^[.\s]+|[.\s]+$/gu, '');
  const name = safe || '文件夹';
  const dot = node.kind === 'file' ? name.lastIndexOf('.') : -1;
  const bounded = component(dot < 0 ? name : name.slice(0, dot), dot < 0 ? '' : name.slice(dot));
  return { node, name: bounded, key: folded(bounded), order: folded(label) };
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function numberedName(
  stem: string,
  extension: string,
  reserved: ReadonlySet<string>,
  used: ReadonlySet<string>,
  next: Map<string, number>,
) {
  for (let limit = 10; ; limit *= 10) {
    const first = limit === 10 ? 2 : limit / 10;
    // Number width determines clipping. Different stems can converge within this width.
    const family = folded(component(stem, extension, first));
    let number = next.get(family) ?? first;
    while (number < limit) {
      const name = component(stem, extension, number++);
      const key = folded(name);
      // Every earlier candidate in this family remains reserved or used, so it stays skippable.
      next.set(family, number);
      if (!reserved.has(key) && !used.has(key)) return { name, key };
    }
  }
}

function siblingNames(siblings: NamedNode[]) {
  siblings.sort(
    (a, b) =>
      compare(a.order, b.order) ||
      (a.node.kind === b.node.kind ? 0 : a.node.kind === 'folder' ? -1 : 1) ||
      compare(a.node.id, b.node.id),
  );
  // Reserve every original name before assigning numbered alternatives.
  const reserved = new Set(siblings.map(({ key }) => key));
  const used = new Set<string>();
  const next = new Map<string, number>();
  return siblings.map(({ node, name, key }) => {
    let chosen = { name, key };
    if (used.has(key)) {
      const dot = node.kind === 'file' ? name.lastIndexOf('.') : -1;
      const stem = dot < 0 ? name : name.slice(0, dot);
      const extension = dot < 0 ? '' : name.slice(dot);
      chosen = numberedName(stem, extension, reserved, used, next);
    }
    used.add(chosen.key);
    return { node, name: chosen.name };
  });
}

/** Allocate stable, relative archive paths without mutating the supplied tree. */
export function assignDownloadPaths(nodes: readonly DownloadPathNode[]): Map<string, string> {
  const byId = new Map<string, DownloadPathNode>();
  const children = new Map<string | null, NamedNode[]>();
  for (const node of nodes) {
    if (!node.id || byId.has(node.id))
      throw new DownloadError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_SOURCE_UNAVAILABLE');
    byId.set(node.id, node);
  }
  for (const node of nodes) {
    if (node.parentId !== null && byId.get(node.parentId)?.kind !== 'folder')
      throw new DownloadError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_SOURCE_UNAVAILABLE');
    const siblings = children.get(node.parentId) ?? [];
    siblings.push(named(node));
    children.set(node.parentId, siblings);
  }
  const paths = new Map<string, string>();
  const pending = [{ parentId: null as string | null, prefix: '' }];
  // An iterative traversal avoids recursion limits; unreachable nodes indicate cycles.
  while (pending.length) {
    const { parentId, prefix } = pending.pop()!;
    const siblings = siblingNames(children.get(parentId) ?? []);
    const folders: { parentId: string; prefix: string }[] = [];
    for (const { node, name } of siblings) {
      const path = prefix + name + (node.kind === 'folder' ? '/' : '');
      paths.set(node.id, path);
      if (node.kind === 'folder') folders.push({ parentId: node.id, prefix: path });
    }
    pending.push(...folders.reverse());
  }
  if (paths.size !== nodes.length)
    throw new DownloadError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_SOURCE_UNAVAILABLE');
  return paths;
}
