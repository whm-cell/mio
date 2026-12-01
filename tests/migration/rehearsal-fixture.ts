import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Pool } from 'pg';
import { syntheticProvider } from './load-fixture.ts';
import { migrationFixture, time, timestamps } from './transform-fixtures.ts';

type Source = ReturnType<typeof migrationFixture>;

async function workbench(source: Source, ownerId: string, old: Pool) {
  // The producer exported these as two UTC-naive and Shanghai-naive SQL timestamp writes.
  await old.query(`CREATE TABLE old_fixture_sessions AS SELECT n AS id FROM generate_series(1,337) n;
    CREATE TABLE old_fixture_shots AS SELECT n AS id,1+(n-1)%337 AS session_id FROM generate_series(1,3172) n;
    CREATE TABLE old_fixture_completions(id text, completed_at timestamp without time zone);
    INSERT INTO old_fixture_completions VALUES
      ('utc',TIMESTAMP '2026-09-19 04:05:06.123456'),
      ('shanghai',TIMESTAMP '2026-09-19 13:05:06.654321'),('unknown',NULL);`);
  const sessions = new Map<number, string>();
  for (const row of (
    await old.query<{ id: number }>('SELECT id FROM old_fixture_sessions ORDER BY id')
  ).rows)
    sessions.set(row.id, source.add('workbenchSession', { ownerId, name: '旧创作会话 ' + row.id }));
  const shots = (
    await old.query<{ id: number; session_id: number }>(
      'SELECT id,session_id FROM old_fixture_shots ORDER BY id',
    )
  ).rows;
  const first = shots[0]!;
  let shotId = '';
  for (const row of shots) {
    const id = source.add('workbenchShot', {
      ownerId,
      sessionId: sessions.get(row.session_id),
      name: '旧镜头 ' + row.id,
    });
    if (row.id === first.id) shotId = id;
  }
  const completion = new Map(
    (
      await old.query<{ id: string; value: string | null }>(
        `SELECT id,to_char(completed_at,'YYYY-MM-DD"T"HH24:MI:SS.US') AS value FROM old_fixture_completions`,
      )
    ).rows.map(({ id, value }) => [id, value]),
  );
  return { sessionId: sessions.get(first.session_id)!, shotId, completion };
}

function canvases(
  source: Source,
  ownerId: string,
  assetId: string,
  generated: string,
  materials: { active: string; failed: string },
) {
  const projects = Array.from({ length: 7 }, (_, i) =>
    source.add('canvasProject', { ownerId, name: '旧画布项目 ' + i, ...timestamps('projects') }),
  );
  const canvasId = source.id();
  const resultId = source.id();
  const result = source.result(ownerId, {
    assetId: generated,
    source: { domain: 'canvas', projectId: projects[0], contextId: canvasId, nodeId: 'image1' },
  });
  const unavailable = source.id();
  for (let i = 0; i < 9; i++) {
    const first = i === 0;
    source.add('canvas', {
      ...(first ? { id: canvasId } : {}),
      ownerId,
      projectId: projects[i % projects.length],
      title: '旧画布 ' + i,
      ...timestamps('canvas_documents'),
      isStarred: first,
      retiredDirectoryCount: first ? 3 : 0,
      document: {
        engineVersion: '12.11.2',
        viewport: { x: 0, y: 0, zoom: 1 },
        records: [
          { id: 'image1', type: 'free-canvas-node', x: 10, y: 14, props: { nodeType: 'image' } },
          ...(first
            ? [
                {
                  id: 'mismatch',
                  type: 'free-canvas-node',
                  x: 0,
                  y: 0,
                  props: { nodeType: 'video' },
                },
                {
                  id: 'failed',
                  type: 'free-canvas-node',
                  x: 0,
                  y: 0,
                  props: { nodeType: 'image' },
                },
                {
                  id: 'material',
                  type: 'free-canvas-node',
                  x: 32,
                  y: 0,
                  props: { nodeType: 'image' },
                },
              ]
            : []),
        ],
      },
      attachments: [
        { nodeId: 'image1', asset: source.link(assetId) },
        ...(first
          ? [
              { nodeId: 'mismatch', materialId: materials.active },
              { nodeId: 'failed', materialId: materials.failed },
              { nodeId: 'material', materialId: materials.active },
            ]
          : []),
      ],
      ...(first
        ? {
            nodeStates: [
              { nodeId: 'image1', currentResultId: resultId, outputVersion: 1 },
              { nodeId: 'failed', currentResultId: unavailable, outputVersion: 4 },
            ],
            batches: [
              {
                id: source.id(),
                nodeId: 'image1',
                createdAt: time('canvas_node_batches.created_at'),
                outputs: [
                  { id: resultId, outputIndex: 0, asset: source.link(generated, 'result', result) },
                ],
              },
              {
                id: source.id(),
                nodeId: 'failed',
                createdAt: time('canvas_node_batches.created_at'),
                outputs: [{ id: unavailable, outputIndex: 0, materialId: materials.failed }],
              },
            ],
          }
        : {}),
    });
  }
  return { canvasId, resultId, result, unavailable };
}

function projects(
  source: Source,
  ownerId: string,
  cover: string,
  missing: string,
  generated: string,
) {
  const projectId = source.id();
  const episodeId = source.id();
  const compositionId = source.id();
  const missingRenderId = source.id();
  const shotId = source.id();
  const subjectId = source.id();
  const alternateSubjectId = source.id();
  const result = source.result(ownerId, {
    assetId: generated,
    source: { domain: 'drama_shot', projectId, contextId: shotId },
  });
  const missingOutput = source.result(ownerId, {
    assetId: missing,
    mediaType: 'video',
    outputKind: 'export',
    source: { domain: 'drama_composition', projectId, contextId: compositionId },
  });
  const upload = source.link(cover);
  source.add('dramaProject', {
    id: projectId,
    ownerId,
    workflow: 'legacy_v1',
    projectType: 'video',
    name: '归档漫剧',
    aspectRatio: '9:16',
    creationMode: 'dialogue',
    visualStyle: 'legacy-style',
    language: 'zh',
    status: 'archived',
    ...timestamps('projects'),
    cover: upload,
    workspace: { stage: 'draft', text: '旧剧本，有原生结构', revision: 3 },
    episodes: [
      {
        id: episodeId,
        episodeNumber: 1,
        title: '第一集',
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
        primaryImage: source.link(cover),
      },
      { id: alternateSubjectId, kind: 'character', name: '配角' },
    ],
    shots: [
      {
        id: shotId,
        episodeId,
        shotNumber: 1,
        sortOrder: 0,
        durationSeconds: 5,
        characterIds: [subjectId],
        finalImage: source.link(generated, 'result', result),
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
        libraryAssets: [source.link(cover)],
        timeline: [
          {
            kind: 'image',
            track: 0,
            startSeconds: 0,
            durationSeconds: 2,
            asset: source.link(cover),
          },
        ],
        renders: [
          {
            id: missingRenderId,
            version: 1,
            state: 'succeeded',
            resultId: missingOutput,
            createdAt: time('composition_renders.created_at'),
          },
        ],
      },
    ],
  });
  source.add('dramaProject', {
    ownerId,
    workflow: 'dialogue_v2',
    projectType: 'video',
    name: '另一部剧',
    aspectRatio: '16:9',
    creationMode: 'narration',
    visualStyle: 'legacy-style',
    language: 'zh',
    ...timestamps('projects'),
    cover: source.link(cover),
  });
  return {
    projectId,
    episodeId,
    shotId,
    subjectId,
    alternateSubjectId,
    result,
    compositionId,
    missingRenderId,
    missingOutput,
  };
}

function archiveVideos(source: Source, ownerId: string, legacyKey: Buffer) {
  const credential = 'created-for-local-migration-' + randomBytes(18).toString('hex');
  const provider = syntheticProvider(ownerId, legacyKey, credential);
  source.add('provider', {
    id: provider.id,
    ownerId,
    providerType: 'OneLink',
    baseUrl: 'https://api.onelinkai.cloud/v1',
    enabled: true,
    cipher: provider.cipher,
    ...timestamps('provider_configs'),
  });
  const groupId = source.add('materialGroup', {
    ownerId,
    type: 'LivenessFace',
    name: '旧认证组',
    upstreamGroupId: 'archived-fixture-group',
    ...timestamps('material_groups'),
  });
  const videos = Array.from({ length: 6 }, (_, i) => {
    const video = source.media(ownerId, 'archive-' + i + '.mp4', 'video/mp4');
    const sourceId = source.add('material', {
      ownerId,
      groupId,
      assetType: 'video',
      source: source.link(video.assetId, 'selection'),
      name: '存量视频',
      upstreamAssetId: 'archived-fixture-' + i,
      upstreamStatus: 'Active',
      ...timestamps('materials'),
    });
    return { ...video, sourceId };
  });
  const image = source.media(ownerId, 'material.png', 'image/png');
  const active = source.add('material', {
    ownerId,
    groupId,
    assetType: 'image',
    source: source.link(image.assetId, 'selection'),
    name: '认证素材',
    upstreamAssetId: 'retained-fixture-image',
    upstreamStatus: 'Active',
    ...timestamps('materials'),
  });
  const failed = source.add('material', {
    ownerId,
    groupId,
    assetType: 'image',
    source: source.link(
      source.media(ownerId, 'failed-material.png', 'image/png').assetId,
      'selection',
    ),
    name: '未通过的认证素材',
    upstreamAssetId: 'failed-fixture-image',
    upstreamStatus: 'Failed',
    ...timestamps('materials'),
  });
  return { credential, videos, materials: { active, failed } };
}

export async function rehearsalSource(old: Pool, root: string, snapshot: string, key: Buffer) {
  const source = migrationFixture();
  const ownerId = source.user({ displayId: 'mio-legacy-fixture' });
  const other = source.user({ isActive: false });
  const { completion, ...sourceSlot } = await workbench(source, ownerId, old);
  const workbenchOrigin = { domain: 'workbench', ...sourceSlot };
  const media = source.media(ownerId, 'shared.png', 'image/png');
  const alias = source.add('asset', {
    ownerId,
    storageObjectId: media.storageObjectId,
    isStarred: true,
  });
  const archived = archiveVideos(source, ownerId, key);
  const liveVideo = source.result(ownerId, {
    assetId: archived.videos[0]!.assetId,
    mediaType: 'video',
    source: workbenchOrigin,
    completedAt: time('creation_outputs.completed_at', completion.get('unknown')!, 'unknown'),
  });
  const late = source.result(ownerId, {
    assetId: alias,
    source: workbenchOrigin,
    completedAt: time(
      'creation_outputs.completed_at',
      completion.get('shanghai')!,
      'shanghai-naive',
    ),
  });
  const early = source.result(ownerId, {
    assetId: media.assetId,
    source: workbenchOrigin,
    completedAt: time('creation_outputs.completed_at', completion.get('utc')!, 'utc-naive'),
  });
  const deleted = source.media(ownerId, 'never-revive.png', 'image/png', { deleted: true });
  const tombstone = source.result(ownerId, { assetId: deleted.assetId, source: workbenchOrigin });
  source.result(ownerId, { state: 'failed', deleted: true, source: workbenchOrigin });
  source.result(ownerId, { mediaType: 'text', source: workbenchOrigin });
  source.result(ownerId, { state: 'unknown', source: workbenchOrigin });
  source.media(ownerId, 'unreferenced.png', 'image/png');
  source.media(ownerId, 'thumb.png', 'image/png', { derived: true });
  const orphan = source.file('fixture-private-path/undeclared.bin', 'synthetic-undeclared.bin');
  const missing = source.media(ownerId, 'missing-render.mp4', 'video/mp4', { missing: true });
  const canvasFile = source.media(ownerId, 'canvas-generated.png', 'image/png');
  const dramaFile = source.media(ownerId, 'drama-generated.png', 'image/png');
  const canvas = canvases(source, ownerId, media.assetId, canvasFile.assetId, archived.materials);
  const drama = projects(source, ownerId, alias, missing.assetId, dramaFile.assetId);
  for (const file of source.files) {
    const path = join(root, file.relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'synthetic-' + file.relativePath.split('/').at(-1));
  }
  await writeFile(snapshot, source.jsonl());
  return {
    ownerId,
    other,
    ...archived,
    media,
    alias,
    liveVideo,
    late,
    early,
    tombstone,
    orphan,
    canvas,
    drama,
    canvasFile,
    dramaFile,
    oldSources: source.rows,
    deletedAlias: deleted.assetId,
  };
}
