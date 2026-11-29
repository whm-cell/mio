import { Pool } from 'pg';
import { accountClosureSchemaSQL } from '../account-deletion/domain-schema.ts';
import { readAssetDatabaseURL } from '../assets/config.ts';
import { checkAssetSchema } from '../assets/schema.ts';
import { transaction } from '../generations/transaction.ts';
import { canvasTables } from './tables.ts';

const canvasSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_canvas_projects (
  id uuid PRIMARY KEY, owner_id text NOT NULL, name text NOT NULL,
  list_order bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz, UNIQUE(owner_id,id)
);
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
CREATE INDEX IF NOT EXISTS mio_canvases_project ON mio_canvases(owner_id,project_id,list_order);
CREATE INDEX IF NOT EXISTS mio_canvases_active_page
  ON mio_canvases(owner_id,project_id,list_order) WHERE archived_at IS NULL;
CREATE TABLE IF NOT EXISTS mio_canvas_nodes (
  owner_id text NOT NULL, canvas_id uuid NOT NULL, node_id text NOT NULL,
  node_type text NOT NULL CHECK(node_type IN ('text','image','video','audio')),
  output_version integer NOT NULL DEFAULT 0 CHECK(output_version>=0), current_result_id uuid,
  removed boolean NOT NULL DEFAULT false CHECK(NOT removed OR current_result_id IS NULL),
  PRIMARY KEY(owner_id,canvas_id,node_id),
  FOREIGN KEY(owner_id,canvas_id) REFERENCES mio_canvases(owner_id,id)
);
CREATE TABLE IF NOT EXISTS mio_canvas_inputs (
  owner_id text NOT NULL, canvas_id uuid NOT NULL, node_id text NOT NULL, position_id text NOT NULL,
  asset_id uuid, material_id uuid, PRIMARY KEY(owner_id,canvas_id,position_id),
  FOREIGN KEY(owner_id,canvas_id,node_id) REFERENCES mio_canvas_nodes(owner_id,canvas_id,node_id),
  FOREIGN KEY(owner_id,asset_id) REFERENCES mio_assets(owner_id,id),
  CHECK(num_nonnulls(asset_id,material_id)=1)
);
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
CREATE INDEX IF NOT EXISTS mio_canvas_results_material
  ON mio_canvas_results(owner_id,canvas_id,material_id) WHERE material_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS mio_canvas_requests (
  owner_id text NOT NULL, scope text NOT NULL, request_id uuid NOT NULL,
  fingerprint text NOT NULL, response jsonb NOT NULL,
  PRIMARY KEY(owner_id,scope,request_id)
);
CREATE TABLE IF NOT EXISTS mio_canvas_derivatives (
  owner_id text NOT NULL, asset_id uuid NOT NULL, request_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  error_code text, next_attempt_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner_id,asset_id), FOREIGN KEY(owner_id,asset_id) REFERENCES mio_assets(owner_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mio_canvas_derivatives_due
  ON mio_canvas_derivatives(next_attempt_at,asset_id) WHERE error_code IS NULL;
${accountClosureSchemaSQL(canvasTables.map((table) => [table, 'owner_id']))}
`;

const expectedColumns = {
  mio_canvas_projects: 'id,owner_id,name,list_order,created_at,updated_at,archived_at',
  mio_canvases:
    'id,owner_id,project_id,title,list_order,revision,document,created_at,updated_at,archived_at',
  mio_canvas_nodes: 'owner_id,canvas_id,node_id,node_type,output_version,current_result_id,removed',
  mio_canvas_inputs: 'owner_id,canvas_id,node_id,position_id,asset_id,material_id',
  mio_canvas_result_batches: 'id,owner_id,canvas_id,node_id,list_order,used_inputs,created_at',
  mio_canvas_results:
    'id,owner_id,canvas_id,node_id,batch_id,output_index,text_body,asset_id,material_id,transcript',
  mio_canvas_requests: 'owner_id,scope,request_id,fingerprint,response',
  mio_canvas_derivatives: 'owner_id,asset_id,request_id,error_code,next_attempt_at',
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
      await checkCanvasSchema(client);
    });
  } finally {
    await pool.end();
  }
}
