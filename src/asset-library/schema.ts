import type { Pool } from 'pg';
import { accountClosureSchemaSQL } from '../account-deletion/domain-schema.ts';

export const assetLibraryTables = [
  'mio_asset_history',
  'mio_asset_name_counters',
  'mio_recycle_batches',
  'mio_recycle_members',
  'mio_asset_library_requests',
  'mio_audio_asset_receipts',
] as const;

/** Extension tables live beside mio_assets. Purged history retains its production identity only. */
export const assetLibrarySchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_asset_name_counters (
  owner_id text NOT NULL, local_day text NOT NULL CHECK(local_day ~ '^[0-9]{8}$'),
  last_value bigint NOT NULL CHECK(last_value>0), PRIMARY KEY(owner_id,local_day)
);
CREATE TABLE IF NOT EXISTS mio_recycle_batches (
  id uuid PRIMARY KEY, owner_id text NOT NULL,
  root_kind text NOT NULL CHECK(root_kind IN ('history','library_item','folder')),
  root_id uuid NOT NULL, state text NOT NULL CHECK(state IN ('open','restored','purged')),
  deleted_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  original_snapshot jsonb NOT NULL,
  UNIQUE(owner_id,id), CHECK(expires_at=deleted_at+interval '30 days')
);
CREATE UNIQUE INDEX IF NOT EXISTS mio_recycle_open_root
  ON mio_recycle_batches(owner_id,root_kind,root_id) WHERE state='open';
CREATE INDEX IF NOT EXISTS mio_recycle_owner_page
  ON mio_recycle_batches(owner_id,deleted_at DESC,id DESC) WHERE state='open';
CREATE INDEX IF NOT EXISTS mio_recycle_due ON mio_recycle_batches(expires_at,id) WHERE state='open';
CREATE TABLE IF NOT EXISTS mio_recycle_members (
  owner_id text NOT NULL, batch_id uuid NOT NULL,
  member_kind text NOT NULL CHECK(member_kind IN ('history','library_item','folder')),
  member_id uuid NOT NULL, asset_id uuid, original_snapshot jsonb NOT NULL,
  PRIMARY KEY(owner_id,batch_id,member_kind,member_id),
  FOREIGN KEY(owner_id,batch_id) REFERENCES mio_recycle_batches(owner_id,id) ON DELETE CASCADE,
  FOREIGN KEY(owner_id,asset_id) REFERENCES mio_assets(owner_id,id)
);
CREATE INDEX IF NOT EXISTS mio_recycle_members_asset
  ON mio_recycle_members(owner_id,asset_id,batch_id) WHERE asset_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS mio_asset_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL,
  history_seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  producer_kind text NOT NULL, business_task_id text NOT NULL, output_index integer NOT NULL CHECK(output_index>=0),
  asset_id uuid, media_type text NOT NULL CHECK(media_type IN ('image','video','audio')),
  state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','recycled','purged')),
  completed_at timestamptz, display_prompt text, transcript text, display_name text NOT NULL,
  source_snapshot jsonb NOT NULL, source_deleted boolean NOT NULL DEFAULT false,
  project_id uuid, context_type text, context_id uuid,
  width integer CHECK(width>0), height integer CHECK(height>0), duration_seconds double precision CHECK(duration_seconds>=0),
  recycle_batch_id uuid,
  UNIQUE(owner_id,producer_kind,business_task_id,output_index), UNIQUE(owner_id,id),
  FOREIGN KEY(owner_id,asset_id) REFERENCES mio_assets(owner_id,id) ON DELETE SET NULL (asset_id),
  FOREIGN KEY(owner_id,recycle_batch_id) REFERENCES mio_recycle_batches(owner_id,id),
  CHECK(state='purged' OR asset_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS mio_history_owner_page
  ON mio_asset_history(owner_id,completed_at DESC NULLS LAST,history_seq DESC) WHERE state='active';
CREATE INDEX IF NOT EXISTS mio_history_media_page
  ON mio_asset_history(owner_id,media_type,completed_at DESC NULLS LAST,history_seq DESC) WHERE state='active';
CREATE INDEX IF NOT EXISTS mio_history_workbench_page
  ON mio_asset_history(owner_id,media_type,completed_at DESC NULLS LAST,history_seq DESC)
  WHERE state='active' AND context_type='workbench';
CREATE INDEX IF NOT EXISTS mio_history_context_page
  ON mio_asset_history(owner_id,project_id,context_type,context_id,completed_at DESC NULLS LAST,history_seq DESC)
  WHERE state='active';
CREATE INDEX IF NOT EXISTS mio_history_recycled
  ON mio_asset_history(owner_id,recycle_batch_id) WHERE state='recycled';
CREATE INDEX IF NOT EXISTS mio_history_asset
  ON mio_asset_history(owner_id,asset_id,completed_at DESC NULLS LAST,history_seq DESC)
  WHERE asset_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS mio_asset_library_requests (
  owner_id text NOT NULL, scope text NOT NULL, request_id uuid NOT NULL,
  input jsonb NOT NULL, response jsonb NOT NULL,
  PRIMARY KEY(owner_id,scope,request_id)
);
CREATE TABLE IF NOT EXISTS mio_audio_asset_receipts (
  owner_id text NOT NULL, event_id uuid NOT NULL, PRIMARY KEY(owner_id,event_id)
);
${accountClosureSchemaSQL(assetLibraryTables.map((table) => [table, 'owner_id']))}
`;

/** Startup never applies DDL, backfills records, or acquires write locks. */
export async function checkAssetLibrarySchema(pool: Pick<Pool, 'query'>): Promise<void> {
  await pool.query(`SELECT id,owner_id,history_seq,producer_kind,business_task_id,output_index,asset_id,
    media_type,state,completed_at,display_prompt,transcript,display_name,source_snapshot,source_deleted,
    project_id,context_type,context_id,width,height,duration_seconds,recycle_batch_id FROM mio_asset_history LIMIT 0`);
  await pool.query('SELECT owner_id,local_day,last_value FROM mio_asset_name_counters LIMIT 0');
  await pool.query(`SELECT id,owner_id,root_kind,root_id,state,deleted_at,expires_at,original_snapshot
    FROM mio_recycle_batches LIMIT 0`);
  await pool.query(`SELECT owner_id,batch_id,member_kind,member_id,asset_id,original_snapshot
    FROM mio_recycle_members LIMIT 0`);
  await pool.query(
    'SELECT owner_id,scope,request_id,input,response FROM mio_asset_library_requests LIMIT 0',
  );
  await pool.query('SELECT owner_id,event_id FROM mio_audio_asset_receipts LIMIT 0');
  const fences = await pool.query<{ count: string }>(
    `SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O'
      AND tgname='mio_closed_account_write' AND tgrelid=ANY($1::regclass[])`,
    [assetLibraryTables],
  );
  if (fences.rows[0]!.count !== String(assetLibraryTables.length))
    throw new Error('ASSET_LIBRARY_SCHEMA: account closure fences required');
  const indexes = await pool.query<{ count: string }>(
    `SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      WHERE i.indisvalid AND i.indisunique AND i.indrelid='mio_recycle_batches'::regclass
        AND c.relname='mio_recycle_open_root' AND pg_get_expr(i.indpred,i.indrelid)='(state = ''open''::text)'`,
  );
  if (indexes.rows[0]!.count !== '1')
    throw new Error('ASSET_LIBRARY_SCHEMA: open-root unique index required');
  const workbench = await pool.query(
    `SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      JOIN pg_am am ON am.oid=c.relam
      WHERE i.indisvalid AND i.indisready AND i.indrelid='mio_asset_history'::regclass
        AND c.relname='mio_history_workbench_page' AND am.amname='btree'
        AND i.indnatts=4 AND i.indnkeyatts=4 AND i.indoption::text='0 0 1 3'
        AND ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,true) FROM generate_series(1,4) k)
          = ARRAY['owner_id','media_type','completed_at','history_seq']
        AND pg_get_expr(i.indpred,i.indrelid)='((state = ''active''::text) AND (context_type = ''workbench''::text))'`,
  );
  if (workbench.rowCount !== 1)
    throw new Error('ASSET_LIBRARY_SCHEMA: workbench history index required');
}
