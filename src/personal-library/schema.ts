import type { Pool } from 'pg';
import { accountClosureSchemaSQL } from '../account-deletion/domain-schema.ts';

export const personalLibraryTables = [
  'mio_personal_folders',
  'mio_personal_items',
  'mio_personal_uploads',
] as const;

/** pg_trgm lives outside disposable fixture schemas; only explicit asset migrations install it. */
export const personalLibrarySchemaSQL = `
DO $personal_trgm$ BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('mio:extension:pg_trgm',0));
  CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
END $personal_trgm$;
CREATE TABLE IF NOT EXISTS mio_personal_folders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL,
  parent_id uuid, name text NOT NULL, display_depth integer NOT NULL CHECK(display_depth BETWEEN 2 AND 10),
  revision integer NOT NULL DEFAULT 1 CHECK(revision>=1),
  state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','recycled','purged')),
  recycle_batch_id uuid, UNIQUE(owner_id,id),
  FOREIGN KEY(owner_id,parent_id) REFERENCES mio_personal_folders(owner_id,id),
  FOREIGN KEY(owner_id,recycle_batch_id) REFERENCES mio_recycle_batches(owner_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS mio_personal_folder_sibling_name
  ON mio_personal_folders(owner_id,parent_id,lower(btrim(name))) NULLS NOT DISTINCT WHERE state='active';
CREATE INDEX IF NOT EXISTS mio_personal_folders_recycled
  ON mio_personal_folders(owner_id,recycle_batch_id) WHERE state='recycled';
CREATE INDEX IF NOT EXISTS mio_personal_folder_page
  ON mio_personal_folders(owner_id,parent_id,name COLLATE "C",id) WHERE state='active';
CREATE TABLE IF NOT EXISTS mio_personal_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL,
  folder_id uuid, name text NOT NULL, asset_id uuid NOT NULL,
  media_type text NOT NULL CHECK(media_type IN ('image','video','audio')), source jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>=1),
  state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','recycled','purged')),
  recycle_batch_id uuid, width integer, height integer, duration_seconds double precision, transcript text,
  UNIQUE(owner_id,id),
  FOREIGN KEY(owner_id,folder_id) REFERENCES mio_personal_folders(owner_id,id),
  FOREIGN KEY(owner_id,asset_id) REFERENCES mio_assets(owner_id,id),
  FOREIGN KEY(owner_id,recycle_batch_id) REFERENCES mio_recycle_batches(owner_id,id)
);
CREATE INDEX IF NOT EXISTS mio_personal_item_active_asset
  ON mio_personal_items(owner_id,asset_id) WHERE state='active';
CREATE INDEX IF NOT EXISTS mio_personal_items_recycled
  ON mio_personal_items(owner_id,recycle_batch_id) WHERE state='recycled';
CREATE INDEX IF NOT EXISTS mio_personal_item_page
  ON mio_personal_items(owner_id,folder_id,name COLLATE "C",id) WHERE state='active';
CREATE INDEX IF NOT EXISTS mio_personal_item_name_search
  ON mio_personal_items USING gin(name public.gin_trgm_ops) WHERE state='active';
CREATE TABLE IF NOT EXISTS mio_personal_uploads (
  asset_id uuid PRIMARY KEY REFERENCES mio_assets(id), owner_id text NOT NULL,
  target_folder_id uuid, state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','completed','cancelled')),
  library_item_id uuid,
  FOREIGN KEY(owner_id,asset_id) REFERENCES mio_assets(owner_id,id),
  FOREIGN KEY(owner_id,target_folder_id) REFERENCES mio_personal_folders(owner_id,id),
  FOREIGN KEY(owner_id,library_item_id) REFERENCES mio_personal_items(owner_id,id),
  CHECK((state='completed')=(library_item_id IS NOT NULL))
);
${accountClosureSchemaSQL(personalLibraryTables.map((table) => [table, 'owner_id']))}
`;

/** Startup inspects the frozen column, fence and index contracts without applying DDL. */
export async function checkPersonalLibrarySchema(pool: Pick<Pool, 'query'>): Promise<void> {
  const columns = [
    [
      'mio_personal_folders',
      [
        'id',
        'owner_id',
        'parent_id',
        'name',
        'display_depth',
        'revision',
        'state',
        'recycle_batch_id',
      ],
      [2950, 25, 2950, 25, 23, 23, 25, 2950],
      [true, true, false, true, true, true, true, false],
    ],
    [
      'mio_personal_items',
      [
        'id',
        'owner_id',
        'folder_id',
        'name',
        'asset_id',
        'media_type',
        'source',
        'revision',
        'state',
        'recycle_batch_id',
        'width',
        'height',
        'duration_seconds',
        'transcript',
      ],
      [2950, 25, 2950, 25, 2950, 25, 3802, 23, 25, 2950, 23, 23, 701, 25],
      [true, true, false, true, true, true, true, true, true, false, false, false, false, false],
    ],
    [
      'mio_personal_uploads',
      ['asset_id', 'owner_id', 'target_folder_id', 'state', 'library_item_id'],
      [2950, 25, 2950, 25, 2950],
      [true, true, false, true, false],
    ],
  ] as const;
  for (const [table, names, types, required] of columns) {
    const result = await pool.query<{ name: string; type: number; required: boolean }>(
      `SELECT attname AS name,atttypid::integer AS type,attnotnull AS required FROM pg_attribute
        WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum`,
      [table],
    );
    if (
      result.rows.length !== names.length ||
      result.rows.some(
        (column, index) =>
          column.name !== names[index] ||
          column.type !== types[index] ||
          column.required !== required[index],
      )
    )
      throw new Error('PERSONAL_LIBRARY_SCHEMA: incompatible columns');
  }
  const uploadIntegrity = await pool.query<{
    primary: boolean;
    foreign_keys: string[];
    terminal: boolean;
  }>(
    `SELECT
      EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='mio_personal_uploads'::regclass AND contype='p'
        AND pg_get_constraintdef(oid)='PRIMARY KEY (asset_id)') AS primary,
      ARRAY(SELECT pg_get_constraintdef(oid) FROM pg_constraint
        WHERE conrelid='mio_personal_uploads'::regclass AND contype='f' AND convalidated) AS foreign_keys,
      EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='mio_personal_uploads'::regclass AND contype='c'
        AND convalidated AND pg_get_constraintdef(oid) LIKE '%state = ''completed''::text%library_item_id IS NOT NULL%') AS terminal`,
  );
  const upload = uploadIntegrity.rows[0]!;
  if (
    !upload.primary ||
    !upload.terminal ||
    ![
      'FOREIGN KEY (asset_id) REFERENCES mio_assets(id)',
      'FOREIGN KEY (owner_id, asset_id) REFERENCES mio_assets(owner_id, id)',
      'FOREIGN KEY (owner_id, target_folder_id) REFERENCES mio_personal_folders(owner_id, id)',
      'FOREIGN KEY (owner_id, library_item_id) REFERENCES mio_personal_items(owner_id, id)',
    ].every((definition) => upload.foreign_keys.includes(definition))
  )
    throw new Error('PERSONAL_LIBRARY_SCHEMA: upload identity and terminal constraints required');
  const fences = await pool.query<{ count: string }>(
    `SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O'
      AND tgname='mio_closed_account_write' AND tgtype=23 AND tgqual IS NULL AND tgnargs=1
      AND tgfoid='mio_guard_closed_account()'::regprocedure AND tgargs=decode('6f776e65725f696400','hex')
      AND tgrelid=ANY($1::regclass[])`,
    [personalLibraryTables],
  );
  if (fences.rows[0]!.count !== String(personalLibraryTables.length))
    throw new Error('PERSONAL_LIBRARY_SCHEMA: account closure fences required');
  const extension = await pool.query<{ present: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace
      WHERE e.extname='pg_trgm' AND n.nspname='public') AS present`,
  );
  if (!extension.rows[0]!.present)
    throw new Error('PERSONAL_LIBRARY_SCHEMA: pg_trgm extension required in public');
  const indexes = await pool.query<{
    name: string;
    table: string;
    method: string;
    unique: boolean;
    nulls_not_distinct: boolean;
    keys: string[];
    predicate: string;
    trigram: boolean;
    c_sort: boolean;
    options: string;
  }>(
    `SELECT c.relname AS name,t.relname AS table,am.amname AS method,i.indisunique AS unique,
      i.indnullsnotdistinct AS nulls_not_distinct,
      ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,true) FROM generate_series(1,i.indnkeyatts) k) AS keys,
      pg_get_expr(i.indpred,i.indrelid) AS predicate,
      i.indcollation[2]='pg_catalog."C"'::regcollation AS c_sort,i.indoption::text AS options,
      EXISTS(SELECT 1 FROM pg_opclass op JOIN pg_namespace n ON n.oid=op.opcnamespace
        JOIN pg_depend d ON d.classid='pg_opclass'::regclass AND d.objid=op.oid AND d.deptype='e'
        JOIN pg_extension e ON d.refclassid='pg_extension'::regclass AND e.oid=d.refobjid
        WHERE op.oid=i.indclass[0] AND op.opcname='gin_trgm_ops' AND n.nspname='public'
          AND e.extname='pg_trgm') AS trigram
      FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_class t ON t.oid=i.indrelid
      JOIN pg_am am ON am.oid=c.relam
      WHERE i.indrelid=ANY($1::regclass[]) AND i.indisvalid AND i.indisready AND i.indnatts=i.indnkeyatts`,
    [personalLibraryTables],
  );
  for (const [name, table, method, unique, keys] of [
    [
      'mio_personal_folder_sibling_name',
      'mio_personal_folders',
      'btree',
      true,
      'owner_id,parent_id,lower(btrim(name))',
    ],
    [
      'mio_personal_folder_page',
      'mio_personal_folders',
      'btree',
      false,
      'owner_id,parent_id,name,id',
    ],
    ['mio_personal_item_page', 'mio_personal_items', 'btree', false, 'owner_id,folder_id,name,id'],
    ['mio_personal_item_name_search', 'mio_personal_items', 'gin', false, 'name'],
  ] as const) {
    const index = indexes.rows.find((row) => row.name === name);
    if (
      !index ||
      index.table !== table ||
      index.method !== method ||
      index.unique !== unique ||
      index.keys.join(',') !== keys ||
      index.predicate !== "(state = 'active'::text)" ||
      (unique && !index.nulls_not_distinct) ||
      (method === 'gin' && !index.trigram) ||
      (name.endsWith('_page') && (!index.c_sort || index.options !== '0 0 0 0'))
    )
      throw new Error(`PERSONAL_LIBRARY_SCHEMA: exact active index required: ${name}`);
  }
}
