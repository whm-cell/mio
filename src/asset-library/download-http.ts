import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { PERSONAL_SELECTION_LIMIT } from '../personal-library/contracts.ts';
import { RequestBodyError } from '../http-request.ts';
import type { DownloadManifest, DownloadSelection, DownloadSource } from './download-contracts.ts';

function invalid(): never {
  throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
}
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) invalid();
}
function uuid(value: unknown): string {
  if (typeof value !== 'string' || !isUuidV4(value)) invalid();
  return value;
}

function parseSource(value: Record<string, unknown>): DownloadSource {
  switch (value.kind) {
    case 'generation_history':
      keys(value, ['kind', 'historyId']);
      return { kind: value.kind, historyId: uuid(value.historyId) };
    case 'item':
      keys(value, ['kind', 'libraryItemId']);
      return { kind: value.kind, libraryItemId: uuid(value.libraryItemId) };
    case 'business_reference': {
      keys(value, ['kind', 'context', 'positionId', 'assetId']);
      const context = object(value.context);
      keys(context, ['type', 'id']);
      if (context.type !== 'canvas' && context.type !== 'drama_project') invalid();
      const position = value.positionId;
      if (
        typeof position !== 'string' ||
        !position.isWellFormed() ||
        position.includes('\u0000') ||
        position.length === 0 ||
        position.length > 255
      )
        invalid();
      return {
        kind: value.kind,
        context: { type: context.type, id: uuid(context.id) },
        positionId: position,
        assetId: uuid(value.assetId),
      };
    }
    default:
      return invalid();
  }
}

export function parseDownloadResolve(value: Record<string, unknown>): DownloadSource {
  keys(value, ['source']);
  return parseSource(object(value.source));
}

function parseSelection(entry: unknown): DownloadSelection {
  const value = object(entry);
  if (value.kind !== 'folder') return parseSource(value);
  keys(value, ['kind', 'folderId']);
  return { kind: value.kind, folderId: uuid(value.folderId) };
}

export function parseDownloadManifest(value: Record<string, unknown>): DownloadManifest {
  if ('dramaProjectId' in value) {
    keys(value, ['dramaProjectId']);
    return { dramaProjectId: uuid(value.dramaProjectId) };
  }
  keys(value, ['items']);
  const entries = value.items;
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > PERSONAL_SELECTION_LIMIT)
    invalid();
  const items = entries.map(parseSelection);
  if (new Set(items.map((item) => JSON.stringify(item))).size !== items.length) invalid();
  return { items };
}
