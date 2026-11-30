import { HttpError } from '@mio/foundation/errors';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';

export class CanvasError extends HttpError<string> {}

export class CanvasRevisionConflict extends CanvasError {
  readonly currentRevision: string;
  constructor(currentRevision: string) {
    super(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
    this.currentRevision = currentRevision;
  }
}

export function canvasId(value: unknown): string {
  if (typeof value !== 'string' || !isUuidV4(value.toLowerCase()))
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'ID_INVALID');
  return value.toLowerCase();
}

export function canvasName(value: unknown): string {
  if (typeof value !== 'string') throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'NAME_INVALID');
  const name = value.normalize('NFC').trim();
  if (
    !name ||
    !name.isWellFormed() ||
    Buffer.byteLength(name) > 255 ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(name)
  )
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'NAME_INVALID');
  return name;
}

export function canvasCreation(value: unknown, kind: 'project' | 'canvas') {
  const keys = kind === 'project' ? ['requestId', 'name'] : ['requestId', 'projectId', 'title'];
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  )
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  const input = value as Record<string, unknown>;
  return {
    requestId: canvasId(input.requestId),
    name: canvasName(kind === 'project' ? input.name : input.title),
    projectId: kind === 'canvas' ? canvasId(input.projectId) : null,
  };
}

export function canvasPage(query: URLSearchParams, kind: 'project' | 'canvas') {
  const keys =
    kind === 'project' ? ['q', 'cursor', 'limit'] : ['projectId', 'q', 'cursor', 'limit'];
  for (const key of query.keys()) {
    if (!keys.includes(key) || query.getAll(key).length !== 1)
      throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  }
  const rawLimit = query.get('limit') ?? '50';
  if (!/^(?:[1-9]|[1-9][0-9]|100)$/.test(rawLimit))
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  const q = query.has('q') ? canvasName(query.get('q')).toLowerCase() : '';
  const cursor = query.get('cursor');
  if (cursor !== null && (!cursor || cursor.length > 2048))
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'CURSOR_INVALID');
  return {
    q,
    cursor,
    limit: Number(rawLimit),
    projectId: kind === 'canvas' ? canvasId(query.get('projectId')) : null,
  };
}

export type CanvasPage = ReturnType<typeof canvasPage>;
