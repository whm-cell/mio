import type { Pool } from 'pg';

/** Real project/document identities; no client-authored result or media authority. */
export const canvasSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_canvas_projects (
  id uuid PRIMARY KEY, owner_id text NOT NULL, name text NOT NULL, name_key text NOT NULL,
  first_canvas_id uuid NOT NULL, revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(), archived_at timestamptz,
  UNIQUE(id,owner_id)
);
CREATE TABLE IF NOT EXISTS mio_canvases (
  id uuid PRIMARY KEY, project_id uuid NOT NULL, owner_id text NOT NULL,
  title text NOT NULL, title_key text NOT NULL,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0), document jsonb NOT NULL,
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(), archived_at timestamptz,
  UNIQUE(id,project_id,owner_id),
  FOREIGN KEY(project_id,owner_id) REFERENCES mio_canvas_projects(id,owner_id)
);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid='mio_canvas_projects'::regclass AND conname='mio_canvas_projects_first_canvas') THEN
    ALTER TABLE mio_canvas_projects ADD CONSTRAINT mio_canvas_projects_first_canvas
      FOREIGN KEY(first_canvas_id,id,owner_id) REFERENCES mio_canvases(id,project_id,owner_id)
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS mio_canvas_projects_page
  ON mio_canvas_projects(owner_id,sequence) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS mio_canvases_page
  ON mio_canvases(owner_id,project_id,sequence) WHERE archived_at IS NULL;
CREATE TABLE IF NOT EXISTS mio_canvas_requests (
  owner_id text NOT NULL, operation text NOT NULL, request_id uuid NOT NULL,
  input_hash text NOT NULL CHECK(input_hash ~ '^[0-9a-f]{64}$'), response_body text NOT NULL,
  PRIMARY KEY(owner_id,operation,request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS mio_canvases_owner_identity ON mio_canvases(id,owner_id);

CREATE TABLE IF NOT EXISTS mio_canvas_nodes (
  canvas_id uuid NOT NULL, owner_id text NOT NULL, node_id text NOT NULL,
  instance_id uuid NOT NULL DEFAULT gen_random_uuid(),
  node_type text NOT NULL CHECK(node_type IN ('text','image','video','audio')),
  active boolean NOT NULL DEFAULT true,
  output_version bigint NOT NULL DEFAULT 0 CHECK(output_version>=0), current_result_id uuid,
  PRIMARY KEY(canvas_id,node_id), UNIQUE(instance_id,canvas_id,owner_id),
  FOREIGN KEY(canvas_id,owner_id) REFERENCES mio_canvases(id,owner_id)
);
CREATE TABLE IF NOT EXISTS mio_canvas_results (
  id uuid PRIMARY KEY, canvas_id uuid NOT NULL, owner_id text NOT NULL, node_instance_id uuid NOT NULL,
  node_type text NOT NULL CHECK(node_type IN ('text','image','video','audio')),
  text_content text, asset_id uuid,
  batch_id uuid NOT NULL, output_index integer NOT NULL DEFAULT 0 CHECK(output_index>=0),
  created_output_version bigint NOT NULL CHECK(created_output_version>0),
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK((node_type='text' AND text_content IS NOT NULL AND asset_id IS NULL)
    OR (node_type<>'text' AND text_content IS NULL AND asset_id IS NOT NULL)),
  UNIQUE(id,node_instance_id,canvas_id,owner_id), UNIQUE(node_instance_id,batch_id,output_index),
  FOREIGN KEY(node_instance_id,canvas_id,owner_id)
    REFERENCES mio_canvas_nodes(instance_id,canvas_id,owner_id)
);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='mio_canvas_nodes'::regclass
    AND conname='mio_canvas_nodes_current_result') THEN
    ALTER TABLE mio_canvas_nodes ADD CONSTRAINT mio_canvas_nodes_current_result
      FOREIGN KEY(current_result_id,instance_id,canvas_id,owner_id)
      REFERENCES mio_canvas_results(id,node_instance_id,canvas_id,owner_id) DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS mio_canvas_results_page ON mio_canvas_results(node_instance_id,sequence DESC);
CREATE INDEX IF NOT EXISTS mio_canvas_results_asset ON mio_canvas_results(owner_id,canvas_id,asset_id,node_instance_id)
  WHERE asset_id IS NOT NULL;
-- Durable server-authorized execution origin survives node incarnation replacement.
-- Execution admission must validate the live project/canvas; historical origin has no transient-node FK.
CREATE TABLE IF NOT EXISTS mio_canvas_image_executions (
  id uuid PRIMARY KEY, owner_id text NOT NULL, project_id uuid NOT NULL, canvas_id uuid NOT NULL,
  node_id text NOT NULL, node_instance_id uuid NOT NULL,
  request_id uuid NOT NULL, input_hash text NOT NULL CHECK(input_hash ~ '^[0-9a-f]{64}$'),
  generation_request_id uuid NOT NULL,
  base_revision bigint NOT NULL CHECK(base_revision>=0),
  expected_output_version bigint NOT NULL CHECK(expected_output_version>=0),
  model_ref text NOT NULL, parameters jsonb NOT NULL CHECK(jsonb_typeof(parameters)='object'),
  input_snapshot jsonb NOT NULL CHECK(jsonb_typeof(input_snapshot)='object'),
  source_snapshot jsonb NOT NULL CHECK(jsonb_typeof(source_snapshot)='object'),
  admitted_job_id uuid, admission_error_code text, result_error_code text,
  created_result_version bigint CHECK(created_result_version>0),
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(owner_id,canvas_id,request_id), UNIQUE(owner_id,generation_request_id)
);
CREATE INDEX IF NOT EXISTS mio_canvas_image_executions_page
  ON mio_canvas_image_executions(owner_id,canvas_id,sequence DESC);
-- Only materialize graph identities. No result, media authority or hold is backfilled.
INSERT INTO mio_canvas_nodes(canvas_id,owner_id,node_id,node_type)
  SELECT c.id,c.owner_id,r->>'id',r->'props'->>'nodeType'
  FROM mio_canvases c CROSS JOIN LATERAL jsonb_array_elements(c.document->'records') r
  WHERE r->>'type'='free-canvas-node'
  ON CONFLICT(canvas_id,node_id) DO NOTHING;

`;

export async function checkCanvasSchema(database: Pick<Pool, 'query'>): Promise<void> {
  await database.query(
    'SELECT id,owner_id,name,name_key,first_canvas_id,revision,sequence,created_at,updated_at,archived_at FROM mio_canvas_projects LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,project_id,title,title_key,revision,document,sequence,created_at,updated_at,archived_at FROM mio_canvases LIMIT 0',
  );
  await database.query(
    'SELECT owner_id,operation,request_id,input_hash,response_body FROM mio_canvas_requests LIMIT 0',
  );
  await database.query(
    'SELECT canvas_id,owner_id,node_id,instance_id,node_type,active,output_version,current_result_id FROM mio_canvas_nodes LIMIT 0',
  );
  await database.query(
    'SELECT id,canvas_id,owner_id,node_instance_id,node_type,text_content,asset_id,batch_id,output_index,created_output_version,sequence,created_at FROM mio_canvas_results LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,project_id,canvas_id,node_id,node_instance_id,request_id,input_hash,generation_request_id,base_revision,expected_output_version,model_ref,parameters,input_snapshot,source_snapshot,admitted_job_id,admission_error_code,result_error_code,created_result_version,sequence,created_at,updated_at FROM mio_canvas_image_executions LIMIT 0',
  );
  const current = await database.query(`SELECT 1 FROM pg_constraint
    WHERE conrelid='mio_canvas_nodes'::regclass AND conname='mio_canvas_nodes_current_result'
      AND contype='f' AND confrelid='mio_canvas_results'::regclass AND convalidated
      AND condeferrable AND condeferred`);
  if (current.rowCount !== 1) throw new Error('CANVAS_SCHEMA: current result constraint required');
  const constraint = await database.query(`SELECT 1 FROM pg_constraint
    WHERE conrelid='mio_canvas_projects'::regclass AND conname='mio_canvas_projects_first_canvas'
      AND contype='f' AND confrelid='mio_canvases'::regclass AND convalidated
      AND condeferrable AND condeferred`);
  if (constraint.rowCount !== 1) throw new Error('CANVAS_SCHEMA: first canvas constraint required');
}
