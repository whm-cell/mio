import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { Pool } from 'pg';
import { expect, onTestFinished, test, vi } from 'vitest';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { createAssetLibraryHandler } from '../../src/asset-library/http.ts';
import { createAssetLibraryService } from '../../src/asset-library/service.ts';
import { AssetLibraryStore } from '../../src/asset-library/store.ts';
import { createMediaAssetGc } from '../../src/assets/gc.ts';
import { createCanvasHandler } from '../../src/canvas/http.ts';
import { createCanvasService } from '../../src/canvas/service.ts';
import { CanvasStore } from '../../src/canvas/store.ts';
import { createDramaHandler } from '../../src/drama/http.ts';
import { createDramaService } from '../../src/drama/service.ts';
import { DramaStore } from '../../src/drama/store.ts';
import { createPersonalLibraryHandler } from '../../src/personal-library/http.ts';
import { readMigrationInputs } from '../../scripts/service/legacy-migration/cli.ts';
import { runMigration } from '../../scripts/service/legacy-migration/load.ts';
import { reconcileMigration } from '../../scripts/service/legacy-migration/reconcile.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';
import { realGcSources } from './gc-sources-fixture.ts';
import { migrationFixture } from './load-fixture.ts';
import { rehearsalSource } from './rehearsal-fixture.ts';
import { migrationFixture as sourceFixture, time } from './transform-fixtures.ts';

type Target = Awaited<ReturnType<typeof migrationFixture>>;
const sha = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');

async function serve(target: Target, ownerId: string, other: string) {
  let signature = 0;
  let oldest = 0;
  const unavailable = new Set<string>();
  const cos = createServer((request, response) => {
    const url = new URL(request.url!, 'https://cos.invalid');
    if (Number(url.searchParams.get('serial')) < oldest) return void response.writeHead(403).end();
    const bytes = unavailable.has(url.pathname.slice(1)) ? undefined : target.cos.bytes(url.href);
    if (!bytes) return void response.writeHead(404).end();
    response.writeHead(200).end(bytes);
  });
  const address = await listenLoopback(cos);
  const sign = (key: string) => `http://127.0.0.1:${address.port}/${key}?serial=${++signature}`;
  const objects = { ...target.cos.reader, originalUrl: sign, downloadUrl: sign };
  const newPool = () => new Pool({ connectionString: target.mediaURL });
  const dramaStore = new DramaStore(newPool(), async () => {});
  const canvasStore = new CanvasStore(newPool(), true, false);
  const libraryStore = new AssetLibraryStore(newPool(), {
    materials: true,
    derivatives: false,
    automaticDerivatives: false,
  });
  const library = createAssetLibraryService(libraryStore, objects, false);
  const drama = createDramaService(dramaStore);
  const origin = 'https://fixture.invalid';
  const identity = async (headers: Headers) => {
    const sessionId = headers.get('cookie') ?? 'owner';
    return { userId: sessionId === 'other' ? other : ownerId, sessionId };
  };
  const forCanvas = createCanvasHandler(
    createCanvasService(canvasStore, undefined, undefined, objects),
    identity,
    [origin],
  );
  const forDrama = createDramaHandler(drama, identity, [origin]);
  const forLibrary = createAssetLibraryHandler(library, identity, [origin]);
  const forPersonal = createPersonalLibraryHandler(libraryStore.personal, identity, [origin]);
  const server = createServer((request, response) => {
    const path = request.url ?? '';
    const handler = path.startsWith('/api/v1/canvases')
      ? forCanvas
      : path.startsWith('/api/v1/drama')
        ? forDrama
        : path.startsWith('/api/v1/personal-library')
          ? forPersonal
          : forLibrary;
    void handler(request, response);
  });
  const app = await listenLoopback(server);
  onTestFinished(async () => {
    await Promise.all(
      [server, cos].map((server) => new Promise<void>((done) => server.close(() => done()))),
    );
    await Promise.all([drama.close(), canvasStore.close(), library.close()]);
  });
  return {
    async request(path: string, data?: unknown, cookie = 'owner') {
      return fetch(`http://127.0.0.1:${app.port}${path}`, {
        ...(data === undefined ? {} : { method: 'POST', body: JSON.stringify(data) }),
        headers: { cookie, origin, 'content-type': 'application/json' },
      });
    },
    reader: objects,
    sign,
    expire() {
      oldest = signature + 1;
    },
    lose(key: string) {
      unavailable.add(key);
    },
  };
}

function reconcileCli(target: Target, snapshot: string, cold: string, mode = 'reconcile') {
  const { media, auth, providers } = target.targets;
  const result = spawnSync(
    process.execPath,
    ['scripts/service/legacy-migration/cli.ts', mode, snapshot, cold],
    {
      env: {
        MIO_LEGACY_MEDIA_DATABASE_URL: media.options.connectionString,
        MIO_LEGACY_AUTH_DATABASE_URL: auth.options.connectionString,
        MIO_LEGACY_PROVIDERS_DATABASE_URL: providers.options.connectionString,
      },
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe('');
  return { status: result.status, report: JSON.parse(result.stdout) };
}

test('replays real source files, reconciles native targets and reads projects and archive bytes after history removal', async () => {
  const target = await migrationFixture();
  const oldDb = await authDatabase();
  const old = new Pool({ connectionString: oldDb.url });
  onTestFinished(async () => {
    await old.end();
    await oldDb.close();
  });
  const root = join(target.targets.root, 'uploads');
  const snapshot = join(target.targets.root, 'source.jsonl');
  const cold = join(target.targets.root, 'cold-copy');
  const source = await rehearsalSource(old, root, snapshot, target.targets.legacyKey);
  await cp(root, cold, { recursive: true });
  const input = await readMigrationInputs(snapshot, root, undefined);
  let discoveryCalls = 0;
  const targets = {
    ...target.targets,
    root,
    modelTransport: async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.url).toBe('https://api.onelinkai.cloud/v1/models');
      expect(request.headers.get('authorization') === 'Bearer ' + source.credential).toBe(true);
      discoveryCalls++;
      return Response.json({ data: [{ id: 'fixture-model' }] });
    },
  };
  const first = await runMigration(input.plan, targets);
  expect(first.pending).toEqual([]);
  expect(first.writes).toMatchObject({ users: 2, history: 6, canvases: 9, materialArchive: 6 });
  const second = await runMigration(input.plan, targets);
  expect(Object.values(second.writes).every((n) => n === 0)).toBe(true);
  expect(Object.values(second.repairedMappings)).toEqual([0, 0, 0]);
  expect(second.media).toEqual({ uploaded: 0, reused: first.media.uploaded });

  const lines = (await readFile(snapshot, 'utf8')).split('\n');
  const index = lines.findIndex((line) => JSON.parse(line).kind === 'workbenchSession');
  expect(index).toBeGreaterThanOrEqual(0);
  const session = JSON.parse(lines[index]!) as { data: { id: string; name: string } };
  session.data.name += '（演练改名）';
  lines[index] = JSON.stringify(session);
  const changedSnapshot = join(target.targets.root, 'changed-source.jsonl');
  await writeFile(changedSnapshot, lines.join('\n'));
  const changed = await readMigrationInputs(changedSnapshot, root, undefined);
  expect(changed.records).toHaveLength(input.records.length);
  expect(
    changed.plan.sourceRecords
      .filter((fact, index) => fact.sourceDigest !== input.plan.sourceRecords[index]?.sourceDigest)
      .map(({ kind, sourceId }) => ({ kind, sourceId })),
  ).toEqual([{ kind: 'workbenchSession', sourceId: session.data.id }]);
  await expect(runMigration(changed.plan, targets)).rejects.toMatchObject({
    code: 'MIGRATION_INPUT_CONFLICT',
    kind: 'workbenchSession',
    sourceId: session.data.id,
  });
  expect(discoveryCalls).toBe(1);
  expect(target.cos.calls).toHaveLength(first.media.uploaded);
  expect(new Set(target.cos.calls).size).toBe(target.cos.calls.length);

  const result = await reconcileMigration(input, targets);
  expect(result.differences).toEqual([]);
  expect(result.ok).toBe(true);
  expect(result.source).toMatchObject({
    workbenchSession: 337,
    workbenchShot: 3172,
    canvasProject: 7,
    canvas: 9,
    dramaProject: 2,
    retiredCanvasDirectories: 3,
  });
  expect(result.recordedSourceRows).toMatchObject({ workbenchSession: 337, workbenchShot: 3172 });
  expect(result.native).toMatchObject({
    user: 2,
    provider: 1,
    canvasProject: 7,
    canvas: 9,
    dramaProject: 2,
    archivedVideos: 6,
    personalEntries: 0,
  });
  expect(result.placements).toMatchObject({
    history: 5,
    tombstones: 1,
    projectUploads: 14,
    certifiedMaterials: 8,
    residual: 7,
    mediaResidual: 5,
    excludedResults: 2,
    expected: 35,
    observed: 35,
  });
  expect(result.placements.exclusions.map(({ reason }) => reason)).toEqual([
    'FAILED',
    'TEXT_OUTPUT',
  ]);
  expect(result.files).toMatchObject({
    orphan: { count: 1, bytes: source.orphan.sizeBytes },
    missing: [{ sizeBytes: 22 }],
  });
  const cli = reconcileCli(target, snapshot, cold);
  expect(cli.status).toBe(0);
  expect(cli.report.differences).toEqual([]);
  expect(JSON.stringify(cli.report)).not.toMatch(
    /fixture-private-path|created-for-local-migration|archive-0\.mp4/,
  );
  process.stdout.write('M8_FULL_SNAPSHOT_CONFLICT=MIGRATION_INPUT_CONFLICT\n');
  process.stdout.write('M8_RECONCILIATION=' + JSON.stringify(cli.report) + '\n');
  const wrongExclusions = await reconcileMigration(
    {
      ...input,
      plan: {
        ...input.plan,
        report: {
          ...input.plan.report,
          placements: { ...input.plan.report.placements, excludedResults: 1 },
        },
      },
    },
    targets,
  );
  expect(wrongExclusions.differences).toContainEqual({
    code: 'SOURCE_EXCLUSION_COUNT_MISMATCH',
    kind: 'result',
  });
  const media = target.targets.media;
  const history = (
    await media.query<{ source_id: string; id: string; completed: string | null }>(
      `SELECT m.source_id,h.id,to_char(h.completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS completed
      FROM mio_asset_history h JOIN mio_legacy_migration_map m ON m.kind='history' AND m.target_id=h.id::text
      WHERE h.producer_kind='workbench' AND h.state='active' ORDER BY h.completed_at DESC NULLS LAST`,
    )
  ).rows;
  expect(history.map(({ source_id, completed }) => [source_id, completed])).toEqual([
    [source.late, '2026-09-19T05:05:06.654321Z'],
    [source.early, '2026-09-19T04:05:06.123456Z'],
    [source.liveVideo, null],
  ]);
  const rejected = await media.query('UPDATE mio_asset_history SET context_type=$1 WHERE id=$2', [
    'fixture-wrong-context',
    history[0]!.id,
  ]);
  expect(rejected.rowCount).toBe(1);
  const incorrect = await reconcileMigration(input, targets);
  expect(incorrect.differences).toContainEqual({
    kind: 'result',
    code: 'HISTORY_MISSING_OR_CHANGED',
    sourceId: source.late,
  });
  await media.query("UPDATE mio_asset_history SET context_type='workbench' WHERE id=$1", [
    history[0]!.id,
  ]);
  const extra = await media.query<{ id: string }>(
    `INSERT INTO mio_asset_history(owner_id,producer_kind,business_task_id,output_index,state,media_type,display_name,source_snapshot)
      VALUES($1,'workbench','unstamped-fixture-output',0,'purged','image','','{}') RETURNING id`,
    [source.ownerId],
  );
  expect((await reconcileMigration(input, targets)).differences).toContainEqual({
    kind: 'result',
    code: 'UNEXPECTED_HISTORY',
    sourceId: extra.rows[0]!.id,
  });
  await media.query('DELETE FROM mio_asset_history WHERE id=$1', [extra.rows[0]!.id]);
  const historyHolder = randomUUID();
  const conversationHolder = randomUUID();
  expect(
    (
      await media.query(
        `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      VALUES($1,$2,'history',$3),($1,$2,'conversation',$4)`,
        [source.ownerId, source.media.storageObjectId, historyHolder, conversationHolder],
      )
    ).rowCount,
  ).toBe(2);
  const extraHolders = await reconcileMigration(input, targets);
  expect(extraHolders.placements).toEqual(result.placements);
  expect(extraHolders.ok).toBe(false);
  expect(extraHolders.differences).toEqual(
    expect.arrayContaining([
      { code: 'UNEXPECTED_HISTORY_HOLDER', kind: 'history', sourceId: historyHolder },
      {
        code: 'UNEXPECTED_CONVERSATION_HOLDER',
        kind: 'conversation',
        sourceId: conversationHolder,
      },
    ]),
  );
  await media.query(
    `DELETE FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2
      AND ((holder_type='history' AND holder_id=$3) OR (holder_type='conversation' AND holder_id=$4))`,
    [source.ownerId, source.media.storageObjectId, historyHolder, conversationHolder],
  );
  await media.query("DELETE FROM mio_asset_holders WHERE holder_type=$1 AND holder_id='cover'", [
    'drama_project:' + source.drama.projectId,
  ]);
  const withoutHolder = await reconcileMigration(input, targets);
  expect(withoutHolder.ok).toBe(false);
  expect(withoutHolder.differences).toContainEqual({
    kind: 'drama_project',
    code: 'WORK_HOLDER_MISSING',
    sourceId: source.drama.projectId,
  });
  await media.query(
    "INSERT INTO mio_asset_holders(owner_id,holder_type,holder_id,asset_id) VALUES($1,$2,'cover',$3)",
    [source.ownerId, 'drama_project:' + source.drama.projectId, source.media.storageObjectId],
  );
  const { subjectId, projectId, alternateSubjectId, episodeId, shotId } = source.drama;
  const candidate = input.plan.dramaProjects
    .find(({ id }) => id === projectId)!
    .subjects.find(({ id }) => id === subjectId)!.candidates[0]!;
  const wrongOriginal = input.plan.materials.find(({ id }) => id === source.materials.failed)!;
  const file = input.plan.assets.find(({ id }) => id === wrongOriginal.sourceAssetId)!;
  await media.query('UPDATE mio_drama_subjects SET primary_candidate_id=NULL WHERE id=$1', [
    subjectId,
  ]);
  expect(
    (
      await media.query('UPDATE mio_drama_subject_candidates SET subject_id=$2 WHERE id=$1', [
        candidate.id,
        alternateSubjectId,
      ])
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await media.query(
        'DELETE FROM mio_drama_episode_subjects WHERE episode_id=$1 AND subject_id=$2',
        [episodeId, subjectId],
      )
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await media.query('DELETE FROM mio_drama_shot_subjects WHERE shot_id=$1 AND subject_id=$2', [
        shotId,
        subjectId,
      ])
    ).rowCount,
  ).toBe(1);
  expect(
    (await media.query('UPDATE mio_assets SET owner_id=$2 WHERE id=$1', [file.id, source.other]))
      .rowCount,
  ).toBe(1);
  const wrongGraph = await reconcileMigration(input, targets);
  expect(wrongGraph.ok).toBe(false);
  expect(wrongGraph.differences).toEqual(
    expect.arrayContaining([
      {
        code: 'NATIVE_ROW_MISSING_OR_CHANGED',
        kind: 'subjectCandidate',
        sourceId: candidate.sourceId,
      },
      { code: 'NATIVE_ROW_MISSING_OR_CHANGED', kind: 'episodeSubject', sourceId: subjectId },
      { code: 'NATIVE_ROW_MISSING_OR_CHANGED', kind: 'shotSubject', sourceId: shotId },
      { code: 'NATIVE_ASSET_ORIGINAL_MISMATCH', kind: 'storageObject', sourceId: file.sourceId },
      { code: 'MATERIAL_SOURCE_UNVERIFIED', kind: 'material', sourceId: wrongOriginal.sourceId },
    ]),
  );
  await media.query('UPDATE mio_drama_subject_candidates SET subject_id=$2 WHERE id=$1', [
    candidate.id,
    subjectId,
  ]);
  await media.query('UPDATE mio_drama_subjects SET primary_candidate_id=$2 WHERE id=$1', [
    subjectId,
    candidate.id,
  ]);
  await media.query(
    'INSERT INTO mio_drama_episode_subjects(owner_id,project_id,episode_id,subject_id) VALUES($1,$2,$3,$4)',
    [source.ownerId, projectId, episodeId, subjectId],
  );
  await media.query(
    'INSERT INTO mio_drama_shot_subjects(owner_id,project_id,shot_id,subject_id,position) VALUES($1,$2,$3,$4,0)',
    [source.ownerId, projectId, shotId, subjectId],
  );
  await media.query('UPDATE mio_assets SET owner_id=$2 WHERE id=$1', [file.id, source.ownerId]);
  await media.query(
    "INSERT INTO mio_asset_holders(owner_id,holder_type,holder_id,asset_id) VALUES($1,'material',$2,$3)",
    [source.ownerId, wrongOriginal.id, file.id],
  );
  const app = await serve(target, source.ownerId, source.other);
  const renderPath =
    '/api/v1/drama-compositions/' +
    source.drama.compositionId +
    '/renders/' +
    source.drama.missingRenderId;
  const actualRender = await app.request(renderPath);
  expect(actualRender.status).toBe(200);
  expect(await actualRender.json()).toMatchObject({
    state: 'succeeded',
    assetId: null,
    errorCode: 'RENDER_ORIGINAL_UNAVAILABLE',
    completedAt: null,
  });
  expect(
    (
      await media.query(
        'UPDATE mio_drama_composition_renders SET episode_id=gen_random_uuid() WHERE id=$1',
        [source.drama.missingRenderId],
      )
    ).rowCount,
  ).toBe(1);
  expect((await app.request(renderPath)).status).toBe(404);
  const wrongEpisode = await reconcileMigration(input, targets);
  expect(wrongEpisode.ok).toBe(false);
  expect(wrongEpisode.differences).toContainEqual({
    code: 'NATIVE_ROW_MISSING_OR_CHANGED',
    kind: 'render',
    sourceId: source.drama.missingRenderId,
  });
  await media.query('UPDATE mio_drama_composition_renders SET episode_id=$2 WHERE id=$1', [
    source.drama.missingRenderId,
    episodeId,
  ]);

  const unavailable = (
    await media.query(
      "SELECT payload FROM mio_legacy_migration_archive WHERE kind LIKE 'canvas-%-unavailable'",
    )
  ).rows;
  expect(unavailable).toHaveLength(3);
  expect(unavailable).toContainEqual({
    payload: expect.objectContaining({
      sourceId: source.canvas.unavailable,
      detail: expect.objectContaining({ materialId: source.materials.failed }),
    }),
  });
  expect(
    (
      await media.query(
        "SELECT current_result_id,output_version FROM mio_canvas_nodes WHERE canvas_id=$1 AND node_id='failed'",
        [source.canvas.canvasId],
      )
    ).rows,
  ).toEqual([{ current_result_id: null, output_version: 4 }]);
  const shot = {
    kind: 'business_reference',
    context: { type: 'drama_project', id: source.drama.projectId },
    positionId: `episode/${source.drama.episodeId}/shot-candidate/${source.drama.shotId}`,
    assetId: source.dramaFile.storageObjectId,
  };
  const canvas = {
    kind: 'business_reference',
    context: { type: 'canvas', id: source.canvas.canvasId },
    positionId: 'result:' + source.canvas.resultId,
    assetId: source.canvasFile.storageObjectId,
  };
  const paths = [shot, canvas];
  const resolve = (source: object, session?: string) =>
    app.request('/api/v1/downloads/resolve', { source }, session);
  const oldUrls = await Promise.all(
    paths.map(async (source) => {
      const response = await resolve(source);
      expect(response.status).toBe(200);
      return ((await response.json()) as { downloadUrl: string }).downloadUrl;
    }),
  );
  const workHistory = await media.query<{ target_id: string }>(
    "SELECT target_id FROM mio_legacy_migration_map WHERE kind='history' AND source_id=ANY($1::text[])",
    [[source.canvas.result, source.drama.result]],
  );
  const remove = await app.request('/api/v1/asset-history/deletions', {
    requestId: randomUUID(),
    historyIds: [
      ...workHistory.rows.map(({ target_id }) => target_id),
      ...history.map(({ id }) => id),
    ],
  });
  expect(remove.status).toBe(200);
  expect((await app.request('/api/v1/recycle-bin/empty', { requestId: randomUUID() })).status).toBe(
    200,
  );
  app.expire();
  for (const url of oldUrls) expect((await fetch(url)).status).toBe(403);
  expect(
    (
      await app.request(
        '/api/v1/drama-projects/' + source.drama.projectId + '/overview',
        undefined,
        'new-session',
      )
    ).status,
  ).toBe(200);
  expect(
    (await app.request('/api/v1/canvases/' + source.canvas.canvasId, undefined, 'new-session'))
      .status,
  ).toBe(200);
  for (const [source, name] of [
    [shot, 'drama-generated.png'],
    [canvas, 'canvas-generated.png'],
  ] as const) {
    const original = await readFile(join(cold, 'fixture-private-path', name));
    expect((await resolve(source, 'other')).status).toBe(404);
    const refreshed = await resolve(source, 'new-session');
    expect(refreshed.status).toBe(200);
    const fetched = await fetch(((await refreshed.json()) as { downloadUrl: string }).downloadUrl);
    expect(sha(new Uint8Array(await fetched.arrayBuffer()))).toBe(sha(original));
  }
  const { rows: archive } = await media.query<{
    payload: {
      sourceId: string;
      originals: { key: string; storageObjectId: string; sha256: string }[];
    };
  }>("SELECT payload FROM mio_legacy_migration_archive WHERE kind='material_video'");
  expect(archive).toHaveLength(6);
  const sharedVideo = source.videos[0]!;
  const saved = archive.find((row) => row.payload.sourceId === sharedVideo.sourceId)!.payload
    .originals[0]!;
  expect(saved.storageObjectId).toBe(sharedVideo.storageObjectId);
  expect(target.cos.calls.filter((key) => key === saved.key)).toHaveLength(1);
  const { sources } = await realGcSources(target);
  const gc = createMediaAssetGc(new AccountDomainStore(media), app.reader, sources, false);
  const claim = await gc.inspect(source.ownerId, sharedVideo.storageObjectId);
  expect(claim?.exactObjectKeys).toEqual([saved.key]);
  app.lose(saved.key);
  expect((await fetch(app.sign(saved.key))).status).toBe(404);
  const recovered = reconcileCli(target, snapshot, cold, 'archive-check');
  expect(recovered.status).toBe(0);
  expect(recovered.report).toMatchObject({ ok: true, archivedVideos: 6, verifiedColdOriginals: 6 });
  const declared = input.records.find(
    (record) => record.kind === 'storageObject' && record.data.id === saved.storageObjectId,
  );
  expect(declared?.kind).toBe('storageObject');
  if (declared?.kind !== 'storageObject') throw new Error('missing storage declaration');
  const coldFile = join(cold, declared.data.relativePath);
  expect(sha(await readFile(coldFile))).toBe(saved.sha256);
  await rm(coldFile);
  const missing = reconcileCli(target, snapshot, cold, 'archive-check');
  expect(missing.status).toBe(1);
  expect(missing.report.differences).toContainEqual({
    code: 'VIDEO_ARCHIVE_MISSING_OR_CHANGED',
    kind: 'material',
    sourceId: sharedVideo.sourceId,
  });
  process.stdout.write(
    `M8 reconciled ${result.placements.observed}/${result.placements.expected} placements, 337 sessions/3172 shots, 7 projects/9 canvases, 6 cold video originals; two native reopens verified bytes\n`,
  );
}, 30_000);

test('migrates workbench tabs and protects confirmed input identities through the history lifecycle', async () => {
  const target = await migrationFixture();
  const source = sourceFixture();
  const owner = source.user();
  const other = source.user();
  const sessionId = source.add('workbenchSession', {
    ownerId: owner,
    name: '旧会话',
  });
  const shotId = source.add('workbenchShot', {
    ownerId: owner,
    sessionId,
    name: '旧镜头',
  });
  const origin = { domain: 'workbench', sessionId, shotId };
  const root = join(target.targets.root, 'workbench-uploads');
  const snapshot = join(target.targets.root, 'workbench-source.jsonl');
  const refA = source.media(owner, 'original-reference.png', 'image/png');
  const refB = source.media(owner, 'alternate-reference.png', 'image/png');
  const alias = source.add('asset', { ownerId: owner, storageObjectId: refA.storageObjectId });
  const retiredModel = 'onelink:image:vendor/model-v1';
  const group = source.id();
  const completed = time('creation_outputs.completed_at', '2026-09-19T04:05:06.654321Z');
  const image0 = source.result(owner, {
    source: origin,
    businessTaskId: group,
    outputIndex: 0,
    assetId: source.media(owner, 'old-group-first.png', 'image/png').assetId,
    inputAssetIds: [refA.assetId, alias, refB.assetId, refA.assetId],
    modelRef: retiredModel,
    completedAt: completed,
  });
  const image1 = source.result(owner, {
    source: origin,
    businessTaskId: group,
    outputIndex: 1,
    assetId: source.media(owner, 'old-group-second.png', 'image/png').assetId,
    completedAt: completed,
  });
  const video = source.result(owner, {
    source: origin,
    mediaType: 'video',
    assetId: source.media(owner, 'old-video.mp4', 'video/mp4').assetId,
    completedAt: time('creation_outputs.completed_at', null, 'unknown'),
  });
  const voice = source.result(owner, {
    source: origin,
    mediaType: 'audio',
    transcript: '旧配音正文',
    assetId: source.media(owner, 'old-audio.mp3', 'audio/mpeg').assetId,
    completedAt: time('creation_outputs.completed_at', '2026-09-20T04:05:06.000000Z'),
  });
  const purgedInput = source.media(owner, 'unused-deleted-input.png', 'image/png');
  const deleted = source.result(owner, {
    source: origin,
    inputAssetIds: [purgedInput.assetId],
    assetId: source.media(owner, 'tombstone.png', 'image/png', { deleted: true }).assetId,
  });
  const detachedInput = source.media(owner, 'detached-reference.png', 'image/png');
  const missing = source.result(owner, {
    source: origin,
    inputAssetIds: [detachedInput.assetId],
    assetId: source.media(owner, 'missing.png', 'image/png', { missing: true }).assetId,
  });
  source.result(owner, {
    assetId: source.media(owner, 'outside-workbench.png', 'image/png').assetId,
  });
  for (const file of source.files) {
    const local = join(root, file.relativePath);
    await mkdir(dirname(local), { recursive: true });
    await writeFile(local, 'synthetic-' + file.relativePath.split('/').at(-1));
  }
  const snapshotText = source.jsonl();
  await writeFile(snapshot, snapshotText);
  const input = await readMigrationInputs(snapshot, root, undefined);
  const deps = { ...target.targets, root };
  const { media, providers } = deps;
  const first = await runMigration(input.plan, deps);
  expect(first.pending).toEqual([]);
  expect(first.writes.history).toBe(6);
  expect(first.media.uploaded).toBe(7);
  const replayed = await runMigration(input.plan, deps);
  expect(Object.values(replayed.writes).every((count) => count === 0)).toBe(true);
  expect(replayed.media).toEqual({ uploaded: 0, reused: 7 });
  const altered = source.rows.find(({ data }) => data.id === image0)!;
  altered.data.inputAssetIds = [refB.assetId, refA.assetId];
  const changedSnapshot = join(target.targets.root, 'workbench-altered.jsonl');
  await writeFile(changedSnapshot, source.jsonl());
  const changed = await readMigrationInputs(changedSnapshot, root, undefined);
  await expect(runMigration(changed.plan, deps)).rejects.toMatchObject({
    code: 'MIGRATION_INPUT_CONFLICT',
    kind: 'result',
    sourceId: image0,
  });
  expect(target.cos.calls).toHaveLength(7);

  const historyRow = (sourceId: string) =>
    input.plan.history.find((item) => item.sourceId === sourceId)!;
  const expectedInputIds = [refA, refB].map(
    ({ storageObjectId }) =>
      input.plan.assets.find((asset) => asset.sourceId === storageObjectId)!.id,
  );
  const oldest = historyRow(image0);
  const tombstone = historyRow(deleted);
  expect(oldest).toMatchObject({ inputAssetIds: expectedInputIds });
  const copiedFiles = input.plan.assets.map(({ sourceId }) => sourceId);
  expect(copiedFiles).not.toContain(purgedInput.storageObjectId);
  expect(copiedFiles).not.toContain(detachedInput.storageObjectId);
  expect((await providers.query('SELECT 1 FROM mio_provider_models')).rowCount).toBe(0);
  const good = await reconcileMigration(input, deps);
  expect(good.differences).toEqual([]);
  expect(good.native).toMatchObject({ personalEntries: 0, historyInput: 2 });
  expect(good.placements).toMatchObject({
    expected: 9,
    observed: 9,
    history: 5,
    tombstones: 1,
    residual: 3,
  });
  expect(input.plan.report.residuals).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: 'FILE_MISSING', sourceKind: 'result', sourceId: missing }),
      { code: 'UNCLASSIFIED_ASSET_ALIAS', sourceKind: 'asset', sourceId: purgedInput.assetId },
      { code: 'UNCLASSIFIED_ASSET_ALIAS', sourceKind: 'asset', sourceId: detachedInput.assetId },
    ]),
  );
  const outsideOwner = randomUUID();
  const unscopedAsset = randomUUID();
  const unscopedHistory = randomUUID();
  await media.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      VALUES($1::uuid,$2,'normal.png','image/png',12,'mio/staging/'||$1::uuid,'mio/raw/'||$1::uuid||'/'||$1::uuid,'ready',now())`,
    [unscopedAsset, outsideOwner],
  );
  const addUnrelatedHistory = (id: string, ownerId: string, assetId: string) =>
    media.query(
      `INSERT INTO mio_asset_history(id,owner_id,producer_kind,business_task_id,output_index,asset_id,
        media_type,state,display_name,source_snapshot,context_type)
        VALUES($1,$2,'workbench','unrelated',0,$3,'image','active','normal.png','{}','workbench')`,
      [id, ownerId, assetId],
    );
  await addUnrelatedHistory(unscopedHistory, outsideOwner, unscopedAsset);
  const addHolder = (ownerId: string, assetId: string, holderId: string) =>
    media.query(
      "INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id) VALUES($1,$2,'history_input',$3)",
      [ownerId, assetId, holderId],
    );
  const dropHolder = (ownerId: string, assetId: string, holderId: string) =>
    media.query(
      "DELETE FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2 AND holder_type='history_input' AND holder_id=$3",
      [ownerId, assetId, holderId],
    );
  await addHolder(outsideOwner, unscopedAsset, unscopedHistory);
  expect((await reconcileMigration(input, deps)).differences).toEqual([]);
  const otherHistory = randomUUID();
  await addUnrelatedHistory(otherHistory, owner, expectedInputIds[0]!);
  await addHolder(owner, expectedInputIds[0]!, otherHistory);
  // Existing M8 freeze detects the extra history itself. Its valid hold is not an orphan.
  expect((await reconcileMigration(input, deps)).differences).toEqual([
    { code: 'UNEXPECTED_HISTORY', kind: 'result', sourceId: otherHistory },
  ]);
  await dropHolder(owner, expectedInputIds[0]!, otherHistory);
  await media.query('DELETE FROM mio_asset_history WHERE id=$1', [otherHistory]);
  await dropHolder(owner, expectedInputIds[0]!, oldest.id);
  await addHolder(outsideOwner, unscopedAsset, oldest.id);
  const wrong = await reconcileMigration(input, deps);
  expect(wrong.native.historyInput).toBe(1);
  expect(wrong.differences).toEqual([
    { code: 'HISTORY_INPUT_HOLDER_MISSING', kind: 'history_input', sourceId: image0 },
    { code: 'UNEXPECTED_HISTORY_INPUT_HOLDER', kind: 'history_input', sourceId: oldest.id },
  ]);
  await dropHolder(outsideOwner, unscopedAsset, oldest.id);
  await addHolder(owner, expectedInputIds[0]!, oldest.id);
  await addHolder(owner, expectedInputIds[0]!, tombstone.id);
  expect((await reconcileMigration(input, deps)).differences).toEqual([
    { code: 'UNEXPECTED_HISTORY_INPUT_HOLDER', kind: 'history_input', sourceId: tombstone.id },
  ]);
  await dropHolder(owner, expectedInputIds[0]!, tombstone.id);
  const orphanHold = randomUUID();
  await addHolder(owner, expectedInputIds[0]!, orphanHold);
  const withOrphan = await reconcileMigration(input, deps);
  expect(withOrphan.native.historyInput).toBe(2);
  expect(withOrphan.differences).toEqual([
    { code: 'UNEXPECTED_HISTORY_INPUT_HOLDER', kind: 'history_input', sourceId: orphanHold },
  ]);
  await dropHolder(owner, expectedInputIds[0]!, oldest.id);
  expect((await reconcileMigration(input, deps)).differences).toEqual([
    { code: 'HISTORY_INPUT_HOLDER_MISSING', kind: 'history_input', sourceId: image0 },
    { code: 'UNEXPECTED_HISTORY_INPUT_HOLDER', kind: 'history_input', sourceId: orphanHold },
  ]);
  await dropHolder(owner, expectedInputIds[0]!, orphanHold);
  await addHolder(owner, expectedInputIds[0]!, oldest.id);
  const privateHolder = 'fixture-private-path/orphaned-reference.png';
  await addHolder(owner, expectedInputIds[0]!, privateHolder);
  const redacted = await reconcileMigration(input, deps);
  expect(redacted.differences).toEqual([
    { code: 'UNEXPECTED_HISTORY_INPUT_HOLDER', kind: 'history_input' },
  ]);
  expect(JSON.stringify(redacted)).not.toContain(privateHolder);
  await dropHolder(owner, expectedInputIds[0]!, privateHolder);

  const app = await serve(target, owner, other);
  const history = '/api/v1/asset-history?source=workbench';
  const tabs = await app.request(history);
  expect(tabs.status).toBe(200);
  const { items } = await tabs.json();
  const { rows: nativeRows } = await media.query<{
    id: string;
    source_id: string | null;
    state: string;
  }>(
    `SELECT h.id,m.source_id,h.state FROM mio_asset_history h
      LEFT JOIN mio_legacy_migration_map m ON m.kind='history' AND m.target_id=h.id::text
      WHERE h.owner_id=$1 AND h.producer_kind='workbench'
      ORDER BY h.completed_at DESC NULLS LAST,h.history_seq DESC`,
    [owner],
  );
  const activeRows = nativeRows.filter(({ state }) => state === 'active');
  expect(items.map(({ historyId }: { historyId: string }) => historyId)).toEqual(
    activeRows.map(({ id }) => id),
  );
  expect(activeRows.map(({ source_id }) => source_id)).toEqual([voice, image0, image1, video]);
  const successfulSource = new Set(
    input.records.flatMap(({ kind, data }) =>
      kind === 'result' &&
      data.state === 'succeeded' &&
      data.source.domain === 'workbench' &&
      data.mediaType !== 'text'
        ? [data.id]
        : [],
    ),
  );
  const purgedSources = nativeRows
    .filter(({ state }) => state === 'purged')
    .map((row) => row.source_id);
  expect(purgedSources).toEqual([deleted]);
  const residualSources = new Set(
    good.residuals
      .filter(
        ({ sourceKind, sourceId }) => sourceKind === 'result' && successfulSource.has(sourceId),
      )
      .map(({ sourceId }) => sourceId),
  );
  const observed = [
    ...activeRows.map(({ source_id }) => source_id),
    ...purgedSources,
    ...residualSources,
  ];
  expect(new Set(observed).size).toBe(observed.length);
  expect(new Set(observed)).toEqual(successfulSource);
  const workbenchPlacements = {
    successful: successfulSource.size,
    active: activeRows.length,
    purged: purgedSources.length,
    residual: residualSources.size,
  };
  expect(workbenchPlacements).toEqual({ successful: 6, active: 4, purged: 1, residual: 1 });
  expect(items.map(({ completedAt }: { completedAt: string | null }) => completedAt)).toEqual([
    '2026-09-20T04:05:06.000000Z',
    '2026-09-19T04:05:06.654321Z',
    '2026-09-19T04:05:06.654321Z',
    null,
  ]);
  const images = await app.request(history + '&mediaType=image&limit=1').then((r) => r.json());
  expect(images.items).toMatchObject([
    {
      taskId: group,
      outputIndex: 0,
      sourceDeleted: true,
      sourceSnapshot: {
        sessionId,
        sessionName: '旧会话',
        shotId,
        shotName: '旧镜头',
        modelRef: retiredModel,
        inputAssetIds: expectedInputIds,
      },
    },
  ]);
  const nextImage = await app
    .request(history + '&mediaType=image&cursor=' + encodeURIComponent(images.nextCursor))
    .then((r) => r.json());
  expect(nextImage.items).toMatchObject([{ taskId: group, outputIndex: 1, sourceDeleted: true }]);
  expect(nextImage.items[0].sourceSnapshot).not.toHaveProperty('modelRef');
  expect(
    (await app.request(history + '&mediaType=video').then((r) => r.json())).items,
  ).toMatchObject([{ historyId: historyRow(video).id, completedAt: null }]);
  expect(
    (await app.request(history + '&mediaType=audio').then((r) => r.json())).items,
  ).toMatchObject([{ historyId: historyRow(voice).id, transcript: '旧配音正文' }]);
  const personal = await app.request('/api/v1/personal-library/nodes');
  expect(personal.status).toBe(200);
  expect(await personal.json()).toMatchObject({ items: [] });

  const resolve = (cookie?: string) =>
    app.request(
      '/api/v1/assets/resolve',
      {
        historyId: oldest.id,
        assetIds: expectedInputIds,
      },
      cookie,
    );
  const available = await resolve();
  expect(available.status).toBe(200);
  const signed = (await available.json()) as {
    assets: { assetId: string; available: boolean; originalUrl: string }[];
  };
  expect(signed).toMatchObject({
    assets: expectedInputIds.map((assetId) => ({ assetId, available: true })),
  });
  const originalBytes = await Promise.all(
    signed.assets.map(async ({ originalUrl }) => {
      const response = await fetch(originalUrl);
      expect(response.status).toBe(200);
      return response.text();
    }),
  );
  expect(originalBytes).toEqual([
    'synthetic-original-reference.png',
    'synthetic-alternate-reference.png',
  ]);
  const unavailable = {
    assets: expectedInputIds.map((assetId) => ({ assetId, available: false })),
  };
  expect(await resolve('other').then((r) => r.json())).toMatchObject(unavailable);
  const remove = vi.spyOn(app.reader, 'delete');
  const gc = createMediaAssetGc(new AccountDomainStore(media), app.reader, [], false);
  const inputGc = async () => {
    const { observations } = await gc.scan();
    return expectedInputIds.map(
      (id) => observations.find(({ assetId }) => assetId === id)?.outcome,
    );
  };
  expect(await inputGc()).toEqual(['held', 'held']);
  const deletion = await app.request('/api/v1/asset-history/deletions', {
    requestId: randomUUID(),
    historyIds: [oldest.id],
  });
  expect(deletion.status).toBe(200);
  const { recycleBatchId } = (await deletion.json()).items[0];
  expect(await resolve().then((r) => r.json())).toMatchObject(unavailable);
  const recycledInputs = await inputGc();
  expect(recycledInputs).toEqual(['held', 'held']);
  expect(
    (
      await app.request('/api/v1/recycle-bin/purges', {
        requestId: randomUUID(),
        batchIds: [recycleBatchId],
      })
    ).status,
  ).toBe(200);
  expect(await resolve().then((r) => r.json())).toMatchObject(unavailable);
  const releasedInputs = await inputGc();
  expect(releasedInputs).toEqual(['candidate', 'candidate']);
  expect(remove).not.toHaveBeenCalled();
  expect(
    (
      await media.query(
        "SELECT 1 FROM mio_asset_holders WHERE holder_type='history_input' AND holder_id=ANY($1::text[])",
        [[oldest.id, tombstone.id]],
      )
    ).rowCount,
  ).toBe(0);
  const afterPurge = await runMigration(input.plan, deps);
  expect(Object.values(afterPurge.writes).every((count) => count === 0)).toBe(true);
  expect(
    (
      await media.query('SELECT state FROM mio_asset_history WHERE id IN ($1,$2)', [
        oldest.id,
        tombstone.id,
      ])
    ).rows,
  ).toEqual([{ state: 'purged' }, { state: 'purged' }]);
  expect(target.cos.calls).toHaveLength(7);
  process.stdout.write(
    'M7_WORKBENCH=' +
      JSON.stringify({
        snapshotSha256: sha(Buffer.from(snapshotText)),
        workbench: workbenchPlacements,
        reconciliation: good.placements,
        inputs: {
          migrated: good.native.historyInput,
          protectedWhenRecycled: recycledInputs.filter((state) => state === 'held').length,
          releasedWhenPurged: releasedInputs.filter((state) => state === 'candidate').length,
        },
        actualDeletes: remove.mock.calls.length,
      }) +
      '\n',
  );
}, 30_000);
