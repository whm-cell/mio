import type { CanvasDocument, CanvasResult, NodeKind, NodeState, UsedInput } from './contracts.ts';

interface Archivable {
  readonly id: string;
  readonly list_order: string;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly archived_at: Date | null;
}
export interface ProjectRow extends Archivable {
  readonly name: string;
  readonly default_canvas_id: string | null;
  readonly canvas_order_version: number;
}
export interface CanvasRow extends Archivable {
  readonly project_id: string;
  readonly project_archived_at: Date | null;
  readonly title: string;
  readonly revision: number;
}
export interface CanvasDetailRow extends CanvasRow {
  readonly document: CanvasDocument;
  readonly node_states: readonly NodeState[];
}
export interface NodeRow {
  readonly node_id: string;
  readonly node_type: NodeKind;
  readonly current_result_id: string | null;
  readonly output_version: number;
  readonly generation: number;
}
export interface ResultRow {
  readonly id: string;
  readonly output_index: number;
  readonly text_body: string | null;
  readonly asset_id: string | null;
  readonly material_id: string | null;
  readonly transcript: string | null;
  readonly used_inputs: readonly UsedInput[];
}

export function projectSummary(row: ProjectRow) {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    archivedAt: row.archived_at?.toISOString() ?? null,
  };
}
export function canvasSummary(row: CanvasRow) {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    archivedAt: (row.archived_at ?? row.project_archived_at)?.toISOString() ?? null,
  };
}
export function resultView(row: ResultRow): CanvasResult {
  return {
    resultId: row.id,
    index: row.output_index,
    ...(row.text_body !== null
      ? { text: row.text_body }
      : row.asset_id !== null
        ? { assetId: row.asset_id }
        : { materialId: row.material_id! }),
    ...(row.transcript === null ? {} : { transcript: row.transcript }),
  };
}

/** Explicit client fields. Never serialize storage rows or internal source identifiers. */
export const resultJsonSQL = `jsonb_strip_nulls(jsonb_build_object(
  'resultId',r.id,'index',r.output_index,'text',r.text_body,'assetId',COALESCE(r.asset_id,r.granted_asset_id),
  'materialId',r.material_id,'transcript',r.transcript))`;
