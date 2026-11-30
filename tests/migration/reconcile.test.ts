import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { readMigrationInputs } from '../../scripts/service/legacy-migration/cli.ts';
import { runMigration } from '../../scripts/service/legacy-migration/load.ts';
import { reconcileMigration } from '../../scripts/service/legacy-migration/reconcile.ts';
import { migrationFixture } from './load-fixture.ts';
import { migrationFixture as sourceFixture, time, timestamps } from './transform-fixtures.ts';

test('audits mapped legacy canvas positions and actual login identity on a stopped target', async () => {
  const target = await migrationFixture();
  const source = sourceFixture();
  const ownerId = source.user({
    id: '20000000-0000-1000-8000-000000000001',
    phone: '13800138000',
    wechatOpenid: 'fixture-only-openid',
  });
  const projectId = source.add('canvasProject', {
    id: '20000000-0000-1000-8000-000000000002',
    ownerId,
    name: '旧画布项目',
    ...timestamps('projects'),
  });
  const root = join(target.targets.root, 'uploads');
  await mkdir(root);
  const file = source.file('old.png', 'synthetic-original');
  await writeFile(join(root, file.relativePath), 'synthetic-original');
  const storageObjectId = source.add('storageObject', {
    id: '20000000-0000-1000-8000-000000000003',
    ownerId,
    filename: 'old.png',
    relativePath: file.relativePath,
    sizeBytes: file.sizeBytes,
    contentType: 'image/png',
    createdAt: time('storage_objects.created_at'),
  });
  const alias = source.add('asset', {
    id: '20000000-0000-1000-8000-000000000005',
    ownerId,
    storageObjectId,
  });
  const firstResult = source.id();
  const secondResult = source.id();
  const canvasId = source.add('canvas', {
    id: '20000000-0000-1000-8000-000000000004',
    ownerId,
    projectId,
    title: '旧画布',
    ...timestamps('canvas_documents'),
    document: {
      engineVersion: '12.11.2',
      viewport: { x: 0, y: 0, zoom: 1 },
      records: [
        { id: 'image', type: 'free-canvas-node', x: 0, y: 0, props: { nodeType: 'image' } },
      ],
    },
    nodeStates: [{ nodeId: 'image', currentResultId: firstResult, outputVersion: 2 }],
    batches: [
      {
        id: source.id(),
        nodeId: 'image',
        createdAt: time('canvas_node_batches.created_at'),
        outputs: [
          { id: firstResult, outputIndex: 0, asset: source.link(alias) },
          { id: secondResult, outputIndex: 1, asset: source.link(alias) },
        ],
      },
    ],
  });
  const snapshot = join(target.targets.root, 'source.jsonl');
  await writeFile(snapshot, source.jsonl());
  const input = await readMigrationInputs(snapshot, root, 'fixture-wechat-app');
  const targets = { ...target.targets, root };
  await runMigration(input.plan, targets);

  const migrated = input.plan.canvases[0]!;
  const expectedAsset = input.plan.assets[0]!;
  expect(migrated.id).not.toBe(canvasId);
  expect(migrated.projectId).not.toBe(projectId);
  expect(expectedAsset.id).not.toBe(storageObjectId);
  expect(await reconcileMigration(input, targets)).toMatchObject({
    ok: true,
    differences: [],
    placements: { expected: 2, observed: 2, projectUploads: 2 },
  });
  // Another account shares the database without being part of this migration.
  await targets.media.query(
    "INSERT INTO mio_canvas_projects(id,owner_id,name) VALUES(gen_random_uuid(),'fixture-unrelated-owner','other')",
  );
  expect((await reconcileMigration(input, targets)).differences).toEqual([]);

  const holderType = 'canvas:' + migrated.id;
  const moved = await targets.media.query(
    "UPDATE mio_asset_holders SET holder_id='wrong-position' WHERE holder_type=$1 AND holder_id=$2",
    [holderType, 'result:' + firstResult],
  );
  expect(moved.rowCount).toBe(1);
  const wrongPosition = await reconcileMigration(input, targets);
  expect(wrongPosition.ok).toBe(false);
  expect(wrongPosition.differences).toEqual(
    expect.arrayContaining([
      { code: 'WORK_HOLDER_MISSING', kind: 'canvas', sourceId: migrated.id },
      { code: 'UNEXPECTED_WORK_HOLDER', kind: 'canvas', sourceId: migrated.id },
    ]),
  );
  await targets.media.query(
    "UPDATE mio_asset_holders SET holder_id=$2 WHERE holder_type=$1 AND holder_id='wrong-position'",
    [holderType, 'result:' + firstResult],
  );

  await targets.media.query(
    "INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id) VALUES($1,$2,$3,'extra-position')",
    [ownerId, expectedAsset.id, holderType],
  );
  const selection = await targets.media.query(
    "UPDATE mio_canvas_nodes SET current_result_id=$2 WHERE canvas_id=$1 AND node_id='image'",
    [migrated.id, secondResult],
  );
  expect(selection.rowCount).toBe(1);
  const {
    rows: [extra],
  } = await targets.media.query<{ id: string }>(
    "INSERT INTO mio_canvas_projects(id,owner_id,name) VALUES(gen_random_uuid(),$1,'extra') RETURNING id",
    [ownerId],
  );
  const {
    rows: [extraAsset],
  } = await targets.media.query<{ id: string }>(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,state,raw_key,expires_at)
     VALUES(gen_random_uuid(),$1,'unplanned.png','image/png',1,'ready','mio/raw/extra-fixture',now()) RETURNING id`,
    [ownerId],
  );
  const auth = targets.auth;
  const changedPhone = '13900139000';
  const changedWechat = 'fixture-wrong-wechat-binding';
  expect(
    (
      await auth.query(
        'UPDATE "user" SET "phoneNumber"=$2,"phoneNumberVerified"=false WHERE id=$1',
        [ownerId, changedPhone],
      )
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await auth.query('UPDATE "account" SET "accountId"=$2 WHERE "userId"=$1', [
        ownerId,
        changedWechat,
      ])
    ).rowCount,
  ).toBe(1);

  const report = await reconcileMigration(input, targets);
  expect(report.ok).toBe(false);
  expect(report.differences).toEqual(
    expect.arrayContaining([
      { code: 'UNEXPECTED_WORK_HOLDER', kind: 'canvas', sourceId: migrated.id },
      { code: 'NATIVE_ROW_MISSING_OR_CHANGED', kind: 'canvasNode', sourceId: canvasId },
      { code: 'UNEXPECTED_NATIVE_ROW', kind: 'canvasProject', sourceId: extra!.id },
      { code: 'UNEXPECTED_NATIVE_ASSET', kind: 'storageObject', sourceId: extraAsset!.id },
      { code: 'NATIVE_ROW_MISSING_OR_CHANGED', kind: 'user', sourceId: ownerId },
      { code: 'NATIVE_ROW_MISSING_OR_CHANGED', kind: 'wechat', sourceId: ownerId },
    ]),
  );
  const serialized = JSON.stringify(report);
  for (const identity of ['13800138000', changedPhone, 'fixture-only-openid', changedWechat])
    expect(serialized.includes(identity)).toBe(false);
});
