import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { canvasSchemaSQL, checkCanvasSchema } from '../../src/canvas/schema.ts';
import { createCanvasProjects } from '../../src/canvas/store.ts';
import { authDatabase } from '../support/auth-database.ts';

it('adds durable execution origins without rewriting saved canvases and retains their original node incarnation', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  const resources: { store?: Awaited<ReturnType<typeof createCanvasProjects>> } = {};
  onTestFinished(async () => {
    await resources.store?.close();
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(canvasSchemaSQL);
  const store = (resources.store = await createCanvasProjects(
    database.url,
    'isolated-execution-schema',
  ));
  const owner = randomUUID();
  const project = await store.createProject(owner, { requestId: randomUUID(), name: '执行来源' });
  const canvasId = project.firstCanvasId;
  const document = {
    schemaVersion: 1,
    records: [{ id: 'image', type: 'free-canvas-node', x: 0, y: 0, props: { nodeType: 'image' } }],
    businessBindings: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
  await store.saveCanvas(owner, canvasId, { requestId: randomUUID(), baseRevision: '0', document });
  const before = (await pool.query('SELECT to_jsonb(c) AS row FROM mio_canvases c')).rows;
  const instance = (
    await pool.query('SELECT instance_id FROM mio_canvas_nodes WHERE canvas_id=$1', [canvasId])
  ).rows[0]!.instance_id as string;
  // Reproduce the prior deployment shape inside this isolated schema only.
  await pool.query('DROP TABLE mio_canvas_image_executions');
  await expect(checkCanvasSchema(pool)).rejects.toMatchObject({ code: '42P01' });
  await pool.query(canvasSchemaSQL);
  await checkCanvasSchema(pool);
  expect((await pool.query('SELECT to_jsonb(c) AS row FROM mio_canvases c')).rows).toEqual(before);
  const id = randomUUID(),
    requestId = randomUUID(),
    generationRequestId = randomUUID();
  // Schema fixture only: application admission/owner/version checks are separate execution-store work.
  await pool.query(
    `INSERT INTO mio_canvas_image_executions
    (id,owner_id,project_id,canvas_id,node_id,node_instance_id,request_id,input_hash,generation_request_id,
     base_revision,expected_output_version,model_ref,parameters,input_snapshot,source_snapshot)
    VALUES($1,$2,$3,$4,'image',$5,$6,$7,$8,1,0,'fixture-model','{}','{}',$9)`,
    [
      id,
      owner,
      project.projectId,
      canvasId,
      instance,
      requestId,
      'a'.repeat(64),
      generationRequestId,
      JSON.stringify({ projectName: '执行来源', canvasName: '画布1' }),
    ],
  );
  const frozen = (await pool.query('SELECT to_jsonb(e) AS row FROM mio_canvas_image_executions e'))
    .rows;
  await pool.query(canvasSchemaSQL);
  await pool.query(canvasSchemaSQL);
  expect(
    (await pool.query('SELECT to_jsonb(e) AS row FROM mio_canvas_image_executions e')).rows,
  ).toEqual(frozen);
  expect((await pool.query('SELECT to_jsonb(c) AS row FROM mio_canvases c')).rows).toEqual(before);
  await store.saveCanvas(owner, canvasId, {
    requestId: randomUUID(),
    baseRevision: '1',
    document: { ...document, records: [] },
  });
  await store.saveCanvas(owner, canvasId, { requestId: randomUUID(), baseRevision: '2', document });
  const recreated = (
    await pool.query('SELECT instance_id FROM mio_canvas_nodes WHERE canvas_id=$1', [canvasId])
  ).rows[0]!.instance_id;
  expect(recreated).not.toBe(instance);
  expect(
    (await pool.query('SELECT to_jsonb(e) AS row FROM mio_canvas_image_executions e')).rows,
  ).toEqual(frozen);
  expect((await pool.query('SELECT count(*)::int AS n FROM mio_library_history')).rows).toEqual([
    { n: 0 },
  ]);
  expect((await pool.query('SELECT count(*)::int AS n FROM mio_library_references')).rows).toEqual([
    { n: 0 },
  ]);
  const duplicate = `INSERT INTO mio_canvas_image_executions
    (id,owner_id,project_id,canvas_id,node_id,node_instance_id,request_id,input_hash,generation_request_id,
     base_revision,expected_output_version,model_ref,parameters,input_snapshot,source_snapshot)
    SELECT $1,owner_id,project_id,canvas_id,node_id,node_instance_id,request_id,input_hash,$2,
      base_revision,expected_output_version,model_ref,parameters,input_snapshot,source_snapshot
    FROM mio_canvas_image_executions WHERE id=$3`;
  await expect(pool.query(duplicate, [randomUUID(), randomUUID(), id])).rejects.toMatchObject({
    code: '23505',
  });
  await expect(
    pool.query("UPDATE mio_canvas_image_executions SET parameters='[]' WHERE id=$1", [id]),
  ).rejects.toMatchObject({ code: '23514' });
  await expect(
    pool.query('UPDATE mio_canvas_image_executions SET created_result_version=0 WHERE id=$1', [id]),
  ).rejects.toMatchObject({ code: '23514' });
  await expect(
    pool.query("UPDATE mio_canvas_image_executions SET input_hash='bad' WHERE id=$1", [id]),
  ).rejects.toMatchObject({ code: '23514' });
  expect(
    (await pool.query('SELECT to_jsonb(e) AS row FROM mio_canvas_image_executions e')).rows,
  ).toEqual(frozen);
});
