import { previewStorageRepair, applyStorageRepair } from '../../scripts/service/storage-repair.ts';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { canvasFixture, document, node } from '../canvas/fixture.ts';
import { libraryFixture } from '../asset-library/fixture.ts';
import { VideoGenerationStore } from '../../src/generations/video/store.ts';
import { topLevelInputPositionId } from '../../src/canvas/document.ts';
import { dramaSchemaSQL } from '../../src/drama/schema.ts';
import { DramaDatabase } from '../../src/drama/database.ts';
import { ProjectStore } from '../../src/drama/projects.ts';
import { handoffAssetBootstrap } from '../../src/asset-library/references.ts';
import { enqueueVideoDerivativeIntents } from '../../src/assets/media-ready.ts';
import { MediaStore } from '../../src/compute/media/store.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { checkUploadCanvas } from '../../src/canvas/media-bindings.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import type { StoragePolicy } from '../../src/assets/storage.ts';
import { storageDatabase, resetStorageAccounting } from './storage-fixture.ts';

let db: Awaited<ReturnType<typeof storageDatabase>>['database'];
let pool: Pool;
let storage: StorageAccounting;
let policy: StoragePolicy;
const owner = 'storage-owner';
const gib = 1024 ** 3;
async function asset(
  size: number,
  options: {
    owner?: string;
    kind?: string;
    storageClass?: string;
    state?: string;
    key?: string;
  } = {},
) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,asset_kind,storage_class)
    VALUES($1,$2,'test','image/png',$3,$4,$5,$6,now()+interval '1 day',$7,$8)`,
    [
      id,
      options.owner ?? owner,
      size,
      `mio/staging/${id}`,
      options.key ?? `mio/raw/${id}/test`,
      options.state ?? 'ready',
      options.kind ?? 'original',
      options.storageClass ?? 'content',
    ],
  );
  return id;
}
const release = (id: string) => storage.replaceHolder(owner, { type: 'asset', id, assetIds: [] });
beforeAll(async () => {
  ({ database: db, pool } = await storageDatabase());
});
beforeEach(async () => {
  policy = { revision: 1, quotaBytes: 1000, warningAvailableBytes: 200 };
  storage = await resetStorageAccounting(pool, () => policy);
});
afterAll(async () => {
  await pool?.end();
  await db?.close();
});

it('uses exact default waterlines and real over-quota ratios without blocking further ready publications', async () => {
  policy = { ...defaultStoragePolicy, revision: 2 };
  await storage.updatePolicy();
  for (let i = 0; i < 4; i++) await asset(gib);
  expect(await storage.usage(owner)).toMatchObject({
    usedBytes: 4 * gib,
    availableBytes: gib,
    status: 'safe',
    thresholdReminderPending: false,
  });
  await asset(1);
  expect(await storage.usage(owner)).toMatchObject({
    availableBytes: gib - 1,
    status: 'warning',
    thresholdReminderPending: true,
  });
  await asset(gib);
  const full = await storage.usage(owner);
  expect(full).toMatchObject({
    quotaBytes: 5 * gib,
    usedBytes: 5 * gib + 1,
    availableBytes: 0,
    status: 'full',
    objectCount: 6,
  });
  expect(full.usageRatio).toBeGreaterThan(1);
  await asset(10);
  expect((await storage.usage(owner)).usedBytes).toBe(5 * gib + 11);
});

it('accounts at real upload commit and idempotent audio/avatar publication, including derived objects', async () => {
  const assets = new AssetStore(pool);
  const upload = randomUUID(),
    lease = randomUUID();
  await assets.create(upload, owner, 'source.png', 'image/png', 80);
  expect((await storage.usage(owner)).usedBytes).toBe(0);
  await assets.claim(upload, owner, 'etag', lease);
  expect((await storage.usage(owner)).usedBytes).toBe(0);
  const source = await assets.commit(upload, owner, lease, `mio/raw/${upload}/a`);
  expect(source).not.toBeNull();
  const audio = {
    assetId: randomUUID(),
    ownerId: owner,
    filename: 'speech.wav',
    contentType: 'audio/wav',
    sizeBytes: 60,
    key: `mio/derived/${randomUUID()}/audio.wav`,
    etag: 'audio',
  };
  await assets.publishAudio(audio);
  await assets.publishAudio(audio);
  const avatar = {
    assetId: randomUUID(),
    key: `mio/derived/${randomUUID()}/avatar.webp`,
    filename: 'avatar.webp',
    sizeBytes: 20,
    etag: 'avatar',
  };
  await assets.publishAvatar(source!, avatar);
  await assets.publishAvatar(source!, avatar);
  await asset(40, { kind: 'derived', key: `mio/derived/${randomUUID()}/image.png` });
  await asset(50, { kind: 'derived', key: `mio/derived/${randomUUID()}/video.mp4` });
  expect(await storage.usage(owner)).toMatchObject({ usedBytes: 250, objectCount: 5 });
});

it('excludes internal previews, HLS, staging, unfinished and supplier-only rows', async () => {
  await asset(20, {
    storageClass: 'internal',
    key: `mio/media/${randomUUID()}/preview.mp4`,
    kind: 'derived',
  });
  await asset(30, {
    storageClass: 'internal',
    key: `mio/media/${randomUUID()}/master.m3u8`,
    kind: 'derived',
  });
  await asset(40, { key: `mio/staging/${randomUUID()}` });
  await asset(50, { state: 'pending' });
  await asset(60, { key: 'https://supplier.invalid/result.png' });
  await asset(70, { kind: 'derived', key: `mio/media/${randomUUID()}/output.wav` });
  expect(await storage.usage(owner)).toMatchObject({ usedBytes: 70, objectCount: 1 });
});

it('holds one bottom object once across directories, copies, trash, avatar and works until the last release', async () => {
  const id = await asset(400);
  const holds = ['folder-a', 'folder-copy', 'recycle', 'avatar', 'work'];
  for (const type of holds)
    await storage.replaceHolder(owner, { type, id: 'position', assetIds: [id, id] });
  expect(await storage.usage(owner)).toMatchObject({ usedBytes: 400, objectCount: 1 });
  await release(id);
  for (const type of holds.slice(0, -1)) {
    await storage.replaceHolder(owner, { type, id: 'position', assetIds: [] });
    expect((await storage.usage(owner)).usedBytes).toBe(400);
    expect((await new AssetStore(pool).owned(id, owner)).state).toBe('ready');
  }
  await storage.replaceHolder(owner, { type: 'work', id: 'position', assetIds: [] });
  expect(await storage.usage(owner)).toMatchObject({ usedBytes: 0, objectCount: 0 });
  await storage.reconcileOwner(owner);
  expect((await storage.usage(owner)).usedBytes).toBe(0);
});

it('rejects foreign ownership and atomically rolls back failed holder replacement', async () => {
  const mine = await asset(25),
    foreign = await asset(50, { owner: 'other' });
  await storage.replaceHolder(owner, { type: 'work', id: 'slot', assetIds: [mine] });
  await expect(
    storage.replaceHolder(owner, { type: 'work', id: 'slot', assetIds: [foreign] }),
  ).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  await expect(
    pool.query("INSERT INTO mio_asset_holders VALUES($1,$2,'forged','x')", [owner, foreign]),
  ).rejects.toMatchObject({ code: '23503' });
  await release(mine);
  expect((await storage.usage(owner)).usedBytes).toBe(25);
  expect((await storage.usage('other')).usedBytes).toBe(50);
});

it('persists every downward region transition and never lets an old full receipt clear a later full reminder', async () => {
  const base = await asset(900),
    extra = await asset(100);
  const full = await storage.usage(owner);
  await storage.acknowledge(owner, full.reminderVersion);
  await storage.acknowledge(owner, full.reminderVersion);
  expect((await storage.usage(owner)).thresholdReminderPending).toBe(false);
  await release(extra);
  const warning = await storage.usage(owner);
  expect(warning.status).toBe('warning');
  expect(warning.reminderVersion).toMatch(/:1$/);
  const replacement = await asset(100);
  const fullAgain = await storage.usage(owner);
  expect(fullAgain.reminderVersion).not.toBe(full.reminderVersion);
  await storage.acknowledge(owner, full.reminderVersion);
  expect((await storage.usage(owner)).thresholdReminderPending).toBe(true);
  await storage.acknowledge(owner, fullAgain.reminderVersion);
  await release(base);
  expect(await storage.usage(owner)).toMatchObject({
    status: 'safe',
    thresholdReminderPending: false,
  });
  await asset(900);
  const restarted = new StorageAccounting(pool, () => policy);
  expect((await restarted.usage(owner)).reminderVersion).toMatch(/:2$/);
  expect((await restarted.usage(owner)).thresholdReminderPending).toBe(true);
  await release(replacement);
  expect((await restarted.usage(owner)).reminderVersion).toMatch(/:3$/);
});

it('keeps same-region refreshes, cleanups and unchanged settings stable; actual policy changes remind once', async () => {
  await asset(890);
  const small = await asset(10);
  const before = await storage.usage(owner);
  await storage.acknowledge(owner, before.reminderVersion);
  await release(small);
  await storage.updatePolicy();
  expect(await storage.usage(owner)).toMatchObject({
    reminderVersion: before.reminderVersion,
    thresholdReminderPending: false,
  });
  policy = { ...policy, revision: 2, warningAvailableBytes: 300 };
  await storage.updatePolicy();
  const after = await storage.usage(owner);
  expect(after.reminderVersion).not.toBe(before.reminderVersion);
  expect(after.thresholdReminderPending).toBe(true);
  await storage.acknowledge(owner, after.reminderVersion);
  policy = { ...policy, revision: 3, quotaBytes: 500 };
  await storage.updatePolicy();
  expect(await storage.usage(owner)).toMatchObject({
    status: 'full',
    usedBytes: 890,
    availableBytes: 0,
    thresholdReminderPending: true,
  });
  expect((await storage.usage('new-account')).quotaBytes).toBe(500);
});

it('reconciles drift and holder changes, advances the epoch on a reconciled full-to-warning fall, preserves failed source holds', async () => {
  await asset(900);
  const extra = await asset(100);
  const prior = await storage.usage(owner);
  await storage.acknowledge(owner, prior.reminderVersion);
  // Simulate a historical writer that bypassed the trigger. The periodic path must repair the actual source.
  await pool.query('ALTER TABLE mio_asset_holders DISABLE TRIGGER mio_storage_holder_changed');
  await pool.query('DELETE FROM mio_asset_holders WHERE asset_id=$1', [extra]);
  await pool.query('ALTER TABLE mio_asset_holders ENABLE TRIGGER mio_storage_holder_changed');
  expect((await storage.usage(owner)).usedBytes).toBe(1000);
  await storage.reconcileOwner(owner);
  expect(await storage.usage(owner)).toMatchObject({ status: 'warning', usedBytes: 900 });
  expect((await storage.usage(owner)).reminderVersion).toMatch(/:1$/);
  const source = {
    type: 'avatar',
    read: vi.fn(async () => [{ type: 'avatar', id: owner, assetIds: [extra] }]),
  };
  await storage.reconcileOwner(owner, [source]);
  expect((await storage.usage(owner)).usedBytes).toBe(1000);
  source.read.mockRejectedValueOnce(new Error('auth unavailable'));
  await expect(storage.reconcileOwner(owner, [source])).rejects.toThrow('auth unavailable');
  expect((await storage.usage(owner)).usedBytes).toBe(1000);
  await pool.query(
    'UPDATE mio_storage_usage SET used_bytes=123,object_count=99 WHERE owner_id=$1',
    [owner],
  );
  await storage.reconcileOwner(owner, [source]);
  expect(await storage.usage(owner)).toMatchObject({ usedBytes: 1000, objectCount: 2 });
});

it('reconciles unmarked generation outputs without locking jobs or discarding a pending private shot edit', async () => {
  const f = await libraryFixture();
  const project = await f.drama();
  const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const user = f.ownerId;
  const output = async (kind: 'image' | 'video', publish = true) => {
    const id = randomUUID();
    const requestId = randomUUID();
    const assetId = await f.asset(user, kind === 'image' ? 'image/png' : 'video/mp4');
    await f.pool.query(
      `INSERT INTO mio_${kind}_jobs(id,owner_id,request_id,input_hash,command,state)
       VALUES($1,$2,$3,'legacy',$4,'completed')`,
      [id, user, requestId, publish ? {} : { history: { publish: false } }],
    );
    await f.pool.query(
      `INSERT INTO mio_${kind}_executions(job_id,phase,snapshot) VALUES($1,'done','{}')`,
      [id],
    );
    await accounting.replaceHolder(user, { type: kind + '_output', id, assetIds: [assetId] });
    await f.transaction((client) => handoffAssetBootstrap(client, user, [assetId]));
    return { id, requestId, assetId };
  };
  await output('image');
  await output('video');
  const edit = await output('video', false);
  // Before the first observation only the frozen request links the edit to its private output.
  await f.pool.query(
    `INSERT INTO mio_drama_tasks(owner_id,project_id,request_id,base_revision,action,state,model_ref,
      template_version,snapshot,credential_snapshot,input,output)
     VALUES($1,$2,gen_random_uuid(),1,'shot_video','running','fixture','v1','{}','{}',$3,$4)`,
    [
      user,
      project.id,
      { targets: [{ request: { requestId: edit.requestId } }] },
      JSON.stringify([{ status: 'processing', jobId: null }]),
    ],
  );
  expect(await accounting.usage(user)).toMatchObject({ usedBytes: 126, objectCount: 3 });
  await f.transaction(async (client) => {
    await client.query('UPDATE mio_image_jobs SET state=state WHERE owner_id=$1', [user]);
    await client.query('UPDATE mio_video_jobs SET state=state WHERE owner_id=$1', [user]);
    await accounting.reconcileOwner(user);
  });
  expect(
    (await f.pool.query('SELECT asset_id FROM mio_asset_holders WHERE owner_id=$1', [user])).rows,
  ).toEqual([{ asset_id: edit.assetId }]);
  await f.pool.query("UPDATE mio_drama_tasks SET state='unknown',output=$2 WHERE project_id=$1", [
    project.id,
    JSON.stringify([
      { status: 'unknown', jobId: edit.id, errorCode: 'SHOT_VIDEO_EDIT_MEDIA_UNKNOWN' },
    ]),
  ]);
  await accounting.reconcileOwner(user);
  expect(await accounting.usage(user)).toMatchObject({ usedBytes: 42, objectCount: 1 });
  await f.pool.query(
    "UPDATE mio_drama_tasks SET state='conflicted',output=$2 WHERE project_id=$1",
    [project.id, JSON.stringify([{ status: 'conflicted', jobId: edit.id }])],
  );
  await accounting.reconcileOwner(user);
  expect(await accounting.usage(user)).toMatchObject({ usedBytes: 0, objectCount: 0 });
});

it.each([true, false])(
  'releases staged video and any private remux on upscale failure (media installed %s)',
  async (installed) => {
    const f = await libraryFixture(installed);
    await f.drama();
    const user = f.ownerId;
    const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
    const id = randomUUID();
    const claim = randomUUID();
    const mediaJobId = randomUUID();
    const postprocessId = randomUUID();
    const assetId = await f.asset(user, 'video/mp4');
    await f.pool.query(
      `INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state)
     VALUES($1,$2,gen_random_uuid(),'hash',$3,'materializing')`,
      [id, user, { upscale: { postprocessId } }],
    );
    await f.pool.query(
      "INSERT INTO mio_video_executions(job_id,phase,claim_id,snapshot) VALUES($1,'materializing',$2,'{}')",
      [id, claim],
    );
    await accounting.replaceHolder(user, { type: 'video_output', id, assetIds: [assetId] });
    await f.transaction((client) => handoffAssetBootstrap(client, user, [assetId]));
    const pin = (remux: string) =>
      accounting.replaceHolder(user, { type: 'media:result', id: mediaJobId, assetIds: [remux] });
    const remux = installed ? await f.asset(user, 'video/mp4') : null;
    if (remux) {
      await f.pool.query(
        `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,profile,
      state,attempt,attempt_id,command_id,business_context)
     VALUES($1,$2,$3,'hash','audio.remux','{}','[]','standard-media',
       'succeeded',1,gen_random_uuid(),gen_random_uuid(),'{"publish":false,"output":{"role":"primary"}}')`,
        [mediaJobId, user, postprocessId],
      );
      await pin(remux);
      await f.transaction((client) => handoffAssetBootstrap(client, user, [remux]));
    }
    await accounting.reconcileOwner(user);
    expect(await accounting.usage(user)).toMatchObject({
      usedBytes: installed ? 84 : 42,
      objectCount: installed ? 2 : 1,
    });
    const store = new VideoGenerationStore(f.pool).executorStore();
    expect(
      await store.terminal(
        { id, claim_id: claim },
        'failed',
        'VIDEO_UPSCALE_POSTPROCESS_FAILED',
        null,
      ),
    ).toBe(true);
    expect(await accounting.usage(user)).toMatchObject({ usedBytes: 0, objectCount: 0 });
    if (!remux) return;
    // Simulate an orphan left by a pre-upgrade failed upscale.
    await pin(remux);
    expect(await accounting.usage(user)).toMatchObject({ usedBytes: 42, objectCount: 1 });
    await accounting.reconcileOwner(user);
    expect(await accounting.usage(user)).toMatchObject({ usedBytes: 0, objectCount: 0 });
  },
);

it('previews historical object drift read-only, recounts one owner and repeats without another write', async () => {
  await asset(42);
  const removed = await asset(123);
  await asset(99, { owner: 'other' });
  // The old object's accounting row vanished before the last holder did.
  await pool.query('DELETE FROM mio_storage_objects WHERE owner_id=$1 AND object_key=$2', [
    owner,
    'mio/raw/' + removed + '/test',
  ]);
  await release(removed);
  const fresh = await previewStorageRepair(pool, 'fresh');
  expect(fresh).toMatchObject({ positions: [], objects: [], usedBytes: 0, needsRecount: false });
  expect(
    (await pool.query("SELECT 1 FROM mio_storage_usage WHERE owner_id='fresh'")).rowCount,
  ).toBe(0);
  const before = await previewStorageRepair(pool, owner);
  expect(before).toMatchObject({
    usedBytes: 165,
    objectCount: 2,
    exclusiveBytes: 0,
    expectedUsedBytes: 42,
    expectedObjectCount: 1,
    needsRecount: true,
  });
  expect(await storage.usage(owner)).toMatchObject({ usedBytes: 165, objectCount: 2 });
  const other = await storage.usage('other');
  const fixed = await applyStorageRepair(pool, before, []);
  expect(fixed.before).toEqual(before);
  expect(fixed.after).toMatchObject({
    usedBytes: 42,
    objectCount: 1,
    needsRecount: false,
    positions: before.positions,
  });
  const consistent = await storage.usage(owner);
  expect((await applyStorageRepair(pool, fixed.after, [])).after).toEqual(fixed.after);
  expect(await storage.usage(owner)).toEqual(consistent);
  await storage.reconcileOwner(owner);
  expect(await previewStorageRepair(pool, owner)).toEqual(fixed.after);
  expect(await storage.usage('other')).toEqual(other);
});

it('never infers removal from purge receipts, archives, grants, task holds, GIFs or bare assets', async () => {
  const f = await canvasFixture();
  const user = f.ownerId;
  const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const source = await f.asset(),
    archived = await f.asset(),
    independent = await f.asset(),
    gif = await f.asset(user, 'image/gif');
  const gone = await f.project();
  const kept = await f.project('存档');
  for (const [project, assetId] of [
    [gone, source],
    [kept, archived],
  ] as const) {
    expect(
      (
        await f.request('canvases/' + project.firstCanvasId, 'PATCH', {
          baseRevision: 0,
          requestId: randomUUID(),
          document: document([node('img', 'image', { assetId })]),
        })
      ).status,
    ).toBe(200);
  }
  expect(
    (await f.request('canvas-projects/' + kept.projectId, 'DELETE', { requestId: randomUUID() }))
      .ok,
  ).toBe(true);
  expect(
    (
      await f.request('canvas-projects/' + gone.projectId + '/purge', 'POST', {
        requestId: randomUUID(),
      })
    ).status,
  ).toBe(200);
  await f.pool.query(dramaSchemaSQL);
  const projects = new ProjectStore(
    new DramaDatabase(f.pool, async () => {
      throw new Error('voice not requested');
    }),
  );
  const drama = await projects.create(user, {
    requestId: randomUUID(),
    name: '项目',
    description: '',
    coverAssetId: independent,
    narratorVoiceRef: null,
    aspectRatio: '16:9',
    creationMode: 'dialogue',
    visualStyle: '水墨',
    language: 'zh-CN',
    notes: '',
  });
  await projects.purge(user, drama.id, { requestId: randomUUID(), baseRevision: drama.revision });
  const type = 'canvas:' + gone.firstCanvasId;
  const id = topLevelInputPositionId('img');
  const dramaType = 'drama_project:' + drama.id;
  // Reconstruct residue with the original position IDs and real receipts, after deletion.
  for (const holder of [
    { type, id, assetIds: [source] },
    { type, id: 'result:' + randomUUID(), assetIds: [source, independent] },
    { type, id: 'result:' + randomUUID(), assetIds: [gif] },
    { type: dramaType, id: 'cover', assetIds: [independent] },
    { type: dramaType, id: 'task/' + randomUUID(), assetIds: [independent] },
    { type: 'canvas:' + randomUUID(), id, assetIds: [independent] },
    { type: 'canvas-shared:' + randomUUID(), id: independent, assetIds: [independent] },
  ])
    await accounting.replaceHolder(user, holder);
  await accounting.reconcileOwner(user);
  const plan = await previewStorageRepair(f.pool, user);
  expect(plan).toMatchObject({
    usedBytes: 168,
    objectCount: 4,
    exclusiveBytes: 0,
    expectedUsedBytes: 168,
    expectedObjectCount: 4,
  });
  expect(plan.positions.filter((p) => p.release)).toHaveLength(0);
  expect(plan.positions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type, id, assetId: source, release: false }),
      expect.objectContaining({
        type: dramaType,
        id: 'cover',
        assetId: independent,
        release: false,
      }),
      expect.objectContaining({ type: 'asset', assetId: gif, release: false }),
      expect.objectContaining({
        type: expect.stringMatching(/^canvas-shared:/),
        assetId: independent,
        release: false,
      }),
    ]),
  );
  expect(plan.positions).toContainEqual(
    expect.objectContaining({
      type: 'canvas:' + kept.firstCanvasId,
      id,
      assetId: archived,
      release: false,
    }),
  );
  expect(plan.positions).toContainEqual(
    expect.objectContaining({ type, assetId: gif, evidence: 'legacy-gif', release: false }),
  );
  expect(await accounting.usage(user)).toMatchObject({ usedBytes: 168, objectCount: 4 });
  await expect(
    applyStorageRepair(f.pool, plan, [
      {
        type: 'avatar',
        read: async () => (await pool.query('SELECT * FROM missing_avatar_source')).rows,
      },
    ]),
  ).rejects.toMatchObject({ code: '42P01' });
  await expect(
    applyStorageRepair(f.pool, plan, [
      {
        type: 'conversation',
        read: async (account, purpose) => {
          expect([account, purpose]).toEqual([user, 'gc']);
          return [{ type: 'conversation', id: 'in-flight', assetIds: null }];
        },
      },
    ]),
  ).rejects.toMatchObject({ code: 'STORAGE_SOURCE_UNAVAILABLE' });
  expect(await previewStorageRepair(f.pool, user)).toEqual(plan);
  const { before, after } = await applyStorageRepair(f.pool, plan, []);
  expect(before).toEqual(plan);
  expect(after.positions).toEqual(before.positions.filter((p) => !p.release));
  expect(after).toMatchObject({
    usedBytes: 168,
    objectCount: 4,
    exclusiveBytes: 0,
    needsRecount: false,
  });
  expect((await applyStorageRepair(f.pool, after, [])).after).toEqual(after);
  await accounting.reconcileOwner(user);
  expect(await previewStorageRepair(f.pool, user)).toEqual(after);
});

async function automaticInput() {
  const f = await canvasFixture(true);
  const user = f.ownerId;

  const media = new MediaStore(f.pool);
  const assetId = await f.asset(user, 'video/mp4');
  const key = (await f.pool.query('SELECT raw_key FROM mio_assets WHERE id=$1', [assetId])).rows[0]
    .raw_key;
  await f.transaction((client) => enqueueVideoDerivativeIntents(client, user, [assetId], true));
  const assets = new AssetStore(f.pool, true);
  const intent = (await assets.claimDerivative())!;
  const create = async (requestId: string, profile: 'canvas' | 'poster' | 'ordinary') =>
    (
      await media.create(
        user,
        {
          operation: 'video.derivatives',
          requestId,
          inputs: [{ assetId }],
          parameters: { profile },
        },
        [{ assetId, key, sizeBytes: 42, etag: 'source' }],
      )
    ).job;
  const job = await create(intent.request_id, intent.profile);
  await assets.linkDerivative(intent, job.id);
  await f.transaction((client) => handoffAssetBootstrap(client, user, [assetId]));
  return { f, user, media, job, assetId, create };
}

it('rolls back an object recount when the subsequent release fails in the storage trigger', async () => {
  const { f, user, media, job, assetId } = await automaticInput();
  const accounting = new StorageAccounting(f.pool, () => ({
    quotaBytes: 40,
    warningAvailableBytes: 10,
    revision: 1,
  }));
  await accounting.updatePolicy();
  await media.accept({
    type: 'media.result',
    version: 1,
    messageId: randomUUID(),
    commandId: job.command_id,
    jobId: job.id,
    attemptId: job.attempt_id,
    attempt: job.attempt,
    state: 'failed',
    errorCode: 'INPUT_INVALID',
  });
  await accounting.replaceHolder(user, { type: 'media:input', id: job.id, assetIds: [assetId] });
  // Recount restores this row with no change to usage. Only the later 42 -> 0 fall increments the epoch.
  await f.pool.query('DELETE FROM mio_storage_objects WHERE owner_id=$1', [user]);
  await f.pool.query(
    'UPDATE mio_storage_usage SET waterline_epoch=9223372036854775807 WHERE owner_id=$1',
    [user],
  );
  const plan = await previewStorageRepair(f.pool, user);
  expect(plan).toMatchObject({
    needsRecount: true,
    exclusiveBytes: 42,
    usedBytes: 42,
    objects: [{ recordedBytes: 0, sizeBytes: 42 }],
  });
  const usage = await accounting.usage(user);
  expect(usage.status).toBe('full');
  await expect(applyStorageRepair(f.pool, plan, [])).rejects.toMatchObject({ code: '22003' });
  expect(await previewStorageRepair(f.pool, user)).toEqual(plan);
  expect(await accounting.usage(user)).toEqual(usage);
  expect(
    (await f.pool.query('SELECT 1 FROM mio_storage_objects WHERE owner_id=$1', [user])).rowCount,
  ).toBe(0);
  await f.pool.query('UPDATE mio_storage_usage SET waterline_epoch=0 WHERE owner_id=$1', [user]);
  const { after } = await applyStorageRepair(f.pool, plan, []);
  expect(after).toMatchObject({ usedBytes: 0, objectCount: 0, positions: [], needsRecount: false });
  expect(await accounting.usage(user)).toMatchObject({ usedBytes: 0, objectCount: 0 });
  expect((await applyStorageRepair(f.pool, after, [])).after).toEqual(after);
  await accounting.reconcileOwner(user);
  expect(await previewStorageRepair(f.pool, user)).toEqual(after);
});

it('keeps import and copied positions even after purge and refuses missing live material holds', async () => {
  const f = await canvasFixture();
  const user = f.ownerId;
  const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const history = await f.history();
  const assetId = history.input.assetId;
  const response = await f.request('canvas-project-imports', 'POST', {
    requestId: randomUUID(),
    projectName: '导入项目',
    items: [{ type: 'history', historyId: history.historyId }],
  });
  expect(response.status).toBe(201);
  const imported = await response.json();
  const copy = await f.request('canvas-projects/' + imported.projectId + '/copies', 'POST', {
    requestId: randomUUID(),
  });
  expect(copy.status).toBe(202);
  const { operationId } = await copy.json();
  const get = async () => (await f.request('canvas-operations/' + operationId)).json();
  await expect.poll(async () => (await get()).status).toBe('succeeded');
  const copied = (await get()).result;
  for (const { projectId, canvasId } of [imported, copied]) {
    const type = 'canvas:' + canvasId;
    const { rows } = await f.pool.query<{ id: string }>(
      'SELECT holder_id AS id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 AND asset_id=$3',
      [user, type, assetId],
    );
    expect(rows).toHaveLength(1);
    expect(
      (
        await f.request('canvas-projects/' + projectId + '/purge', 'POST', {
          requestId: randomUUID(),
        })
      ).status,
    ).toBe(200);
    await accounting.replaceHolder(user, { type, id: rows[0]!.id, assetIds: [assetId] });
  }
  const removed = await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [history.historyId],
  });
  expect(
    (
      await f.call('/api/v1/recycle-bin/purges', {
        requestId: randomUUID(),
        batchIds: [removed.items[0]!.recycleBatchId],
      })
    ).status,
  ).toBe(200);
  await accounting.replaceHolder(user, { type: 'asset', id: assetId, assetIds: [] });
  const plan = await previewStorageRepair(f.pool, user);
  expect(plan.positions.filter((p) => p.type.startsWith('canvas:'))).toHaveLength(2);
  expect(plan.positions.some((p) => p.release)).toBe(false);
  expect(plan.exclusiveBytes).toBe(0);
  const group = randomUUID(),
    material = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,upstream_scope,group_type,name,auth_status,state)
    VALUES($1,$2,'onelink',$3,'onelink-volc-ark','aigc','group','not_applicable','ready')`,
    [group, user, randomUUID()],
  );
  await f.pool.query(
    `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,registration_credential_version)
    VALUES($1,$2,'onelink',$3,$4,'image','m','active',1)`,
    [material, user, group, assetId],
  );
  await accounting.replaceHolder(user, { type: 'material', id: material, assetIds: [] });
  const missing = await previewStorageRepair(f.pool, user);
  expect(missing).toMatchObject({
    exclusiveBytes: 0,
    missingMaterials: [{ id: material, assetId }],
  });
  await expect(applyStorageRepair(f.pool, missing, [])).rejects.toMatchObject({
    code: 'STORAGE_SOURCE_CHANGED',
  });
  expect(await previewStorageRepair(f.pool, user)).toEqual(missing);
  await accounting.reconcileOwner(user);
  const verified = await previewStorageRepair(f.pool, user);
  expect(verified.missingMaterials).toEqual([]);
  expect(verified.positions.filter((p) => p.release)).toHaveLength(0);
  const { after } = await applyStorageRepair(f.pool, verified, []);
  expect(after.positions).toContainEqual(
    expect.objectContaining({ type: 'material', assetId, id: material }),
  );
  expect(after.positions).toEqual(verified.positions);
  expect(after.usedBytes).toBe(42);
  await accounting.reconcileOwner(user);
  expect(await previewStorageRepair(f.pool, user)).toEqual(after);
});

it('rejects stale repair snapshots and releases only proven automatic media inputs after final settlement', async () => {
  const { f, user, media, job, assetId, create } = await automaticInput();
  const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const pending = await previewStorageRepair(f.pool, user);
  expect(pending.positions).toMatchObject([{ id: job.id, type: 'media:input', release: false }]);
  await media.accept({
    type: 'media.result',
    version: 1,
    messageId: randomUUID(),
    commandId: job.command_id,
    jobId: job.id,
    attemptId: job.attempt_id,
    attempt: job.attempt,
    state: 'failed',
    errorCode: 'INPUT_INVALID',
  });
  expect(await accounting.usage(user)).toMatchObject({ usedBytes: 0 });
  await accounting.replaceHolder(user, { type: 'media:input', id: job.id, assetIds: [assetId] });
  // A pre-migration ordinary/poster intent still proves its own exact, settled input.
  await f.pool.query('UPDATE mio_media_jobs SET automatic_derivative=NULL WHERE id=$1', [job.id]);
  const stale = await previewStorageRepair(f.pool, user);
  expect(stale.exclusiveBytes).toBe(42);
  await expect(applyStorageRepair(f.pool, pending, [])).rejects.toMatchObject({
    code: 'STORAGE_REVIEW_CHANGED',
  });
  const manual = await create(randomUUID(), 'canvas');
  await expect(applyStorageRepair(f.pool, stale, [])).rejects.toMatchObject({
    code: 'STORAGE_REVIEW_CHANGED',
  });
  const current = await previewStorageRepair(f.pool, user);
  expect(current.exclusiveBytes).toBe(0);
  expect(current.positions).toContainEqual(
    expect.objectContaining({
      id: job.id,
      assetId,
      release: true,
      evidence: 'automatic-derivative',
    }),
  );
  const { after } = await applyStorageRepair(f.pool, current, []);
  expect(after.positions).toMatchObject([
    { type: 'media:input', id: manual.id, assetId, release: false },
  ]);
  expect(after).toMatchObject({
    usedBytes: 42,
    objectCount: 1,
    exclusiveBytes: 0,
    needsRecount: false,
  });
});

it('GET runs in a read-only transaction, takes no row lock, avoids asset/holder scans and does not create a new account row', async () => {
  await asset(40);
  const client = await pool.connect();
  await client.query('BEGIN READ ONLY');
  const query = vi.spyOn(client, 'query');
  try {
    const readonly = new StorageAccounting(client as unknown as Pool, () => policy);
    expect((await readonly.usage(owner)).usedBytes).toBe(40);
    expect((await readonly.usage('brand-new')).usedBytes).toBe(0);
    for (const [sql] of query.mock.calls) {
      expect(sql).not.toMatch(
        /\b(INSERT|UPDATE|DELETE|DISTINCT|FOR|mio_assets|mio_asset_holders)\b/i,
      );
    }
  } finally {
    query.mockRestore();
    await client.query('ROLLBACK');
    client.release();
  }
  expect(
    (await pool.query("SELECT 1 FROM mio_storage_usage WHERE owner_id='brand-new'")).rowCount,
  ).toBe(0);
  const writer = await pool.connect();
  await writer.query('BEGIN');
  await writer.query('SELECT 1 FROM mio_storage_usage WHERE owner_id=$1 FOR UPDATE', [owner]);
  try {
    expect((await storage.usage(owner)).usedBytes).toBe(40);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
});

it('holds the owner row throughout the conversation read and releases it after reconciliation', async () => {
  const image = await asset(40);
  const contender = await pool.connect();
  const lock = 'SELECT owner_id FROM mio_storage_usage WHERE owner_id=$1 FOR UPDATE NOWAIT';
  try {
    await storage.reconcileOwner(owner, [
      {
        type: 'conversation',
        read: async (id) => {
          await expect(contender.query(lock, [id])).rejects.toMatchObject({ code: '55P03' });
          return [{ type: 'conversation', id: 'current', assetIds: [image] }];
        },
      },
    ]);
    expect((await contender.query(lock, [owner])).rowCount).toBe(1);
    expect(await storage.usage(owner)).toMatchObject({ objectCount: 1, usedBytes: 40 });
  } finally {
    contender.release();
  }
});

it('serializes concurrent holder mutations without double counting or premature release', async () => {
  const id = await asset(400);
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      storage.replaceHolder(owner, { type: 'work', id: String(i), assetIds: [id] }),
    ),
  );
  await release(id);
  await Promise.all(
    Array.from({ length: 9 }, (_, i) =>
      storage.replaceHolder(owner, { type: 'work', id: String(i), assetIds: [] }),
    ),
  );
  expect(await storage.usage(owner)).toMatchObject({ usedBytes: 400, objectCount: 1 });
  await storage.replaceHolder(owner, { type: 'work', id: '9', assetIds: [] });
  expect((await storage.usage(owner)).usedBytes).toBe(0);
});

it('keeps a local materials.source_asset_id hold transactionally until deletion, excludes remote-only materials', async () => {
  const id = await asset(75),
    group = randomUUID(),
    material = randomUUID();
  await pool.query(
    `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,upstream_scope,group_type,name,auth_status,state)
    VALUES($1,$2,'onelink',$3,'onelink-volc-ark','aigc','group','not_applicable','ready')`,
    [group, owner, randomUUID()],
  );
  await pool.query(
    `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,registration_credential_version)
    VALUES($1,$2,'onelink',$3,$4,'image','m','active',1)`,
    [material, owner, group, id],
  );
  await release(id);
  expect((await storage.usage(owner)).usedBytes).toBe(75);
  await pool.query("UPDATE mio_materials SET state='deleting' WHERE id=$1", [material]);
  expect((await storage.usage(owner)).usedBytes).toBe(75);
  await pool.query("UPDATE mio_materials SET state='deleted' WHERE id=$1", [material]);
  await pool.query(
    `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,registration_credential_version)
    VALUES($1,$2,'onelink',$3,NULL,'image','remote','active',1)`,
    [randomUUID(), owner, group],
  );
  expect((await storage.usage(owner)).usedBytes).toBe(0);
});

it('revokes former owner holds on authoritative reassignment without bypassing post-I/O ownership checks', async () => {
  const id = await asset(70);
  await storage.replaceHolder(owner, { type: 'avatar', id: owner, assetIds: [id] });
  await pool.query('UPDATE mio_assets SET owner_id=$2 WHERE id=$1', [id, 'reassigned-owner']);
  expect((await storage.usage(owner)).usedBytes).toBe(0);
  expect((await storage.usage('reassigned-owner')).usedBytes).toBe(70);
  expect(
    (
      await pool.query('SELECT 1 FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2', [
        owner,
        id,
      ])
    ).rowCount,
  ).toBe(0);
  await expect(new AssetStore(pool).owned(id, owner)).rejects.toMatchObject({
    code: 'ASSET_NOT_FOUND',
  });
});

it('leases ordinary uploads from ready, hands off a real project cover and only expires unadopted leases', async () => {
  const f = await canvasFixture();
  const user = f.ownerId;
  await f.pool.query(dramaSchemaSQL);
  const store = new AssetStore(f.pool, false, checkUploadCanvas);
  const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const projects = new ProjectStore(
    new DramaDatabase(f.pool, async () => {
      throw new Error('no voice');
    }),
  );
  const create = (coverAssetId: string) =>
    projects.create(user, {
      requestId: randomUUID(),
      name: '项目',
      description: '',
      coverAssetId,
      narratorVoiceRef: null,
      aspectRatio: '16:9',
      creationMode: 'dialogue',
      visualStyle: '水墨',
      language: 'zh-CN',
      notes: '',
    });
  const upload = async (leased: string | undefined = 'upload') => {
    const id = randomUUID(),
      ticket = await store.create(id, user, 'source.png', 'image/png', 422, leased || undefined),
      claim = randomUUID();
    await f.pool.query(
      "UPDATE mio_assets SET created_at=now()-interval '22 hours',expires_at=now()+interval '2 hours' WHERE id=$1",
      [id],
    );
    await store.claim(id, user, 'etag', claim);
    const ready = await store.commit(id, user, claim, ticket.staging_key!);
    expect(ready?.state).toBe('ready');
    expect(await store.commit(id, user, claim, ticket.staging_key!)).toBeNull();
    if (leased)
      expect(
        (
          await f.pool.query(
            "SELECT expires_at>now()+interval '23 hours' AS protected FROM mio_assets WHERE id=$1",
            [id],
          )
        ).rows[0].protected,
      ).toBe(true);
    return id;
  };
  const holds = async (id: string) =>
    (
      await f.pool.query(
        'SELECT holder_type FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2 ORDER BY holder_type',
        [user, id],
      )
    ).rows.map((r) => r.holder_type);
  const cover = await upload(),
    unused = await upload(),
    legacy = await upload('');
  const canvas = await f.project();
  const scoped = await upload(canvas.firstCanvasId);
  await expect(create(scoped)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  expect(
    (
      await f.request('canvas-projects/' + canvas.projectId + '/purge', 'POST', {
        requestId: randomUUID(),
      })
    ).status,
  ).toBe(200);
  await expect(create(scoped)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  expect(await holds(scoped)).toEqual([]);
  expect(
    (
      await f.pool.query(
        'SELECT state,expires_at<=statement_timestamp() AS expired FROM mio_assets WHERE id=$1',
        [scoped],
      )
    ).rows,
  ).toEqual([{ state: 'ready', expired: true }]);
  expect(await holds(cover)).toEqual(['upload_lease']);
  expect(await holds(legacy)).toEqual(['asset']);
  const project = await create(cover);
  expect(await holds(cover)).toEqual(['drama_project:' + project.id]);
  expect(await accounting.usage(user)).toMatchObject({ usedBytes: 1266, objectCount: 3 });
  await f.pool.query('UPDATE mio_assets SET expires_at=statement_timestamp() WHERE owner_id=$1', [
    user,
  ]);
  await expect(create(unused)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  await accounting.reconcileOwner(user);
  expect(await holds(unused)).toEqual([]);
  await expect(create(unused)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  expect(await holds(legacy)).toEqual(['asset']);
  expect(await accounting.usage(user)).toMatchObject({ usedBytes: 844, objectCount: 2 });
  await projects.purge(user, project.id, {
    requestId: randomUUID(),
    baseRevision: project.revision,
  });
  expect(await accounting.usage(user)).toMatchObject({ usedBytes: 422, objectCount: 1 });
  expect(await holds(legacy)).toEqual(['asset']);
});

it.each(['avatar', 'conversation'] as const)(
  'keeps a lease through %s pre-protection and consumes it only at confirmed handoff',
  async (type) => {
    const store = new AssetStore(pool);
    const id = randomUUID(),
      claim = randomUUID(),
      ticket = await store.create(id, owner, 'image.png', 'image/png', 422, 'upload');
    await store.claim(id, owner, 'etag', claim);
    await store.commit(id, owner, claim, ticket.staging_key!);
    const reference = { type, id: type === 'avatar' ? owner : randomUUID(), assetIds: [id] };
    await storage.protectHolder(owner, reference);
    const holds = async () =>
      (
        await pool.query(
          'SELECT holder_type FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2 ORDER BY holder_type',
          [owner, id],
        )
      ).rows.map((h) => h.holder_type);
    expect(await holds()).toEqual([type, 'upload_lease']);
    if (type === 'conversation') {
      expect(
        await storage.protectAvailableConversationAssets(owner, reference.id, [id, randomUUID()]),
      ).toEqual([id]);
      expect(await holds()).toEqual([type, 'upload_lease']);
    }
    await storage.replaceHolder(owner, reference);
    expect(await holds()).toEqual([type]);
    await storage.replaceHolder(owner, { ...reference, assetIds: [] });
    expect(await storage.usage(owner)).toMatchObject({ usedBytes: 0, objectCount: 0 });
  },
);

it('an automatic media input protects expired leased bytes without conferring adoption rights', async () => {
  const f = await canvasFixture(true);
  const owner = f.ownerId;
  const storage = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const store = new AssetStore(f.pool, true);
  const id = randomUUID(),
    lease = randomUUID();
  const row = await store.create(id, owner, 'clip.mp4', 'video/mp4', 422, 'upload');
  await store.claim(id, owner, 'etag', lease);
  const ready = await store.commit(id, owner, lease, row.staging_key!);
  const intent = (await store.claimDerivative())!;
  const media = new MediaStore(f.pool);
  const { job } = await media.create(
    owner,
    {
      requestId: intent.request_id,
      operation: 'video.derivatives',
      parameters: { profile: intent.profile },
      inputs: [{ assetId: id }],
    },
    [{ assetId: id, key: ready!.raw_key!, sizeBytes: 422, etag: 'etag' }],
  );
  await store.linkDerivative(intent, job.id);
  await f.pool.query('UPDATE mio_assets SET expires_at=statement_timestamp() WHERE id=$1', [id]);
  const delayed = (await store.claimDerivative())!;
  const admitDelayed = () =>
    media.create(
      owner,
      {
        requestId: delayed.request_id,
        operation: 'video.derivatives',
        parameters: { profile: delayed.profile },
        inputs: [{ assetId: id }],
      },
      [{ assetId: id, key: ready!.raw_key!, sizeBytes: 422, etag: 'etag' }],
    );
  await expect(admitDelayed()).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  const adopt = () =>
    storage.replaceHolder(owner, {
      type: 'drama_project:' + randomUUID(),
      id: 'composition/clip',
      assetIds: [id],
    });
  await expect(adopt()).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  await storage.reconcileOwner(owner);
  await expect(admitDelayed()).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  await expect(adopt()).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  expect(await storage.usage(owner)).toMatchObject({ usedBytes: 422, objectCount: 1 });
  await media.accept({
    type: 'media.result',
    version: 1,
    messageId: randomUUID(),
    commandId: job.command_id,
    jobId: job.id,
    attemptId: job.attempt_id,
    attempt: job.attempt,
    state: 'failed',
    errorCode: 'INPUT_INVALID',
  });
  expect(await storage.usage(owner)).toMatchObject({ usedBytes: 0, objectCount: 0 });
  await expect(
    media.create(
      owner,
      {
        requestId: randomUUID(),
        operation: 'video.derivatives',
        parameters: { profile: 'canvas' },
        inputs: [{ assetId: id }],
      },
      [{ assetId: id, key: ready!.raw_key!, sizeBytes: 422, etag: 'etag' }],
    ),
  ).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  const retried = await media.retry(owner, job.id, randomUUID());
  expect(retried.attempt).toBe(2);
  expect(await storage.usage(owner)).toMatchObject({ usedBytes: 422, objectCount: 1 });
});

it('refuses a late automatic admission once an unadopted lease expires, before reconciliation', async () => {
  const f = await canvasFixture(true);
  const owner = f.ownerId;
  const store = new AssetStore(f.pool, true);
  const id = randomUUID(),
    claim = randomUUID();
  const ticket = await store.create(id, owner, 'late.mp4', 'video/mp4', 422, 'upload');
  await store.claim(id, owner, 'etag', claim);
  const ready = await store.commit(id, owner, claim, ticket.staging_key!);
  const intent = (await store.claimDerivative())!;
  await f.pool.query('UPDATE mio_assets SET expires_at=statement_timestamp() WHERE id=$1', [id]);
  await expect(
    new MediaStore(f.pool).create(
      owner,
      {
        requestId: intent.request_id,
        operation: 'video.derivatives',
        parameters: { profile: intent.profile },
        inputs: [{ assetId: id }],
      },
      [{ assetId: id, key: ready!.raw_key!, sizeBytes: 422, etag: 'etag' }],
    ),
  ).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  expect((await f.pool.query('SELECT id FROM mio_media_outbox')).rows).toEqual([]);
  const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  await accounting.reconcileOwner(owner);
  expect(await accounting.usage(owner)).toMatchObject({ usedBytes: 0, objectCount: 0 });
});

it.each(['media:input', 'compute:input', 'image_input', 'video_input', 'canvas_execution'])(
  '%s alone cannot admit an automatic derivative, only native inputs allow fresh rebinding',
  async (type) => {
    const f = await canvasFixture(true);
    const owner = f.ownerId;
    const store = new AssetStore(f.pool, true);
    const storage = new StorageAccounting(f.pool, () => defaultStoragePolicy);
    const id = randomUUID(),
      claim = randomUUID();
    const ticket = await store.create(id, owner, 'clip.mp4', 'video/mp4', 422, 'upload');
    await store.claim(id, owner, 'etag', claim);
    const ready = await store.commit(id, owner, claim, ticket.staging_key!);
    const intent = (await store.claimDerivative())!;
    await storage.replaceHolder(owner, { type, id: randomUUID(), assetIds: [id] });
    await storage.replaceHolder(owner, { type: 'upload_lease', id: 'upload', assetIds: [] });
    const create = (requestId: string) =>
      new MediaStore(f.pool).create(
        owner,
        {
          requestId,
          operation: 'video.derivatives',
          parameters: { profile: intent.profile },
          inputs: [{ assetId: id }],
        },
        [{ assetId: id, key: ready!.raw_key!, sizeBytes: 422, etag: 'etag' }],
      );
    await expect(create(intent.request_id)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
    expect((await f.pool.query('SELECT id FROM mio_media_outbox')).rows).toEqual([]);
    if (type === 'canvas_execution') {
      await expect(create(randomUUID())).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
    } else {
      const { job } = await create(randomUUID());
      expect(
        (
          await f.pool.query('SELECT automatic_derivative FROM mio_media_jobs WHERE id=$1', [
            job.id,
          ])
        ).rows,
      ).toEqual([{ automatic_derivative: false }]);
      await f.pool.query('UPDATE mio_assets SET expires_at=statement_timestamp() WHERE id=$1', [
        id,
      ]);
      await expect(create(randomUUID())).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
    }
  },
);
