import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import {
  bindLibraryReference,
  registerLibraryOutput,
  releaseLibraryReference,
} from '../../src/asset-library/store.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { createGenerationStore } from '../../src/generations/store.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { createComputeStore } from '../../src/compute/store.ts';
import { authDatabase } from '../support/auth-database.ts';

it('does not create history or a new hold for a ready asset with an empty object key', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(assetLibrarySchemaSQL);
    const assetId = randomUUID();
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
       VALUES($1,'owner','image.png','image/png',1,$2,'','ready',now())`,
      [assetId, `staging/${assetId}`],
    );
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await expect(
        bindLibraryReference(client, {
          ownerId: 'owner',
          assetId,
          consumerKind: 'test',
          resourceId: 'source',
          positionKey: '0',
        }),
      ).rejects.toThrow('LIBRARY_ASSET_NOT_FOUND');
      await expect(
        registerLibraryOutput(client, {
          ownerId: 'owner',
          assetId,
          sourceKind: 'image',
          businessTaskId: randomUUID(),
          outputIndex: 0,
          completedAt: new Date(),
          displayName: 'image.png',
          mediaType: 'image',
          sourceSnapshot: {},
        }),
      ).rejects.toThrow('LIBRARY_ASSET_NOT_FOUND');
      expect((await client.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
      expect((await client.query('SELECT id FROM mio_library_history')).rowCount).toBe(0);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
    await database.close();
  }
});

it('registers once, rejects ownership conflicts and never recreates tombstoned history', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(assetLibrarySchemaSQL);
    const assetId = randomUUID();
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
       VALUES($1,'owner','image.png','image/png',1,$2,$3,'ready',now())`,
      [assetId, `staging/${assetId}`, `raw/${assetId}`],
    );
    const input = {
      ownerId: 'owner',
      sourceKind: 'image',
      businessTaskId: randomUUID(),
      outputIndex: 0,
      assetId,
      completedAt: new Date('2026-01-02T03:04:05Z'),
      displayName: 'image.png',
      mediaType: 'image' as const,
      sourceSnapshot: { sourceName: '图片生成', projectName: '首次项目名称' },
    };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const first = await registerLibraryOutput(client, input);
      const again = await registerLibraryOutput(client, {
        ...input,
        completedAt: new Date('2026-02-03T04:05:06Z'),
        displayName: 'changed.png',
        sourceSnapshot: { sourceName: 'changed', projectName: 'changed' },
      });
      expect(again).toEqual(first);
      const original = (
        await client.query(
          'SELECT display_name,completed_at,source_snapshot,revision FROM mio_library_history WHERE id=$1',
          [first.historyId],
        )
      ).rows[0];
      expect(original).toEqual({
        display_name: input.displayName,
        completed_at: input.completedAt,
        source_snapshot: input.sourceSnapshot,
        revision: '0',
      });
      // A delayed producer callback must not revive a hidden history entry.
      const deletedAt = new Date('2026-01-03T00:00:00Z');
      await client.query('UPDATE mio_library_history SET deleted_at=$2,revision=1 WHERE id=$1', [
        first.historyId,
        deletedAt,
      ]);
      expect(await registerLibraryOutput(client, input)).toEqual(first);
      expect(
        (
          await client.query(
            'SELECT display_name,completed_at,source_snapshot,revision,deleted_at FROM mio_library_history WHERE id=$1',
            [first.historyId],
          )
        ).rows,
      ).toEqual([{ ...original, revision: '1', deleted_at: deletedAt }]);
      await client.query('COMMIT');
      await client.query('BEGIN');
      await expect(registerLibraryOutput(client, { ...input, ownerId: 'other' })).rejects.toThrow(
        'LIBRARY_ASSET_NOT_FOUND',
      );
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SELECT id FROM mio_library_outputs WHERE id=$1 FOR UPDATE', [
        first.outputId,
      ]);
      await client.query('DELETE FROM mio_library_history WHERE output_id=$1', [first.outputId]);
      await client.query(
        'INSERT INTO mio_library_history_tombstones(output_id,deleted_at) VALUES($1,now())',
        [first.outputId],
      );
      await client.query('COMMIT');
      await client.query('BEGIN');
      expect(await registerLibraryOutput(client, input)).toEqual({
        outputId: first.outputId,
        historyId: null,
      });
      await client.query('COMMIT');
      expect((await client.query('SELECT id FROM mio_library_history')).rowCount).toBe(0);
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
    await database.close();
  }
});

it('binds independent locations idempotently and releases only the requested location', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(assetLibrarySchemaSQL);
    const assetId = randomUUID();
    const otherAssetId = randomUUID();
    for (const id of [assetId, otherAssetId]) {
      await pool.query(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
         VALUES($1,'owner','image.png','image/png',1,$2,$3,'ready',now())`,
        [id, `staging/${id}`, `raw/${id}`],
      );
    }
    const input = {
      ownerId: 'owner',
      assetId,
      consumerKind: 'canvas',
      resourceId: 'canvas-1',
      positionKey: 'node-1',
    };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const id = await bindLibraryReference(client, input);
      expect(await bindLibraryReference(client, input)).toBe(id);
      await bindLibraryReference(client, { ...input, positionKey: 'node-2' });
      await client.query('COMMIT');
      await client.query('BEGIN');
      await expect(
        bindLibraryReference(client, { ...input, assetId: otherAssetId }),
      ).rejects.toThrow('LIBRARY_REFERENCE_CONFLICT');
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await expect(bindLibraryReference(client, { ...input, ownerId: 'other' })).rejects.toThrow(
        'LIBRARY_ASSET_NOT_FOUND',
      );
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      expect(await releaseLibraryReference(client, { ...input, assetId: otherAssetId })).toBe(
        false,
      );
      expect(await releaseLibraryReference(client, input)).toBe(true);
      await client.query('COMMIT');
      const remaining = await client.query('SELECT position_key FROM mio_library_references');
      expect(remaining.rows).toEqual([{ position_key: 'node-2' }]);
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
    await database.close();
  }
});

it('requires the asset library migration before opening the generation store', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(generationSchemaSQL);
    await pool.query(computeSchemaSQL);
    await expect(createGenerationStore(database.url)).rejects.toThrow('ASSET_LIBRARY_SCHEMA');
    await expect(createComputeStore(database.url)).rejects.toThrow('asset-library:migrate');
    await pool.query(assetLibrarySchemaSQL);
    const store = await createGenerationStore(database.url);
    await store.close();
    const compute = await createComputeStore(database.url);
    await compute.close();
  } finally {
    await pool.end();
    await database.close();
  }
});
