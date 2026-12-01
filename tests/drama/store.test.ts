import { createHash, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { dramaSchemaSQL } from '../../src/drama/schema.ts';
import { createDramaStore } from '../../src/drama/store.ts';
import { authDatabase } from '../support/auth-database.ts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture() {
  const database = await authDatabase();
  const observer = new Pool({ connectionString: database.observerURL });
  await observer.query(assetSchemaSQL);
  await observer.query(assetLibrarySchemaSQL);
  await observer.query(personalLibrarySchemaSQL);
  await observer.query(dramaSchemaSQL);
  const objects = {
    downloadUrl: (key: string) => `https://signed.test/${encodeURIComponent(key)}`,
  };
  const store = await createDramaStore(database.url, 'drama-test-secret', { objects });
  cleanups.push(async () => {
    try {
      await store.close();
    } finally {
      try {
        await observer.end();
      } finally {
        await database.close();
      }
    }
  });
  const asset = async (
    owner: string,
    contentType = 'image/png',
    options: { directUpload?: boolean; personalPolicy?: boolean } = {},
  ) => {
    const id = randomUUID();
    await observer.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,staging_deleted_at)
       VALUES($1,$2,$3,$4,16,$5,$6,'ready',now(),now())`,
      [
        id,
        owner,
        contentType === 'image/png' ? 'image.png' : 'clip.mp4',
        contentType,
        `staging-${id}`,
        `raw-${id}`,
      ],
    );
    if (options.directUpload !== false)
      await observer.query(
        'INSERT INTO mio_asset_direct_uploads(asset_id,owner_id) VALUES($1,$2)',
        [id, owner],
      );
    if (options.personalPolicy)
      await observer.query(
        "INSERT INTO mio_asset_upload_policies(asset_id,purpose) VALUES($1,'personal-library')",
        [id],
      );
    return id;
  };
  const history = async (owner: string, assetId: string) => {
    const outputId = randomUUID();
    await observer.query(
      `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id,completed_at)
       VALUES($1,$2,'image',$3,0,$4,now())`,
      [outputId, owner, randomUUID(), assetId],
    );
    const id = randomUUID();
    await observer.query(
      `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,completed_at,source_snapshot)
       VALUES($1,$2,$3,$4,'生成图','image',now(),'{}'::jsonb)`,
      [id, owner, outputId, assetId],
    );
    return id;
  };
  const personalItem = async (owner: string, assetId: string) => {
    const root = randomUUID();
    const folder = randomUUID();
    await observer.query(
      `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,name_key,display_depth)
       VALUES($1,$2,NULL,'根','根',2)`,
      [root, owner],
    );
    await observer.query(
      `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,name_key,display_depth)
       VALUES($1,$2,$3,'子','子',3)`,
      [folder, owner, root],
    );
    const id = randomUUID();
    await observer.query(
      `INSERT INTO mio_personal_items(id,owner_id,folder_id,name,name_key,asset_id)
       VALUES($1,$2,$3,'图片','图片',$4)`,
      [id, owner, folder, assetId],
    );
    await observer.query(
      `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
       VALUES($1,$2,$3,'personal-library-item',$4,'source')`,
      [randomUUID(), owner, assetId, id],
    );
    return { id, root, folder };
  };
  const referenceCount = async (assetId: string) =>
    Number(
      (
        await observer.query<{ n: string }>(
          'SELECT count(*) AS n FROM mio_library_references WHERE asset_id=$1',
          [assetId],
        )
      ).rows[0]!.n,
    );
  return { database, observer, store, asset, history, personalItem, referenceCount, objects };
}

const projectInput = (name = '漫剧项目') => ({ requestId: randomUUID(), name });
const direct = (assetId: string) => ({ kind: 'direct_upload' as const, assetId });

it('creates the schema and rejects cross-owner children', async () => {
  const f = await fixture();
  const owner = 'owner-a';
  const project = await f.store.createProject(owner, projectInput());
  const episode = await f.store.createEpisode(owner, project.projectId, {
    requestId: randomUUID(),
    title: '第一集',
  });
  const subject = await f.store.createSubject(owner, project.projectId, {
    requestId: randomUUID(),
    type: 'character',
    name: '林序',
  });
  const outsider = await f.store.createProject('owner-b', projectInput('别人的项目'));
  const foreignEpisode = await f.store.createEpisode('owner-b', outsider.projectId, {
    requestId: randomUUID(),
  });
  await expect(
    f.observer.query(
      'INSERT INTO mio_drama_episode_subjects(episode_id,subject_id,owner_id) VALUES($1,$2,$3)',
      [foreignEpisode.episodeId, subject.subjectId, owner],
    ),
  ).rejects.toMatchObject({ code: '23503' });
  await expect(
    f.observer.query(
      'INSERT INTO mio_drama_episode_subjects(episode_id,subject_id,owner_id) VALUES($1,$2,$3)',
      [episode.episodeId, subject.subjectId, 'owner-b'],
    ),
  ).rejects.toMatchObject({ code: '23503' });
});

it('is idempotent per stable requestId and rejects conflicting reuse', async () => {
  const f = await fixture();
  const owner = 'owner';
  const input = projectInput('同名项目');
  const first = await f.store.createProject(owner, input);
  expect(await f.store.createProject(owner, input)).toEqual(first);
  await expect(f.store.createProject(owner, { ...input, name: '换名' })).rejects.toMatchObject({
    code: 'REQUEST_CONFLICT',
  });
});

it('replays legacy receipts only for the resource recorded in the response', async () => {
  const f = await fixture();
  const owner = 'owner';
  const project = await f.store.createProject(owner, projectInput());
  const other = await f.store.createProject(owner, projectInput('另一个'));
  const episode = await f.store.createEpisode(owner, project.projectId, {
    requestId: randomUUID(),
  });
  const subject = await f.store.createSubject(owner, project.projectId, {
    requestId: randomUUID(),
    type: 'character',
    name: '角色',
  });
  const deletedEpisodeInput = { requestId: randomUUID() };
  const deletedSubjectInput = { requestId: randomUUID() };
  const archiveInput = { requestId: randomUUID() };
  const deletedEpisode = await f.store.deleteEpisode(owner, episode.episodeId, deletedEpisodeInput);
  const deletedSubject = await f.store.deleteSubject(owner, subject.subjectId, deletedSubjectInput);
  const archived = await f.store.archiveProject(owner, project.projectId, archiveInput);
  for (const [operation, input] of [
    ['episode-delete', deletedEpisodeInput],
    ['subject-delete', deletedSubjectInput],
    ['project-archive', archiveInput],
  ] as const) {
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    await f.observer.query(
      'UPDATE mio_drama_requests SET input_hash=$1 WHERE owner_id=$2 AND operation=$3 AND request_id=$4',
      [hash, owner, operation, input.requestId],
    );
  }
  expect(await f.store.deleteEpisode(owner, episode.episodeId, deletedEpisodeInput)).toEqual(
    deletedEpisode,
  );
  expect(await f.store.deleteSubject(owner, subject.subjectId, deletedSubjectInput)).toEqual(
    deletedSubject,
  );
  expect(await f.store.archiveProject(owner, project.projectId, archiveInput)).toEqual(archived);
  await expect(f.store.archiveProject(owner, other.projectId, archiveInput)).rejects.toMatchObject({
    code: 'REQUEST_CONFLICT',
  });
  await expect(
    f.store.deleteEpisode(owner, randomUUID(), deletedEpisodeInput),
  ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
  await expect(
    f.store.deleteSubject(owner, randomUUID(), deletedSubjectInput),
  ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
});

it('archives out of the active list while keeping cover references and signing access', async () => {
  const f = await fixture();
  const owner = 'owner';
  const cover = await f.asset(owner);
  const project = await f.store.createProject(owner, {
    ...projectInput(),
    coverSource: direct(cover),
  });
  expect(await f.referenceCount(cover)).toBe(1);
  const archived = await f.store.archiveProject(owner, project.projectId, {
    requestId: randomUUID(),
    baseRevision: project.revision,
  });
  expect(archived.archived).toBe(true);
  expect(await f.store.listProjects(owner, { q: '', cursor: null, limit: 10 })).toMatchObject({
    items: [],
  });
  expect(await f.referenceCount(cover)).toBe(1);
  const resolved = await f.store.resolveProjectAssets(owner, project.projectId, [cover]);
  expect(resolved.items[0]).toMatchObject({ assetId: cover, available: true });
  const saved = await f.store.listProjects(owner, {
    q: '',
    cursor: null,
    limit: 10,
    status: 'archived',
  });
  expect(saved.items.map((item) => item.projectId)).toEqual([project.projectId]);
  expect(saved.items[0]?.archivedAt).toBeTruthy();
  expect(
    (
      await f.store.listProjects('other', {
        q: '',
        cursor: null,
        limit: 10,
        status: 'archived',
      })
    ).items,
  ).toEqual([]);
});

it('rejects stale revisions, arbitrary cover assets and signs held covers', async () => {
  const f = await fixture();
  const owner = 'owner';
  const firstCover = await f.asset(owner);
  const secondCover = await f.asset(owner);
  const unownedForProject = await f.asset(owner);
  const project = await f.store.createProject(owner, {
    ...projectInput(),
    coverSource: direct(firstCover),
  });
  await expect(
    f.store.patchProject(owner, project.projectId, {
      baseRevision: project.revision,
      coverAssetId: unownedForProject,
    }),
  ).rejects.toMatchObject({ code: 'ASSET_NOT_HELD_BY_PROJECT' });
  const patched = await f.store.patchProject(owner, project.projectId, {
    baseRevision: project.revision,
    name: '改名',
    coverSource: direct(secondCover),
  });
  expect(patched.name).toBe('改名');
  expect(await f.referenceCount(firstCover)).toBe(0);
  expect(await f.referenceCount(secondCover)).toBe(1);
  await expect(
    f.store.patchProject(owner, project.projectId, {
      baseRevision: project.revision,
      name: '旧版本',
    }),
  ).rejects.toMatchObject({ code: 'REVISION_CONFLICT', currentRevision: patched.revision });
});

it('maintains manual episodes with forward-only status', async () => {
  const f = await fixture();
  const owner = 'owner';
  const project = await f.store.createProject(owner, projectInput());
  const first = await f.store.createEpisode(owner, project.projectId, { requestId: randomUUID() });
  const second = await f.store.createEpisode(owner, project.projectId, { requestId: randomUUID() });
  expect([first.number, second.number]).toEqual([1, 2]);
  const scripted = await f.store.patchEpisode(owner, first.episodeId, {
    baseRevision: first.revision,
    status: 'scripted',
    title: '开场',
  });
  expect(scripted.status).toBe('scripted');
  await expect(
    f.store.patchEpisode(owner, first.episodeId, {
      baseRevision: scripted.revision,
      status: 'draft',
    }),
  ).rejects.toMatchObject({ code: 'EPISODE_STATUS_REGRESSION' });
});

it('authorizes candidates only from exact live history, personal item and direct upload provenance', async () => {
  const f = await fixture();
  const owner = 'owner';
  const project = await f.store.createProject(owner, projectInput());
  const subject = await f.store.createSubject(owner, project.projectId, {
    requestId: randomUUID(),
    type: 'character',
    name: '林序',
  });
  const plain = await f.asset(owner, 'image/png', { directUpload: false });
  await expect(
    f.store.addSubjectCandidate(owner, subject.subjectId, {
      requestId: randomUUID(),
      source: direct(plain),
    }),
  ).rejects.toMatchObject({ code: 'DIRECT_UPLOAD_NOT_ACTIVE' });
  const personalUpload = await f.asset(owner, 'image/png', { personalPolicy: true });
  await expect(
    f.store.addSubjectCandidate(owner, subject.subjectId, {
      requestId: randomUUID(),
      source: direct(personalUpload),
    }),
  ).rejects.toMatchObject({ code: 'DIRECT_UPLOAD_NOT_ACTIVE' });

  const historyAsset = await f.asset(owner, 'image/png', { directUpload: false });
  const historyId = await f.history(owner, historyAsset);
  const fromHistory = await f.store.addSubjectCandidate(owner, subject.subjectId, {
    requestId: randomUUID(),
    source: { kind: 'generation_history', historyId },
  });
  expect(fromHistory.assetId).toBe(historyAsset);
  await expect(
    f.store.addSubjectCandidate(owner, subject.subjectId, {
      requestId: randomUUID(),
      source: direct(historyAsset),
    }),
  ).rejects.toMatchObject({ code: 'DIRECT_UPLOAD_NOT_ACTIVE' });
  await f.observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [
    historyId,
  ]);
  await expect(
    f.store.addSubjectCandidate(owner, subject.subjectId, {
      requestId: randomUUID(),
      source: { kind: 'generation_history', historyId },
    }),
  ).rejects.toMatchObject({ code: 'HISTORY_NOT_ACTIVE' });

  const libraryAsset = await f.asset(owner, 'image/png', { directUpload: false });
  const item = await f.personalItem(owner, libraryAsset);
  const fromLibrary = await f.store.addSubjectCandidate(owner, subject.subjectId, {
    requestId: randomUUID(),
    source: { kind: 'personal_library', libraryItemId: item.id },
  });
  expect(fromLibrary.assetId).toBe(libraryAsset);
  await f.observer.query(
    "DELETE FROM mio_library_references WHERE consumer_kind='personal-library-item' AND resource_id=$1",
    [item.id],
  );
  await expect(
    f.store.addSubjectCandidate(owner, subject.subjectId, {
      requestId: randomUUID(),
      source: { kind: 'personal_library', libraryItemId: item.id },
    }),
  ).rejects.toMatchObject({ code: 'LIBRARY_ITEM_NOT_ACTIVE' });
  await f.observer.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
     VALUES($1,$2,$3,'personal-library-item',$4,'source')`,
    [randomUUID(), owner, libraryAsset, item.id],
  );
  await f.observer.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
    item.root,
  ]);
  await expect(
    f.store.addSubjectCandidate(owner, subject.subjectId, {
      requestId: randomUUID(),
      source: { kind: 'personal_library', libraryItemId: item.id },
    }),
  ).rejects.toMatchObject({ code: 'LIBRARY_ITEM_NOT_ACTIVE' });
  await f.observer.query('UPDATE mio_personal_folders SET deleted_at=NULL WHERE id=$1', [
    item.root,
  ]);
  await f.observer.query(
    'UPDATE mio_personal_folders SET parent_id=$3 WHERE id=$1 AND owner_id=$2',
    [item.root, owner, item.folder],
  );
  await expect(
    f.store.addSubjectCandidate(owner, subject.subjectId, {
      requestId: randomUUID(),
      source: { kind: 'personal_library', libraryItemId: item.id },
    }),
  ).rejects.toMatchObject({ code: 'LIBRARY_ITEM_NOT_ACTIVE' });
  await f.observer.query(
    'UPDATE mio_personal_folders SET parent_id=NULL WHERE id=$1 AND owner_id=$2',
    [item.root, owner],
  );
  await f.observer.query(
    'UPDATE mio_personal_folders SET parent_id=NULL WHERE id=$1 AND owner_id=$2',
    [item.folder, owner],
  );
  await expect(
    f.store.addSubjectCandidate(owner, subject.subjectId, {
      requestId: randomUUID(),
      source: { kind: 'personal_library', libraryItemId: item.id },
    }),
  ).rejects.toMatchObject({ code: 'LIBRARY_ITEM_NOT_ACTIVE' });

  const video = await f.asset(owner, 'video/mp4');
  await expect(
    f.store.addSubjectCandidate(owner, subject.subjectId, {
      requestId: randomUUID(),
      source: direct(video),
    }),
  ).rejects.toMatchObject({ code: 'SUBJECT_MEDIA_TYPE_INVALID' });
});

it('keeps subject finals distinct from candidates and clears only the removed position', async () => {
  const f = await fixture();
  const owner = 'owner';
  const project = await f.store.createProject(owner, projectInput());
  const subject = await f.store.createSubject(owner, project.projectId, {
    requestId: randomUUID(),
    type: 'character',
    name: '林序',
  });
  const other = await f.store.createSubject(owner, project.projectId, {
    requestId: randomUUID(),
    type: 'scene',
    name: '雨夜',
  });
  const image = await f.asset(owner);
  const candidate = await f.store.addSubjectCandidate(owner, subject.subjectId, {
    requestId: randomUUID(),
    source: direct(image),
  });
  await f.store.addSubjectCandidate(owner, other.subjectId, {
    requestId: randomUUID(),
    source: direct(image),
  });
  expect(await f.referenceCount(image)).toBe(2);
  const current = await f.store.getSubject(owner, subject.subjectId);
  const finalized = await f.store.setSubjectPrimary(owner, subject.subjectId, {
    candidateId: candidate.candidateId,
    baseRevision: current.revision,
  });
  expect(finalized.primaryCandidateId).toBe(candidate.candidateId);
  expect(await f.referenceCount(image)).toBe(3);
  const removed = await f.store.deleteSubjectCandidate(
    owner,
    subject.subjectId,
    candidate.candidateId,
    {
      requestId: randomUUID(),
    },
  );
  expect(removed.clearedFinal).toBe(true);
  expect(await f.referenceCount(image)).toBe(1);
});

it('accepts saved project positions as references and rejects arbitrary assets', async () => {
  const f = await fixture();
  const owner = 'owner';
  const project = await f.store.createProject(owner, projectInput());
  const subject = await f.store.createSubject(owner, project.projectId, {
    requestId: randomUUID(),
    type: 'character',
    name: '林序',
  });
  const saved = await f.asset(owner);
  const fresh = await f.asset(owner);
  const candidate = await f.store.addSubjectCandidate(owner, subject.subjectId, {
    requestId: randomUUID(),
    source: direct(saved),
  });
  const current = await f.store.getSubject(owner, subject.subjectId);
  const savedRefs = await f.store.setSubjectReferences(owner, subject.subjectId, {
    baseRevision: current.revision,
    assetIds: [saved],
  });
  expect(savedRefs.referenceAssetIds).toEqual([saved]);
  const snapshot = await f.store.getSubject(owner, subject.subjectId);
  await expect(
    f.store.setSubjectReferences(owner, subject.subjectId, {
      baseRevision: snapshot.revision,
      assetIds: [fresh],
    }),
  ).rejects.toMatchObject({ code: 'ASSET_NOT_HELD_BY_PROJECT' });
  const directRefs = await f.store.setSubjectReferences(owner, subject.subjectId, {
    baseRevision: snapshot.revision,
    items: [direct(fresh)],
  });
  expect(directRefs.referenceAssetIds).toEqual([fresh]);
  expect(candidate.assetId).toBe(saved);
});

it('exposes only current shot selections and enforces media type', async () => {
  const f = await fixture();
  const owner = 'owner';
  const project = await f.store.createProject(owner, projectInput());
  const episode = await f.store.createEpisode(owner, project.projectId, {
    requestId: randomUUID(),
  });
  const subject = await f.store.createSubject(owner, project.projectId, {
    requestId: randomUUID(),
    type: 'character',
    name: '林序',
  });
  const shot = await f.store.createShot(owner, episode.episodeId, {
    requestId: randomUUID(),
    content: { heading: '近景', description: '林序抬头' },
    subjectIds: [subject.subjectId],
  });
  const image = await f.asset(owner);
  const video = await f.asset(owner, 'video/mp4');
  await expect(
    f.store.addShotCandidate(owner, shot.shotId, {
      requestId: randomUUID(),
      source: direct(image),
      mediaType: 'video',
    }),
  ).rejects.toMatchObject({ code: 'MEDIA_TYPE_MISMATCH' });
  const imageCandidate = await f.store.addShotCandidate(owner, shot.shotId, {
    requestId: randomUUID(),
    source: direct(image),
  });
  await f.store.addShotCandidate(owner, shot.shotId, {
    requestId: randomUUID(),
    source: direct(video),
  });
  const current = await f.store.shot(owner, shot.shotId);
  await f.store.setShotFinal(owner, shot.shotId, {
    candidateId: imageCandidate.candidateId,
    baseRevision: current.revision,
  });
  const over = await f.store.overview(owner, project.projectId);
  const board = over.assets.storyboards[0] as { shots: { image: unknown; video: unknown }[] };
  expect(board.shots[0]).toMatchObject({
    image: { candidateId: imageCandidate.candidateId, assetId: image },
    video: null,
  });
});

it('resolves only exact current business positions and fails closed on signing errors', async () => {
  const f = await fixture();
  const owner = 'owner';
  const project = await f.store.createProject(owner, projectInput());
  const subject = await f.store.createSubject(owner, project.projectId, {
    requestId: randomUUID(),
    type: 'prop',
    name: '怀表',
  });
  const held = await f.asset(owner);
  const unrelated = await f.asset(owner);
  const foreign = await f.asset('other-owner');
  await f.store.addSubjectCandidate(owner, subject.subjectId, {
    requestId: randomUUID(),
    source: direct(held),
  });
  const resolved = await f.store.resolveProjectAssets(owner, project.projectId, [
    held,
    unrelated,
    foreign,
  ]);
  expect(resolved.items).toEqual([
    expect.objectContaining({
      assetId: held,
      available: true,
      downloadUrl: expect.stringContaining('https://signed.test/'),
    }),
    { assetId: unrelated, available: false },
    { assetId: foreign, available: false },
  ]);
  const broken = await createDramaStore(f.database.url, 'drama-test-secret', {
    objects: {
      downloadUrl: () => {
        throw new Error('SIGN_FAILED');
      },
    },
  });
  cleanups.push(() => broken.close());
  const failed = await broken.resolveProjectAssets(owner, project.projectId, [held]);
  expect(failed.items).toEqual([{ assetId: held, available: false }]);
  await f.observer.query(
    'DELETE FROM mio_drama_subject_candidates WHERE subject_id=$1 AND owner_id=$2',
    [subject.subjectId, owner],
  );
  const stale = await f.store.resolveProjectAssets(owner, project.projectId, [held]);
  expect(stale.items).toEqual([{ assetId: held, available: false }]);
});

it('locks project, asset, source and business rows in that order', async () => {
  const f = await fixture();
  const owner = 'owner';
  const project = await f.store.createProject(owner, projectInput());
  const subject = await f.store.createSubject(owner, project.projectId, {
    requestId: randomUUID(),
    type: 'character',
    name: '林序',
  });
  const libraryAsset = await f.asset(owner, 'image/png', { directUpload: false });
  const item = await f.personalItem(owner, libraryAsset);
  const order: string[] = [];
  const original = Client.prototype.query;
  const intercept = function (this: Client, ...args: unknown[]): unknown {
    const first = args[0];
    const sql =
      typeof first === 'string'
        ? first
        : first && typeof first === 'object' && 'text' in first
          ? String(first.text)
          : '';
    if (sql.includes('mio_drama_projects WHERE id=$1 AND owner_id=$2 FOR UPDATE'))
      order.push('project');
    else if (
      sql.includes('FROM mio_assets WHERE id=$1 AND owner_id=$2') &&
      sql.includes('FOR UPDATE')
    )
      order.push('asset');
    else if (sql.includes('FROM mio_personal_items i') && sql.includes('FOR SHARE OF i'))
      order.push('source');
    else if (sql.includes('mio_drama_subjects WHERE id=$1 AND owner_id=$2 FOR UPDATE'))
      order.push('subject');
    return Reflect.apply(original, this, args);
  };
  const spy = vi
    .spyOn(Client.prototype, 'query')
    .mockImplementation(intercept as unknown as Client['query']);
  try {
    await f.store.addSubjectCandidate(owner, subject.subjectId, {
      requestId: randomUUID(),
      source: { kind: 'personal_library', libraryItemId: item.id },
    });
  } finally {
    spy.mockRestore();
  }
  const unique = order.filter((value, index) => order.indexOf(value) === index);
  expect(unique.slice(0, 4)).toEqual(['project', 'asset', 'source', 'subject']);
});

it('binds pagination cursors to the actual owner and filter', async () => {
  const f = await fixture();
  await f.store.createProject('owner-a', projectInput('一'));
  await f.store.createProject('owner-a', projectInput('二'));
  const page = await f.store.listProjects('owner-a', { q: '', cursor: null, limit: 1 });
  expect(page.nextCursor).toBeTruthy();
  await expect(
    f.store.listProjects('owner-b', { q: '', cursor: page.nextCursor!, limit: 1 }),
  ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
  await expect(
    f.store.listProjects('owner-a', { q: '一', cursor: page.nextCursor!, limit: 1 }),
  ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
  await expect(
    f.store.listProjects('owner-a', {
      q: '',
      cursor: page.nextCursor!,
      limit: 1,
      status: 'archived',
    }),
  ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
});
