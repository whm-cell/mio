import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { inputHash } from './format.ts';
import type {
  DeferredRecord,
  GeneratedOutputRecord,
  GeneratedTombstoneRecord,
  LoadedSnapshot,
  MediaReferenceRecord,
} from './format.ts';

export interface InventoryObject {
  objectId: string;
  ownerId: string;
  path: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  referenceIds: string[];
}

export interface MissingReference {
  sourceId: string;
  objectId: string;
  path: string;
  ownerId: string;
  inputSha256: string;
}

export interface UnreferencedFile {
  path: string;
  sizeBytes: number;
}

export interface SuppressedObject {
  objectId: string;
  path: string;
  ownerId: string;
  referenceIds: string[];
}

export interface InventoryPlan {
  snapshotFingerprint: string;
  mediaReferences: MediaReferenceRecord[];
  generatedOutputs: GeneratedOutputRecord[];
  tombstones: GeneratedTombstoneRecord[];
  deferred: DeferredRecord[];
  objects: InventoryObject[];
  missing: MissingReference[];
  unreferenced: UnreferencedFile[];
  suppressed: SuppressedObject[];
  counts: {
    records: {
      total: number;
      mediaReferences: number;
      generatedOutputs: number;
      tombstones: number;
      deferred: number;
    };
    references: {
      total: number;
      activeExisting: number;
      activeMissing: number;
      suppressed: number;
    };
    objects: {
      total: number;
      referencedExisting: number;
      suppressedExisting: number;
      unreferenced: number;
      referencedMissing: number;
      unreadable: number;
    };
    immediateUploads: number;
  };
}

interface Candidate {
  objectId: string;
  ownerId: string;
  path: string;
  filename: string;
  contentType: string;
  expectedSha256?: string;
  activeReferenceIds: string[];
  inactiveReferenceIds: string[];
  referenceHashes: Map<string, string>;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const part of createReadStream(path)) hash.update(part as Buffer);
  return hash.digest('hex');
}

async function walk(root: string, current = root): Promise<Map<string, UnreferencedFile>> {
  const files = new Map<string, UnreferencedFile>();
  const entries = await readdir(current, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const absolute = join(current, entry.name);
    const path = relative(root, absolute).split(sep).join('/');
    if (entry.isSymbolicLink()) throw new Error(`MIGRATION_UPLOADS_SYMLINK: ${path}`);
    if (entry.isDirectory()) {
      for (const [childPath, child] of await walk(root, absolute)) files.set(childPath, child);
    } else if (entry.isFile()) {
      const stat = await lstat(absolute, { bigint: true });
      if (!stat.isFile()) throw new Error(`MIGRATION_UPLOADS_NOT_FILE: ${path}`);
      const sizeBytes = Number(stat.size);
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
        throw new Error(`MIGRATION_UPLOADS_SIZE: ${path}`);
      files.set(path, { path, sizeBytes });
    } else {
      throw new Error(`MIGRATION_UPLOADS_NOT_FILE: ${path}`);
    }
  }
  return files;
}

function candidateFrom(
  candidates: Map<string, Candidate>,
  value: MediaReferenceRecord | GeneratedOutputRecord,
  forcedState?: 'inactive',
): void {
  const previous = candidates.get(value.objectId);
  if (previous) {
    if (
      previous.ownerId !== value.ownerId ||
      previous.path !== value.path ||
      previous.filename !== value.filename ||
      previous.contentType !== value.contentType ||
      (previous.expectedSha256 !== undefined &&
        value.expectedSha256 !== undefined &&
        previous.expectedSha256 !== value.expectedSha256)
    )
      throw new Error(`MIGRATION_OBJECT_IDENTITY_CONFLICT: ${value.objectId}`);
    if (previous.expectedSha256 === undefined && value.expectedSha256 !== undefined)
      previous.expectedSha256 = value.expectedSha256;
    if ((forcedState ?? (value.sourceState === 'active' ? 'active' : 'inactive')) === 'active')
      previous.activeReferenceIds.push(value.sourceId);
    else previous.inactiveReferenceIds.push(value.sourceId);
    previous.referenceHashes.set(value.sourceId, inputHash(value));
    return;
  }
  candidates.set(value.objectId, {
    objectId: value.objectId,
    ownerId: value.ownerId,
    path: value.path,
    filename: value.filename,
    contentType: value.contentType,
    ...(value.expectedSha256 === undefined ? {} : { expectedSha256: value.expectedSha256 }),
    activeReferenceIds:
      (forcedState ?? (value.sourceState === 'active' ? 'active' : 'inactive')) === 'active'
        ? [value.sourceId]
        : [],
    inactiveReferenceIds:
      (forcedState ?? (value.sourceState === 'active' ? 'active' : 'inactive')) === 'inactive'
        ? [value.sourceId]
        : [],
    referenceHashes: new Map([[value.sourceId, inputHash(value)]]),
  });
}

export async function inventorySnapshot(
  snapshot: LoadedSnapshot,
  uploadsDirectory: string,
): Promise<InventoryPlan> {
  const mediaReferences: MediaReferenceRecord[] = [];
  const generatedOutputs: GeneratedOutputRecord[] = [];
  const tombstones: GeneratedTombstoneRecord[] = [];
  const deferred: DeferredRecord[] = [];
  const candidates = new Map<string, Candidate>();
  const tombstoneKeys = new Set(
    snapshot.records
      .filter((record): record is GeneratedTombstoneRecord => record.kind === 'generated-tombstone')
      .map((record) => `${record.ownerId}\0${record.dedupeKey}`),
  );
  for (const record of snapshot.records) {
    if (record.kind === 'media-reference') {
      mediaReferences.push(record);
      candidateFrom(candidates, record);
    } else if (record.kind === 'generated-output') {
      generatedOutputs.push(record);
      candidateFrom(
        candidates,
        record,
        tombstoneKeys.has(`${record.ownerId}\0${record.dedupeKey}`) ? 'inactive' : undefined,
      );
    } else if (record.kind === 'generated-tombstone') tombstones.push(record);
    else deferred.push(record);
  }

  const physical = await walk(uploadsDirectory);
  const referencedPaths = new Map<string, string>();
  const objects: InventoryObject[] = [];
  const missing: MissingReference[] = [];
  const suppressed: SuppressedObject[] = [];
  let activeExisting = 0;
  let activeMissing = 0;
  let suppressedReferences = 0;

  for (const candidate of [...candidates.values()].sort((a, b) =>
    a.objectId.localeCompare(b.objectId),
  )) {
    const existingObjectId = referencedPaths.get(candidate.path);
    if (existingObjectId && existingObjectId !== candidate.objectId)
      throw new Error(`MIGRATION_PATH_AMBIGUOUS: ${candidate.path}`);
    referencedPaths.set(candidate.path, candidate.objectId);
    const file = physical.get(candidate.path);
    suppressedReferences += candidate.inactiveReferenceIds.length;
    if (!candidate.activeReferenceIds.length) {
      if (file) {
        suppressed.push({
          objectId: candidate.objectId,
          path: candidate.path,
          ownerId: candidate.ownerId,
          referenceIds: [...candidate.inactiveReferenceIds].sort(),
        });
      }
      continue;
    }
    if (file && file.sizeBytes === 0)
      throw new Error(`MIGRATION_EMPTY_SOURCE_OBJECT: ${candidate.objectId}`);
    if (!file) {
      activeMissing += candidate.activeReferenceIds.length;
      for (const sourceId of candidate.activeReferenceIds)
        missing.push({
          sourceId,
          objectId: candidate.objectId,
          path: candidate.path,
          ownerId: candidate.ownerId,
          inputSha256: candidate.referenceHashes.get(sourceId)!,
        });
      continue;
    }
    const sha256 = await sha256File(join(uploadsDirectory, ...candidate.path.split('/')));
    if (candidate.expectedSha256 !== undefined && candidate.expectedSha256 !== sha256)
      throw new Error(`MIGRATION_SOURCE_SHA256_CONFLICT: ${candidate.objectId}`);
    activeExisting += candidate.activeReferenceIds.length;
    objects.push({
      objectId: candidate.objectId,
      ownerId: candidate.ownerId,
      path: candidate.path,
      filename: candidate.filename,
      contentType: candidate.contentType,
      sizeBytes: file.sizeBytes,
      sha256,
      referenceIds: [...candidate.activeReferenceIds, ...candidate.inactiveReferenceIds].sort(),
    });
  }

  const unreferenced = [...physical.values()]
    .filter((file) => !referencedPaths.has(file.path))
    .sort((left, right) => left.path.localeCompare(right.path));
  const referenceTotal = mediaReferences.length + generatedOutputs.length;
  if (activeExisting + activeMissing + suppressedReferences !== referenceTotal)
    throw new Error('MIGRATION_REFERENCE_COUNT_MISMATCH');
  if (objects.length + suppressed.length + unreferenced.length !== physical.size)
    throw new Error('MIGRATION_OBJECT_COUNT_MISMATCH');

  return {
    snapshotFingerprint: snapshot.fingerprint,
    mediaReferences,
    generatedOutputs,
    tombstones,
    deferred,
    objects,
    missing: missing.sort((left, right) => left.sourceId.localeCompare(right.sourceId)),
    unreferenced,
    suppressed,
    counts: {
      records: {
        total: snapshot.records.length,
        mediaReferences: mediaReferences.length,
        generatedOutputs: generatedOutputs.length,
        tombstones: tombstones.length,
        deferred: deferred.length,
      },
      references: {
        total: referenceTotal,
        activeExisting,
        activeMissing,
        suppressed: suppressedReferences,
      },
      objects: {
        total: physical.size,
        referencedExisting: objects.length,
        suppressedExisting: suppressed.length,
        unreferenced: unreferenced.length,
        referencedMissing: new Set(missing.map((item) => item.objectId)).size,
        unreadable: 0,
      },
      immediateUploads: objects.length,
    },
  };
}
