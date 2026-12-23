import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { DramaTaskRunner } from '../../src/drama/task-runner.ts';
import { dramaFixture } from './fixture.ts';
import {
  episodeDraft,
  episodeOutlines,
  promptMessages,
  queueEpisodeBodies,
  scriptBlueprint,
} from './script-plan-fixture.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { accountClosureTables } from '../../src/account-deletion/domain-schema.ts';
import { releaseDeletedAccountHolds } from '../../src/assets/account-deletion.ts';
import { deleteDramaAccount } from '../../src/drama/account-deletion.ts';
import type { OperationRow, ProjectRow, WorkspaceRow } from '../../src/drama/contracts.ts';
import type {
  EpisodeRegeneratePlan,
  ScriptResplitPlan,
  StructureRow,
  TaskRow,
} from '../../src/drama/script-contracts.ts';
import {
  storyboardHeaders,
  storyboardShotRow,
  storyboardWorkbook,
  wordDocument,
} from './import-formats-fixture.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
beforeAll(async () => {
  f = await dramaFixture({ imports: true, dialogue: true });
}, 45_000);
afterAll(async () => {
  await f?.close();
});

const call = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
  f.api(path, body, f.owner.cookie, method);

async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json() as Promise<T>;
}

async function project(name = '导入项目', actor = f.owner) {
  const row = await json<ProjectRow>(
    await f.api(
      '/api/v1/drama-projects',
      {
        requestId: randomUUID(),
        name,
        aspectRatio: '16:9',
        creationMode: 'dialogue',
        visualStyle: '水彩',
      },
      actor.cookie,
    ),
    201,
  );
  return { ...row, path: '/api/v1/drama-projects/' + row.id };
}

type Source = {
  id: string;
  assetId: string;
  kind: 'upload' | 'xlsx_import';
  filename: string;
  summary: { textBytes: number } | { episodeCount: number; shotCount: number };
};
type Workspace = WorkspaceRow & { sources: Source[] };
type UploadedScript = WorkspaceRow & { source: Source };

it.each([false, true])('claims a project source once (leased %s)', async (leased) => {
  const p = await project();
  const sibling = await project('另一项目');
  f.objects.readMedia.mockClear();
  const route = p.path + '/script/sources';
  const assetId = await f.uploadOriginal(
    '序章.txt',
    'text/plain',
    Buffer.from('第一场：雨夜'),
    f.owner,
    true,
    leased,
  );
  const input = { requestId: randomUUID(), baseRevision: 1, assetId };
  const resolve = (context: Record<string, string> = {}, cookie = f.owner.cookie) =>
    f.api('/api/v1/assets/resolve', { assetIds: [assetId], ...context }, cookie);
  const unavailable = { assets: [{ assetId, available: false }], materials: [] };
  expect(await json(await resolve({ dramaProjectId: p.id }))).toEqual(unavailable);
  expect(await json(await f.api(route, input, f.other.cookie), 404)).toMatchObject({
    error: { code: 'PROJECT_NOT_FOUND' },
  });
  const foreign = await f.uploadOriginal(
    '别人的.txt',
    'text/plain',
    Buffer.from('private'),
    f.other,
  );
  expect(await json(await call(route, { ...input, assetId: foreign }), 404)).toMatchObject({
    error: { code: 'ASSET_NOT_FOUND' },
  });
  expect(await json(await call(route, { ...input, filename: 'forged.txt' }), 400)).toMatchObject({
    error: { code: 'BODY_INVALID' },
  });
  expect(f.objects.readMedia).not.toHaveBeenCalled();
  const saved = await json<UploadedScript>(await call(route, input), 201);
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM mio_asset_holders WHERE asset_id=$1 AND holder_type='upload_lease'",
        [assetId],
      )
    ).rowCount,
  ).toBe(0);
  expect(saved).toMatchObject({
    stage: 'draft',
    revision: 2,
    text: '第一场：雨夜',
    source: {
      assetId,
      kind: 'upload',
      filename: '序章.txt',
      summary: { textBytes: Buffer.byteLength('第一场：雨夜') },
    },
  });
  expect(await json(await call(route, input), 201)).toEqual(saved);
  expect(await json(await call(route, { ...input, assetId: foreign }), 409)).toMatchObject({
    error: { code: 'REQUEST_CONFLICT' },
  });
  expect(await json(await call(route, { ...input, requestId: randomUUID() }), 409)).toMatchObject({
    error: { code: 'REVISION_CONFLICT' },
  });
  expect(
    await json(
      await call(sibling.path + '/script/sources', { ...input, requestId: randomUUID() }),
      404,
    ),
  ).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
  expect(f.objects.readMedia).toHaveBeenCalledTimes(1);
  expect(f.objects.readMedia.mock.calls[0]).toEqual([
    expect.stringMatching(new RegExp('/' + assetId + '/')),
    expect.any(String),
    Buffer.byteLength('第一场：雨夜'),
    expect.any(AbortSignal),
  ]);
  expect((await json<Workspace>(await call(p.path + '/script'))).sources).toEqual([saved.source]);
  expect(await json(await f.api('/api/v1/asset-history', undefined, f.owner.cookie))).toMatchObject(
    { items: [] },
  );
  expect(
    (await f.pool.query('SELECT asset_id FROM mio_personal_items WHERE asset_id=$1', [assetId]))
      .rowCount,
  ).toBe(0);
  expect(
    (
      await f.pool.query(
        'SELECT holder_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 AND asset_id=$3',
        [f.owner.userId, 'drama_project:' + p.id, assetId],
      )
    ).rows,
  ).toEqual([{ holder_id: 'source/' + saved.source.id }]);
  expect(
    (
      await f.pool.query(
        'SELECT source,revision,text FROM mio_drama_script_revisions WHERE project_id=$1',
        [p.id],
      )
    ).rows,
  ).toEqual([{ source: 'upload', revision: 2, text: '第一场：雨夜' }]);

  expect(await json(await resolve())).toEqual(unavailable);
  expect(await json(await resolve({ canvasId: p.id }))).toEqual(unavailable);
  expect(await json(await resolve({ dramaProjectId: sibling.id }))).toEqual(unavailable);
  expect(await json(await resolve({ dramaProjectId: p.id }, f.other.cookie))).toEqual(unavailable);
  await f.pool.query(
    `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
    VALUES($1,$2,$3,'cover'),($1,$2,$4,'source/fixture')`,
    [f.owner.userId, assetId, 'drama_project:' + sibling.id, 'canvas:' + p.id],
  );
  expect(await json(await resolve({ dramaProjectId: sibling.id }))).toEqual(unavailable);
  expect(await json(await resolve({ canvasId: p.id }))).toEqual(unavailable);
  await f.pool.query(
    'DELETE FROM mio_asset_holders WHERE asset_id=$1 AND holder_type=ANY($2::text[])',
    [assetId, ['drama_project:' + sibling.id, 'canvas:' + p.id]],
  );
  const available = expect.objectContaining({
    assets: [
      expect.objectContaining({
        assetId,
        available: true,
        contentType: 'text/plain',
        downloadUrl: expect.stringMatching(new RegExp('/' + assetId + '/.*[?]attachment$')),
      }),
    ],
  });
  expect(await json(await resolve({ dramaProjectId: p.id }))).toEqual(available);
  await json(await call(p.path, { baseRevision: 1 }, 'DELETE'));
  expect(await json(await resolve({ dramaProjectId: p.id }))).toEqual(available);
  expect(
    await json(await call(route, { ...input, requestId: randomUUID(), baseRevision: 2 }), 409),
  ).toMatchObject({ error: { code: 'PROJECT_ARCHIVED' } });
});

const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
type ImportedWorkbook = UploadedScript & {
  episodes: {
    episodeId: string;
    episodeNumber: number;
    title: string;
    storyboardSetId: string;
    version: number;
    shotCount: number;
  }[];
};

function row(number: number, description: string, duration: string = '4s') {
  return [number, description, ...storyboardShotRow.slice(2, 9), duration];
}

it.each([
  { description: '请输入', message: '项目级导入须有 1 至 200 张有效工作表' },
  { description: '小雨回头', message: '第 1 张工作表第 2 行的景别仍是模板占位内容' },
])('项目级分镜导入返回“$message”且不改变工作区和分集', async ({ description, message }) => {
  const p = await project('分镜模板');
  const templateRow = [
    1,
    '请输入',
    '请从括号中选择填入（全景、中景、近景、特写）',
    '请从括号中选择填入（固定镜头、跟拍镜头、环绕镜头、缓推镜头、缓拉镜头、左摇镜头、右摇镜头、左移镜头、右移镜头、上升镜头、下降镜头）',
    '请从括号中选择填入（平视拍摄、仰视拍摄、俯视拍摄、左侧45度拍摄、右侧45度拍摄、正面视角拍摄、背面视角拍摄、侧面视角拍摄、过肩镜头拍摄、主观镜头拍摄）',
    '请从括号中选择填入（三分法构图、中心构图、前景构图、对角线构图、对称构图、框架构图、三角形构图、留白构图、引导线构图）',
    '请输入',
    '请输入',
    '旁白：\u00a0内容\n角色A：内容\n角色B：内容',
    '5s',
  ];
  const firstRow = [...templateRow];
  firstRow[1] = description;
  const workbook = storyboardWorkbook(
    [
      { name: '01.单集名称', rows: [storyboardHeaders, firstRow] },
      { name: '02.单集名称', rows: [storyboardHeaders, templateRow] },
    ],
    'shared',
  );
  const assetId = await f.uploadOriginal('分镜模板.xlsx', xlsx, workbook);
  const workspace = await json(await call(p.path + '/script'));
  const episodes = await json(await call(p.path + '/episodes'));
  const response = await call(p.path + '/storyboard-imports', {
    requestId: randomUUID(),
    baseRevision: 1,
    assetId,
  });
  expect(await json(response, 400)).toMatchObject({ error: { code: 'IMPORT_INVALID', message } });
  expect(await json(await call(p.path + '/script'))).toEqual(workspace);
  expect(await json(await call(p.path + '/episodes'))).toEqual(episodes);
});

it('writes published structure, matched episodes and ordered versioned shots atomically, then copies current versions and source ownership', async () => {
  const p = await project('多集导入');
  const route = p.path + '/storyboard-imports';
  const workbook = storyboardWorkbook(
    [
      { name: '02.相遇', rows: [storyboardHeaders, row(7, '前镜'), row(3, '后镜')] },
      { name: '01.序章', rows: [storyboardHeaders, storyboardShotRow] },
    ],
    'shared',
  );
  const assetId = await f.uploadOriginal('分镜.xlsx', xlsx, workbook, f.owner, true, true);
  const input = { requestId: randomUUID(), baseRevision: 1, assetId };
  const malformedAsset = await f.uploadOriginal(
    '不合格分镜.xlsx',
    xlsx,
    storyboardWorkbook([
      { name: '01.有效', rows: [storyboardHeaders, storyboardShotRow] },
      { name: '02.无效', rows: [storyboardHeaders, row(1, '时长无效', '3s')] },
    ]),
  );
  const before = await json(await call(p.path + '/script'));
  await json(await call(route, { ...input, assetId: malformedAsset }), 400);
  expect(await json(await call(p.path + '/script'))).toEqual(before);
  expect(await json(await call(p.path + '/episodes'))).toEqual({ items: [] });

  // Fail after sources, holds, episodes and sets have all been inserted.
  await f.pool.query(`CREATE FUNCTION fixture_fail_shot() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.shot_number=3 THEN RAISE EXCEPTION 'fixture_shot_write_failed'; END IF;
    RETURN NEW; END $$;
    CREATE TRIGGER fixture_fail_shot BEFORE INSERT ON mio_drama_shots
      FOR EACH ROW EXECUTE FUNCTION fixture_fail_shot()`);
  const reads = f.objects.readMedia.mock.calls.length;
  try {
    expect(await json(await call(route, input), 503)).toMatchObject({
      error: { code: 'DRAMA_UNAVAILABLE' },
    });
    expect(f.objects.readMedia).toHaveBeenCalledTimes(reads + 1);
    expect(await json(await call(p.path + '/script'))).toEqual(before);
    expect(await json(await call(p.path + '/episodes'))).toEqual({ items: [] });
    const rows = (
      await f.pool.query(
        `SELECT
          (SELECT count(*)::int FROM mio_drama_script_sources WHERE project_id=$1) AS sources,
          (SELECT count(*)::int FROM mio_drama_script_revisions WHERE project_id=$1) AS revisions,
          (SELECT count(*)::int FROM mio_drama_structures WHERE project_id=$1) AS structures,
          (SELECT count(*)::int FROM mio_drama_storyboard_sets WHERE project_id=$1) AS sets,
          (SELECT count(*)::int FROM mio_drama_shots WHERE project_id=$1) AS shots,
          (SELECT count(*)::int FROM mio_asset_holders WHERE holder_type=$2) AS holders,
          (SELECT count(*)::int FROM mio_drama_requests WHERE request_id=$3) AS receipts`,
        [p.id, 'drama_project:' + p.id, input.requestId],
      )
    ).rows;
    expect(rows).toEqual([
      {
        sources: 0,
        revisions: 0,
        structures: 0,
        sets: 0,
        shots: 0,
        holders: 0,
        receipts: 0,
      },
    ]);
  } finally {
    await f.pool.query('DROP TRIGGER fixture_fail_shot ON mio_drama_shots');
    await f.pool.query('DROP FUNCTION fixture_fail_shot()');
  }

  const imported = await json<ImportedWorkbook>(await call(route, input), 201);
  expect(imported).toMatchObject({
    stage: 'published',
    revision: 2,
    text: '',
    source: {
      assetId,
      kind: 'xlsx_import',
      filename: '分镜.xlsx',
      summary: { episodeCount: 2, shotCount: 3 },
    },
    episodes: [
      { episodeNumber: 2, title: '相遇', version: 1, shotCount: 2 },
      { episodeNumber: 1, title: '序章', version: 1, shotCount: 1 },
    ],
  });
  expect(await json(await call(route, input), 201)).toEqual(imported);
  expect(f.objects.readMedia).toHaveBeenCalledTimes(reads + 2);
  const first = imported.episodes[0]!;
  const second = imported.episodes[1]!;
  const structure = await json<{
    publishedRevision: number;
    publishedData: { items: { itemId: string; title: string; text: string }[] };
  }>(await call(p.path + '/script/structure'));
  expect(structure).toMatchObject({
    publishedRevision: 2,
    publishedData: {
      schema: 'mio.drama.structure.v1',
      scriptDesign: { storySynopsis: '', storyBackground: '', worldSetting: '', coreConflict: '' },
      subjects: [],
      items: [
        {
          title: '相遇',
          text: '前镜\n小雨：到了\n\n后镜\n小雨：到了',
          keyPlotPoints: [],
          characters: [],
          scenes: [],
          props: [],
          cliffhanger: '',
        },
        { title: '序章', text: '小雨站在路口\n小雨：到了' },
      ],
    },
  });
  expect(await json(await call(p.path + '/episodes'))).toMatchObject({
    items: [
      {
        id: second.episodeId,
        itemId: structure.publishedData.items[1]!.itemId,
        status: 'storyboarded',
      },
      {
        id: first.episodeId,
        itemId: structure.publishedData.items[0]!.itemId,
        status: 'storyboarded',
      },
    ],
  });
  const listShots = async (setId: string) =>
    (
      await f.pool.query(
        `SELECT id,sort_order,shot_number,description,framing,camera_motion,angle,composition,lighting,
        ambient_sound,dialogues,duration_seconds FROM mio_drama_shots WHERE set_id=$1 ORDER BY sort_order`,
        [setId],
      )
    ).rows;
  const originalShots = await listShots(first.storyboardSetId);
  expect(originalShots).toMatchObject([
    {
      sort_order: 0,
      shot_number: 7,
      description: '前镜',
      framing: '中景',
      camera_motion: '固定机位',
      angle: '平视拍摄',
      composition: '中心构图',
      lighting: '路灯',
      ambient_sound: '风声',
      dialogues: [{ speaker: '小雨', text: '到了' }],
      duration_seconds: 4,
    },
    { sort_order: 1, shot_number: 3, description: '后镜' },
  ]);
  const oldShotAsset = await f.asset();
  const activeShotAsset = await f.asset();
  await json(
    await call('/api/v1/drama-shots/' + originalShots[0]!.id + '/candidates', {
      requestId: randomUUID(),
      baseRevision: 1,
      assetId: oldShotAsset,
      mediaType: 'image',
      source: 'project_upload',
    }),
    201,
  );
  const replacement = await f.uploadOriginal(
    '修订分镜.xlsx',
    xlsx,
    storyboardWorkbook([{ name: '02.新相遇', rows: [storyboardHeaders, row(9, '新版')] }]),
  );
  const next = await json<ImportedWorkbook>(
    await call(route, {
      requestId: randomUUID(),
      assetId: replacement,
      baseRevision: 2,
    }),
    201,
  );
  const current = next.episodes[0]!;
  expect(current).toMatchObject({ episodeId: first.episodeId, episodeNumber: 2, version: 2 });
  expect(next.revision).toBe(3);
  expect((await json<Workspace>(await call(p.path + '/script'))).sources).toEqual([next.source]);
  expect(await json(await call(p.path + '/episodes'))).toMatchObject({
    items: [
      { id: second.episodeId, revision: 1, status: 'storyboarded' },
      { id: first.episodeId, revision: 2, itemId: structure.publishedData.items[0]!.itemId },
    ],
  });
  expect(await listShots(first.storyboardSetId)).toEqual(originalShots);
  const currentShots = await listShots(current.storyboardSetId);
  await json(
    await call(
      '/api/v1/drama-shots/' + currentShots[0]!.id,
      {
        requestId: randomUUID(),
        baseRevision: 1,
        creationForm: {
          videoFramePrompt: '',
          firstFrameAssetId: activeShotAsset,
          lastFrameAssetId: null,
          references: [],
        },
      },
      'PATCH',
    ),
  );
  const resolve = async (id: string, assetIds: string[]) =>
    json(await f.api('/api/v1/assets/resolve', { assetIds, dramaProjectId: id }, f.owner.cookie));
  const copyCount = f.objects.copy.mock.calls.length;
  const resume = await f.pauseCopies();
  let op: OperationRow;
  try {
    op = await json<OperationRow>(
      await call(p.path + '/copies', {
        requestId: randomUUID(),
        baseRevision: 1,
        name: '导入副本',
      }),
      202,
    );
    const preReserved = (
      await f.pool.query<{ assetId: string }>(
        'SELECT asset_id AS "assetId" FROM mio_asset_holders WHERE holder_type=$1',
        ['drama_project:' + op.projectId],
      )
    ).rows.map((entry) => entry.assetId);
    expect(preReserved.sort()).toEqual([assetId, replacement, activeShotAsset].sort());
  } finally {
    resume();
  }
  await expect
    .poll(
      async () => (await json<OperationRow>(await call('/api/v1/drama-operations/' + op.id))).state,
    )
    .toBe('succeeded');
  const target = '/api/v1/drama-projects/' + op.projectId;
  const targetScript = await json<Workspace>(await call(target + '/script'));
  expect(targetScript).toMatchObject({
    stage: 'published',
    revision: 1,
    sources: [{ assetId: replacement, summary: next.source.summary }],
  });
  expect(targetScript.sources[0]?.id).not.toBe(next.source.id);
  const copiedSets = (
    await f.pool.query(
      `SELECT v.id,v.episode_id,v.version,v.is_current,r.asset_id
      FROM mio_drama_storyboard_sets v JOIN mio_drama_episodes e ON e.id=v.episode_id
        JOIN mio_drama_script_sources r ON r.id=v.source_id
      WHERE v.project_id=$1 ORDER BY e.episode_number`,
      [op.projectId],
    )
  ).rows;
  expect(copiedSets).toMatchObject([
    { version: 1, is_current: true, asset_id: assetId },
    { version: 1, is_current: true, asset_id: replacement },
  ]);
  const copiedShot = (await listShots(copiedSets[1]!.id))[0]!;
  expect(copiedShot).toEqual({ ...currentShots[0], id: copiedShot.id });
  expect(copiedShot.id).not.toBe(currentShots[0]!.id);
  expect(copiedSets[1]!.episode_id).not.toBe(first.episodeId);
  expect(
    (
      await f.pool.query(
        'SELECT holder_id,asset_id FROM mio_asset_holders WHERE holder_type=$1 AND asset_id=$2',
        ['drama_project:' + op.projectId, activeShotAsset],
      )
    ).rows,
  ).toEqual([
    {
      holder_id: 'episode/' + copiedSets[1]!.episode_id + '/creation-form/' + copiedShot.id,
      asset_id: activeShotAsset,
    },
  ]);
  expect(await resolve(op.projectId, [replacement, oldShotAsset, assetId])).toMatchObject({
    assets: [
      { assetId: replacement, available: true, downloadUrl: expect.stringContaining('attachment') },
      { assetId: oldShotAsset, available: false },
      { assetId, available: true, downloadUrl: expect.stringContaining('attachment') },
    ],
  });
  expect(
    (
      await f.pool.query('SELECT is_current FROM mio_drama_storyboard_sets WHERE id=$1', [
        first.storyboardSetId,
      ])
    ).rows,
  ).toEqual([{ is_current: false }]);
  expect(await resolve(p.id, [oldShotAsset])).toMatchObject({
    assets: [{ assetId: oldShotAsset, available: true }],
  });
  expect(f.objects.copy).toHaveBeenCalledTimes(copyCount);
  expect(await json(await f.api('/api/v1/asset-history', undefined, f.owner.cookie))).toMatchObject(
    {
      items: [],
    },
  );
});

it('binds one unclaimed original to at most one project under concurrent admissions', async () => {
  const first = await project('并发导入甲');
  const second = await project('并发导入乙');
  const assetId = await f.uploadOriginal('并发.md', 'text/markdown', Buffer.from('正文'));
  const both = Promise.withResolvers<void>();
  const read = f.objects.readMedia.getMockImplementation()!;
  let entered = 0;
  const synchronize = async (...args: Parameters<typeof read>) => {
    if (++entered === 2) both.resolve();
    await both.promise;
    return read(...args);
  };
  f.objects.readMedia.mockImplementationOnce(synchronize).mockImplementationOnce(synchronize);
  const responses = await Promise.all(
    [first, second].map((item) =>
      call(item.path + '/script/sources', {
        requestId: randomUUID(),
        baseRevision: 1,
        assetId,
      }),
    ),
  );
  expect(responses.map(({ status }) => status).sort()).toEqual([201, 404]);
  const failed = responses.find(({ status }) => status === 404)!;
  expect(await failed.json()).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
  const state = (
    await f.pool.query('SELECT project_id FROM mio_drama_script_sources WHERE asset_id=$1', [
      assetId,
    ])
  ).rows;
  expect(state).toEqual([{ project_id: responses[0]!.status === 201 ? first.id : second.id }]);
});

it('does not read pending, mislabeled or oversized originals', async () => {
  const p = await project('源文件限制');
  const route = p.path + '/script/sources';
  const pending = await f.uploadOriginal(
    '待上传.txt',
    'text/plain',
    Buffer.from('pending'),
    f.owner,
    false,
  );
  const wrong = await f.uploadOriginal('错误.pdf', 'text/plain', Buffer.from('wrong MIME'));
  const large = await f.uploadOriginal(
    '过大.txt',
    'text/plain',
    Buffer.alloc(10 * 1024 * 1024 + 1),
  );
  const largeTable = await f.uploadOriginal('过大.xlsx', xlsx, Buffer.alloc(16 * 1024 * 1024 + 1));
  const checks = [
    [pending, 404, 'ASSET_NOT_FOUND'],
    [wrong, 400, 'IMPORT_INVALID'],
    [large, 413, 'IMPORT_TOO_LARGE', '剧本文件超过 10 MB，请减小文件后重新上传。'],
  ] as const;
  const heads = f.objects.head.mock.calls.length;
  const reads = f.objects.readMedia.mock.calls.length;
  for (const [assetId, status, code, message = code] of checks)
    expect(
      await json(await call(route, { requestId: randomUUID(), baseRevision: 1, assetId }), status),
    ).toMatchObject({ error: { code, message } });
  const workbook = (assetId: string) =>
    call(p.path + '/storyboard-imports', { requestId: randomUUID(), baseRevision: 1, assetId });
  expect(await json(await workbook(largeTable), 413)).toMatchObject({
    error: { code: 'IMPORT_TOO_LARGE', message: '导入文件超过 16 MiB' },
  });
  expect(f.objects.head).toHaveBeenCalledTimes(heads);
  expect(f.objects.readMedia).toHaveBeenCalledTimes(reads);
  const invalidTable = await f.uploadOriginal('损坏.xlsx', xlsx, Buffer.alloc(16 * 1024 * 1024));
  expect(await json(await workbook(invalidTable), 400)).toMatchObject({
    error: { code: 'IMPORT_INVALID' },
  });
  expect(await json(await call(p.path + '/script'))).toMatchObject({
    stage: 'draft',
    revision: 1,
    sources: [],
  });
});

it('admits a 10 MiB document and keeps the prior revision when the next manuscript is too long', async () => {
  const p = await project('完整剧本');
  const path = p.path + '/script';
  const text = '春'.repeat(90_000);
  const paragraph = '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p>';
  const padding = 10 * 1024 * 1024 - wordDocument(paragraph + '<!---->').length;
  const bytes = wordDocument(paragraph + '<!--' + ' '.repeat(padding) + '-->');
  expect(bytes.length).toBe(10 * 1024 * 1024);
  const assetId = await f.uploadOriginal(
    '春.docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    bytes,
  );
  const saved = await json<UploadedScript>(
    await call(path + '/sources', { requestId: randomUUID(), baseRevision: 1, assetId }),
    201,
  );
  expect(saved).toMatchObject({
    text,
    revision: 2,
    source: { assetId, summary: { textBytes: Buffer.byteLength(text) } },
  });
  const tooLong = await f.uploadOriginal(
    '长篇.txt',
    'text/plain',
    Buffer.from('剧'.repeat(300_001)),
  );
  expect(
    await json(
      await call(path + '/sources', {
        requestId: randomUUID(),
        baseRevision: 2,
        assetId: tooLong,
      }),
      413,
    ),
  ).toMatchObject({
    error: { code: 'SCRIPT_TOO_LARGE', message: '剧本正文超过 30 万字符，请精简内容后重试。' },
  });
  expect(await json(await call(path))).toMatchObject({
    text,
    revision: 2,
    stage: 'draft',
    sources: [saved.source],
    activeTasks: [],
  });
  expect(
    (
      await f.pool.query('SELECT revision FROM mio_drama_script_revisions WHERE project_id=$1', [
        p.id,
      ])
    ).rows,
  ).toEqual([{ revision: 2 }]);
  expect(
    (await f.pool.query('SELECT id FROM mio_drama_tasks WHERE project_id=$1', [p.id])).rows,
  ).toEqual([]);
});

it('fences import tables and drains shots, versions and sources before releasing account holds', async () => {
  const actor = await f.register();
  const p = await project('导入后销户', actor);
  const bytes = storyboardWorkbook([
    {
      name: '01.分镜',
      rows: [
        storyboardHeaders,
        ...Array.from({ length: 105 }, (_, index) => row(index + 1, '镜头')),
      ],
    },
  ]);
  const assetId = await f.uploadOriginal('销户.xlsx', xlsx, bytes, actor);
  const imported = await json<ImportedWorkbook>(
    await f.api(
      p.path + '/storyboard-imports',
      {
        requestId: randomUUID(),
        baseRevision: 1,
        assetId,
      },
      actor.cookie,
    ),
    201,
  );
  const store = new AccountDomainStore(f.pool);
  await store.closeAccount(actor.userId, new Date());
  for (const table of [
    'mio_drama_shots',
    'mio_drama_storyboard_sets',
    'mio_drama_script_sources',
  ]) {
    expect(accountClosureTables).toContainEqual([table, 'owner_id']);
    await expect(
      f.pool.query(`UPDATE ${table} SET owner_id=owner_id WHERE owner_id=$1`, [actor.userId]),
    ).rejects.toMatchObject({ message: 'ACCOUNT_DELETED' });
  }
  const first = await deleteDramaAccount(store, actor.userId);
  expect(first).toEqual({ done: false, remaining: 9 });
  expect(
    (
      await f.pool.query('SELECT count(*)::int AS count FROM mio_drama_shots WHERE owner_id=$1', [
        actor.userId,
      ])
    ).rows,
  ).toEqual([{ count: 5 }]);
  expect(
    (
      await f.pool.query('SELECT id FROM mio_drama_script_sources WHERE owner_id=$1', [
        actor.userId,
      ])
    ).rows,
  ).toEqual([{ id: imported.source.id }]);
  expect(await deleteDramaAccount(store, actor.userId)).toEqual({ done: true, remaining: 0 });
  const holders = () =>
    f.pool.query('SELECT holder_id FROM mio_asset_holders WHERE asset_id=$1 AND holder_type=$2', [
      assetId,
      'drama_project:' + p.id,
    ]);
  expect((await holders()).rows).toEqual([{ holder_id: 'source/' + imported.source.id }]);
  expect(await releaseDeletedAccountHolds(store, actor.userId)).toEqual({
    done: true,
    remaining: 0,
  });
  expect((await holders()).rows).toEqual([]);
  expect(
    (await f.pool.query('SELECT owner_id FROM mio_assets WHERE id=$1', [assetId])).rows,
  ).toEqual([{ owner_id: actor.userId }]);
});

it('uses imported formal numbers in dialogue context until the draft reorders them', async () => {
  const p = await project('分集编号快照');
  const chat = await f.chat();
  const { conversationId } = await json<{ conversationId: string }>(
    await call(p.path + '/script/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const assetId = await f.uploadOriginal(
    '跳号.xlsx',
    xlsx,
    storyboardWorkbook([
      { name: '07.路口', rows: [storyboardHeaders, storyboardShotRow] },
      { name: '02.返程', rows: [storyboardHeaders, storyboardShotRow] },
    ]),
  );
  await json(
    await call(p.path + '/storyboard-imports', {
      requestId: randomUUID(),
      baseRevision: 2,
      assetId,
    }),
    201,
  );
  const structure = await json<StructureRow>(await call(p.path + '/script/structure'));
  const [first, second] = structure.data!.items;
  const path = '/api/v1/conversations/' + conversationId;
  async function seeNumbers(requestId: string, expected: readonly string[]) {
    f.respond('已读取项目分集');
    await json(await call(path + '/messages', { requestId, text: '列出分集' }), 202);
    await expect
      .poll(
        async () =>
          (await json<{ status: string }>(await call(path + '/requests/' + requestId))).status,
        { timeout: 10_000 },
      )
      .toBe('completed');
    const context = await f.ctx.mioConversationProjectContext({
      ownerId: f.owner.userId,
      conversationId,
      signal: new AbortController().signal,
    });
    expect(context!.snapshot.scriptSummary?.match(/^第\d+集：.*$/gmu)).toEqual(expected);
    const serialized = JSON.stringify(context!.snapshot);
    const wire = JSON.stringify(f.modelRequests.at(-1)!.body);
    expect(wire).toContain(JSON.stringify(serialized).slice(1, -1));
  }
  const published = ['第7集：路口', '第2集：返程'];
  await seeNumbers('imported-published', published);
  await json(
    await call(p.path + '/script/reopen', { requestId: randomUUID(), baseRevision: 3 }),
    201,
  );
  await seeNumbers('imported-reopened', published);
  await json(
    await call(
      p.path + '/script/structure',
      {
        requestId: randomUUID(),
        baseRevision: 4,
        operations: [{ op: 'reorder', itemIds: [second!.itemId, first!.itemId] }],
      },
      'PATCH',
    ),
  );
  await seeNumbers('imported-reordered', ['第1集：返程', '第2集：路口']);
});

it('keeps imported shots and episode numbers while publishing blueprint changes for subject extraction', async () => {
  const p = await project('分镜蓝图');
  const { modelRef } = await f.chat();
  const assetId = await f.uploadOriginal(
    '山城.xlsx',
    xlsx,
    storyboardWorkbook([
      { name: '07.雨夜', rows: [storyboardHeaders, row(3, '阿青在山城追查失踪者。')] },
      { name: '02.归家', rows: [storyboardHeaders, row(5, '阿青护送证人回家。')] },
    ]),
  );
  const imported = await json<ImportedWorkbook>(
    await call(p.path + '/storyboard-imports', {
      requestId: randomUUID(),
      baseRevision: 1,
      assetId,
    }),
    201,
  );
  expect(imported.episodes.map(({ episodeNumber }) => episodeNumber)).toEqual([7, 2]);
  const path = p.path + '/script';
  const { data } = await json<StructureRow>(await call(path + '/structure'));
  const downstream = async () =>
    (
      await f.pool.query(
        `SELECT
          (SELECT jsonb_agg(e ORDER BY e.id) FROM mio_drama_episodes e WHERE project_id=$1) AS episodes,
          (SELECT jsonb_agg(v ORDER BY v.id) FROM mio_drama_storyboard_sets v WHERE project_id=$1) AS versions,
          (SELECT jsonb_agg(s ORDER BY s.id) FROM mio_drama_shots s WHERE project_id=$1) AS shots`,
        [p.id],
      )
    ).rows;
  const original = await downstream();
  async function published(revision: number, blueprint: typeof scriptBlueprint) {
    const expected = { ...data, ...blueprint };
    expect(await json(await call(path))).toMatchObject({
      stage: 'published',
      revision,
      structure: { revision, data: expected, publishedRevision: revision, publishedData: expected },
    });
    expect(await downstream()).toEqual(original);
  }
  async function submit(route: string, action: string, input: object) {
    const job = await json<{ id: string }>(
      await call(path + route, { requestId: randomUUID(), modelRef, ...input }),
      202,
    );
    await expect
      .poll(async () => json(await call(p.path + '/tasks/' + job.id)), { timeout: 10_000 })
      .toMatchObject({ action, state: 'succeeded' });
  }

  const before = f.modelRequests.length;
  f.respond(JSON.stringify(scriptBlueprint));
  await submit('/structure/blueprint/extractions', 'script_blueprint_refresh', {
    baseRevision: imported.revision,
  });
  expect(f.modelRequests).toHaveLength(before + 1);
  await published(3, scriptBlueprint);

  const patch = (operations: object[]) =>
    call(path + '/structure', { requestId: randomUUID(), baseRevision: 3, operations }, 'PATCH');
  const coreConflict = '守城人试图封锁关键证据，阿青必须赶在宵禁前带走证人。';
  const design = { op: 'updateDesign', changes: { coreConflict } };
  expect(
    await json(await patch([design, { op: 'remove', itemId: data!.items[0]!.itemId }]), 409),
  ).toMatchObject({ error: { code: 'SCRIPT_PUBLISHED' } });
  const description = '守护证人的山城侦探';
  const character = scriptBlueprint.subjects[0]!;
  const { kind, name } = character;
  const edit = { op: 'updateSubject', kind, name, changes: { description } };
  const scene = { kind: 'scene', name: '山城', displayRole: '', description: '宵禁中的城市' };
  const saved = await json(
    await patch([
      design,
      edit,
      { op: 'addSubject', subject: scene },
      { op: 'removeSubject', kind: scene.kind, name: scene.name },
    ]),
  );
  expect(saved).toMatchObject({ stage: 'published', revision: 4 });
  await published(4, {
    scriptDesign: { ...scriptBlueprint.scriptDesign, coreConflict },
    subjects: [{ ...character, description }],
  });

  f.respond(JSON.stringify({ matched: [{ name, mention: name }] }));
  f.respond(JSON.stringify({ items: [{ ref: 'S01', displayPrompt: '蓝色长衫，手戴护腕' }] }));
  await submit('/extract-subjects', 'subject_extract', {
    sourceRevision: 4,
    episodeIds: [imported.episodes[0]!.episodeId],
  });
  const visualPrompt = promptMessages(f.modelRequests.at(-1)!.body).at(-1)!;
  expect(visualPrompt).toContain('"existingDescription":"' + description + '"');
});

it('extracts a long workbook through frozen source parts without rewriting its episodes', async () => {
  const p = await project('长分镜表');
  const { modelRef } = await f.chat(f.owner.userId, 8192);
  const assetId = await f.uploadOriginal(
    '长表.xlsx',
    xlsx,
    storyboardWorkbook(
      ['07.雨夜', '02.破晓'].map((name, index) => ({
        name,
        rows: [
          storyboardHeaders,
          ...Array.from({ length: 14 }, (_, n) =>
            row(n + 1, '阿青循着线索追查。' + (index ? '山路' : '夜雨').repeat(160)),
          ),
        ],
      })),
    ),
  );
  const path = p.path + '/script';
  const imported = await json<ImportedWorkbook>(
    await call(p.path + '/storyboard-imports', {
      requestId: randomUUID(),
      baseRevision: 1,
      assetId,
    }),
    201,
  );
  const { data } = await json<StructureRow>(await call(path + '/structure'));
  const instruction = '突出侦探最后的发现';
  const before = f.modelRequests.length;
  const paused = vi.spyOn(DramaTaskRunner.prototype, 'round').mockResolvedValue();
  let job: TaskRow;
  let ends: number[];
  try {
    job = await json<TaskRow>(
      await call(path + '/structure/blueprint/extractions', {
        requestId: randomUUID(),
        baseRevision: imported.revision,
        modelRef,
        instruction,
      }),
      202,
    );
    const { rows } = await f.pool.query('SELECT input FROM mio_drama_tasks WHERE id=$1', [job.id]);
    ends = rows[0]!.input.sourcePartEnds;
    expect(ends.length).toBeGreaterThan(1);
    expect(ends.at(-1)).toBe(rows[0]!.input.text.length);
    expect(f.modelRequests).toHaveLength(before);
  } finally {
    paused.mockRestore();
  }
  for (const [index] of ends.entries()) {
    f.respond(
      JSON.stringify({
        facts: '阿青循线调查的第' + (index + 1) + '个发现',
        subjects: [{ ...scriptBlueprint.subjects[0], evidence: '阿青循着线索追查。' }],
      }),
    );
  }
  f.respond(JSON.stringify({ scriptDesign: scriptBlueprint.scriptDesign }));
  f.drama.wake();
  await expect
    .poll(async () => json(await call(p.path + '/tasks/' + job.id)), { timeout: 10_000 })
    .toMatchObject({ state: 'succeeded', settledRevision: 3 });
  const calls = f.modelRequests.slice(before).map(({ body }) => promptMessages(body).join('\n'));
  expect(calls).toHaveLength(ends.length + 1);
  expect(calls[0]).toContain('夜雨');
  expect(calls[ends.length - 1]).toContain('山路');
  expect(calls.at(-1)).toContain(instruction);
  expect(calls.at(-1)).toContain('第' + ends.length + '个发现');
  const saved = await json<StructureRow>(await call(path + '/structure'));
  expect(saved.data).toEqual({ ...data, ...scriptBlueprint });
  expect(saved.publishedData).toEqual(saved.data);
  expect(saved.publishedRevision).toBe(3);
});

it('reopens an imported workbook and plans through the recorded episode texts', async () => {
  const p = await project('导入后重写');
  const chat = await f.chat();
  const assetId = await f.uploadOriginal(
    '正文来源.xlsx',
    xlsx,
    storyboardWorkbook([
      { name: '01.江边', rows: [storyboardHeaders, row(1, '江边的独白')] },
      { name: '02.桥洞', rows: [storyboardHeaders, row(1, '桥下的脚步')] },
    ]),
  );
  await json(
    await call(p.path + '/storyboard-imports', {
      requestId: randomUUID(),
      baseRevision: 1,
      assetId,
    }),
    201,
  );
  const path = p.path + '/script';
  await json(await call(path + '/reopen', { requestId: randomUUID(), baseRevision: 2 }), 201);
  const structure = await json<StructureRow>(await call(path + '/structure'));
  const [first, second] = structure.data!.items;
  const input = { requestId: randomUUID(), baseRevision: 3, modelRef: chat.modelRef };
  const before = f.modelRequests.length;
  expect(await json(await call(path + '/confirm', input), 409)).toMatchObject({
    error: { code: 'SCRIPT_REQUIRED' },
  });
  expect(f.modelRequests).toHaveLength(before);

  async function submit<T>(route: string, action: TaskRow['action'], baseRevision: number) {
    const task = await json<TaskRow>(
      await call(path + route, { ...input, requestId: randomUUID(), baseRevision }),
      202,
    );
    expect(task.action).toBe(action);
    await expect
      .poll(async () => (await json<TaskRow>(await call(p.path + '/tasks/' + task.id))).state, {
        timeout: 10_000,
      })
      .toBe('succeeded');
    return (
      await f.pool.query<{ input: T }>('SELECT input FROM mio_drama_tasks WHERE id=$1', [task.id])
    ).rows[0]!.input;
  }

  f.respond(JSON.stringify({ ...episodeDraft(1, '重写', []), text: '重写后的正文' }));
  const regenerated = await submit<EpisodeRegeneratePlan>(
    '/structure/items/' + second!.itemId + '/regenerate',
    'episode_regenerate',
    3,
  );
  expect(regenerated.structure.items[regenerated.itemIndex]).toMatchObject({
    itemId: second!.itemId,
    text: second!.text,
  });
  f.respond(JSON.stringify(episodeOutlines(2, '重拆', [])));
  queueEpisodeBodies(f.modelResponses, 2, '重拆', []);
  const resplit = await submit<ScriptResplitPlan>('/structure/resplit', 'script_resplit', 4);
  expect(resplit).toMatchObject({
    text:
      '## 第1集：' +
      first!.title +
      '\n' +
      first!.text +
      '\n\n## 第2集：重写1\n本集摘要：沿途查证、发现线索1\n剧情要点：沿途查证、发现线索1\n重写后的正文',
    episodeCount: null,
    blueprint: {
      scriptDesign: { storySynopsis: '', storyBackground: '', worldSetting: '', coreConflict: '' },
      subjects: [],
    },
  });
  expect((await json<Workspace>(await call(path))).text).toBe('');
});

it('rejects .doc without changing the workspace and accepts a private .markdown source', async () => {
  const p = await project('导入稿件');
  const route = p.path + '/script/sources';
  const doc = await f.uploadOriginal('剧本.DOC', 'application/msword', Buffer.from('剧本'));
  const reads = f.objects.readMedia.mock.calls.length;
  const heads = f.objects.head.mock.calls.length;
  expect(
    await json(await call(route, { requestId: randomUUID(), baseRevision: 1, assetId: doc }), 400),
  ).toMatchObject({
    error: { code: 'IMPORT_INVALID', message: expect.stringContaining('转换为 .docx') },
  });
  expect(f.objects.readMedia).toHaveBeenCalledTimes(reads);
  expect(f.objects.head).toHaveBeenCalledTimes(heads);

  const text = '# 第二稿\n阿青带着铜钥匙返回。\n';
  const markdown = await f.uploadOriginal('第二稿.markdown', 'text/markdown', Buffer.from(text));
  expect(
    await json<UploadedScript>(
      await call(route, { requestId: randomUUID(), baseRevision: 1, assetId: markdown }),
      201,
    ),
  ).toMatchObject({
    revision: 2,
    text,
    source: { assetId: markdown, filename: '第二稿.markdown' },
  });
  const download = await json<{
    assets: Array<{ available: boolean; contentType: string; downloadUrl?: string }>;
  }>(await call('/api/v1/assets/resolve', { assetIds: [markdown], dramaProjectId: p.id }));
  expect(download.assets[0]).toMatchObject({
    available: true,
    contentType: 'text/markdown',
    downloadUrl: expect.any(String),
  });
  expect(f.objects.downloadUrl).toHaveBeenCalledWith(
    expect.stringContaining('/' + markdown + '/'),
    '第二稿.markdown',
  );
});
