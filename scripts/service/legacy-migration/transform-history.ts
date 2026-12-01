import type { LegacyData } from './extract-format.ts';
import { invalid } from './input-primitives.ts';
import type { MigrationHistory, MigrationMediaType } from './load-model.ts';
import { migrationMediaTypes } from './load-model.ts';
import { digest, issue, nativeId, stableId } from './transform-core.ts';
import type { SourceIndex, TransformEvidence } from './transform-core.ts';
import type { MigrationMedia } from './transform-media.ts';

type LegacyResult = LegacyData<'result'>;
type ResultSource = LegacyResult['source'];
type Context = Pick<
  MigrationHistory,
  'projectId' | 'contextId' | 'contextType' | 'sourceDeleted' | 'sourceSnapshot'
>;

const producerKind = {
  canvas: 'canvas',
  drama_subject: 'drama_subject',
  drama_shot: 'drama_shot',
  drama_composition: 'drama_composition',
  workbench: 'workbench',
  standalone: 'legacy_media',
} as const;

type ScopedEntities = Map<string, { projectId: string; ownerId: string; name: string }>;

function indexDramaSources(input: SourceIndex) {
  const subjects: ScopedEntities = new Map();
  const shots: ScopedEntities = new Map();
  const compositions: ScopedEntities = new Map();
  for (const project of input.all('dramaProject')) {
    const common = { projectId: project.id, ownerId: project.ownerId };
    for (const item of project.subjects) subjects.set(item.id, { ...common, name: item.name });
    for (const item of project.shots) shots.set(item.id, { ...common, name: item.description });
    for (const item of project.compositions)
      compositions.set(item.id, { ...common, name: item.name });
  }
  return { drama_subject: subjects, drama_shot: shots, drama_composition: compositions };
}

function indexCanvasResults(input: SourceIndex) {
  const nodes = new Map<string, ReadonlySet<string>>();
  const outputIds = new Map<string, Map<string, string>>();
  for (const canvas of input.all('canvas')) {
    nodes.set(
      canvas.id,
      new Set(
        canvas.document.records
          .filter((row) => row.type === 'free-canvas-node')
          .map((row) => row.id),
      ),
    );
    for (const batch of canvas.batches) {
      const key = JSON.stringify([canvas.id, batch.nodeId]);
      let byOutput = outputIds.get(key);
      if (!byOutput) outputIds.set(key, (byOutput = new Map()));
      for (const output of batch.outputs) {
        const resultId = output.asset?.resultId;
        if (resultId != null) {
          if (byOutput.has(resultId)) invalid(output.id, 'DUPLICATE_CANVAS_RESULT_BINDING');
          byOutput.set(resultId, nativeId('canvas-result', output.id));
        }
      }
    }
  }
  return { nodes, outputIds };
}

function workbenchContext(source: ResultSource, row: LegacyResult, input: SourceIndex): Context {
  if (source.sessionId === null) return invalid(row.id, 'WORKBENCH_SESSION_ID_REQUIRED');
  const session = input.get('workbenchSession', source.sessionId);
  const shot = source.shotId === null ? undefined : input.get('workbenchShot', source.shotId);
  if (
    (session && session.ownerId !== row.ownerId) ||
    (shot && (shot.ownerId !== row.ownerId || shot.sessionId !== source.sessionId))
  )
    return invalid(row.id, 'WORKBENCH_OWNER_BINDING');
  const sessionName = source.sessionName || session?.name;
  const shotName = source.shotName || shot?.name;
  if (sessionName === undefined || (source.shotId !== null && shotName === undefined))
    return invalid(row.id, 'WORKBENCH_SNAPSHOT_REQUIRED');
  return {
    projectId: null,
    contextType: 'workbench',
    contextId: null,
    sourceDeleted: true,
    sourceSnapshot: {
      source: 'workbench',
      sessionId: source.sessionId,
      sessionName,
      shotId: source.shotId,
      shotName: shotName ?? null,
      name: shotName ?? sessionName,
      ...(row.modelRef === undefined ? {} : { modelRef: row.modelRef }),
    },
  };
}

function canvasContext(
  source: ResultSource,
  row: LegacyResult,
  input: SourceIndex,
  canvasResults: ReturnType<typeof indexCanvasResults>,
): Context {
  if (source.projectId === null || source.contextId === null || source.nodeId === null)
    return invalid(row.id, 'CANVAS_OUTPUT_CONTEXT_REQUIRED');
  const canvas = input.get('canvas', source.contextId);
  const project = input.get('canvasProject', source.projectId);
  if (
    (canvas && (canvas.ownerId !== row.ownerId || canvas.projectId !== source.projectId)) ||
    (project && project.ownerId !== row.ownerId)
  )
    return invalid(row.id, 'CANVAS_OUTPUT_OWNER_BINDING');
  if (
    !source.deleted &&
    (!project || !canvas || !canvasResults.nodes.get(canvas.id)?.has(source.nodeId))
  )
    return invalid(row.id, 'CANVAS_OUTPUT_CONTEXT_MISSING');
  const projectId = nativeId('canvas-project', source.projectId);
  const contextId = nativeId('canvas', source.contextId);
  const resultId = canvasResults.outputIds
    .get(JSON.stringify([source.contextId, source.nodeId]))
    ?.get(row.id);
  return {
    projectId,
    contextId,
    contextType: 'canvas',
    sourceDeleted: source.deleted,
    sourceSnapshot: {
      canvasTitle: source.name || canvas?.title || null,
      projectName: source.projectName || project?.name || null,
      ...(source.deleted ? {} : { context: { type: 'canvas', id: contextId } }),
      projectId,
      nodeId: source.nodeId,
      resultId: resultId ?? null,
    },
  };
}

function dramaContext(
  source: ResultSource,
  row: LegacyResult,
  input: SourceIndex,
  entities: ScopedEntities,
  frozenRenderName: string | null,
): Context {
  if (source.projectId === null || source.contextId === null)
    return invalid(row.id, 'DRAMA_OUTPUT_CONTEXT_REQUIRED');
  const project = input.get('dramaProject', source.projectId);
  const entity = entities.get(source.contextId);
  if (
    (project && project.ownerId !== row.ownerId) ||
    (entity && (entity.ownerId !== row.ownerId || entity.projectId !== source.projectId))
  )
    return invalid(row.id, 'DRAMA_OUTPUT_OWNER_BINDING');
  if ((!project || !entity) && !source.deleted)
    return invalid(row.id, 'DRAMA_OUTPUT_CONTEXT_MISSING');
  const projectId = nativeId('drama-project', source.projectId);
  const contextId = nativeId(source.domain, source.contextId);
  return {
    projectId,
    contextType: source.domain,
    contextId,
    sourceDeleted: source.deleted,
    sourceSnapshot: {
      name:
        source.name ||
        (source.domain === 'drama_composition' ? frozenRenderName : entity?.name) ||
        null,
      projectName: source.projectName || project?.name || null,
      ...(source.deleted ? {} : { context: { type: source.domain, id: contextId } }),
    },
  };
}

function contextFor(
  row: LegacyResult,
  input: SourceIndex,
  dramaSources: ReturnType<typeof indexDramaSources>,
  canvasResults: ReturnType<typeof indexCanvasResults>,
  frozenRenderName: string | null,
): Context {
  const { source } = row;
  switch (source.domain) {
    case 'workbench':
      return workbenchContext(source, row, input);
    case 'canvas':
      return canvasContext(source, row, input, canvasResults);
    case 'standalone':
      return {
        projectId: null,
        contextId: null,
        contextType: null,
        sourceDeleted: source.deleted,
        sourceSnapshot: { name: source.name || null },
      };
    default:
      return dramaContext(source, row, input, dramaSources[source.domain], frozenRenderName);
  }
}

function outputInPlacement(row: LegacyResult) {
  return row.mediaType !== 'text' && (row.state === 'succeeded' || row.state === 'unknown');
}
export function confirmedOutput(row: LegacyResult): boolean {
  return row.mediaType !== 'text' && row.outputKind !== 'unknown' && row.state === 'succeeded';
}

function historyIdentity(row: LegacyResult) {
  const producer = producerKind[row.source.domain];
  return {
    id: stableId('history', row.ownerId, producer, row.businessTaskId, row.outputIndex),
    sourceId: row.id,
    sourceDigest: digest(row),
    producerKind: producer,
  };
}

function workbenchInputs(
  row: LegacyResult,
  input: SourceIndex,
  media: MigrationMedia,
  evidence: TransformEvidence,
) {
  const mapped = new Set<string>();
  for (const id of row.inputAssetIds ?? []) {
    if (input.get('asset', id)?.ownerId !== row.ownerId) {
      issue(evidence.residuals, 'WORKBENCH_INPUT_UNCONFIRMED', row.id, id);
      continue;
    }
    const asset = media.asset(row.ownerId, id, id, migrationMediaTypes);
    if (asset !== null) {
      media.rawAliasIds.add(id);
      mapped.add(asset.id);
    }
  }
  return [...mapped];
}

function mediaHistory(
  row: LegacyResult,
  context: Context,
  asset: { id: string; filename: string } | null,
  deleted: boolean,
  completedAt: string | null,
  inputAssetIds: readonly string[],
): MigrationHistory {
  const common = {
    ...historyIdentity(row),
    ...context,
    ownerId: row.ownerId,
    businessTaskId: row.businessTaskId,
    outputIndex: row.outputIndex,
    mediaType: row.mediaType as MigrationMediaType,
    completedAt,
    displayPrompt: row.outputKind === 'generation' && !deleted ? row.displayPrompt : null,
    transcript: deleted ? null : row.transcript,
    displayName: deleted ? '' : (row.displayName ?? asset!.filename),
    width: deleted ? null : row.width,
    height: deleted ? null : row.height,
    durationSeconds: deleted ? null : row.durationSeconds,
  };
  if (deleted)
    return {
      ...common,
      state: 'purged',
      assetId: null,
      sourceSnapshot: {},
    };
  return {
    ...common,
    state: 'active',
    assetId: asset!.id,
    inputAssetIds,
    ...(inputAssetIds.length
      ? { sourceSnapshot: { ...context.sourceSnapshot, inputAssetIds } }
      : {}),
  };
}

export function reconciledCompletion(
  resultTime: string | null | undefined,
  renderTime: string | null | undefined,
  sourceId: string,
) {
  if (resultTime != null && renderTime != null && resultTime !== renderTime)
    return invalid(sourceId, 'RENDER_COMPLETION_CONFLICT');
  return resultTime ?? renderTime ?? null;
}

function indexRenderEvidence(input: SourceIndex) {
  const evidence = new Map<string, { completedAt: string | null; name: string | null }>();
  for (const project of input.all('dramaProject')) {
    for (const composition of project.compositions) {
      for (const render of composition.renders) {
        if (render.state !== 'succeeded' || render.resultId === null) continue;
        const row = input.get('result', render.resultId);
        if (
          !row ||
          row.ownerId !== project.ownerId ||
          row.source.domain !== 'drama_composition' ||
          row.source.projectId !== project.id ||
          row.source.contextId !== composition.id
        )
          return invalid(render.id, 'COMPOSITION_RENDER_OUTPUT_BINDING');
        if (evidence.has(row.id)) return invalid(render.id, 'DUPLICATE_RENDER_OUTPUT');
        evidence.set(row.id, {
          completedAt: reconciledCompletion(
            row.completedAt?.instant,
            render.completedAt?.instant,
            render.id,
          ),
          name: render.frozenDraft?.draft.name ?? null,
        });
      }
    }
  }
  return evidence;
}

export function transformHistory(
  input: SourceIndex,
  media: MigrationMedia,
  evidence: TransformEvidence,
) {
  const old = input.all('result');
  const dramaSources = indexDramaSources(input);
  const canvasResults = indexCanvasResults(input);
  const rows: MigrationHistory[] = [];
  const renders = indexRenderEvidence(input);
  let residual = 0;
  const knownIdentities = new Set<string>();
  const expected = old.filter(outputInPlacement).length;
  for (const row of old) {
    input.owner(row.ownerId, row.id);
    if (!outputInPlacement(row)) continue;
    const identity = historyIdentity(row);
    if (knownIdentities.has(identity.id)) return invalid(row.id, 'DUPLICATE_OUTPUT_IDENTITY');
    knownIdentities.add(identity.id);
    const deleted =
      row.state === 'succeeded' &&
      (row.deleted || (row.assetId !== null && input.get('asset', row.assetId)?.deleted === true));
    if (!deleted && !confirmedOutput(row)) {
      issue(evidence.residuals, 'UNCONFIRMED_OUTPUT', row.id, undefined, 'result');
      residual++;
      continue;
    }
    const render = renders.get(row.id);
    const context: Context = deleted
      ? {
          projectId: null,
          contextType: null,
          contextId: null,
          sourceSnapshot: {},
          sourceDeleted: row.source.deleted || row.source.domain === 'workbench',
        }
      : contextFor(row, input, dramaSources, canvasResults, render?.name ?? null);
    const asset = deleted
      ? null
      : media.asset(
          row.ownerId,
          row.assetId,
          row.id,
          row.mediaType as MigrationMediaType,
          'result',
        );
    const completedAt = render?.completedAt ?? row.completedAt?.instant ?? null;
    if (!deleted && asset === null) {
      residual++;
      continue;
    }
    const inputs =
      !deleted && row.source.domain === 'workbench'
        ? workbenchInputs(row, input, media, evidence)
        : [];
    rows.push(mediaHistory(row, context, asset, deleted, completedAt, inputs));
  }
  return { rows, expected, residual, excluded: old.length - expected };
}
