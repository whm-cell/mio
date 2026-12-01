import type { LegacyRecord } from './extract-format.ts';
import { invalid } from './input-primitives.ts';
import type { LegacyFile, MigrationDrama, MigrationPlan } from './load-model.ts';
import { declareSourceFacts, sourceFacts } from './source-facts.ts';
import { transformCanvases } from './transform-canvas.ts';
import { transformDrama, transformStyles } from './transform-drama.ts';
import { SourceIndex, digest, issue, orderedText, unique } from './transform-core.ts';
import type { TransformEvidence } from './transform-core.ts';
import { transformHistory } from './transform-history.ts';
import { transformMaterials, transformProviders, transformUsers } from './transform-identity.ts';
import type { TransformOptions } from './transform-identity.ts';
import { MigrationMedia } from './transform-media.ts';

function verifyWorkbench(input: SourceIndex): void {
  for (const row of input.all('workbenchSession')) input.owner(row.ownerId, row.id);
  for (const row of input.all('workbenchShot')) {
    input.owner(row.ownerId, row.id);
    const session = input.get('workbenchSession', row.sessionId);
    if ((!session && !row.deleted) || (session && session.ownerId !== row.ownerId))
      invalid(row.id, 'WORKBENCH_SESSION_BINDING');
  }
}

function verifyDramaIdentities(projects: readonly MigrationDrama[]): void {
  const tables = [
    projects.flatMap((row) => row.episodes),
    projects.flatMap((row) => row.scriptRevisions),
    projects.flatMap((row) => row.scriptSources),
    projects.flatMap((row) => row.subjects),
    projects.flatMap((row) => row.subjects.flatMap((subject) => subject.candidates)),
    projects.flatMap((row) => row.storyboardSets),
    projects.flatMap((row) => row.shots),
    projects.flatMap((row) => row.shots.flatMap((shot) => shot.candidates)),
    projects.flatMap((row) => row.shots.flatMap((shot) => shot.audioClips)),
    projects.flatMap((row) => row.compositions),
    projects.flatMap((row) => row.renders),
  ] as const;
  for (const table of tables) unique<{ id: string }>(table, (row) => row.id, 'drama/native');
}

function verifyAssetHolds(plan: MigrationPlan) {
  const held = new Set([
    ...plan.users.flatMap((row) => (row.avatarAssetId === null ? [] : [row.avatarAssetId])),
    ...plan.history.flatMap((row) => (row.assetId === null ? [] : [row.assetId])),
    ...plan.references.flatMap((row) => row.assetIds),
    ...plan.archives.flatMap((row) => row.assetIds),
    ...[...plan.materials, ...plan.materialArchive].flatMap((row) =>
      row.sourceAssetId === null ? [] : [row.sourceAssetId],
    ),
  ]);
  for (const asset of plan.assets) {
    if (!held.delete(asset.id)) invalid(asset.sourceId, 'ASSET_HOLDER_MISSING');
  }
  if (held.size > 0) invalid('native assets', 'HOLDER_ASSET_MISSING');
}

function classifyPlacements(
  input: SourceIndex,
  media: MigrationMedia,
  history: ReturnType<typeof transformHistory>,
  certifiedMaterials: number,
  orphanCount: number,
  evidence: TransformEvidence,
) {
  const links = media.logicalPlacements();
  const unclaimed = input.all('asset').filter((item) => !media.rawAliasIds.has(item.id));
  for (const row of unclaimed)
    issue(
      evidence.residuals,
      row.deleted ? 'RETIRED_ASSET_ALIAS' : 'UNCLASSIFIED_ASSET_ALIAS',
      row.id,
      undefined,
      'asset',
    );
  const certified = input.all('material').length;
  const projectedHistory = history.rows.filter((row) => row.state === 'active').length;
  const tombstones = history.rows.filter((row) => row.state === 'purged').length;
  // A physical orphan lacks a declared storage object, hence cannot also be an asset alias.
  const expected = history.expected + links.expected + certified + unclaimed.length + orphanCount;
  const residual = history.residual + links.residual + unclaimed.length + orphanCount;
  if (
    expected !==
    projectedHistory + tombstones + links.mapped.length + certifiedMaterials + residual
  )
    return invalid('source facts', 'PLACEMENT_COUNT_UNBALANCED');
  return {
    placements: {
      expected,
      history: projectedHistory,
      tombstones,
      projectUploads: links.mapped.length,
      certifiedMaterials,
      residual,
      excludedResults: history.excluded,
    },
    projectUploadSourceIds: links.mapped.sort(orderedText),
  };
}

/** Pure format-v1 snapshot projection. Files are enumerated independently from the uploads copy. */
export function transformLegacySnapshot(
  records: readonly LegacyRecord[],
  files: readonly LegacyFile[],
  options: TransformOptions = {},
): MigrationPlan {
  const input = new SourceIndex(records);
  verifyWorkbench(input);
  const evidence: TransformEvidence = {
    archives: [],
    references: [],
    residuals: [],
    adjustments: [],
  };
  const media = new MigrationMedia(input, files, evidence);
  declareSourceFacts(input, media);
  const users = transformUsers(input, media, evidence, options);
  const providers = transformProviders(input, evidence);
  const materials = transformMaterials(input, providers, media, evidence);
  const history = transformHistory(input, media, evidence);
  const styles = transformStyles(input);
  const dramaProjects = transformDrama(input, media, styles, materials.materials, evidence);
  const canvases = transformCanvases(input, media, materials.materials, history.rows, evidence);
  const inventory = media.files();
  const placement = classifyPlacements(
    input,
    media,
    history,
    materials.materials.length + materials.materialArchive.length,
    inventory.orphan.count,
    evidence,
  );
  verifyDramaIdentities(dramaProjects);
  unique(
    canvases.canvases.flatMap((canvas) => canvas.batches),
    (row) => row.id,
    'canvas batches',
  );
  unique(
    canvases.canvases.flatMap((canvas) => canvas.batches.flatMap((batch) => batch.outputs)),
    (row) => row.id,
    'canvas results',
  );
  unique(evidence.archives, (row) => row.id, 'migration archives');
  const plan = {
    users,
    providers,
    assets: media.assets(),
    styles,
    dramaProjects,
    ...materials,
    ...canvases,
    history: history.rows,
    references: evidence.references,
    archives: evidence.archives,
    sourceRecords: records
      .map(({ kind, data }) => ({
        kind,
        sourceId: data.id,
        sourceDigest: digest(data),
      }))
      .sort((a, b) => orderedText(a.kind, b.kind) || orderedText(a.sourceId, b.sourceId)),
    report: {
      sourceCounts: sourceFacts(records, input),
      ...placement,
      files: inventory,
      residuals: evidence.residuals,
      adjustments: evidence.adjustments,
    },
  } satisfies MigrationPlan;
  verifyAssetHolds(plan);
  return plan;
}
