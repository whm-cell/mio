import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { AssetLibraryStore } from '../../src/asset-library/store.ts';
import { DramaStore } from '../../src/drama/store.ts';
import { MaterialAuthStore } from '../../src/materials/auth-store.ts';
import { MaterialStore } from '../../src/materials/store.ts';
import { runMigration } from '../../scripts/service/legacy-migration/load.ts';
import { migrationFixture, syntheticProvider } from './load-fixture.ts';
import { migrationFixture as sourceFixture, time, timestamps } from './transform-fixtures.ts';

test('loads old drama and certified media through their native read stores', async () => {
  const target = await migrationFixture();
  const input = sourceFixture();
  const ownerId = input.user();
  const provider = syntheticProvider(
    ownerId,
    target.targets.legacyKey,
    randomBytes(24).toString('base64url'),
  );
  input.add('provider', {
    id: provider.id,
    ownerId,
    providerType: 'OneLink',
    baseUrl: 'https://api.onelinkai.cloud/v1',
    enabled: true,
    cipher: provider.cipher,
    ...timestamps('provider_configs'),
  });
  const groupId = input.add('materialGroup', {
    ownerId,
    type: 'LivenessFace',
    name: '旧认证组',
    upstreamGroupId: 'grp-fixture',
    ...timestamps('material_groups'),
  });
  const cover = input.media(ownerId, 'image.png', 'image/png');
  const script = input.media(ownerId, 'story.txt', 'text/plain');
  const filmed = input.media(ownerId, 'render.mp4', 'video/mp4');
  const certified = input.media(ownerId, 'certified.mp4', 'video/mp4');
  const speech = input.media(ownerId, 'voice.mp3', 'audio/mpeg');
  const sessionId = input.add('workbenchSession', { ownerId, name: '旧创作会话' });
  const jobShotId = input.add('workbenchShot', { ownerId, sessionId, name: '旧创作镜头' });
  for (const [mediaType, asset] of [
    ['image', cover],
    ['video', filmed],
    ['audio', speech],
  ] as const)
    input.result(ownerId, {
      assetId: asset.assetId,
      mediaType,
      source: { domain: 'workbench', sessionId, shotId: jobShotId },
    });
  const materialId = input.add('material', {
    ownerId,
    groupId,
    assetType: 'image',
    source: input.link(cover.assetId),
    name: '原件',
    upstreamAssetId: 'still-fixture',
    upstreamStatus: 'Active',
    ...timestamps('materials'),
  });
  const archivedId = input.add('material', {
    ownerId,
    groupId,
    assetType: 'video',
    source: input.link(certified.assetId),
    name: '旧视频',
    upstreamAssetId: 'video-fixture',
    upstreamStatus: 'Active',
    ...timestamps('materials'),
  });

  const projectId = input.id();
  const episodeId = input.id();
  const subjectId = input.id();
  const shotId = input.id();
  const compositionId = input.id();
  const renderId = input.id();
  const taskResult = input.result(ownerId, {
    assetId: filmed.assetId,
    mediaType: 'video',
    outputKind: 'export',
    source: { domain: 'drama_composition', projectId, contextId: compositionId },
  });
  input.add('dramaProject', {
    id: projectId,
    ownerId,
    workflow: 'legacy_v1',
    projectType: 'video',
    name: '旧剧',
    aspectRatio: '9:16',
    creationMode: 'dialogue',
    visualStyle: 'original-style',
    language: 'zh',
    ...timestamps('projects'),
    cover: input.link(cover.assetId),
    workspace: {
      stage: 'draft',
      text: '原剧本',
      parsedText: '已解析',
      lastUploadedFile: {
        asset: input.link(script.assetId),
        createdAt: time('script_workspaces.last_uploaded_at'),
      },
    },
    episodes: [
      {
        id: episodeId,
        episodeNumber: 1,
        title: '一集',
        status: 'storyboarded',
        createdAt: time('episodes.created_at'),
      },
    ],
    subjects: [
      {
        id: subjectId,
        kind: 'character',
        name: '主角',
        episodeId,
        primaryImage: input.link(cover.assetId),
      },
    ],
    shots: [
      {
        id: shotId,
        episodeId,
        shotNumber: 1,
        sortOrder: 0,
        durationSeconds: 6,
        framing: '旧景别文字',
        description: '旧镜头',
        characterIds: [subjectId],
        finalImage: input.link(cover.assetId),
        createdAt: time('storyboards.created_at'),
      },
    ],
    compositions: [
      {
        id: compositionId,
        episodeId,
        name: '旧剪辑稿',
        resolution: '1080p',
        aspectRatio: '9:16',
        ...timestamps('compositions'),
        timeline: [
          {
            kind: 'image',
            track: 0,
            startSeconds: 0,
            durationSeconds: 3,
            asset: input.link(cover.assetId),
          },
        ],
        renders: [
          {
            id: renderId,
            version: 1,
            state: 'succeeded',
            resultId: taskResult,
            createdAt: time('composition_renders.created_at'),
          },
        ],
      },
    ],
  });
  for (const file of input.files) {
    const path = join(target.targets.root, file.relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'synthetic-' + file.relativePath.split('/').at(-1));
  }
  const plan = input.plan();
  const report = await runMigration(plan, {
    ...target.targets,
    modelTransport: async () => Response.json({ data: [{ id: 'fixture-model' }] }),
  });
  expect(report.media).toEqual({ uploaded: 5, reused: 0 });
  expect(report.writes).toMatchObject({
    assets: 4,
    dramaProjects: 1,
    history: 4,
    materials: 1,
    materialArchive: 1,
  });
  const workbench = await target.targets.media.query(
    `SELECT media_type,context_type,context_id,project_id,source_deleted,source_snapshot
      FROM mio_asset_history WHERE producer_kind='workbench' ORDER BY media_type`,
  );
  expect(workbench.rows).toEqual(
    ['audio', 'image', 'video'].map((media_type) => ({
      media_type,
      context_type: 'workbench',
      context_id: null,
      project_id: null,
      source_deleted: true,
      source_snapshot: expect.objectContaining({
        sessionName: '旧创作会话',
        shotName: '旧创作镜头',
      }),
    })),
  );
  const drama = new DramaStore(target.targets.media, async () => {});
  const overview = await drama.projects.overview(ownerId, projectId);
  expect(overview).toMatchObject({
    script: { stage: 'published', hasText: true },
    episodes: [{ id: episodeId, status: 'storyboarded' }],
    media: {
      subjects: [{ subjectId, assetId: cover.storageObjectId }],
      shots: [{ shotId, imageAssetId: cover.storageObjectId }],
      films: [{ renderId, assetId: filmed.storageObjectId, completedAt: null }],
    },
  });
  expect(await drama.scripts.get(ownerId, projectId)).toMatchObject({
    sources: [{ assetId: script.storageObjectId, filename: 'story.txt' }],
  });
  expect(
    await new AssetLibraryStore(target.targets.media, {
      materials: true,
      derivatives: false,
      automaticDerivatives: false,
    }).dramaImportFile(ownerId, projectId, script.storageObjectId),
  ).toMatchObject({
    filename: 'story.txt',
    contentType: 'text/plain',
  });
  const materials = new MaterialStore(
    target.targets.media,
    new MaterialAuthStore(target.targets.media),
    false,
  );
  expect(await materials.ownedGroup(ownerId, groupId)).toMatchObject({
    group_type: 'real',
    auth_status: 'verified',
    provider_config_id: provider.id,
  });
  expect(await materials.ownedMaterial(ownerId, materialId)).toMatchObject({
    source_asset_id: cover.storageObjectId,
  });
  const materialBinding = await target.targets.media.query(
    `SELECT upstream_asset_id
       FROM mio_material_asset_bindings
      WHERE owner_id=$1 AND material_id=$2
        AND supplier_id='onelink-volc-ark'
        AND state NOT IN ('invalidated','deleted')`,
    [ownerId, materialId],
  );
  expect(materialBinding.rows).toEqual([{ upstream_asset_id: 'still-fixture' }]);
  const archive = await target.targets.media.query(
    "SELECT payload FROM mio_legacy_migration_archive WHERE kind='material_video'",
  );
  expect(archive.rows).toEqual([
    {
      payload: expect.objectContaining({
        sourceId: archivedId,
        upstreamAssetId: 'video-fixture',
        originals: [expect.objectContaining({ storageObjectId: certified.storageObjectId })],
      }),
    },
  ]);
});
