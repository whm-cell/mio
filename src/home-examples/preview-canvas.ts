import type { AssetObjectStore } from '../assets/contracts.ts';
import type { CanvasRecord, NodeKind } from '../canvas/contracts.ts';
import { publicSnapshot } from '../canvas/share-view.ts';
import { HOME_EXAMPLE_OWNER_ID as system, type AssetTransaction } from './contracts.ts';
import { savedDisplay } from './canvas-display.ts';
import type { CanvasDisplayMeta } from './contracts.ts';
import { previewMedia } from './preview-media.ts';

type SharedCanvas = Parameters<typeof publicSnapshot>[0];
type OutputKind = Exclude<NodeKind, 'clip'>;
type Result = SharedCanvas['selected'][number] & {
  transcript: string | null;
  node_type: OutputKind;
};
type Canvas = Omit<SharedCanvas, 'selected' | 'direct'> & {
  active: string[];
  selected: Result[];
  direct: { node_id: string; asset_id: string; node_type: OutputKind }[];
};

export async function previewCanvas(
  client: AssetTransaction,
  projectId: string,
  objects: AssetObjectStore,
  revision: number,
  previewText: (value: string) => string,
  displayMeta: CanvasDisplayMeta,
) {
  const { rows } = await client.query<Canvas>(
    `SELECT c.id,c.owner_id,c.title,c.document,
       ARRAY(SELECT node_id FROM mio_canvas_nodes n
         WHERE n.owner_id=c.owner_id AND n.canvas_id=c.id AND NOT n.removed) AS active,
       COALESCE((SELECT jsonb_agg(i ORDER BY i.node_id) FROM (
         SELECT DISTINCT n.node_id,n.node_type,i.asset_id
         FROM jsonb_array_elements(c.document->'records') rec
         JOIN mio_canvas_inputs i ON i.owner_id=c.owner_id AND i.canvas_id=c.id
           AND i.node_id=rec->>'id' AND i.asset_id::text=rec->'props'->>'assetId'
         JOIN mio_canvas_nodes n USING(owner_id,canvas_id,node_id)
         JOIN mio_asset_holders h ON h.owner_id=i.owner_id AND h.asset_id=i.asset_id
           AND h.holder_type='canvas:'||c.id::text AND h.holder_id=i.position_id
         WHERE NOT n.removed AND n.current_result_id IS NULL AND n.node_type=rec->'props'->>'nodeType'
       ) i),'[]') AS direct,
       COALESCE((SELECT jsonb_agg(r ORDER BY r.node_id,r.output_index) FROM (
         SELECT n.node_id,n.node_type,n.current_result_id,o.id AS result_id,o.output_index,
           o.text_body,o.asset_id,o.transcript
         FROM mio_canvas_nodes n
         JOIN mio_canvas_results sel ON sel.owner_id=n.owner_id AND sel.canvas_id=n.canvas_id
           AND sel.node_id=n.node_id AND sel.id=n.current_result_id
         JOIN mio_canvas_results o ON o.owner_id=n.owner_id AND o.canvas_id=n.canvas_id
           AND o.node_id=n.node_id AND o.batch_id=sel.batch_id
         WHERE n.owner_id=c.owner_id AND n.canvas_id=c.id AND NOT n.removed
           AND ((o.text_body IS NOT NULL AND n.node_type='text') OR EXISTS(
             SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=o.owner_id AND h.asset_id=o.asset_id
               AND h.holder_type='canvas:'||c.id::text AND h.holder_id='result:'||o.id::text))
       ) r),'[]') AS selected
     FROM mio_canvases c WHERE c.owner_id=$1 AND c.project_id=$2 AND c.archived_at IS NULL
     ORDER BY COALESCE(c.sort_order,c.list_order),c.list_order`,
    [system, projectId],
  );
  const { media, reference } = await previewMedia(
    client,
    objects,
    'canvas',
    revision,
    rows.flatMap(({ direct, selected }) => [...direct, ...selected].map((item) => item.asset_id)),
  );
  const canvases = rows.map((row, index) => {
    const active = new Set(row.active);
    const records = row.document.records.filter(
      (r) => r.type === 'canvasGroup' || active.has(r.id),
    );
    const businessBindings = row.document.businessBindings.filter(
      (edge) => active.has(edge.fromId) && active.has(edge.toId),
    );
    const direct = row.direct.flatMap(({ node_id, node_type, asset_id }) => {
      const asset = node_type !== 'text' && reference(asset_id, node_type);
      return asset ? [{ node_id, asset_id: asset }] : [];
    });
    const { snapshot, originals } = publicSnapshot(
      { ...row, document: { ...row.document, records, businessBindings }, direct },
      'example',
    );
    // Metadata is keyed by original IDs, in the projection's filtered record order.
    const frozen = displayMeta[row.id];
    const publicRecords: CanvasRecord[] = snapshot.document.records.map((record, ordinal) => {
      const label = record.props.label;
      const labelPreview = typeof label === 'string' ? { label: previewText(label) } : {};
      if (record.type === 'canvasGroup')
        return { ...record, props: { ...record.props, ...labelPreview } };
      const original = originals[ordinal]!;
      const display = frozen?.[original.id] ?? savedDisplay(original.props, previewText);
      return { ...record, props: { ...record.props, ...display, ...labelPreview } };
    });
    const results = new Map(row.selected.map((r) => [r.result_id, r]));
    let ordinal = 0;
    const nodeStates = snapshot.nodeStates.map((state) => {
      // Like a canvas share, the batch is public only if its selection is visible.
      const selected = state.currentResultId && results.get(state.currentResultId);
      if (
        !selected ||
        (selected.node_type !== 'text' && !reference(selected.asset_id, selected.node_type))
      )
        return { nodeId: state.nodeId, currentResultId: null, outputs: [] };
      let currentResultId: string | null = null;
      const outputs = [];
      for (const output of state.outputs) {
        const result = results.get(output.resultId)!;
        const assetId =
          result.node_type === 'text' ? null : reference(result.asset_id, result.node_type);
        if (!assetId && !('text' in output)) continue;
        const resultId = 'res-' + ++ordinal;
        if (state.currentResultId === output.resultId) currentResultId = resultId;
        outputs.push({
          resultId,
          index: output.index,
          ...('text' in output ? { text: previewText(output.text) } : { assetId: assetId! }),
          ...(assetId && result.transcript !== null
            ? { transcript: previewText(result.transcript) }
            : {}),
        });
      }
      return { nodeId: state.nodeId, currentResultId, outputs };
    });
    return {
      id: 'canvas-' + (index + 1),
      title: previewText(row.title),
      document: { ...snapshot.document, records: publicRecords },
      nodeStates,
    };
  });
  return { data: { defaultCanvasId: canvases[0]?.id ?? null, canvases }, media };
}
