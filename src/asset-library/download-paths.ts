import { mediaExtension } from '../assets/contracts.ts';
import type { DownloadFile, DownloadFolder } from './download-contracts.ts';

const pathBytes = 240;
// Leave room for a short Unicode name, the extension and a collision suffix at each level.
const descendantBytes = 22;
const extensions = new Map([
  ['text/plain', 'txt'],
  ['text/markdown', 'md'],
  ['application/msword', 'doc'],
  ['text/x-markdown', 'md'],
  ['application/pdf', 'pdf'],
  ['application/zip', 'zip'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
  ['image/svg+xml', 'svg'],
  ['image/vnd.microsoft.icon', 'ico'],
  ['image/x-icon', 'ico'],
  ['audio/x-ms-wma', 'wma'],
  ['video/x-ms-wmv', 'wmv'],
  ['video/x-matroska', 'mkv'],
  ['video/x-msvideo', 'avi'],
  ['audio/x-aiff', 'aiff'],
  ['image/tiff', 'tiff'],
  ['audio/x-flac', 'flac'],
]);

export function downloadName(name: string, contentType: string): string {
  const mime = contentType.toLowerCase();
  const extension =
    mediaExtension(mime) ??
    extensions.get(mime) ??
    /^(?:image|video|audio)\/([a-z0-9]{1,12})$/.exec(mime)?.[1];
  if (extension === undefined) return /^[.\s]*$/u.test(name) ? '_' : name;
  const dot = name.lastIndexOf('.');
  const inputSuffix = dot > 0 ? name.slice(dot + 1) : '';
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const existing = inputSuffix.toLowerCase();
  const suffix =
    existing === extension || (extension === 'jpg' && existing === 'jpeg')
      ? inputSuffix
      : extension;
  return `${/^[.\s]*$/u.test(stem) ? '_' : stem}.${suffix}`;
}

function safeName(name: string): string {
  const safe = name
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, '_')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '');
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/i.test(safe)) return `_${safe}`;
  return safe === '' ? '_' : safe;
}

function truncate(name: string, max: number): string {
  let bytes = 0;
  let length = 0;
  for (const character of name) {
    bytes += Buffer.byteLength(character);
    if (bytes > max) break;
    length += character.length;
  }
  return name.slice(0, length).replace(/[. ]+$/, '') || '_';
}

function segment(
  name: string,
  file: boolean,
  max: number,
  used: Set<string>,
  ordinals: Map<string, number>,
): string {
  const safe = safeName(name);
  const dot = file ? safe.lastIndexOf('.') : -1;
  // Valid media extensions are small; a malformed subtype never reserves the whole component.
  const extension = dot > 0 && safe.length - dot <= 12 ? safe.slice(dot) : '';
  const basename = extension ? safe.slice(0, dot) : safe;
  const format = (suffix: string) => {
    const budget = max - Buffer.byteLength(extension + suffix);
    const candidate = safeName(`${truncate(basename, budget)}${suffix}${extension}`);
    // A device-name prefix can become necessary only after truncation.
    return Buffer.byteLength(candidate) <= max
      ? candidate
      : `_${truncate(basename, budget - 1)}${suffix}${extension}`;
  };
  let result = format('');
  let number = 2;
  while (used.has(result.toLowerCase())) {
    const width = String(number).length;
    // Names with different full stems can shorten to the same one when a suffix is added.
    const pattern = format(` (${'0'.repeat(width)})`).toLowerCase();
    number = Math.max(number, ordinals.get(pattern) ?? 2);
    if (String(number).length !== width) continue;
    result = format(` (${number})`);
    number += 1;
    ordinals.set(pattern, number);
  }
  used.add(result.toLowerCase());
  return result;
}

interface FolderPath extends DownloadFolder {
  readonly path: string;
}
interface FilePath extends DownloadFile {
  readonly path: string;
}

export function downloadPaths(folders: readonly DownloadFolder[], files: readonly DownloadFile[]) {
  const tree = new Map<string | null, (DownloadFolder | DownloadFile)[]>();
  for (const entry of [...folders, ...files]) {
    const siblings = tree.get(entry.parentId) ?? [];
    siblings.push(entry);
    tree.set(entry.parentId, siblings);
  }
  const heights = new Map<string, number>();
  const height = (id: string): number => {
    const children = tree.get(id) ?? [];
    const result = children.reduce(
      (depth, child) => Math.max(depth, 'folderId' in child ? 1 + height(child.folderId) : 1),
      0,
    );
    heights.set(id, result);
    return result;
  };
  for (const root of tree.get(null) ?? []) if ('folderId' in root) height(root.folderId);
  const result = { directories: [] as FolderPath[], files: [] as FilePath[] };
  const visit = (parent: string | null, prefix: string): void => {
    const used = new Set<string>();
    const ordinals = new Map<string, number>();
    const ordered = (tree.get(parent) ?? [])
      .map((entry) => ({
        entry,
        identity: 'folderId' in entry ? `0:${entry.folderId}` : `1:${JSON.stringify(entry.source)}`,
      }))
      .sort((a, b) => (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));
    const remaining = pathBytes - Buffer.byteLength(prefix);
    for (const { entry } of ordered) {
      if ('folderId' in entry) {
        const path =
          prefix +
          segment(
            entry.name,
            false,
            remaining - descendantBytes * heights.get(entry.folderId)!,
            used,
            ordinals,
          );
        result.directories.push({ ...entry, path });
        visit(entry.folderId, path + '/');
      } else {
        const name = downloadName(entry.name, entry.contentType);
        const path = prefix + segment(name, true, remaining, used, ordinals);
        result.files.push({ ...entry, name, path });
      }
    }
  };
  visit(null, '');
  return result;
}
