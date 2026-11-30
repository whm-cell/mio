import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DownloadError, parseDownloadSource } from '../asset-library/download-contracts.ts';
import type { DownloadSource } from '../asset-library/download-contracts.ts';
import { CanvasError, canvasId, canvasName } from './contracts.ts';

export const CANVAS_IMPORT_BODY_LIMIT = 32768;

/** Snapshot canonical values before borrowing a connection or awaiting any work. */
export function canvasImportInput(value: unknown): {
  requestId: string;
  projectName: string;
  sources: DownloadSource[];
} {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  const body = value as Record<string, unknown>;
  if (
    !Object.hasOwn(body, 'requestId') ||
    !Object.hasOwn(body, 'sources') ||
    Object.keys(body).some((key) => !['requestId', 'projectName', 'sources'].includes(key)) ||
    !Array.isArray(body.sources) ||
    body.sources.length < 1 ||
    body.sources.length > 100
  )
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');

  const sources: DownloadSource[] = [];
  const input = {
    requestId: canvasId(body.requestId),
    projectName: Object.hasOwn(body, 'projectName') ? canvasName(body.projectName) : '素材导入',
    sources,
  };
  const seen = new Set<string>();
  try {
    for (const value of body.sources) {
      const source = parseDownloadSource(value);
      const key = JSON.stringify(source);
      if (!seen.has(key)) {
        seen.add(key);
        sources.push(source);
      }
    }
  } catch (error) {
    if (error instanceof DownloadError)
      throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
    throw error;
  }
  if (Buffer.byteLength(JSON.stringify(input)) > CANVAS_IMPORT_BODY_LIMIT)
    throw new CanvasError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'BODY_TOO_LARGE');
  return input;
}
