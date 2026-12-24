import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { sha256Utf8 } from '@mio/foundation/hash';

import type { transaction } from './generations/transaction.ts';
import {
  isStorableText,
  MAX_BINDINGS,
  MAX_RECORDS,
  parseCanvasDocument,
  sourceFields,
} from './canvas/document.ts';
import { invalidBody } from './canvas/contracts.ts';

type Fields = Record<string, unknown>;
function object(v: unknown): v is Fields {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// The old editor emits a pair of bindings for a video input that also occupies
// a reference slot. Keep both fields and the original wire document. Only this
// exact, enabled pair is a single edge in the native graph.
export function nativeLegacyGraph(value: unknown) {
  if (
    !object(value) ||
    !Array.isArray(value.records) ||
    value.records.length > MAX_RECORDS ||
    !Array.isArray(value.businessBindings) ||
    value.businessBindings.length > MAX_BINDINGS
  )
    invalidBody();
  const texts = new Set<string>();
  for (const item of value.records) {
    if (!object(item) || typeof item.id !== 'string' || !object(item.props)) invalidBody();
    if (item.props.nodeType === 'text') texts.add(item.id);
  }
  const slots = new Map<
    string,
    Map<string, { index: number; reference: boolean; video: boolean }>
  >();
  const records = value.records.map((item: Fields) => {
    const props = { ...(item.props as Fields) };
    if (props.assetId === '') delete props.assetId;
    if (props.nodeType === 'image' || props.nodeType === 'audio') {
      const key = props.nodeType + 'SourceIds';
      const sources = props[key];
      if (Array.isArray(sources) && sources.some((x) => texts.has(x))) {
        if (Object.hasOwn(props, 'textSourceIds')) invalidBody();
        props.textSourceIds = sources.filter((x) => texts.has(x));
        props[key] = sources.filter((x) => !texts.has(x));
      }
    }
    const inputs = new Map<string, { index: number; reference: boolean; video: boolean }>();
    for (const key of Object.keys(sourceFields)) {
      const list = props[key];
      if (!Array.isArray(list)) continue;
      for (const [index, v] of list.entries()) {
        const id = key === 'referenceInputs' && object(v) ? v.sourceId : v;
        if (typeof id !== 'string') invalidBody();
        const slot = inputs.get(id) ?? { index, reference: false, video: false };
        if (key === 'referenceInputs') slot.reference = true;
        if (key === 'videoSourceIds') slot.video = true;
        inputs.set(id, slot);
      }
    }
    slots.set(item.id as string, inputs);
    return { ...item, props };
  });
  const global = value.businessBindings.every(
    (edge: unknown, i: number) => object(edge) && edge.order === i,
  );
  const seen = new Map<string, Fields>();
  const businessBindings = [];
  for (const edge of value.businessBindings as unknown[]) {
    if (
      !object(edge) ||
      typeof edge.fromId !== 'string' ||
      typeof edge.toId !== 'string' ||
      typeof edge.id !== 'string'
    )
      invalidBody();
    const slot = slots.get(edge.toId)?.get(edge.fromId);
    const prior = seen.get(edge.id);
    if (prior) {
      if (
        !global ||
        !slot?.reference ||
        !slot.video ||
        prior.fromId !== edge.fromId ||
        prior.toId !== edge.toId ||
        prior.enabled !== true ||
        edge.enabled !== true ||
        prior.role !== 'reference' ||
        edge.role !== 'material' ||
        Object.keys(edge).length !== 6
      )
        invalidBody();
      seen.delete(edge.id);
      continue;
    }
    seen.set(edge.id, edge);
    businessBindings.push({
      ...edge,
      role: edge.role === 'material' ? 'reference' : edge.role,
      order: global && slot ? slot.index : edge.order,
    });
  }
  const parsed = parseCanvasDocument({ ...value, records, businessBindings });
  if (parsed.inputs.length)
    throw new HttpError(HTTP_STATUS.CONFLICT, 'CANVAS_MEDIA_MIGRATION_PENDING');
  return parsed;
}

export async function saveLegacyCanvas(
  client: Parameters<Parameters<typeof transaction>[1]>[0],
  owner: string,
  id: string,
  body: Fields,
) {
  const { title, base_revision: base, client_save_id: marker, document } = body;
  if (
    Object.keys(body).some(
      (k) => !['title', 'base_revision', 'client_save_id', 'document'].includes(k),
    ) ||
    typeof base !== 'number' ||
    !Number.isSafeInteger(base) ||
    base < 1 ||
    (marker != null &&
      (typeof marker !== 'string' || marker.length > 128 || !isStorableText(marker))) ||
    (title != null &&
      (typeof title !== 'string' ||
        !title.trim() ||
        title.length > 200 ||
        !isStorableText(title))) ||
    (title == null && document == null)
  )
    invalidBody();
  const saveId = typeof marker === 'string' ? marker.trim() || null : null;
  const parsed = document == null ? undefined : nativeLegacyGraph(document);
  const payload = JSON.stringify(body);

  const row = (
    await client.query<{
      verified: boolean;
      revision: number;
      updated_at: string;
      active: boolean;
    }>(
      `SELECT d.verified,d.revision,to_char(d.updated_at,'YYYY-MM-DD HH24:MI:SS') AS updated_at,
     EXISTS(SELECT FROM mio_canvases c WHERE c.id=d.id AND c.project_id=d.target_project AND c.owner_id=d.owner_id AND c.archived_at IS NULL) AS active
     FROM mio_legacy_canvas_directory d JOIN mio_canvas_projects p ON p.id=d.target_project AND p.owner_id=d.owner_id
     WHERE d.id=$1 AND d.owner_id=$2 AND p.archived_at IS NULL FOR UPDATE OF d`,
      [id, owner],
    )
  ).rows[0];
  if (!row) throw new HttpError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
  if (!row.verified) throw new HttpError(HTTP_STATUS.CONFLICT, 'CANVAS_MIGRATION_PENDING');
  if (!row.active) throw new HttpError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
  const current = (
    await client.query<{
      revision: number;
      title: string;
      same: boolean;
      matching: boolean;
      save_id: string | null;
      payload_hash: string;
    }>(
      `SELECT c.revision,c.title,c.document=$3::jsonb AS same,w.revision=c.revision AS matching,w.save_id,w.payload_hash
     FROM mio_canvases c JOIN mio_legacy_canvas_directory d ON d.id=c.id AND d.owner_id=c.owner_id AND d.target_project=c.project_id
     LEFT JOIN mio_legacy_canvas_saves w ON w.id=c.id AND w.owner_id=c.owner_id
     WHERE c.id=$1 AND c.owner_id=$2 AND c.archived_at IS NULL FOR UPDATE OF c`,
      [id, owner, parsed?.document ?? null],
    )
  ).rows[0];
  if (!current || row.revision !== current.revision)
    throw new HttpError(HTTP_STATUS.CONFLICT, 'CANVAS_MIGRATION_PENDING');
  // Old autosave can omit input and history fields. Check both under the canvas
  // lock even when the incoming document has no asset IDs.
  const media = await client.query(
    `SELECT 1 WHERE EXISTS(SELECT FROM mio_canvas_inputs WHERE owner_id=$1 AND canvas_id=$2)
         OR EXISTS(SELECT FROM mio_canvas_result_batches WHERE owner_id=$1 AND canvas_id=$2)`,
    [owner, id],
  );
  if (media.rowCount) throw new HttpError(HTTP_STATUS.CONFLICT, 'CANVAS_MEDIA_MIGRATION_PENDING');
  const digest = sha256Utf8(
    (await client.query<{ canonical: string }>('SELECT $1::jsonb::text AS canonical', [payload]))
      .rows[0]!.canonical,
  );
  if (saveId && current.matching && saveId === current.save_id) {
    if (digest !== current.payload_hash)
      throw new HttpError(HTTP_STATUS.CONFLICT, 'CANVAS_SAVE_IDEMPOTENCY_CONFLICT');
    return { id, revision: row.revision, updated_at: row.updated_at };
  }
  if (base !== row.revision) throw new HttpError(HTTP_STATUS.CONFLICT, 'CANVAS_REVISION_CONFLICT');
  const name = typeof title === 'string' ? title.trim() : current.title;
  let result = { id, revision: row.revision, updated_at: row.updated_at };
  if (name !== current.title || (parsed && !current.same)) {
    if (parsed) {
      // Imported text-only drafts have no results or media. Until those are
      // migrated, prevent changes to the native node index or owned inputs.
      const stored = await client.query<{ node_id: string; node_type: string }>(
        'SELECT node_id,node_type FROM mio_canvas_nodes WHERE canvas_id=$1 AND owner_id=$2 AND NOT removed',
        [id, owner],
      );
      if (
        stored.rows.length !== parsed.nodes.size ||
        stored.rows.some((n) => parsed.nodes.get(n.node_id) !== n.node_type)
      )
        throw new HttpError(HTTP_STATUS.CONFLICT, 'CANVAS_NODE_CHANGE_PENDING');
    }
    result = (
      await client.query<typeof result>(
        `WITH saved AS (
       UPDATE mio_canvases SET title=$3,document=coalesce($4::jsonb,document),revision=revision+1,updated_at=now()
       WHERE id=$1 AND owner_id=$2 AND revision=$5 RETURNING revision,updated_at,title)
       UPDATE mio_legacy_canvas_directory d SET revision=s.revision,title=s.title,updated_at=s.updated_at AT TIME ZONE 'Asia/Shanghai'
       FROM saved s WHERE d.id=$1 AND d.owner_id=$2 RETURNING d.id,d.revision,to_char(d.updated_at,'YYYY-MM-DD HH24:MI:SS') AS updated_at`,
        [id, owner, name, parsed?.document ?? null, base],
      )
    ).rows[0]!;
    if (!result) throw new HttpError(HTTP_STATUS.CONFLICT, 'CANVAS_REVISION_CONFLICT');
  }
  await client.query(
    `INSERT INTO mio_legacy_canvas_saves AS w(id,owner_id,revision,save_id,payload_hash,document)
     VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,save_id=excluded.save_id,payload_hash=excluded.payload_hash,
     document=coalesce(excluded.document,w.document) WHERE w.owner_id=excluded.owner_id`,
    [id, owner, result.revision, saveId, digest, parsed ? document : null],
  );
  return result;
}
