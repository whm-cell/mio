import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { accountClosureSchemaSQL } from '../account-deletion/domain-schema.ts';
import { readAssetDatabaseURL } from '../assets/config.ts';
import { checkAssetSchema } from '../assets/schema.ts';
import { transaction } from '../generations/transaction.ts';
import { parseCanvasDocument } from './document.ts';
import { canvasTables } from './tables.ts';

// Use PostgreSQL's canonical CHECK form for both installation and read-only discovery.
const nodeTypeCheck =
  "CHECK ((node_type = ANY (ARRAY['text'::text, 'image'::text, 'video'::text, 'audio'::text, 'clip'::text])))";
const currentNodeTypeSQL = `
  SELECT 1 FROM pg_constraint
  WHERE conrelid='mio_canvas_nodes'::regclass AND conname='mio_canvas_nodes_node_type_check'
    AND contype='c' AND convalidated AND conenforced
    AND pg_get_constraintdef(oid)=$definition$${nodeTypeCheck}$definition$`;

const canvasSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_canvas_projects (
  id uuid PRIMARY KEY, owner_id text NOT NULL, name text NOT NULL,
  list_order bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz, UNIQUE(owner_id,id)
);
ALTER TABLE mio_canvas_projects ADD COLUMN IF NOT EXISTS canvas_order_version integer NOT NULL DEFAULT 0 CHECK(canvas_order_version>=0);
CREATE INDEX IF NOT EXISTS mio_canvas_projects_page
  ON mio_canvas_projects(owner_id,list_order DESC) WHERE archived_at IS NULL;
CREATE TABLE IF NOT EXISTS mio_canvases (
  id uuid PRIMARY KEY, owner_id text NOT NULL, project_id uuid NOT NULL, title text NOT NULL,
  list_order bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  revision integer NOT NULL DEFAULT 0 CHECK(revision>=0), document jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz, UNIQUE(owner_id,id),
  FOREIGN KEY(owner_id,project_id) REFERENCES mio_canvas_projects(owner_id,id)
);
ALTER TABLE mio_canvases ADD COLUMN IF NOT EXISTS sort_order bigint;
ALTER TABLE mio_canvases ADD COLUMN IF NOT EXISTS edit_token text, ADD COLUMN IF NOT EXISTS edit_until timestamptz;
CREATE INDEX IF NOT EXISTS mio_canvases_project ON mio_canvases(owner_id,project_id,list_order);
CREATE INDEX IF NOT EXISTS mio_canvases_sorted_page
  ON mio_canvases(owner_id,project_id,(COALESCE(sort_order,list_order))) WHERE archived_at IS NULL;
CREATE TABLE IF NOT EXISTS mio_canvas_shares (
  owner_id text NOT NULL, canvas_id uuid NOT NULL, token text NOT NULL UNIQUE,
  PRIMARY KEY(owner_id,canvas_id),
  FOREIGN KEY(owner_id,canvas_id) REFERENCES mio_canvases(owner_id,id)
);
CREATE TABLE IF NOT EXISTS mio_canvas_granted_assets (
  owner_id text NOT NULL, canvas_id uuid NOT NULL, asset_id uuid NOT NULL, source_owner_id text NOT NULL,
  PRIMARY KEY(owner_id,canvas_id,asset_id),
  FOREIGN KEY(owner_id,canvas_id) REFERENCES mio_canvases(owner_id,id),
  CHECK(owner_id<>source_owner_id)
);
CREATE INDEX IF NOT EXISTS mio_canvas_grants_source_asset
  ON mio_canvas_granted_assets(source_owner_id,asset_id);
CREATE TABLE IF NOT EXISTS mio_canvas_nodes (
  owner_id text NOT NULL, canvas_id uuid NOT NULL, node_id text NOT NULL,
  node_type text NOT NULL ${nodeTypeCheck},
  output_version integer NOT NULL DEFAULT 0 CHECK(output_version>=0), current_result_id uuid,
  removed boolean NOT NULL DEFAULT false CHECK(NOT removed OR current_result_id IS NULL),
  PRIMARY KEY(owner_id,canvas_id,node_id),
  FOREIGN KEY(owner_id,canvas_id) REFERENCES mio_canvases(owner_id,id)
);
DO $$ BEGIN
  IF NOT EXISTS (${currentNodeTypeSQL}) THEN
    ALTER TABLE mio_canvas_nodes
      DROP CONSTRAINT IF EXISTS mio_canvas_nodes_node_type_check,
      ADD CONSTRAINT mio_canvas_nodes_node_type_check ${nodeTypeCheck};
  END IF;
END $$;
ALTER TABLE mio_canvas_nodes ADD COLUMN IF NOT EXISTS generation integer NOT NULL DEFAULT 0 CHECK(generation>=0);
CREATE TABLE IF NOT EXISTS mio_canvas_inputs (
  owner_id text NOT NULL, canvas_id uuid NOT NULL, node_id text NOT NULL, position_id text NOT NULL,
  asset_id uuid, material_id uuid, PRIMARY KEY(owner_id,canvas_id,position_id),
  FOREIGN KEY(owner_id,canvas_id,node_id) REFERENCES mio_canvas_nodes(owner_id,canvas_id,node_id),
  FOREIGN KEY(owner_id,asset_id) REFERENCES mio_assets(owner_id,id),
  CHECK(num_nonnulls(asset_id,material_id)=1)
);
ALTER TABLE mio_canvas_inputs ADD COLUMN IF NOT EXISTS position_order integer NOT NULL DEFAULT -1;
ALTER TABLE mio_canvas_inputs DROP CONSTRAINT IF EXISTS mio_canvas_inputs_check;
ALTER TABLE mio_canvas_inputs ADD COLUMN IF NOT EXISTS granted_asset_id uuid;
ALTER TABLE mio_canvas_inputs DROP CONSTRAINT IF EXISTS mio_canvas_inputs_one_reference;
ALTER TABLE mio_canvas_inputs ADD CONSTRAINT mio_canvas_inputs_one_reference
  CHECK(num_nonnulls(asset_id,material_id,granted_asset_id)=1);
ALTER TABLE mio_canvas_inputs DROP CONSTRAINT IF EXISTS mio_canvas_inputs_granted_fkey;
ALTER TABLE mio_canvas_inputs ADD CONSTRAINT mio_canvas_inputs_granted_fkey
  FOREIGN KEY(owner_id,canvas_id,granted_asset_id) REFERENCES mio_canvas_granted_assets(owner_id,canvas_id,asset_id);
CREATE INDEX IF NOT EXISTS mio_canvas_inputs_granted
  ON mio_canvas_inputs(owner_id,canvas_id,granted_asset_id) WHERE granted_asset_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS mio_canvas_inputs_node ON mio_canvas_inputs(owner_id,canvas_id,node_id);
CREATE INDEX IF NOT EXISTS mio_canvas_inputs_material
  ON mio_canvas_inputs(owner_id,canvas_id,material_id) WHERE material_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS mio_canvas_result_batches (
  id uuid PRIMARY KEY, owner_id text NOT NULL, canvas_id uuid NOT NULL, node_id text NOT NULL,
  list_order bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  used_inputs jsonb NOT NULL DEFAULT '[]', created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_id,canvas_id,node_id,id),
  FOREIGN KEY(owner_id,canvas_id,node_id) REFERENCES mio_canvas_nodes(owner_id,canvas_id,node_id)
);
CREATE TABLE IF NOT EXISTS mio_canvas_results (
  id uuid PRIMARY KEY, owner_id text NOT NULL, canvas_id uuid NOT NULL, node_id text NOT NULL,
  batch_id uuid NOT NULL, output_index integer NOT NULL CHECK(output_index>=0),
  text_body text, asset_id uuid, material_id uuid, transcript text,
  UNIQUE(owner_id,canvas_id,node_id,batch_id,output_index),
  FOREIGN KEY(owner_id,canvas_id,node_id,batch_id)
    REFERENCES mio_canvas_result_batches(owner_id,canvas_id,node_id,id),
  FOREIGN KEY(owner_id,asset_id) REFERENCES mio_assets(owner_id,id),
  CHECK(num_nonnulls(text_body,asset_id,material_id)=1)
);
ALTER TABLE mio_canvas_results DROP CONSTRAINT IF EXISTS mio_canvas_results_check;
ALTER TABLE mio_canvas_results ADD COLUMN IF NOT EXISTS granted_asset_id uuid;
ALTER TABLE mio_canvas_results DROP CONSTRAINT IF EXISTS mio_canvas_results_one_value;
ALTER TABLE mio_canvas_results ADD CONSTRAINT mio_canvas_results_one_value
  CHECK(num_nonnulls(text_body,asset_id,material_id,granted_asset_id)=1);
ALTER TABLE mio_canvas_results DROP CONSTRAINT IF EXISTS mio_canvas_results_granted_fkey;
ALTER TABLE mio_canvas_results ADD CONSTRAINT mio_canvas_results_granted_fkey
  FOREIGN KEY(owner_id,canvas_id,granted_asset_id) REFERENCES mio_canvas_granted_assets(owner_id,canvas_id,asset_id);
CREATE INDEX IF NOT EXISTS mio_canvas_results_granted
  ON mio_canvas_results(owner_id,canvas_id,granted_asset_id) WHERE granted_asset_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS mio_canvas_results_material
  ON mio_canvas_results(owner_id,canvas_id,material_id) WHERE material_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS mio_canvas_requests (
  owner_id text NOT NULL, scope text NOT NULL, request_id uuid NOT NULL,
  fingerprint text NOT NULL, response jsonb NOT NULL,
  PRIMARY KEY(owner_id,scope,request_id)
);
CREATE TABLE IF NOT EXISTS mio_canvas_operations (
  id uuid PRIMARY KEY, owner_id text NOT NULL, input jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','succeeded','failed')),
  result jsonb, error_code text, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK((status='succeeded')=(result IS NOT NULL) AND (status='failed')=(error_code IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS mio_canvas_operations_pending
  ON mio_canvas_operations(created_at,id) WHERE status='queued';
CREATE INDEX IF NOT EXISTS mio_canvas_operations_owner ON mio_canvas_operations(owner_id,id);
CREATE TABLE IF NOT EXISTS mio_canvas_clip_exports (
  id uuid PRIMARY KEY, owner_id text NOT NULL, canvas_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('mp4','jypack')),
  status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','processing','succeeded','failed')),
  snapshot jsonb, prepared jsonb, output_id uuid, filename text, error_code text,
  created_at timestamptz NOT NULL DEFAULT now(), run_after timestamptz DEFAULT now(), expires_at timestamptz,
  FOREIGN KEY(owner_id,canvas_id) REFERENCES mio_canvases(owner_id,id) ON DELETE CASCADE,
  CHECK((status IN ('queued','processing'))=(snapshot IS NOT NULL)),
  CHECK((status='succeeded')=(expires_at IS NOT NULL)),
  CHECK((status='failed')=(error_code IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS mio_canvas_clip_exports_due
  ON mio_canvas_clip_exports(run_after,id) WHERE run_after IS NOT NULL;
CREATE INDEX IF NOT EXISTS mio_canvas_clip_exports_canvas
  ON mio_canvas_clip_exports(owner_id,canvas_id);
CREATE TABLE IF NOT EXISTS mio_canvas_derivatives (
  owner_id text NOT NULL, asset_id uuid NOT NULL, request_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  error_code text, next_attempt_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner_id,asset_id), FOREIGN KEY(owner_id,asset_id) REFERENCES mio_assets(owner_id,id) ON DELETE CASCADE
);
ALTER TABLE mio_canvas_derivatives ADD COLUMN IF NOT EXISTS job_id uuid;
DROP INDEX IF EXISTS mio_canvas_derivatives_due;
CREATE INDEX IF NOT EXISTS mio_canvas_derivatives_pending
  ON mio_canvas_derivatives(next_attempt_at,asset_id) WHERE job_id IS NULL AND error_code IS NULL;
CREATE TABLE IF NOT EXISTS mio_canvas_executions (
  id uuid PRIMARY KEY, owner_id text NOT NULL, canvas_id uuid NOT NULL, node_id text NOT NULL,
  node_generation integer NOT NULL, expected_output_version integer NOT NULL,
  prepared jsonb NOT NULL, used_inputs jsonb NOT NULL,
  status text NOT NULL CHECK(status IN ('queued','running','succeeded','partial','failed','unknown')),
  downstream_id uuid, can_recover boolean NOT NULL DEFAULT false, recovery_until timestamptz,
  recovery_checkpoint jsonb, error_code text,
  lease_id uuid, lease_until timestamptz, run_after timestamptz NOT NULL DEFAULT now(),
  list_order bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(owner_id,canvas_id) REFERENCES mio_canvases(owner_id,id)
);
ALTER TABLE mio_canvas_executions DROP CONSTRAINT IF EXISTS mio_canvas_executions_status_check;
ALTER TABLE mio_canvas_executions ADD CONSTRAINT mio_canvas_executions_status_check
  CHECK(status IN ('queued','running','succeeded','partial','failed','unknown','cancelled'));
ALTER TABLE mio_canvas_executions ADD COLUMN IF NOT EXISTS error_message text;
ALTER TABLE mio_canvas_executions ADD COLUMN IF NOT EXISTS result_node_id text;
ALTER TABLE mio_canvas_executions ADD COLUMN IF NOT EXISTS used_input_count integer
  GENERATED ALWAYS AS (jsonb_array_length(used_inputs)) STORED;
ALTER TABLE mio_canvas_executions ADD COLUMN IF NOT EXISTS operation text GENERATED ALWAYS AS (prepared->>'operation') STORED;
ALTER TABLE mio_canvas_executions ADD COLUMN IF NOT EXISTS cancel_requested boolean NOT NULL DEFAULT false;
ALTER TABLE mio_canvas_executions ADD COLUMN IF NOT EXISTS text_abort_cause text
  CHECK(text_abort_cause IN ('user','shutdown'));
ALTER TABLE mio_canvas_executions ADD COLUMN IF NOT EXISTS model_observation jsonb;
CREATE INDEX IF NOT EXISTS mio_canvas_executions_page ON mio_canvas_executions(owner_id,canvas_id,list_order DESC);
DROP INDEX IF EXISTS mio_canvas_executions_pending;
CREATE INDEX IF NOT EXISTS mio_canvas_executions_operation_due ON mio_canvas_executions(operation,run_after,list_order)
  WHERE status IN ('queued','running');
${accountClosureSchemaSQL(canvasTables.map((table) => [table, 'owner_id']))}
`;

const expectedColumns = {
  mio_canvas_projects:
    'id,owner_id,name,list_order,created_at,updated_at,archived_at,canvas_order_version',
  mio_canvases:
    'id,owner_id,project_id,title,list_order,sort_order,revision,document,created_at,updated_at,archived_at,edit_token,edit_until',
  mio_canvas_shares: 'owner_id,canvas_id,token',
  mio_canvas_granted_assets: 'owner_id,canvas_id,asset_id,source_owner_id',
  mio_canvas_nodes:
    'owner_id,canvas_id,node_id,node_type,output_version,current_result_id,removed,generation',
  mio_canvas_inputs:
    'owner_id,canvas_id,node_id,position_id,asset_id,material_id,position_order,granted_asset_id',
  mio_canvas_result_batches: 'id,owner_id,canvas_id,node_id,list_order,used_inputs,created_at',
  mio_canvas_results:
    'id,owner_id,canvas_id,node_id,batch_id,output_index,text_body,asset_id,material_id,transcript,granted_asset_id',
  mio_canvas_requests: 'owner_id,scope,request_id,fingerprint,response',
  mio_canvas_operations: 'id,owner_id,input,status,result,error_code,created_at',
  mio_canvas_clip_exports:
    'id,owner_id,canvas_id,kind,status,snapshot,prepared,output_id,filename,error_code,created_at,run_after,expires_at',
  mio_canvas_derivatives: 'owner_id,asset_id,request_id,job_id,error_code,next_attempt_at',
  mio_canvas_executions:
    'id,owner_id,canvas_id,node_id,node_generation,result_node_id,expected_output_version,prepared,used_inputs,used_input_count,status,operation,downstream_id,can_recover,recovery_until,recovery_checkpoint,error_code,error_message,cancel_requested,text_abort_cause,model_observation,lease_id,lease_until,run_after,list_order,created_at,updated_at',
} satisfies Record<(typeof canvasTables)[number], string>;

/** Startup only discovers installations and reads their schema. */
export async function checkCanvasSchema(database: Pick<Pool, 'query'>): Promise<boolean> {
  const installed = (
    await database.query<{ count: number }>(
      'SELECT count(to_regclass(name))::int AS count FROM unnest($1::text[]) name',
      [canvasTables],
    )
  ).rows[0]!.count;
  if (installed === 0) return false;
  if (installed !== canvasTables.length) throw new Error('CANVAS_SCHEMA: incomplete installation');
  for (const [table, columns] of Object.entries(expectedColumns))
    await database.query(`SELECT ${columns} FROM ${table} LIMIT 0`);
  if (!(await database.query(currentNodeTypeSQL)).rowCount)
    throw new Error('CANVAS_SCHEMA: invalid node type constraint');
  const leaseColumns = await database.query(
    `SELECT 1 FROM pg_attribute WHERE attrelid='mio_canvases'::regclass AND NOT attisdropped AND NOT attnotnull
      AND ((attname='edit_token' AND atttypid='text'::regtype)
        OR (attname='edit_until' AND atttypid='timestamptz'::regtype))`,
  );
  if (leaseColumns.rowCount !== 2) throw new Error('CANVAS_SCHEMA: invalid edit lease columns');
  const fences = (
    await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O'
        AND tgname='mio_closed_account_write' AND tgrelid=ANY($1::regclass[])`,
      [canvasTables],
    )
  ).rows[0]!.count;
  if (fences !== canvasTables.length)
    throw new Error('CANVAS_SCHEMA: account closure fences required');
  return true;
}

async function backfillInputOrder(client: PoolClient): Promise<void> {
  // B1 preserved the original arrays in document and stored a stable digest for each position.
  for (;;) {
    const { rows } = await client.query<{
      id: string;
      owner_id: string;
      document: unknown;
      pending: number;
    }>(
      `SELECT c.id,c.owner_id,c.document,x.pending FROM mio_canvases c JOIN LATERAL (
        SELECT count(*)::int AS pending FROM mio_canvas_inputs i
        WHERE i.owner_id=c.owner_id AND i.canvas_id=c.id AND i.position_order=-1
      ) x ON x.pending>0
      WHERE NOT EXISTS(SELECT 1 FROM mio_closed_accounts closed WHERE closed.user_id=c.owner_id)
      LIMIT 10`,
    );
    if (rows.length === 0) break;
    for (const canvas of rows) {
      const positions = parseCanvasDocument(canvas.document).inputs;
      const updated = await client.query(
        `UPDATE mio_canvas_inputs i SET position_order=p.ordinal-1
          FROM unnest($3::text[]) WITH ORDINALITY p(id,ordinal)
          WHERE i.owner_id=$1 AND i.canvas_id=$2 AND i.position_id=p.id AND i.position_order=-1`,
        [canvas.owner_id, canvas.id, positions.map(({ positionId }) => positionId)],
      );
      if (updated.rowCount !== canvas.pending)
        throw new Error('CANVAS_SCHEMA: input positions differ from saved document');
    }
  }
  await client.query('ALTER TABLE mio_canvas_inputs ALTER COLUMN position_order DROP DEFAULT');
}

/** Explicit, additive migration in the media database. This entry point performs no object I/O. */
export async function migrateCanvasSchema(databaseURL: string | undefined): Promise<void> {
  if (!databaseURL) throw new Error('CANVAS_CONFIG: MIO_ASSETS_DATABASE_URL required');
  const connectionString = readAssetDatabaseURL({ MIO_ASSETS_DATABASE_URL: databaseURL })!;
  if (new URL(connectionString).pathname.length < 2)
    throw new Error('CANVAS_CONFIG: explicit media database name required');
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  try {
    await transaction(pool, async (client) => {
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('mio:canvas-schema:'||current_schema(),0))",
      );
      await checkAssetSchema(client);
      await client.query(canvasSchemaSQL);
      await backfillInputOrder(client);
      await checkCanvasSchema(client);
    });
  } finally {
    await pool.end();
  }
}
