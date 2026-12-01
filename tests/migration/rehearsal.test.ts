import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Pool } from 'pg';
import { expect, onTestFinished, test } from 'vitest';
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
import { readMigrationInputs } from '../../scripts/service/legacy-migration/cli.ts';
import { runMigration } from '../../scripts/service/legacy-migration/load.ts';
import { reconcileMigration } from '../../scripts/service/legacy-migration/reconcile.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';
import { realGcSources } from './gc-sources-fixture.ts';
import { migrationFixture } from './load-fixture.ts';
import { rehearsalSource } from './rehearsal-fixture.ts';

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
  const library = createAssetLibraryService(
    new AssetLibraryStore(newPool(), {
      materials: true,
      derivatives: false,
      automaticDerivatives: false,
    }),
    objects,
    false,
  );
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
  const server = createServer((request, response) => {
    const path = request.url ?? '';
    const handler = path.startsWith('/api/v1/canvases')
      ? forCanvas
      : path.startsWith('/api/v1/drama')
        ? forDrama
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
