import { isUuidV4 } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { ServerResponse } from 'node:http';
import type { openLegacyProjectStore } from './legacy-project-store.ts';

export async function readLegacyCanvas(
  store: Awaited<ReturnType<typeof openLegacyProjectStore>>,
  owner: string,
  id: string | undefined,
  params: URLSearchParams,
  response: ServerResponse,
  fail: (status: number, code: string) => void,
) {
  if (id) {
    const row = await store.canvas(owner, id);
    if (!row) return fail(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
    if (!row.document) return fail(HTTP_STATUS.CONFLICT, 'CANVAS_MIGRATION_PENDING');
    response.writeHead(HTTP_STATUS.OK, { 'content-type': 'application/json' });
    response.end(JSON.stringify(row));
    return;
  }
  const page = Number(params.get('page') ?? 1);
  const size = Number(params.get('page_size') ?? 20);
  const project = params.get('project_id') || null;
  const tree = params.get('root_canvas_id') || null;
  const roots = (params.get('roots_only') ?? 'false').toLowerCase();
  const search = params.get('search') || null;
  if (
    !Number.isInteger(page) ||
    page < 1 ||
    !Number.isInteger(size) ||
    size < 1 ||
    size > 100 ||
    !Number.isSafeInteger(page * size) ||
    (project && !isUuidV4(project)) ||
    (tree && !isUuidV4(tree)) ||
    !['true', 'false', '1', '0'].includes(roots) ||
    search?.includes('\0')
  )
    return fail(HTTP_STATUS.BAD_REQUEST, 'INVALID_INPUT');
  const result = await store.canvasPage(
    owner,
    project,
    tree,
    roots === 'true' || roots === '1',
    params.get('status') || 'active',
    search,
    size,
    (page - 1) * size,
  );
  if (!result) return fail(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
  response.writeHead(HTTP_STATUS.OK, { 'content-type': 'application/json' });
  response.end(
    JSON.stringify({ ...result, page: tree ? 1 : page, page_size: tree ? result.total : size }),
  );
}
