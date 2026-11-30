import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { CanvasError } from './contracts.ts';
import { canvasSave } from './save-input.ts';
import type { canvasImportInput } from './import-input.ts';
import { canvasSelectionKey, readCanvasSelections } from './selection.ts';
import type { CanvasSelection } from './selection.ts';
import { synchronizeCanvasNodes } from './nodes.ts';
import { publishCanvasResult } from './results.ts';

type Input = ReturnType<typeof canvasImportInput>;
function unavailable(): never {
  throw new CanvasError(HTTP_STATUS.CONFLICT, 'IMPORT_SOURCE_UNAVAILABLE');
}
function selected(sources: Input['sources'], rows: Map<string, CanvasSelection>) {
  return sources.map((source) => {
    const row = rows.get(canvasSelectionKey(source));
    if (
      !row ||
      !['image', 'video', 'audio'].includes(row.content_type.split('/')[0]!) ||
      !row.name.isWellFormed() ||
      row.name.includes('\u0000')
    )
      unavailable();
    return row;
  });
}

/** A new project is allocated only after full preflight; every subsequent write is in the caller's transaction. */
export async function importCanvasSources(
  client: PoolClient,
  owner: string,
  input: Input,
  insertProject: (
    client: PoolClient,
    owner: string,
    name: string,
    documentJSON: string,
  ) => Promise<{ projectId: string; firstCanvasId: string }>,
) {
  const initial = selected(
    input.sources,
    await readCanvasSelections(client, owner, input.sources, false),
  );
  const assetIds = [...new Set(initial.map((row) => row.asset_id))];
  const locked = await client.query(
    `SELECT id FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND state='ready'
     AND raw_key IS NOT NULL ORDER BY id FOR UPDATE`,
    [owner, assetIds],
  );
  if (locked.rowCount !== assetIds.length) unavailable();
  const final = selected(
    input.sources,
    await readCanvasSelections(client, owner, input.sources, true),
  );
  if (final.some((row, i) => row.asset_id !== initial[i]!.asset_id)) unavailable();
  const records = final.map((row, i) => ({
    id: createId(),
    type: 'free-canvas-node',
    x: (i % 3) * 360,
    y: Math.floor(i / 3) * 260,
    props: { nodeType: row.content_type.split('/')[0]!, label: row.name, sequence: i },
  }));
  const documentJSON = canvasSave({
    requestId: input.requestId,
    baseRevision: '0',
    document: {
      schemaVersion: 1,
      records,
      businessBindings: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
  }).documentJSON!;
  const project = await insertProject(client, owner, input.projectName, documentJSON);
  const canvas = project.firstCanvasId;
  await synchronizeCanvasNodes(client, owner, canvas, documentJSON);
  const nodes = (
    await client.query<{
      node_id: string;
      instance_id: string;
      node_type: string;
      output_version: string;
      current_result_id: string | null;
    }>(
      `SELECT node_id,instance_id,node_type,output_version,current_result_id FROM mio_canvas_nodes
     WHERE canvas_id=$1 AND owner_id=$2 AND active`,
      [canvas, owner],
    )
  ).rows;
  const byId = new Map(nodes.map((node) => [node.node_id, node]));
  const inputToNode = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!,
      node = byId.get(record.id);
    if (!node) throw new Error('CANVAS_IMPORT_NODE_MISSING');
    const assetId = final[i]!.asset_id;
    const published = await publishCanvasResult(client, owner, canvas, node, {
      assetId,
      select: true,
    });
    inputToNode.push({
      source: input.sources[i]!,
      nodeId: record.id,
      resultId: published.result.resultId,
      assetId,
      nodeType: node.node_type,
      outputVersion: published.outputVersion,
    });
  }
  return { projectId: project.projectId, canvasId: canvas, revision: '0', inputToNode };
}
