import { createHmac, timingSafeEqual } from 'node:crypto';
import { sha256Utf8 } from '@mio/foundation/hash';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { checkPersonalLibrarySchema } from './personal-schema.ts';
import { deletePersonalItems } from './deletions.ts';
import { bindLibraryReference } from './store.ts';
import { personalAncestrySQL } from './personal-ancestry.ts';

import { PersonalFolderError } from './personal-contracts.ts';
import { personalSaveInput, personalSaveSourceKey } from './personal-save-input.ts';
import { readPersonalSaveSources, lockPersonalSaveCanvases } from './personal-save-sources.ts';
export { PersonalFolderError } from './personal-contracts.ts';
type Folder = {
  id: string;
  parent_id: string | null;
  name: string;
  display_depth: number;
  revision: string;
  created_at: Date;
  updated_at: Date;
};
type NodeRow = Folder & {
  rank: 0 | 1;
  name_key: string;
  asset_id: string | null;
  content_type: string | null;
  size_bytes: string | null;
};
type NodeAnchor = [0 | 1, string, string];
export type { PersonalSelection } from './personal-contracts.ts';
import type { PersonalSelection, PersonalTree } from './personal-contracts.ts';
type TreeFolder = PersonalTree['folders'][number];
type TreeFile = PersonalTree['files'][number];
type Root = PersonalTree['roots'][number];
type Tree = PersonalTree;
type FileRow = {
  id: string;
  folder_id: string | null;
  asset_id: string;
  name: string;
  revision: string;
  created_at: Date;
  updated_at: Date;
  content_type: string;
  size_bytes: string;
};
export function fileView(row: FileRow) {
  return {
    kind: 'file' as const,
    libraryItemId: row.id,
    folderId: row.folder_id,
    assetId: row.asset_id,
    name: row.name,
    contentType: row.content_type,
    size: Number(row.size_bytes),
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
// History names can predate directory rules; keep their labels safe and UTF-8 bounded.
function savedName(value: string) {
  let name = '';
  for (const char of value.replace(/[\u0000-\u001f\u007f-\u009f/\\]/gu, '').trim()) {
    if (Buffer.byteLength(name + char, 'utf8') > 255) break;
    name += char;
  }
  return name.trim() || '文件';
}

function signature(
  secret: string,
  owner: string,
  context: string | null,
  body: string,
  scope = 'personal-nodes-v1',
) {
  return createHmac('sha256', secret)
    .update(JSON.stringify([scope, owner, context ?? 'root', body]))
    .digest();
}
function decodeCursor(
  cursor: string,
  secret: string,
  owner: string,
  context: string | null,
  scope = 'personal-nodes-v1',
) {
  try {
    const parts = cursor.split('.');
    // A 255-byte name can double in JSON when it contains quotes.
    if (cursor.length > 1024 || parts.length !== 2) throw new Error();
    const [body, mac] = parts as [string, string];
    if (![body, mac].every((part) => /^[A-Za-z0-9_-]+$/.test(part))) throw new Error();
    const bytes = Buffer.from(body, 'base64url');
    const actual = Buffer.from(mac, 'base64url');
    const expected = signature(secret, owner, context, body, scope);
    if (
      bytes.toString('base64url') !== body ||
      actual.toString('base64url') !== mac ||
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    )
      throw new Error();
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 3 ||
      (parsed[0] !== 0 && parsed[0] !== 1) ||
      typeof parsed[1] !== 'string' ||
      typeof parsed[2] !== 'string' ||
      !isUuidV4(parsed[2]) ||
      Buffer.from(JSON.stringify(parsed)).toString('base64url') !== body
    )
      throw new Error();
    return parsed as NodeAnchor;
  } catch {
    throw new PersonalFolderError('CURSOR_INVALID');
  }
}
function view(row: Folder) {
  return {
    folderId: row.id,
    parentId: row.parent_id,
    name: row.name,
    displayDepth: row.display_depth,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
export function normalized(value: string) {
  const name = value.trim();
  if (
    !name ||
    Buffer.byteLength(name, 'utf8') > 255 ||
    /[\u0000-\u001f\u007f-\u009f/\\]/u.test(name)
  )
    throw new PersonalFolderError('FOLDER_NAME_INVALID');
  return { name, key: name.toLowerCase() };
}
export async function locked<T>(
  pool: Pool,
  owner: string,
  action: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 72849713))', [owner]);
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    if ((error as { code?: string }).code === '23505')
      throw new PersonalFolderError('FOLDER_NAME_CONFLICT');
    throw error;
  } finally {
    client.release();
  }
}
const columns = 'id,parent_id,name,display_depth,revision,created_at,updated_at';
export async function folderDetails(database: Pick<Pool, 'query'>, owner: string, id: string) {
  const { rows } = await database.query<Folder>(
    `WITH RECURSIVE ancestors AS (
      SELECT ${columns},ARRAY[id] AS path FROM mio_personal_folders
      WHERE owner_id=$1 AND id=$2 AND deleted_at IS NULL
      UNION ALL
      SELECT f.id,f.parent_id,f.name,f.display_depth,f.revision,f.created_at,f.updated_at,a.path||f.id
      FROM mio_personal_folders f JOIN ancestors a ON f.id=a.parent_id
      WHERE f.owner_id=$1 AND f.deleted_at IS NULL AND NOT f.id=ANY(a.path) AND cardinality(a.path)<9
    ) SELECT ${columns} FROM ancestors ORDER BY cardinality(path) DESC`,
    [owner, id],
  );
  const current = rows.at(-1);
  if (
    !current ||
    rows[0]!.parent_id !== null ||
    rows.some((row, index) => row.display_depth !== index + 2)
  )
    throw new PersonalFolderError('FOLDER_NOT_FOUND');
  return { folder: view(current), breadcrumbs: rows.map(view) };
}
function selectionId(item: PersonalSelection) {
  return item.kind === 'folder' ? item.folderId : item.libraryItemId;
}
async function selectedTree(
  client: PoolClient,
  owner: string,
  selection: PersonalSelection[],
  target: string | null,
) {
  const selectedFolders = new Set(
    selection.filter((item) => item.kind === 'folder').map(selectionId),
  );
  const folders = (
    await client.query<TreeFolder>(
      `SELECT ${columns},name_key FROM mio_personal_folders WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND deleted_at IS NULL`,
      [owner, [...selectedFolders]],
    )
  ).rows;
  const files = (
    await client.query<TreeFile>(
      'SELECT * FROM mio_personal_items WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND deleted_at IS NULL',
      [owner, selection.filter((item) => item.kind === 'file').map(selectionId)],
    )
  ).rows;
  const folderMap = new Map(folders.map((row) => [row.id, row]));
  const fileMap = new Map(files.map((row) => [row.id, row]));
  const paths = new Map<string, Awaited<ReturnType<typeof folderDetails>>>();
  const path = async (id: string) => {
    let value = paths.get(id);
    if (!value) {
      value = await folderDetails(client, owner, id);
      paths.set(id, value);
    }
    return value;
  };
  const targetDepth = target ? (await path(target)).folder.displayDepth : 1;
  if (
    target &&
    (await path(target)).breadcrumbs.some((folder) => selectedFolders.has(folder.folderId))
  )
    throw new PersonalFolderError('FOLDER_CYCLE');
  const roots: Root[] = [];
  for (const item of selection) {
    const id = selectionId(item);
    const row = item.kind === 'folder' ? folderMap.get(id) : fileMap.get(id);
    if (!row)
      throw new PersonalFolderError(item.kind === 'folder' ? 'FOLDER_NOT_FOUND' : 'ITEM_NOT_FOUND');
    if (row.revision !== item.revision) throw new PersonalFolderError('REVISION_CONFLICT');
    const parent =
      item.kind === 'folder' ? folderMap.get(id)!.parent_id : fileMap.get(id)!.folder_id;
    if (item.kind === 'folder') await path(id);
    const ancestors = parent ? (await path(parent)).breadcrumbs : [];
    if (!ancestors.some((folder) => selectedFolders.has(folder.folderId)))
      roots.push({ kind: item.kind, id });
  }
  const tree: Tree = {
    roots,
    folders: roots.filter((root) => root.kind === 'folder').map((root) => folderMap.get(root.id)!),
    files: roots.filter((root) => root.kind === 'file').map((root) => fileMap.get(root.id)!),
  };
  const parents = new Map(tree.folders.map((row) => [row.id, row]));
  let frontier = tree.folders;
  while (frontier.length) {
    const ids = frontier.map((row) => row.id);
    const children = (
      await client.query<TreeFolder>(
        `SELECT ${columns},name_key FROM mio_personal_folders WHERE owner_id=$1 AND parent_id=ANY($2::uuid[])
       AND deleted_at IS NULL ORDER BY id LIMIT $3`,
        [owner, ids, 1001 - tree.folders.length - tree.files.length],
      )
    ).rows;
    if (tree.folders.length + tree.files.length + children.length > 1000)
      throw new PersonalFolderError('SUBTREE_LIMIT_EXCEEDED');
    for (const child of children) {
      if (
        parents.has(child.id) ||
        child.display_depth !== parents.get(child.parent_id!)!.display_depth + 1
      )
        throw new PersonalFolderError('FOLDER_NOT_FOUND');
      parents.set(child.id, child);
    }
    tree.folders.push(...children);
    const members = (
      await client.query<TreeFile>(
        `SELECT * FROM mio_personal_items WHERE owner_id=$1 AND folder_id=ANY($2::uuid[])
       AND deleted_at IS NULL ORDER BY id LIMIT $3`,
        [owner, ids, 1001 - tree.folders.length - tree.files.length],
      )
    ).rows;
    if (tree.folders.length + tree.files.length + members.length > 1000)
      throw new PersonalFolderError('SUBTREE_LIMIT_EXCEEDED');
    tree.files.push(...members);
    frontier = children;
  }
  const depths = new Map<string, number>();
  for (const folder of tree.folders) {
    const depth = (depths.get(folder.parent_id!) ?? targetDepth) + 1;
    if (depth > 10) throw new PersonalFolderError('FOLDER_DEPTH_EXCEEDED');
    depths.set(folder.id, depth);
  }
  return { tree, depths };
}
async function mutationMedia(client: PoolClient, owner: string, files: TreeFile[], copy: boolean) {
  const result = await client.query<{ id: string; content_type: string; size_bytes: string }>(
    `SELECT id,content_type,size_bytes FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[])
     AND state='ready' AND raw_key IS NOT NULL AND raw_key<>'' ORDER BY id ${copy ? 'FOR UPDATE' : 'FOR SHARE'}`,
    [owner, [...new Set(files.map((file) => file.asset_id))]],
  );
  const media = new Map(result.rows.map((row) => [row.id, row]));
  if (files.some((file) => !media.has(file.asset_id)))
    throw new PersonalFolderError('SOURCE_NOT_FOUND');
  return media;
}
async function moveTree(
  client: PoolClient,
  owner: string,
  target: string | null,
  tree: Tree,
  depths: Map<string, number>,
) {
  const rootIds = new Set(
    tree.roots.filter((root) => root.kind === 'folder').map((root) => root.id),
  );
  const rootFolders = new Map(
    tree.folders.filter((row) => rootIds.has(row.id)).map((row) => [row.id, row]),
  );
  const changed = new Set(
    [...rootFolders.values()].filter((row) => row.parent_id !== target).map((row) => row.id),
  );
  const plan = [];
  for (const folder of tree.folders) {
    if (!rootFolders.has(folder.id) && changed.has(folder.parent_id!)) changed.add(folder.id);
    if (changed.has(folder.id))
      plan.push({
        id: folder.id,
        parent_id: rootFolders.has(folder.id) ? target : folder.parent_id,
        display_depth: depths.get(folder.id)!,
      });
  }
  const updatedFolders = (
    await client.query<TreeFolder>(
      `UPDATE mio_personal_folders f SET parent_id=p.parent_id,display_depth=p.display_depth,revision=f.revision+1,updated_at=now()
     FROM jsonb_to_recordset($2::jsonb) AS p(id uuid,parent_id uuid,display_depth integer)
     WHERE f.owner_id=$1 AND f.id=p.id RETURNING f.*`,
      [owner, JSON.stringify(plan)],
    )
  ).rows;
  const fileIds = tree.roots.filter((root) => root.kind === 'file').map((root) => root.id);
  const updatedFiles = (
    await client.query<TreeFile>(
      `UPDATE mio_personal_items SET folder_id=$3,revision=revision+1,updated_at=now()
     WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND folder_id IS DISTINCT FROM $3::uuid RETURNING *`,
      [owner, fileIds, target],
    )
  ).rows;
  return {
    folders: new Map([...tree.folders, ...updatedFolders].map((row) => [row.id, row])),
    files: new Map([...tree.files, ...updatedFiles].map((row) => [row.id, row])),
  };
}
export function copyName(name: string, used: Set<string>) {
  if (!used.has(name.toLowerCase())) {
    used.add(name.toLowerCase());
    return name;
  }
  for (let index = 1; ; index++) {
    const suffix = index === 1 ? ' 副本' : ` 副本 ${index}`;
    let prefix = '';
    for (const char of name) {
      if (Buffer.byteLength(prefix + char + suffix, 'utf8') > 255) break;
      prefix += char;
    }
    const candidate = prefix.trimEnd() + suffix;
    if (!used.has(candidate.toLowerCase())) {
      used.add(candidate.toLowerCase());
      return candidate;
    }
  }
}
async function copyTree(
  client: PoolClient,
  owner: string,
  target: string | null,
  tree: Tree,
  depths: Map<string, number>,
) {
  const used = new Set(
    (tree.folders.length
      ? (
          await client.query<{ name_key: string }>(
            'SELECT name_key FROM mio_personal_folders WHERE owner_id=$1 AND parent_id IS NOT DISTINCT FROM $2::uuid AND deleted_at IS NULL',
            [owner, target],
          )
        ).rows
      : []
    ).map((row) => row.name_key),
  );
  const folderIds = new Map(tree.folders.map((row) => [row.id, createId()]));
  const rootIds = new Set(
    tree.roots.filter((root) => root.kind === 'folder').map((root) => root.id),
  );
  const folderPlan = tree.folders.map((folder) => {
    const name = rootIds.has(folder.id) ? copyName(folder.name, used) : folder.name;
    return {
      id: folderIds.get(folder.id),
      parent_id: rootIds.has(folder.id) ? target : folderIds.get(folder.parent_id!),
      name,
      name_key: name.toLowerCase(),
      display_depth: depths.get(folder.id),
    };
  });
  const folders = (
    await client.query<TreeFolder>(
      `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,name_key,display_depth)
     SELECT p.id,$1,p.parent_id,p.name,p.name_key,p.display_depth FROM jsonb_to_recordset($2::jsonb)
       AS p(id uuid,parent_id uuid,name text,name_key text,display_depth integer) RETURNING *`,
      [owner, JSON.stringify(folderPlan)],
    )
  ).rows;
  const fileIds = new Map(tree.files.map((row) => [row.id, createId()]));
  const rootFiles = new Set(
    tree.roots.filter((root) => root.kind === 'file').map((root) => root.id),
  );
  const filePlan = tree.files.map((file) => ({
    id: fileIds.get(file.id),
    folder_id: rootFiles.has(file.id) ? target : folderIds.get(file.folder_id!),
    asset_id: file.asset_id,
    name: file.name,
    name_key: file.name_key,
    source_kind: file.source_kind,
    source_id: file.source_id,
  }));
  const files = (
    await client.query<TreeFile>(
      `INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key,source_kind,source_id)
     SELECT p.id,$1,p.folder_id,p.asset_id,p.name,p.name_key,p.source_kind,p.source_id FROM jsonb_to_recordset($2::jsonb)
       AS p(id uuid,folder_id uuid,asset_id uuid,name text,name_key text,source_kind text,source_id uuid) RETURNING *`,
      [owner, JSON.stringify(filePlan)],
    )
  ).rows;
  for (const file of [...files].sort(
    (a, b) => a.asset_id.localeCompare(b.asset_id) || a.id.localeCompare(b.id),
  ))
    await bindLibraryReference(client, {
      ownerId: owner,
      assetId: file.asset_id,
      consumerKind: 'personal-library-item',
      resourceId: file.id,
      positionKey: 'source',
    });
  const copiedFolders = new Map(folders.map((row) => [row.id, row]));
  const copiedFiles = new Map(files.map((row) => [row.id, row]));
  return {
    folders: new Map(
      tree.folders.map((row) => [row.id, copiedFolders.get(folderIds.get(row.id)!)!]),
    ),
    files: new Map(tree.files.map((row) => [row.id, copiedFiles.get(fileIds.get(row.id)!)!])),
  };
}
// Both cursor anchors and pages use the same visibility and ordering keys.
const nodesSQL = `SELECT 0 AS rank,id,parent_id,name,name_key,display_depth,revision,created_at,updated_at,
    NULL::uuid AS asset_id,NULL::text AS content_type,NULL::bigint AS size_bytes
  FROM mio_personal_folders WHERE owner_id=$1 AND parent_id IS NOT DISTINCT FROM $2::uuid AND deleted_at IS NULL
  UNION ALL
  SELECT 1 AS rank,i.id,i.folder_id AS parent_id,i.name,i.name_key,NULL::integer AS display_depth,
    i.revision,i.created_at,i.updated_at,i.asset_id,a.content_type,a.size_bytes
  FROM mio_personal_items i JOIN mio_assets a ON a.id=i.asset_id AND a.owner_id=i.owner_id
  WHERE i.owner_id=$1 AND i.folder_id IS NOT DISTINCT FROM $2::uuid AND i.deleted_at IS NULL
    AND a.state='ready' AND a.raw_key IS NOT NULL AND a.raw_key<>''`;
// Validate each complete path before pagination; one SQL snapshot supplies both the item and path.
const searchSQL = `SELECT i.id,i.folder_id,i.asset_id,i.name,i.name_key,i.revision,i.created_at,i.updated_at,
    a.content_type,a.size_bytes,p.breadcrumbs
  FROM mio_personal_items i JOIN mio_assets a ON a.id=i.asset_id AND a.owner_id=i.owner_id
  CROSS JOIN LATERAL (${personalAncestrySQL}) p
  WHERE i.owner_id=$1 AND i.deleted_at IS NULL AND a.state='ready' AND a.raw_key IS NOT NULL AND a.raw_key<>''
    AND i.search_tokens @> mio_personal_search_tokens($2) AND position($2 IN i.name_key)>0`;
async function nodePage(
  database: Pick<Pool, 'query'>,
  secret: string,
  owner: string,
  folderId: string | null,
  limit: number,
  anchor: NodeAnchor | null,
  inclusive = false,
) {
  const { rows } = await database.query<NodeRow>(
    `WITH nodes AS (${nodesSQL}) SELECT * FROM nodes
       WHERE $3::integer IS NULL OR (rank,name_key,id)${inclusive ? '>=' : '>'}($3,$4,$5::uuid)
       ORDER BY rank,name_key,id LIMIT $6`,
    [owner, folderId, ...(anchor ?? [null, null, null]), limit + 1],
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const body =
    rows.length > limit && last
      ? Buffer.from(JSON.stringify([last.rank, last.name_key, last.id])).toString('base64url')
      : null;
  return {
    items: page.map((row) =>
      row.rank === 0
        ? { kind: 'folder' as const, ...view(row) }
        : fileView({
            ...row,
            folder_id: row.parent_id,
            asset_id: row.asset_id!,
            content_type: row.content_type!,
            size_bytes: row.size_bytes!,
          }),
    ),
    nextCursor: body
      ? `${body}.${signature(secret, owner, folderId, body).toString('base64url')}`
      : null,
  };
}

export class PersonalFolders {
  private readonly pool: Pool;
  private readonly secret: string;
  constructor(pool: Pool, secret: string) {
    this.pool = pool;
    this.secret = secret;
  }
  close() {
    return this.pool.end();
  }
  remove(owner: string, requestId: string, items: PersonalSelection[]) {
    return deletePersonalItems(
      this.pool,
      owner,
      requestId,
      items,
      async (client) => (await selectedTree(client, owner, items, null)).tree,
    );
  }
  async get(owner: string, id: string) {
    const row = (
      await this.pool.query<Folder>(
        `SELECT ${columns} FROM mio_personal_folders WHERE owner_id=$1 AND id=$2 AND deleted_at IS NULL`,
        [owner, id],
      )
    ).rows[0];
    if (!row) throw new PersonalFolderError('FOLDER_NOT_FOUND');
    return view(row);
  }
  async details(owner: string, id: string) {
    return folderDetails(this.pool, owner, id);
  }
  async search(owner: string, query: string, limit: number, cursor?: string) {
    const trimmed = query.trim();
    if (
      !trimmed ||
      Buffer.byteLength(trimmed, 'utf8') > 255 ||
      /[\u0000-\u001f\u007f-\u009f]/u.test(trimmed) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new PersonalFolderError('QUERY_INVALID');
    const q = trimmed.toLowerCase();
    const scope = 'personal-search-v1';
    const anchor = cursor === undefined ? null : decodeCursor(cursor, this.secret, owner, q, scope);
    if (anchor) {
      if (anchor[0] !== 1) throw new PersonalFolderError('CURSOR_INVALID');
      const found = await this.pool.query(
        `WITH results AS (${searchSQL}) SELECT id FROM results WHERE id=$3::uuid AND name_key=$4`,
        [owner, q, anchor[2], anchor[1]],
      );
      if (!found.rowCount) throw new PersonalFolderError('CURSOR_INVALID');
    }
    const { rows } = await this.pool.query<
      FileRow & {
        name_key: string;
        breadcrumbs: { folderId: string; name: string }[];
      }
    >(
      `WITH results AS (${searchSQL}) SELECT * FROM results
       WHERE $3::text IS NULL OR (name_key,id)>($3,$4::uuid) ORDER BY name_key,id LIMIT $5`,
      [owner, q, anchor?.[1] ?? null, anchor?.[2] ?? null, limit + 1],
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const body =
      rows.length > limit && last
        ? Buffer.from(JSON.stringify([1, last.name_key, last.id])).toString('base64url')
        : null;
    return {
      items: page.map((row) => ({ ...fileView(row), breadcrumbs: row.breadcrumbs })),
      nextCursor: body
        ? `${body}.${signature(this.secret, owner, q, body, scope).toString('base64url')}`
        : null,
    };
  }
  async listNodes(owner: string, folderId: string | null, limit: number, cursor?: string) {
    const details = folderId
      ? await this.details(owner, folderId)
      : { folder: null, breadcrumbs: [] };
    const anchor = cursor === undefined ? null : decodeCursor(cursor, this.secret, owner, folderId);
    if (anchor) {
      const found = await this.pool.query(
        `WITH nodes AS (${nodesSQL}) SELECT id FROM nodes WHERE (rank,name_key,id)=($3,$4,$5::uuid)`,
        [owner, folderId, ...anchor],
      );
      if (!found.rowCount) throw new PersonalFolderError('CURSOR_INVALID');
    }
    return {
      ...details,
      ...(await nodePage(this.pool, this.secret, owner, folderId, limit, anchor)),
    };
  }
  async locate(owner: string, itemId: string, limit: number) {
    if (!isUuidV4(itemId) || !Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new PersonalFolderError('QUERY_INVALID');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const item = (
        await client.query<{ folder_id: string | null; name_key: string }>(
          `SELECT i.folder_id,i.name_key FROM mio_personal_items i JOIN mio_assets a ON a.id=i.asset_id AND a.owner_id=i.owner_id
         WHERE i.id=$2 AND i.owner_id=$1 AND i.deleted_at IS NULL AND a.state='ready' AND a.raw_key<>''`,
          [owner, itemId],
        )
      ).rows[0];
      if (!item) throw new PersonalFolderError('ITEM_NOT_FOUND');
      const details = item.folder_id
        ? await folderDetails(client, owner, item.folder_id)
        : { folder: null, breadcrumbs: [] };
      const page = await nodePage(
        client,
        this.secret,
        owner,
        item.folder_id,
        limit,
        [1, item.name_key, itemId],
        true,
      );
      if (page.items[0]?.kind !== 'file' || page.items[0].libraryItemId !== itemId)
        throw new PersonalFolderError('ITEM_NOT_FOUND');
      await client.query('COMMIT');
      return { ...details, ...page, locatedItemId: itemId };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  async save(owner: string, requestId: string, folderId: string | null, historyIds: string[]) {
    return this.saveSources(owner, {
      requestId,
      folderId,
      sources: historyIds.map((historyId) => ({ kind: 'generation_history', historyId })),
    });
  }
  async saveSources(owner: string, value: unknown) {
    const input = personalSaveInput(value),
      { requestId, folderId, sources: selection, inputHash: hash } = input;
    return locked(this.pool, owner, async (client) => {
      const previous = (
        await client.query<{
          input_hash: string;
          response: { items: ReturnType<typeof fileView>[] };
        }>(
          'SELECT input_hash,response FROM mio_personal_save_requests WHERE owner_id=$1 AND request_id=$2',
          [owner, requestId],
        )
      ).rows[0];
      if (previous) {
        if (previous.input_hash !== hash) throw new PersonalFolderError('REQUEST_CONFLICT');
        return previous.response;
      }
      if (folderId) await folderDetails(client, owner, folderId);
      const observed = await readPersonalSaveSources(client, owner, selection, false);
      if (observed.size !== selection.length) throw new PersonalFolderError('SOURCE_NOT_FOUND');
      await lockPersonalSaveCanvases(client, owner, observed);
      const assets = await client.query<{ id: string; content_type: string; size_bytes: string }>(
        `SELECT id,content_type,size_bytes FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[])
         AND state='ready' AND raw_key IS NOT NULL AND raw_key<>'' ORDER BY id FOR UPDATE`,
        [owner, [...new Set([...observed.values()].map((row) => row.asset_id))]],
      );
      const media = new Map(assets.rows.map((row) => [row.id, row]));
      const sources = await readPersonalSaveSources(client, owner, selection, true);
      if (
        selection.some((source) => {
          const key = personalSaveSourceKey(source),
            old = observed.get(key),
            current = sources.get(key);
          return (
            !old ||
            !current ||
            current.asset_id !== old.asset_id ||
            current.canvas_id !== old.canvas_id ||
            current.project_id !== old.project_id ||
            !media.has(current.asset_id)
          );
        })
      )
        throw new PersonalFolderError('SOURCE_NOT_FOUND');
      const items = [];
      for (const selected of selection) {
        const source = sources.get(personalSaveSourceKey(selected))!;
        const asset = media.get(source.asset_id)!;
        const name = savedName(source.display_name);
        const row = (
          await client.query<FileRow>(
            `INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key,source_kind,source_id)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,folder_id,asset_id,name,revision,created_at,updated_at`,
            [
              createId(),
              owner,
              folderId,
              source.asset_id,
              name,
              name.toLowerCase(),
              source.source_kind,
              source.source_id,
            ],
          )
        ).rows[0]!;
        await bindLibraryReference(client, {
          ownerId: owner,
          assetId: source.asset_id,
          consumerKind: 'personal-library-item',
          resourceId: row.id,
          positionKey: 'source',
        });
        items.push(
          fileView({ ...row, content_type: asset.content_type, size_bytes: asset.size_bytes }),
        );
      }
      const response = { items };
      await client.query(
        'INSERT INTO mio_personal_save_requests(owner_id,request_id,input_hash,response) VALUES($1,$2,$3,$4)',
        [owner, requestId, hash, JSON.stringify(response)],
      );
      return response;
    });
  }
  async transfer(
    owner: string,
    requestId: string,
    target: string | null,
    selection: PersonalSelection[],
    kind: 'move' | 'copy',
  ) {
    if (!selection.length || selection.length > 100) throw new PersonalFolderError('BODY_INVALID');
    const unique = new Map<string, PersonalSelection>();
    for (const item of selection) {
      const key = `${item.kind}:${selectionId(item)}`;
      const previous = unique.get(key);
      if (previous && previous.revision !== item.revision)
        throw new PersonalFolderError('BODY_INVALID');
      unique.set(key, item);
    }
    const items = [...unique.values()];
    const hash = sha256Utf8(
      JSON.stringify([
        kind,
        target,
        items.map((item) => [item.kind, selectionId(item), item.revision]),
      ]),
    );
    return locked(this.pool, owner, async (client) => {
      const previous = (
        await client.query<{
          kind: string;
          input_hash: string;
          response: {
            items: (({ kind: 'folder' } & ReturnType<typeof view>) | ReturnType<typeof fileView>)[];
          };
        }>(
          'SELECT kind,input_hash,response FROM mio_personal_operation_requests WHERE owner_id=$1 AND request_id=$2',
          [owner, requestId],
        )
      ).rows[0];
      if (previous) {
        if (previous.kind !== kind || previous.input_hash !== hash)
          throw new PersonalFolderError('REQUEST_CONFLICT');
        return previous.response;
      }
      const { tree, depths } = await selectedTree(client, owner, items, target);
      const media = await mutationMedia(client, owner, tree.files, kind === 'copy');
      const result =
        kind === 'copy'
          ? await copyTree(client, owner, target, tree, depths)
          : await moveTree(client, owner, target, tree, depths);
      const response = {
        items: tree.roots.map((root) =>
          root.kind === 'folder'
            ? { kind: 'folder' as const, ...view(result.folders.get(root.id)!) }
            : fileView({
                ...result.files.get(root.id)!,
                content_type: media.get(result.files.get(root.id)!.asset_id)!.content_type,
                size_bytes: media.get(result.files.get(root.id)!.asset_id)!.size_bytes,
              }),
        ),
      };
      await client.query(
        'INSERT INTO mio_personal_operation_requests(owner_id,request_id,kind,input_hash,response) VALUES($1,$2,$3,$4,$5)',
        [owner, requestId, kind, hash, JSON.stringify(response)],
      );
      return response;
    });
  }
  async renameItem(owner: string, id: string, baseRevision: string, requestedName: string) {
    let name: string;
    try {
      name = normalized(requestedName).name;
    } catch (error) {
      if (error instanceof PersonalFolderError) throw new PersonalFolderError('ITEM_NAME_INVALID');
      throw error;
    }
    return locked(this.pool, owner, async (client) => {
      // Match canvas selection's physical-before-logical order; keep revision/name checks below.
      await client.query(
        `SELECT a.id FROM mio_assets a JOIN mio_personal_items i
         ON i.asset_id=a.id AND i.owner_id=a.owner_id
         WHERE i.owner_id=$1 AND i.id=$2 AND i.deleted_at IS NULL FOR SHARE OF a`,
        [owner, id],
      );
      const row = (
        await client.query<TreeFile>(
          'SELECT * FROM mio_personal_items WHERE owner_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',
          [owner, id],
        )
      ).rows[0];
      if (!row) throw new PersonalFolderError('ITEM_NOT_FOUND');
      if (row.revision !== baseRevision) throw new PersonalFolderError('REVISION_CONFLICT');
      if (row.folder_id) await folderDetails(client, owner, row.folder_id);
      const media = await mutationMedia(client, owner, [row], false);
      const updated = (
        await client.query<TreeFile>(
          'UPDATE mio_personal_items SET name=$3,name_key=$4,revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2 RETURNING *',
          [owner, id, name, name.toLowerCase()],
        )
      ).rows[0]!;
      return fileView({
        ...updated,
        content_type: media.get(row.asset_id)!.content_type,
        size_bytes: media.get(row.asset_id)!.size_bytes,
      });
    });
  }
  async create(owner: string, requestId: string, parentId: string | null, requestedName: string) {
    const { name, key } = normalized(requestedName);
    const hash = sha256Utf8(JSON.stringify([parentId, name]));
    return locked(this.pool, owner, async (client) => {
      const existing = (
        await client.query<{ input_hash: string; response: ReturnType<typeof view> }>(
          'SELECT input_hash,response FROM mio_personal_folder_requests WHERE owner_id=$1 AND request_id=$2',
          [owner, requestId],
        )
      ).rows[0];
      if (existing) {
        if (existing.input_hash !== hash) throw new PersonalFolderError('REQUEST_CONFLICT');
        return existing.response;
      }
      let depth = 2;
      if (parentId) {
        const parent = (
          await client.query<{ display_depth: number }>(
            'SELECT display_depth FROM mio_personal_folders WHERE owner_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',
            [owner, parentId],
          )
        ).rows[0];
        if (!parent) throw new PersonalFolderError('FOLDER_NOT_FOUND');
        depth = parent.display_depth + 1;
      }
      if (depth > 10) throw new PersonalFolderError('FOLDER_DEPTH_EXCEEDED');
      const row = (
        await client.query<Folder>(
          `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,name_key,display_depth) VALUES($1,$2,$3,$4,$5,$6) RETURNING ${columns}`,
          [createId(), owner, parentId, name, key, depth],
        )
      ).rows[0]!;
      const result = view(row);
      await client.query(
        'INSERT INTO mio_personal_folder_requests(owner_id,request_id,input_hash,response) VALUES($1,$2,$3,$4)',
        [owner, requestId, hash, JSON.stringify(result)],
      );
      return result;
    });
  }
  async rename(owner: string, id: string, baseRevision: string, requestedName: string) {
    const { name, key } = normalized(requestedName);
    return locked(this.pool, owner, async (client) => {
      const current = (
        await client.query<Folder>(
          `SELECT ${columns} FROM mio_personal_folders WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL FOR UPDATE`,
          [id, owner],
        )
      ).rows[0];
      if (!current) throw new PersonalFolderError('FOLDER_NOT_FOUND');
      if (current.revision !== baseRevision) throw new PersonalFolderError('REVISION_CONFLICT');
      const row = (
        await client.query<Folder>(
          `UPDATE mio_personal_folders SET name=$3,name_key=$4,revision=revision+1,updated_at=now() WHERE id=$1 AND owner_id=$2 RETURNING ${columns}`,
          [id, owner, name, key],
        )
      ).rows[0]!;
      return view(row);
    });
  }
}

export async function createPersonalFolders(
  databaseURL: string,
  secret: string,
  deletionsEnabled = false,
) {
  const pool = new Pool({ connectionString: databaseURL, max: 5, connectionTimeoutMillis: 5000 });
  try {
    await checkPersonalLibrarySchema(pool);
    if (deletionsEnabled) {
      await pool.query(
        'SELECT owner_id,request_id,input_hash,response_body,deleted_at,expires_at FROM mio_personal_deletion_requests LIMIT 0',
      );
      await pool.query(`SELECT b.id,b.owner_id,b.kind,b.root_item_id,b.root_folder_id,b.original_parent_id,b.state,b.deleted_at,b.expires_at,b.restored_at,
        f.folder_id,f.parent_id,f.name,f.name_key,f.display_depth,i.item_id,i.folder_id,i.asset_id,i.name,i.name_key
        FROM mio_personal_recycle_batches b LEFT JOIN mio_personal_recycle_folders f ON f.batch_id=b.id
        LEFT JOIN mio_personal_recycle_items i ON i.batch_id=b.id LIMIT 0`);
    }
    return new PersonalFolders(pool, secret);
  } catch (error) {
    await pool.end();
    throw new Error(
      'PERSONAL_LIBRARY_SCHEMA: run personal-library:migrate and check database access',
      { cause: error },
    );
  }
}
