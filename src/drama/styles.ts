import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { StyleCreate, StylePatch, StyleRow } from './contracts.ts';
import type { DramaDatabase } from './database.ts';
import { checkRevision } from './database.ts';

export class StyleStore {
  private readonly db: DramaDatabase;
  constructor(db: DramaDatabase) {
    this.db = db;
  }

  async list(ownerId: string) {
    return {
      items: (
        await this.db.pool.query<StyleRow>(
          'SELECT id,name,profile,revision FROM mio_visual_styles WHERE owner_id=$1 ORDER BY id',
          [ownerId],
        )
      ).rows,
    };
  }

  create(ownerId: string, input: StyleCreate) {
    return this.db.write(ownerId, (client) =>
      this.db.replay(
        client,
        ownerId,
        'styles',
        input.requestId,
        input,
        async () =>
          (
            await client.query<StyleRow>(
              'INSERT INTO mio_visual_styles(owner_id,name,profile) VALUES($1,$2,$3) RETURNING id,name,profile,revision',
              [ownerId, input.name, input.profile],
            )
          ).rows[0]!,
      ),
    );
  }

  patch(ownerId: string, id: string, input: StylePatch) {
    return this.db.write(ownerId, async (client) => {
      const row = (
        await client.query<StyleRow>(
          'SELECT id,name,profile,revision FROM mio_visual_styles WHERE owner_id=$1 AND id=$2 FOR UPDATE',
          [ownerId, id],
        )
      ).rows[0];
      if (!row) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STYLE_NOT_FOUND');
      checkRevision(row.revision, input.baseRevision);
      const fields = { ...row, ...input };
      return (
        await client.query<StyleRow>(
          'UPDATE mio_visual_styles SET name=$3,profile=$4,revision=revision+1 WHERE owner_id=$1 AND id=$2 RETURNING id,name,profile,revision',
          [ownerId, id, fields.name, fields.profile],
        )
      ).rows[0]!;
    });
  }

  remove(ownerId: string, id: string, baseRevision: number) {
    return this.db.write(ownerId, async (client) => {
      const row = (
        await client.query<{ revision: number }>(
          'SELECT revision FROM mio_visual_styles WHERE owner_id=$1 AND id=$2 FOR UPDATE',
          [ownerId, id],
        )
      ).rows[0];
      if (!row) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STYLE_NOT_FOUND');
      checkRevision(row.revision, baseRevision);
      const used = await client.query(
        `SELECT 1 FROM mio_drama_projects WHERE owner_id=$1 AND visual_style=$2
         UNION ALL SELECT 1 FROM mio_drama_operations WHERE owner_id=$1 AND state='pending'
           AND snapshot->'project'->>'visualStyle'=$2 LIMIT 1`,
        [ownerId, `custom:${id}`],
      );
      if (used.rowCount) throw new DramaError(HTTP_STATUS.CONFLICT, 'STYLE_IN_USE');
      await client.query('DELETE FROM mio_visual_styles WHERE owner_id=$1 AND id=$2', [
        ownerId,
        id,
      ]);
      return { id, deleted: true };
    });
  }
}
