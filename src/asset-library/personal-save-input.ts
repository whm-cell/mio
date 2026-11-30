import { sha256Utf8 } from '@mio/foundation/hash';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { PersonalFolderError } from './personal-contracts.ts';

export const PERSONAL_SAVE_BODY_LIMIT = 32768;

export type PersonalSaveSource =
  | { kind: 'generation_history'; historyId: string }
  | { kind: 'drama_result'; projectId: string; assetId: string }
  | { kind: 'business_reference'; module: 'canvas'; canvasId: string; resultId: string }
  | { kind: 'project_upload'; module: 'canvas'; canvasId: string; assetId: string };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new PersonalFolderError('BODY_INVALID');
  return value as Record<string, unknown>;
}

function id(value: unknown): string {
  if (typeof value !== 'string') throw new PersonalFolderError('BODY_INVALID');
  const normalized = value.toLowerCase();
  if (!isUuidV4(normalized)) throw new PersonalFolderError('BODY_INVALID');
  return normalized;
}

export function personalSaveSourceInput(value: unknown): PersonalSaveSource {
  const source = object(value);
  const fields =
    source.kind === 'generation_history'
      ? ['kind', 'historyId']
      : source.kind === 'drama_result'
        ? ['kind', 'projectId', 'assetId']
        : source.kind === 'business_reference'
          ? ['kind', 'module', 'canvasId', 'resultId']
          : source.kind === 'project_upload'
            ? ['kind', 'module', 'canvasId', 'assetId']
            : null;
  if (
    !fields ||
    fields.some((field) => !Object.hasOwn(source, field)) ||
    Object.keys(source).some((field) => !fields.includes(field))
  )
    throw new PersonalFolderError('BODY_INVALID');
  if (source.kind === 'generation_history')
    return { kind: 'generation_history', historyId: id(source.historyId) };
  if (source.kind === 'drama_result')
    return { kind: 'drama_result', projectId: id(source.projectId), assetId: id(source.assetId) };
  if (source.module !== 'canvas') throw new PersonalFolderError('BODY_INVALID');
  const canvasId = id(source.canvasId);
  return source.kind === 'business_reference'
    ? { kind: 'business_reference', module: 'canvas', canvasId, resultId: id(source.resultId) }
    : { kind: 'project_upload', module: 'canvas', canvasId, assetId: id(source.assetId) };
}

export function personalSaveSourceKey(source: PersonalSaveSource): string {
  if (source.kind === 'generation_history') return JSON.stringify([source.kind, source.historyId]);
  if (source.kind === 'drama_result')
    return JSON.stringify([source.kind, source.projectId, source.assetId]);
  return JSON.stringify([
    source.kind,
    source.module,
    source.canvasId,
    source.kind === 'business_reference' ? source.resultId : source.assetId,
  ]);
}

/** Copy canonical values before a caller borrows a connection or awaits any work. */
export function personalSaveInput(value: unknown): {
  requestId: string;
  folderId: string | null;
  sources: PersonalSaveSource[];
  inputHash: string;
} {
  const body = object(value);
  if (
    !Object.hasOwn(body, 'requestId') ||
    !Object.hasOwn(body, 'sources') ||
    Object.keys(body).some((field) => !['requestId', 'folderId', 'sources'].includes(field)) ||
    !Array.isArray(body.sources) ||
    body.sources.length < 1 ||
    body.sources.length > 100
  )
    throw new PersonalFolderError('BODY_INVALID');

  const sources: PersonalSaveSource[] = [];
  const folder = Object.hasOwn(body, 'folderId') ? body.folderId : undefined;
  const input = {
    requestId: id(body.requestId),
    folderId: folder === undefined || folder === null ? null : id(folder),
    sources,
  };
  const seen = new Set<string>();
  for (const value of body.sources) {
    const source = personalSaveSourceInput(value);
    const key = personalSaveSourceKey(source);
    if (!seen.has(key)) {
      seen.add(key);
      sources.push(source);
    }
  }
  if (Buffer.byteLength(JSON.stringify(input), 'utf8') > PERSONAL_SAVE_BODY_LIMIT)
    throw new PersonalFolderError('BODY_TOO_LARGE');

  // Existing all-history receipts must keep their exact legacy fingerprint.
  const fingerprint = sources.every((source) => source.kind === 'generation_history')
    ? ['generation_history', input.folderId, sources.map((source) => source.historyId)]
    : ['personal-save-v2', input.folderId, sources];
  return { ...input, inputHash: sha256Utf8(JSON.stringify(fingerprint)) };
}
