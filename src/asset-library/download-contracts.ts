import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { PersonalFolderError } from './personal-contracts.ts';
import { personalSaveSourceInput } from './personal-save-input.ts';
import type { PersonalSaveSource } from './personal-save-input.ts';

export type DownloadSource =
  | { kind: 'generation_history'; historyId: string }
  | { kind: 'personal_library'; libraryItemId: string };
export type BusinessDownloadSource = Exclude<PersonalSaveSource, { kind: 'generation_history' }>;
export type DownloadResolutionSource = DownloadSource | BusinessDownloadSource;
export type ManifestSource = DownloadSource | { kind: 'personal_folder'; folderId: string };

export class DownloadError extends HttpError<
  | 'BODY_INVALID'
  | 'DOWNLOAD_SOURCE_UNAVAILABLE'
  | 'DOWNLOAD_UNAVAILABLE'
  | 'DOWNLOAD_INTEGRITY_UNAVAILABLE'
  | 'DOWNLOAD_EXPANSION_LIMIT'
> {}

const formats: Record<string, readonly string[]> = {
  'image/jpeg': ['jpg', 'jpeg'],
  'image/jpg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/webp': ['webp'],
  'image/gif': ['gif'],
  'image/avif': ['avif'],
  'image/bmp': ['bmp'],
  'video/mp4': ['mp4'],
  'video/webm': ['webm'],
  'video/quicktime': ['mov'],
  'video/x-matroska': ['mkv'],
  'video/x-msvideo': ['avi'],
  'audio/mpeg': ['mp3'],
  'audio/mp3': ['mp3'],
  'audio/wav': ['wav'],
  'audio/x-wav': ['wav'],
  'audio/flac': ['flac'],
  'audio/ogg': ['ogg'],
  'audio/aac': ['aac'],
  'audio/mp4': ['m4a'],
};

export function parseDownloadSource(value: unknown): DownloadSource {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const row = value as Record<string, unknown>;
    const id =
      row.kind === 'generation_history'
        ? 'historyId'
        : row.kind === 'personal_library'
          ? 'libraryItemId'
          : undefined;
    if (
      id &&
      Object.keys(row).length === 2 &&
      Object.hasOwn(row, 'kind') &&
      Object.hasOwn(row, id) &&
      typeof row[id] === 'string' &&
      isUuidV4(row[id].toLowerCase())
    ) {
      return row.kind === 'generation_history'
        ? { kind: 'generation_history', historyId: row[id].toLowerCase() }
        : { kind: 'personal_library', libraryItemId: row[id].toLowerCase() };
    }
  }
  throw new DownloadError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
}

/** Business contexts are supported only for single-original renewal, never implicit manifest expansion. */
export function parseDownloadResolutionSource(value: unknown): DownloadResolutionSource {
  const kind =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>).kind
      : undefined;
  if (kind !== 'business_reference' && kind !== 'project_upload' && kind !== 'drama_result')
    return parseDownloadSource(value);
  try {
    const source = personalSaveSourceInput(value);
    if (source.kind === 'generation_history')
      throw new DownloadError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
    return source;
  } catch (error) {
    if (error instanceof PersonalFolderError)
      throw new DownloadError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
    throw error;
  }
}

export function parseManifestSources(value: unknown): ManifestSource[] {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new DownloadError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  const row = value as Record<string, unknown>;
  if (
    Object.keys(row).length !== 1 ||
    !Object.hasOwn(row, 'sources') ||
    !Array.isArray(row.sources) ||
    row.sources.length < 1 ||
    row.sources.length > 100
  )
    throw new DownloadError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  return Array.from(row.sources, (source: unknown): ManifestSource => {
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      const selection = source as Record<string, unknown>;
      if (selection.kind === 'personal_folder') {
        if (
          Object.keys(selection).length === 2 &&
          Object.hasOwn(selection, 'kind') &&
          Object.hasOwn(selection, 'folderId') &&
          typeof selection.folderId === 'string' &&
          isUuidV4(selection.folderId.toLowerCase())
        )
          return { kind: 'personal_folder', folderId: selection.folderId.toLowerCase() };
        throw new DownloadError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
      }
    }
    return parseDownloadSource(source);
  });
}

/** A logical label may be renamed without changing its registered media type. */
export function downloadFilename(label: string, contentType: string) {
  const extensions = Object.hasOwn(formats, contentType) ? formats[contentType] : undefined;
  if (!extensions || label.length > 4096)
    throw new DownloadError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_SOURCE_UNAVAILABLE');
  let name = label
    .toWellFormed()
    .replace(/[\u0000-\u001f\u007f-\u009f/\\:<>"|?*\u202a-\u202e\u2066-\u2069]/gu, '_')
    .trim()
    .replace(/[. ]+$/u, '');
  const previous = /\.([a-z0-9]{1,16})$/iu.exec(name);
  const extension =
    previous && extensions.includes(previous[1]!.toLowerCase())
      ? previous[1]!.toLowerCase()
      : extensions[0]!;
  if (previous) name = name.slice(0, previous.index);
  name = name.replace(/^[. ]+|[. ]+$/gu, '') || '文件';
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu.test(name)) name = '_' + name;
  const budget = 255 - Buffer.byteLength('.' + extension);
  const prefix: string[] = [];
  let bytes = 0;
  for (const char of name) {
    bytes += Buffer.byteLength(char);
    if (bytes > budget) break;
    prefix.push(char);
  }
  return prefix.join('').replace(/[. ]+$/u, '') + '.' + extension;
}
