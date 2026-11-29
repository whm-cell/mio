import type { Pool, PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { lockAssetOwner } from '../asset-library/references.ts';
import { PERSONAL_MAX_DEPTH, PersonalLibraryError } from './contracts.ts';
import type { FolderCreate, RenameInput, SaveInput, TreeOperation } from './contracts.ts';
import {
  activeFolder,
  breadcrumbs,
  folderAncestors,
  folderView,
  itemView,
  selectTree,
} from './tree.ts';
import type { FolderRow, ItemRow } from './tree.ts';
import { copyTree, deleteTree, moveTree } from './operations.ts';
import { saveSources } from './saves.ts';
import { listNodes } from './listing.ts';
import type { PersonalQuery } from './contracts.ts';

/** Shares the media library pool. Every mutation follows the existing accounting/closure lock order. */
export class PersonalLibraryStore {
  private readonly pool: Pool;
  constructor(pool: Pool) {
    this.pool = pool;
  }

  list(ownerId: string, query: PersonalQuery) {
    return listNodes(this.pool, ownerId, query);
  }

  async folder(ownerId: string, id: string) {
    const rows = await folderAncestors(this.pool, ownerId, [id]);
    return { ...folderView(activeFolder(rows, id)), breadcrumbs: breadcrumbs(rows, id) };
  }

  createFolder(ownerId: string, input: FolderCreate) {
    return this.write(ownerId, async (client) => {
      const ancestors = await folderAncestors(
        client,
        ownerId,
        input.parentId === null ? [] : [input.parentId],
        true,
      );
      const depth =
        input.parentId === null ? 2 : activeFolder(ancestors, input.parentId).display_depth + 1;
      if (depth > PERSONAL_MAX_DEPTH)
        throw new PersonalLibraryError(HTTP_STATUS.CONFLICT, 'DEPTH_EXCEEDED');
      const { rows } = await client.query<FolderRow>(
        `INSERT INTO mio_personal_folders(owner_id,parent_id,name,display_depth) VALUES($1,$2,$3,$4) RETURNING *`,
        [ownerId, input.parentId, input.name, depth],
      );
      return folderView(rows[0]!);
    });
  }

  renameFolder(ownerId: string, id: string, input: RenameInput) {
    return this.write(ownerId, async (client) => {
      const rows = await folderAncestors(client, ownerId, [id], true);
      const row = activeFolder(rows, id);
      if (row.revision !== input.baseRevision)
        throw new PersonalLibraryError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
      const result = await client.query<FolderRow>(
        'UPDATE mio_personal_folders SET name=$3,revision=revision+1 WHERE owner_id=$1 AND id=$2 RETURNING *',
        [ownerId, id, input.name],
      );
      return folderView(result.rows[0]!);
    });
  }

  renameItem(ownerId: string, id: string, input: RenameInput) {
    return this.write(ownerId, async (client) => {
      const { rows } = await client.query<ItemRow>(
        'SELECT * FROM mio_personal_items WHERE owner_id=$1 AND id=$2 FOR UPDATE',
        [ownerId, id],
      );
      const row = rows[0];
      if (!row) throw new PersonalLibraryError(HTTP_STATUS.NOT_FOUND, 'ITEM_NOT_FOUND');
      if (row.state !== 'active')
        throw new PersonalLibraryError(HTTP_STATUS.CONFLICT, 'ITEM_NOT_ACTIVE');
      if (row.revision !== input.baseRevision)
        throw new PersonalLibraryError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
      const result = await client.query<ItemRow>(
        'UPDATE mio_personal_items SET name=$3,revision=revision+1 WHERE owner_id=$1 AND id=$2 RETURNING *',
        [ownerId, id, input.name],
      );
      return itemView(result.rows[0]!);
    });
  }

  operate(ownerId: string, operation: 'moves' | 'copies' | 'deletions', input: TreeOperation) {
    return this.write(ownerId, (client) =>
      this.replay(client, ownerId, operation, input.requestId, input, async () => {
        const tree = await selectTree(client, ownerId, input.items, input.targetFolderId);
        switch (operation) {
          case 'moves':
            return moveTree(client, ownerId, tree, input.targetFolderId);
          case 'copies':
            return copyTree(client, ownerId, tree, input.targetFolderId);
          case 'deletions':
            return deleteTree(client, ownerId, tree);
        }
      }),
    );
  }

  save(ownerId: string, input: SaveInput) {
    return this.write(ownerId, (client) =>
      this.replay(client, ownerId, 'saves', input.requestId, input, () =>
        saveSources(client, ownerId, input),
      ),
    );
  }

  private async replay<T>(
    client: PoolClient,
    ownerId: string,
    scope: string,
    requestId: string,
    input: unknown,
    run: () => Promise<T>,
  ): Promise<T> {
    const prior = (
      await client.query<{ same: boolean; response: T }>(
        `SELECT input=$4::jsonb AS same,response FROM mio_asset_library_requests
        WHERE owner_id=$1 AND scope=$2 AND request_id=$3`,
        [ownerId, `personal.${scope}`, requestId, JSON.stringify(input)],
      )
    ).rows[0];
    if (prior) {
      if (!prior.same) throw new PersonalLibraryError(HTTP_STATUS.CONFLICT, 'IDEMPOTENCY_CONFLICT');
      return prior.response;
    }
    const response = await run();
    await client.query(
      'INSERT INTO mio_asset_library_requests(owner_id,scope,request_id,input,response) VALUES($1,$2,$3,$4,$5)',
      [ownerId, `personal.${scope}`, requestId, JSON.stringify(input), JSON.stringify(response)],
    );
    return response;
  }

  private async write<T>(ownerId: string, run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await lockAssetOwner(client, ownerId);
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      const pgError = error as { code?: string; constraint?: string };
      if (pgError.code === '23505' && pgError.constraint === 'mio_personal_folder_sibling_name')
        throw new PersonalLibraryError(HTTP_STATUS.CONFLICT, 'FOLDER_NAME_CONFLICT');
      throw error;
    } finally {
      client.release();
    }
  }
}
