import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { sha256Utf8 } from '@mio/foundation/hash';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { PoolClient } from './drama/database.ts';
import { patchComposition } from './drama/http.ts';
import { keepComposition } from './drama/composition-store.ts';
import type { CompositionFields } from './drama/composition-contracts.ts';
import { lockAssetOwner } from './asset-library/references.ts';

type Fields = Record<string, unknown>;
function invalid(): never {
  throw new HttpError(HTTP_STATUS.BAD_REQUEST, 'INVALID_COMPOSITION');
}
function record(x: unknown): Fields {
  if (!x || typeof x !== 'object' || Array.isArray(x)) invalid();
  return x as Fields;
}

// The old editor does not send a base revision. Bind its last read to the
// authenticated session and draft path. This marker never authorizes access.
export function draftMarker(session: string, id: string, revision: number) {
  return sha256Utf8(JSON.stringify([session, id, revision]));
}

function rgba(value: unknown, opacity: unknown) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(value)) invalid();
  if (opacity === undefined) return value;
  if (typeof opacity !== 'number' || opacity < 0 || opacity > 100 || !Number.isFinite(opacity))
    invalid();
  return (
    value.slice(0, 7) +
    Math.round((255 * opacity) / 100)
      .toString(16)
      .padStart(2, '0')
  );
}

function toStyle(raw: unknown) {
  const s = record(raw);
  return {
    fontFamily: s.fontFamily,
    fontSize: s.fontSize,
    outline: s.outline,
    outlineOn: s.outlineOn,
    color: rgba(s.color, s.textOpacity),
    background: rgba(s.background, s.backgroundOn === false ? 0 : s.backgroundOpacity),
    outlineColor: rgba(s.outlineColor, s.outlineOpacity),
    positionX: s.x,
    positionY: s.y,
    textAlign: s.align,
  };
}

function visual(raw: unknown, ratio: unknown, resolution: unknown) {
  const v = record(raw);
  if (v.mode === 'legacy_contain' || v.mode === 'cover' || v.mode === 'contain')
    return { fit: v.mode === 'cover' ? 'cover' : 'contain', scale: 1, rotation: 0, x: 0, y: 0 };
  if (v.mode !== 'manual' || ratio === 'auto') invalid();
  const { center_x: x, center_y: y, width, height } = v;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number'
  )
    invalid();
  const short = resolution === '4k' ? 2160 : resolution === '720p' ? 720 : 1080;
  const w = ratio === '16:9' ? (short * 16) / 9 : short,
    h = ratio === '9:16' ? (short * 16) / 9 : short;
  return {
    fit: 'manual',
    x: (x - 0.5) * w,
    y: (y - 0.5) * h,
    width: w * width,
    height: h * height,
    scale: 1,
    rotation: 0,
  };
}

function track(key: unknown) {
  if (typeof key !== 'string' || !/^[VAS][1-6]$/.test(key)) invalid();
  return {
    kind: key[0] === 'V' ? 'video' : key[0] === 'A' ? 'audio' : 'subtitle',
    index: Number(key[1]) - 1,
  };
}

function clip(value: Fields, assets: Map<string, string>, ratio: unknown, resolution: unknown) {
  const lane = track(value.track);
  const kind = value.type;
  if (lane.kind !== (kind === 'image' ? 'video' : kind)) invalid();
  if (value.locked !== undefined && typeof value.locked !== 'boolean') invalid();
  const common = {
    kind,
    track: lane.index,
    startSeconds: value.start,
    durationSeconds: value.duration,
  };
  if (kind === 'subtitle')
    return {
      ...common,
      text: value.text,
      style: value.style == null ? undefined : toStyle(value.style),
    };
  const assetId = assets.get(String(value.clip_id));
  if (!assetId) throw new HttpError(HTTP_STATUS.CONFLICT, 'COMPOSITION_ASSET_UNAVAILABLE');
  if (value.transition != null && !['none', 'fade'].includes(String(value.transition))) invalid();
  return {
    ...common,
    assetId,
    sourceStartSeconds: value.offset ?? 0,
    speed: value.speed,
    volume: value.volume,
    ...(kind === 'video' && value.has_audio !== undefined ? { hasAudio: value.has_audio } : {}),
    ...(kind !== 'audio' && value.visual_transform != null
      ? { visualTransform: visual(value.visual_transform, ratio, resolution) }
      : {}),
  };
}

export async function saveLegacyComposition(
  client: PoolClient,
  owner: string,
  session: string,
  project: string,
  id: string,
  marker: string | undefined,
  body: Fields,
) {
  const keys = Object.keys(body);
  if (
    !keys.length ||
    keys.some(
      (k) =>
        ![
          'name',
          'resolution',
          'aspect_ratio',
          'timeline',
          'library_asset_ids',
          'track_settings',
          'subtitle_style',
        ].includes(k),
    )
  )
    invalid();
  await lockAssetOwner(client, owner);
  const current = (
    await client.query<{
      draft: CompositionFields;
      episode_id: string | null;
      editor: Fields;
      revision: number;
      original_revision: number;
      status: string;
    }>(
      `SELECT c.draft,c.revision,m.revision AS original_revision,m.episode_id,m.editor,e.status
  FROM mio_drama_compositions c
  JOIN mio_legacy_composition_metadata m USING(id,owner_id,project_id)
  JOIN mio_drama_projects p ON p.id=c.project_id AND p.owner_id=c.owner_id AND p.status='active'
  JOIN mio_drama_episodes e ON e.id=c.episode_id AND e.owner_id=c.owner_id AND e.project_id=c.project_id
  WHERE c.owner_id=$1 AND c.project_id=$2 AND c.id=$3 AND (m.episode_id IS NULL OR m.episode_id=e.id)
  FOR UPDATE OF c,m,e,p`,
      [owner, project, id],
    )
  ).rows[0];
  if (!current) throw new HttpError(HTTP_STATUS.NOT_FOUND, 'COMPOSITION_NOT_FOUND');
  if (!current.episode_id || !['edited', 'editing'].includes(current.status))
    throw new HttpError(HTTP_STATUS.CONFLICT, 'EDITING_REQUIRED');
  if (
    current.revision !== current.original_revision ||
    marker !== draftMarker(session, id, current.revision)
  )
    throw new HttpError(HTTP_STATUS.CONFLICT, 'COMPOSITION_REVISION_CHANGED');
  const editor = { ...current.editor };
  const input: Fields = {};
  if (body.name != null) input.name = body.name;
  if (body.resolution != null) input.resolution = body.resolution;
  if (body.aspect_ratio != null)
    input.aspectRatio = body.aspect_ratio === 'original' ? 'auto' : body.aspect_ratio;
  for (const k of ['timeline', 'library_asset_ids', 'track_settings', 'subtitle_style'])
    if (body[k] != null) editor[k] = body[k];
  const timeline = body.timeline;
  const library = body.library_asset_ids;
  if (
    (timeline != null && !Array.isArray(timeline)) ||
    (library != null && !Array.isArray(library))
  )
    invalid();
  const clips = Array.isArray(timeline) ? timeline.map(record) : [];
  const ids = new Set<string>();
  for (const key of [
    ...clips.filter((x) => x.type !== 'subtitle').map((x) => x.clip_id),
    ...(Array.isArray(library) ? library : []),
  ]) {
    if (
      typeof key !== 'string' ||
      (!isUuidV4(key) &&
        !/^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(key))
    )
      invalid();
    ids.add(key);
  }
  const assets = new Map<string, string>();
  if (ids.size) {
    const mappings = await client.query<{ id: string; asset_id: string }>(
      `
    SELECT m.id,m.asset_id FROM mio_legacy_asset_metadata m
    JOIN mio_assets a ON a.id=m.asset_id AND a.owner_id=m.owner_id AND a.state='ready'
    WHERE m.owner_id=$1 AND m.id=ANY($2::uuid[]) AND (
      (coalesce(m.data->>'scope','personal')='personal' AND (m.project_id IS NULL OR EXISTS(
        SELECT FROM mio_drama_projects p WHERE p.id=m.project_id AND p.owner_id=$1 AND p.status='active'
      ) OR EXISTS(SELECT FROM mio_canvas_projects p WHERE p.id=m.project_id AND p.owner_id=$1 AND p.archived_at IS NULL)))
      OR (m.data->>'scope'='project' AND m.project_id=$3 AND EXISTS(
        SELECT FROM mio_legacy_storyboard_candidates sc JOIN mio_legacy_storyboards b ON b.id=sc.storyboard_id AND b.owner_id=sc.owner_id AND b.project_id=sc.project_id
        JOIN mio_drama_storyboard_sets t ON t.id=b.set_id AND t.owner_id=b.owner_id AND t.project_id=b.project_id AND t.is_current AND t.revision=b.set_revision
        JOIN mio_drama_shots sh ON sh.id=b.id AND sh.set_id=t.id AND sh.owner_id=b.owner_id AND sh.project_id=b.project_id AND sh.revision=b.shot_revision
        WHERE sc.asset_id=m.id AND sc.owner_id=$1 AND sc.project_id=$3
      )))`,
      [owner, [...ids], project],
    );
    if (mappings.rowCount !== ids.size)
      throw new HttpError(HTTP_STATUS.CONFLICT, 'COMPOSITION_ASSET_UNAVAILABLE');
    for (const m of mappings.rows) assets.set(m.id, m.asset_id);
  }
  if (timeline != null)
    input.timeline = clips.map((c) =>
      clip(
        c,
        assets,
        input.aspectRatio ?? current.draft.aspectRatio,
        input.resolution ?? current.draft.resolution,
      ),
    );
  if (Array.isArray(library))
    input.libraryAssetIds = [...new Set(library.map((key) => assets.get(key)))];
  if (body.track_settings != null)
    input.trackSettings = Object.entries(record(body.track_settings)).map(([k, v]) => ({
      ...record(v),
      ...track(k),
    }));
  if (body.subtitle_style != null) input.subtitleStyle = toStyle(body.subtitle_style);
  if (!Object.keys(input).length) return;
  const fields = patchComposition(
    {
      requestId: id,
      baseRevision: current.revision,
      ...input,
    },
    current.draft.timeline?.length ?? 0,
  ).fields;
  const draft = { ...current.draft, ...fields };
  if (fields.timeline !== undefined || fields.libraryAssetIds !== undefined)
    await keepComposition(client, owner, project, { id, episodeId: current.episode_id, draft });
  const updated = await client.query(
    `
  WITH updated AS (
   UPDATE mio_drama_compositions SET draft=$4::jsonb,revision=revision+1,updated_at=clock_timestamp()
    WHERE owner_id=$1 AND project_id=$2 AND id=$3 AND revision=$5 RETURNING revision)
  UPDATE mio_legacy_composition_metadata m SET editor=$6::jsonb,revision=u.revision
    FROM updated u WHERE m.owner_id=$1 AND m.project_id=$2 AND m.id=$3 AND m.revision=$5`,
    [owner, project, id, JSON.stringify(draft), current.revision, JSON.stringify(editor)],
  );
  if (updated.rowCount !== 1)
    throw new HttpError(HTTP_STATUS.CONFLICT, 'COMPOSITION_REVISION_CHANGED');
}
