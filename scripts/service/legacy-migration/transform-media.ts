import type { LegacyData } from './extract-format.ts';
import { readLegacyFile } from './extract-format.ts';
import type { LegacyMediaLink } from './extract-media.ts';
import { invalid } from './input-primitives.ts';
import type { LegacyFile, MigrationAsset, MigrationMediaType } from './load-model.ts';
import { requiredTime } from './time.ts';
import { digest, identity, issue, orderedText, sha, unique } from './transform-core.ts';
import type { SourceIndex, TransformEvidence } from './transform-core.ts';

type Alias = LegacyData<'asset'>;
type StorageObject = LegacyData<'storageObject'>;
export type SourceLink = {
  readonly ownerId: string;
  readonly scopeId: string;
  readonly link: LegacyMediaLink;
} & (
  | { readonly business: true; readonly context: 'canvas' | 'drama_project' }
  | { readonly business: false }
);
type ExpectedMedia = MigrationMediaType | readonly MigrationMediaType[];

function fileCount(files: readonly LegacyFile[]) {
  const bytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
  if (!Number.isSafeInteger(bytes)) return invalid('files', 'INVENTORY_BYTES_OVERFLOW');
  return { count: files.length, bytes };
}

export function fileMatches(object: StorageObject, file: LegacyFile) {
  return (
    object.sizeBytes === file.sizeBytes &&
    (object.sha256 === null || object.sha256 === file.sha256) &&
    (object.md5 === null || object.md5 === file.md5)
  );
}

/** A logical asset alias and a physical uploads entry remain separate identities. */
export class MigrationMedia {
  private readonly source: SourceIndex;
  private readonly evidence: TransformEvidence;
  private readonly inventory: Map<string, LegacyFile>;
  private readonly aliases = new Map<string, Alias[]>();
  private readonly retained = new Map<string, MigrationAsset>();
  private readonly unavailable = new Map<string, { fileRef: string; sizeBytes: number }>();
  private readonly driftedPaths = new Set<string>();
  private readonly retiredPaths = new Set<string>();
  private readonly declaredPaths = new Set<string>();
  private readonly links = new Map<string, SourceLink>();
  private readonly mappedLinks = new Set<string>();
  readonly rawAliasIds = new Set<string>();

  constructor(source: SourceIndex, files: readonly LegacyFile[], evidence: TransformEvidence) {
    this.source = source;
    this.evidence = evidence;
    this.inventory = unique(
      files.map((entry, index) => readLegacyFile(entry, `file ${index + 1}`)),
      (entry) => entry.relativePath,
      'files',
    );
    for (const object of source.all('storageObject')) {
      source.owner(object.ownerId, object.id);
      if (this.declaredPaths.has(object.relativePath)) invalid(object.id, 'DUPLICATE_STORAGE_PATH');
      this.declaredPaths.add(object.relativePath);
      if (object.derived) this.retiredPaths.add(object.relativePath);
      const file = this.inventory.get(object.relativePath);
      if (file !== undefined && !fileMatches(object, file))
        this.driftedPaths.add(file.relativePath);
    }
    for (const alias of source.all('asset')) this.indexAlias(alias);
    for (const [id, aliases] of this.aliases) {
      if (aliases.every((alias) => alias.deleted))
        this.retiredPaths.add(source.get('storageObject', id)!.relativePath);
    }
  }

  private indexAlias(alias: Alias) {
    this.source.owner(alias.ownerId, alias.id);
    if (alias.storageObjectId === null) return;
    const object = this.source.get('storageObject', alias.storageObjectId);
    if (!object || object.ownerId !== alias.ownerId)
      return invalid(alias.id, 'ASSET_OBJECT_BINDING');
    const aliases = this.aliases.get(object.id) ?? [];
    aliases.push(alias);
    this.aliases.set(object.id, aliases);
  }

  private alias(ownerId: string, assetId: string, sourceId: string) {
    const alias = this.source.get('asset', assetId);
    if (!alias || alias.ownerId !== ownerId) return invalid(sourceId, 'ASSET_OWNER_BINDING');
    return alias;
  }

  declare(sourceLink: SourceLink) {
    const { ownerId, link } = sourceLink;
    const previous = this.links.get(link.id);
    if (previous && digest(previous) !== digest(sourceLink))
      return invalid(link.id, 'DUPLICATE_SOURCE_REFERENCE');
    this.links.set(link.id, sourceLink);
    if (link.assetId !== null) {
      this.alias(ownerId, link.assetId, link.id);
      this.rawAliasIds.add(link.assetId);
    }
    if (link.resultId !== null) this.linkedResult(ownerId, link);
  }

  noteResult(row: LegacyData<'result'>) {
    if (row.assetId === null) return;
    this.alias(row.ownerId, row.assetId, row.id);
    this.rawAliasIds.add(row.assetId);
  }

  linkedResult(ownerId: string, link: LegacyMediaLink) {
    if (link.resultId === null) return null;
    const row = this.source.get('result', link.resultId);
    if (!row || row.ownerId !== ownerId) return invalid(link.id, 'OUTPUT_OWNER_BINDING');
    if (row.assetId !== null && link.assetId !== null) {
      const fromResult = this.alias(ownerId, row.assetId, row.id);
      const fromLink = this.alias(ownerId, link.assetId, link.id);
      if (
        row.assetId !== link.assetId &&
        (fromLink.storageObjectId === null ||
          fromLink.storageObjectId !== fromResult.storageObjectId)
      )
        return invalid(link.id, 'OUTPUT_ASSET_BINDING');
    }
    return row;
  }

  resolve(
    ownerId: string,
    link: LegacyMediaLink | null,
    expected?: ExpectedMedia,
    projected = true,
  ) {
    if (link === null) return null;
    if (!this.links.has(link.id)) return invalid(link.id, 'UNDECLARED_MEDIA_REFERENCE');
    const row = this.asset(
      ownerId,
      link.assetId ?? this.linkedResult(ownerId, link)?.assetId ?? null,
      link.id,
      expected,
    );
    if (row !== null && projected) this.mappedLinks.add(link.id);
    return row;
  }

  asset(
    ownerId: string,
    sourceAssetId: string | null,
    anchor: string,
    expected?: ExpectedMedia,
    sourceKind?: 'result',
  ) {
    const alias = sourceAssetId === null ? null : this.alias(ownerId, sourceAssetId, anchor);
    const object = alias?.storageObjectId
      ? this.source.get('storageObject', alias.storageObjectId)
      : undefined;
    if (!object || object.derived) {
      issue(
        this.evidence.residuals,
        object?.derived ? 'DERIVED_FILE_RETIRED' : 'FILE_ID_UNAVAILABLE',
        anchor,
        undefined,
        sourceKind,
      );
      return null;
    }
    const types = typeof expected === 'string' ? [expected] : expected;
    if (types && !types.some((type) => object.contentType.startsWith(type + '/'))) {
      issue(this.evidence.residuals, 'FILE_MEDIA_TYPE_MISMATCH', anchor, undefined, sourceKind);
      return null;
    }
    const existing = this.retained.get(object.id);
    if (existing) return existing;
    const file = this.inventory.get(object.relativePath);
    if (!file || !fileMatches(object, file)) {
      const fileRef = sha(object.relativePath);
      const code = file ? 'FILE_DIGEST_OR_SIZE_MISMATCH' : 'FILE_MISSING';
      issue(this.evidence.residuals, code, anchor, fileRef, sourceKind);
      if (!file)
        this.unavailable.set(object.relativePath, { fileRef, sizeBytes: object.sizeBytes });
      return null;
    }
    const row = {
      ...identity('asset-object', object, file.sha256),
      ...file,
      ownerId,
      filename: object.filename,
      contentType: object.contentType,
      createdAt: requiredTime(object.createdAt, object.id),
      aliases: this.aliases.get(object.id)!.map(({ id, ...data }) => ({
        sourceId: id,
        sourceDigest: digest({ id, ...data }),
      })),
    };
    this.retained.set(object.id, row);
    return row;
  }

  assets() {
    return [...this.retained.values()].sort((left, right) =>
      orderedText(left.sourceId, right.sourceId),
    );
  }

  logicalPlacements() {
    const business = [...this.links.values()].filter(
      (entry) => entry.business && entry.link.origin !== 'result',
    );
    const mapped: string[] = [];
    let residual = 0;
    for (const { link } of business) {
      if (link.origin !== 'upload') {
        issue(
          this.evidence.residuals,
          'UNCONFIRMED_BUSINESS_MEDIA',
          link.id,
          undefined,
          'businessLink',
        );
        residual++;
      } else if (!this.mappedLinks.has(link.id)) {
        issue(
          this.evidence.residuals,
          'UNAVAILABLE_BUSINESS_MEDIA',
          link.id,
          undefined,
          'businessLink',
        );
        residual++;
      } else mapped.push(link.id);
    }
    return { expected: business.length, mapped, residual };
  }

  files() {
    const retainedPaths = new Set([...this.retained.values()].map((row) => row.relativePath));
    const retained: LegacyFile[] = [];
    const orphan: LegacyFile[] = [];
    const unreferenced: LegacyFile[] = [];
    const retired: LegacyFile[] = [];
    const drifted: LegacyFile[] = [];
    for (const row of this.inventory.values()) {
      if (retainedPaths.has(row.relativePath)) retained.push(row);
      else if (this.driftedPaths.has(row.relativePath)) drifted.push(row);
      else if (this.retiredPaths.has(row.relativePath)) retired.push(row);
      else if (this.declaredPaths.has(row.relativePath)) unreferenced.push(row);
      else orphan.push(row);
    }
    const details = (files: readonly LegacyFile[]) => ({
      ...fileCount(files),
      entries: files
        .map((file) => ({ fileRef: sha(file.relativePath), sizeBytes: file.sizeBytes }))
        .sort((a, b) => orderedText(a.fileRef, b.fileRef)),
    });
    return {
      inventory: fileCount([...this.inventory.values()]),
      retained: fileCount(retained),
      drifted: fileCount(drifted),
      retired: fileCount(retired),
      orphan: details(orphan),
      unreferenced: details(unreferenced),
      missing: [...this.unavailable.values()].sort((a, b) => orderedText(a.fileRef, b.fileRef)),
    };
  }
}
