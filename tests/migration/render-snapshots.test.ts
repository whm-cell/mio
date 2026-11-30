import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { DramaStore } from '../../src/drama/store.ts';
import { parseLegacyJsonl } from '../../scripts/service/legacy-migration/extract-format.ts';
import { inventoryUploads, uploadsRoot } from '../../scripts/service/legacy-migration/inventory.ts';
import { runMigration } from '../../scripts/service/legacy-migration/load.ts';
import { reconcileMigration } from '../../scripts/service/legacy-migration/reconcile.ts';
import { migrationFixture } from './load-fixture.ts';
import { migrationFixture as sourceFixture, time, timestamps } from './transform-fixtures.ts';

function historicalRenders() {
  const input = sourceFixture();
  const ownerId = input.user();
  const projectId = input.id();
  const episodeId = input.id();
  const compositionId = input.id();
  const current = input.media(ownerId, 'current-input.mp4', 'video/mp4');
  const first = input.media(ownerId, 'frozen-input-1.mp4', 'video/mp4');
  const missing = input.media(ownerId, 'frozen-input-2.mp4', 'video/mp4', { missing: true });

  const positionId = input.id();

  function draft(assetId: string, name: string, durationSeconds: number) {
    return {
      name,
      resolution: '1080p',
      aspectRatio: '9:16',
      timeline: [
        {
          kind: 'video',
          track: 0,
          startSeconds: 0,
          durationSeconds,
          asset: { id: positionId, assetId, origin: 'upload' },
        },
      ],
    };
  }
  const oldDrafts = [
    {
      baseRevision: 1,
      source: 'render_snapshot',
      draft: draft(first.assetId, '旧版本一', 3),
    },
    {
      baseRevision: 2,
      source: 'composition_revision',
      draft: draft(missing.assetId, '旧版本二', 7),
    },
  ];
  const renders = [1, 2, 3].map((version) => {
    const id = input.id();
    const film = input.media(ownerId, 'export-' + version + '.mp4', 'video/mp4');
    const render = {
      id,
      version,
      baseRevision: version,
      state: 'succeeded',
      resultId: input.result(ownerId, {
        assetId: film.assetId,
        mediaType: 'video',
        outputKind: 'export',
        source: { domain: 'drama_composition', projectId, contextId: compositionId },
      }),
      createdAt: time('composition_renders.created_at'),
      ...(version === 1
        ? {
            completedAt: time(
              'composition_renders.rendered_at',
              '2026-11-24T16:00:00.123456+08:00',
            ),
          }
        : {}),
      frozenDraft: oldDrafts[version - 1],
    };
    return { render, film };
  });
  input.add('dramaProject', {
    id: projectId,
    ownerId,
    projectType: 'video',
    workflow: 'legacy_v1',
    name: '旧漫剧',
    aspectRatio: '9:16',
    creationMode: 'dialogue',
    visualStyle: 'original-style',
    language: 'zh',
    ...timestamps('projects'),
    episodes: [
      {
        id: episodeId,
        episodeNumber: 1,
        title: '一集',
        status: 'edited',
        createdAt: time('episodes.created_at'),
      },
    ],
    compositions: [
      {
        id: compositionId,
        episodeId,
        revision: 3,
        ...draft(current.assetId, '当前剪辑稿', 11),
        ...timestamps('compositions'),
        renders: renders.map(({ render }) => render),
      },
    ],
  });
  return { input, ownerId, projectId, compositionId, current, first, missing, oldDrafts, renders };
}

test('rejects a frozen composition draft from a different render revision', () => {
  const source = historicalRenders();
  source.oldDrafts[0]!.baseRevision = 3;
  expect(() => source.input.plan()).toThrow('RENDER_SNAPSHOT_REVISION_MISMATCH');
});

test('requires explicit render revision evidence for a separately exported historical draft', () => {
  const source = historicalRenders();
  Reflect.deleteProperty(source.renders[0]!.render, 'baseRevision');
  expect(source.input.plan().dramaProjects[0]!.renders[0]).toMatchObject({
    baseRevision: 1,
    snapshot: { availability: 'available', source: 'render_snapshot' },
  });
  Reflect.deleteProperty(source.renders[1]!.render, 'baseRevision');
  source.oldDrafts[1]!.baseRevision = 1;
  expect(() => source.input.plan()).toThrow('RENDER_SOURCE_BASE_REVISION_REQUIRED');
});

test('reads each migrated render’s frozen evidence and copies only the current composition', async () => {
  const source = historicalRenders();
  const target = await migrationFixture();
  for (const file of source.input.files) {
    const local = join(target.targets.root, file.relativePath);
    await mkdir(dirname(local), { recursive: true });
    await writeFile(local, 'synthetic-' + file.relativePath.split('/').at(-1));
  }
  const plan = source.input.plan();
  const loaded = await runMigration(plan, target.targets);
  const { rows } = await target.targets.media.query(
    `SELECT id,version,base_revision,snapshot,asset_id FROM mio_drama_composition_renders ORDER BY version`,
  );
  expect(rows).toEqual(
    plan.dramaProjects[0]!.renders.map((render) => ({
      id: render.id,
      version: render.version,
      base_revision: render.baseRevision,
      snapshot: render.snapshot,
      asset_id: render.assetId,
    })),
  );
  expect(rows.map(({ snapshot }) => snapshot)).toEqual([
    expect.objectContaining({
      availability: 'available',
      source: 'render_snapshot',
      baseRevision: 1,
      draft: expect.objectContaining({
        name: '旧版本一',
        timeline: [expect.objectContaining({ durationSeconds: 3 })],
      }),
      inputArchiveId: expect.any(String),
      inputs: [{ sourceLinkId: expect.any(String), archivedAssetId: source.first.storageObjectId }],
    }),
    expect.objectContaining({
      availability: 'available',
      source: 'composition_revision',
      baseRevision: 2,
      draft: expect.objectContaining({
        name: '旧版本二',
        timeline: [expect.objectContaining({ durationSeconds: 7 })],
      }),
      inputArchiveId: null,
      inputs: [{ sourceLinkId: expect.any(String), archivedAssetId: null }],
    }),
    { schema: 'mio.legacy.render-snapshot.v1', availability: 'unknown' },
  ]);
  expect(loaded.input.sourceCounts).toMatchObject({
    renderSnapshotAvailable: 2,
    renderSnapshotUnknown: 1,
  });
  expect(loaded.input.adjustments).toContainEqual({
    code: 'RENDER_SNAPSHOT_UNKNOWN',
    sourceId: source.renders[2]!.render.id,
  });
  expect(loaded.input.residuals).toContainEqual(
    expect.objectContaining({
      code: 'FILE_MISSING',
    }),
  );
  expect(loaded.input.placements).toMatchObject({ history: 3, projectUploads: 1, residual: 0 });
  const archive = await target.targets.media.query<{
    payload: {
      detail: { renderId: string };
      originals: { key: string; sha256: string; storageObjectId: string }[];
    };
  }>(
    "SELECT payload FROM mio_legacy_migration_archive WHERE kind='render-input-originals' AND source_id=$1",
    [rows[0]!.snapshot.inputArchiveId],
  );
  expect(archive.rows).toHaveLength(1);
  const evidence = archive.rows[0]!.payload;
  expect(evidence.detail.renderId).toBe(source.renders[0]!.render.id);
  expect(evidence.originals[0]!.storageObjectId).toBe(source.first.storageObjectId);
  expect(await target.cos.objects.head(evidence.originals[0]!.key)).toMatchObject({
    sha256: evidence.originals[0]!.sha256,
  });
  const archived = await target.targets.media.query(
    'SELECT id FROM mio_assets WHERE id=ANY($1::uuid[])',
    [[source.first.storageObjectId, source.missing.storageObjectId]],
  );
  expect(archived.rows).toEqual([]);
  expect(plan.history.map(({ sourceSnapshot }) => sourceSnapshot.name)).toEqual([
    '旧版本一',
    '旧版本二',
    null,
  ]);
  const audit = {
    records: parseLegacyJsonl(source.input.jsonl()),
    files: await inventoryUploads(await uploadsRoot(target.targets.root)),
    plan,
  };
  expect(await reconcileMigration(audit, target.targets)).toMatchObject({
    ok: true,
    differences: [],
    native: { readyAssets: 4, render: 3, otherArchives: 1 },
  });
  const media = target.targets.media;
  const renderIds = source.renders.map(({ render }) => render.id);
  const changed = await Promise.all([
    media.query(
      "UPDATE mio_drama_composition_renders SET completed_at=completed_at+interval '1 microsecond' WHERE id=$1",
      [renderIds[0]],
    ),
    media.query('UPDATE mio_drama_composition_renders SET version=version+10 WHERE id=$1', [
      renderIds[1],
    ]),
    media.query('UPDATE mio_drama_composition_renders SET completed_at=created_at WHERE id=$1', [
      renderIds[2],
    ]),
  ]);
  expect(changed.map(({ rowCount }) => rowCount)).toEqual([1, 1, 1]);
  const mismatchedRenders = await reconcileMigration(audit, target.targets);
  expect(mismatchedRenders.ok).toBe(false);
  expect(mismatchedRenders.differences).toEqual(
    renderIds.map((sourceId) => ({
      code: 'NATIVE_ROW_MISSING_OR_CHANGED',
      kind: 'render',
      sourceId,
    })),
  );
  await Promise.all([
    media.query(
      "UPDATE mio_drama_composition_renders SET completed_at=completed_at-interval '1 microsecond' WHERE id=$1",
      [renderIds[0]],
    ),
    media.query('UPDATE mio_drama_composition_renders SET version=version-10 WHERE id=$1', [
      renderIds[1],
    ]),
    media.query('UPDATE mio_drama_composition_renders SET completed_at=NULL WHERE id=$1', [
      renderIds[2],
    ]),
  ]);
  await target.targets.media.query(
    "DELETE FROM mio_legacy_migration_archive WHERE kind='render-input-originals' AND source_id=$1",
    [rows[0]!.snapshot.inputArchiveId],
  );
  const unexpectedId = randomUUID();
  await target.targets.media.query(
    "INSERT INTO mio_legacy_migration_archive(kind,source_id,owner_id,payload) VALUES('render-input-originals',$1,$2,'{}')",
    [unexpectedId, source.ownerId],
  );
  const missingArchive = await reconcileMigration(audit, target.targets);
  expect(missingArchive.ok).toBe(false);
  expect(missingArchive.differences).toEqual(
    expect.arrayContaining([
      {
        code: 'ARCHIVE_MISSING_OR_CHANGED',
        kind: 'render-input-originals',
        sourceId: source.renders[0]!.render.id,
      },
      { code: 'UNEXPECTED_ARCHIVE', kind: 'archive', sourceId: unexpectedId },
    ]),
  );

  const drama = new DramaStore(target.targets.media, async () => {});
  const summaries = await Promise.all(
    source.renders.map(({ render }) =>
      drama.compositionMedia.render(source.ownerId, source.compositionId, render.id),
    ),
  );
  for (const [index, summary] of summaries.entries()) {
    const { render, film } = source.renders[index]!;
    expect(summary).toMatchObject({
      id: render.id,
      baseRevision: render.baseRevision,
      version: render.version,
      state: 'succeeded',
      assetId: film.storageObjectId,
      completedAt: index === 0 ? '2026-11-24T08:00:00.123Z' : null,
    });
  }
  const overview = await drama.projects.overview(source.ownerId, source.projectId);
  expect(overview.media.films.map(({ renderId }) => renderId).sort()).toEqual(
    source.renders.map(({ render }) => render.id).sort(),
  );
  const copy = await drama.compositions.copy(source.ownerId, source.compositionId, {
    requestId: randomUUID(),
    baseRevision: 3,
  });
  expect(copy).toMatchObject({
    name: '当前剪辑稿',
    revision: 1,
    timeline: [
      expect.objectContaining({ assetId: source.current.storageObjectId, durationSeconds: 11 }),
    ],
  });
  const copiedRenders = await target.targets.media.query(
    'SELECT id FROM mio_drama_composition_renders WHERE composition_id=$1',
    [copy.id],
  );
  expect(copiedRenders.rows).toEqual([]);
});
