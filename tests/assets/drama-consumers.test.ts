import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { PersonalFolders } from '../../src/asset-library/personal-folders.ts';
import { createLibraryDownloads } from '../../src/asset-library/downloads.ts';
import { auditAssetReferences } from '../../src/asset-library/reference-audit.ts';
import type { ReferenceAuditAsset } from '../../src/asset-library/reference-audit.ts';
import { dramaSchemaSQL } from '../../src/drama/schema.ts';
import { createDramaStore } from '../../src/drama/store.ts';
import { authDatabase } from '../support/auth-database.ts';

const secret = 'isolated-drama-consumers-secret';
const direct = (assetId: string) => ({ kind: 'direct_upload' as const, assetId });
const dramaResult = (projectId: string, assetId: string) => ({
  kind: 'drama_result' as const,
  projectId,
  assetId,
});

async function fixture() {
  const database = await authDatabase();
  const observer = new Pool({ connectionString: database.observerURL, statement_timeout: 5000 });
  const personalPools = new Set<Pool>();
  const downloaders = new Set<Awaited<ReturnType<typeof createLibraryDownloads>>>();
  const dramaStores = new Set<Awaited<ReturnType<typeof createDramaStore>>>();
  const sign = vi.fn((key: string) => `https://signed.test/${encodeURIComponent(key)}`);
  const forbidden = () => {
    throw new Error('DRAMA_CONSUMER_MUST_NOT_READ_MEDIA');
  };
  const downloadsObjects = {
    downloadTicket: vi.fn((key: string, filename: string) => ({
      downloadUrl: `https://download.test/${encodeURIComponent(filename)}?ticket=${encodeURIComponent(key)}`,
      expiresAt: '2026-12-01T00:00:00.000Z',
    })),
    downloadUrl: sign,
    head: forbidden,
    readMedia: forbidden,
    copy: forbidden,
  };
  onTestFinished(async () => {
    try {
      await Promise.all([...dramaStores].map((store) => store.close()));
    } finally {
      try {
        await Promise.all([...downloaders].map((downloads) => downloads.close()));
      } finally {
        try {
          await Promise.all([...personalPools].map((pool) => pool.end()));
        } finally {
          try {
            await observer.end();
          } finally {
            await database.close();
          }
        }
      }
    }
  });
  for (const sql of [
    assetSchemaSQL,
    assetLibrarySchemaSQL,
    personalLibrarySchemaSQL,
    dramaSchemaSQL,
  ])
    await observer.query(sql);
  const personalPool = new Pool({ connectionString: database.url, statement_timeout: 5000 });
  personalPools.add(personalPool);
  const folders = new PersonalFolders(personalPool, secret);
  const downloads = await createLibraryDownloads(database.url, downloadsObjects, true);
  downloaders.add(downloads);
  const drama = await createDramaStore(database.url, secret, {
    objects: { downloadUrl: sign },
  });
  dramaStores.add(drama);
  const asset = async (
    owner: string,
    contentType = 'image/png',
    options: { direct?: boolean } = {},
  ) => {
    const id = randomUUID();
    const filename = contentType === 'image/png' ? 'image.png' : 'clip.mp4';
    const rawKey = `drama-consumer/${id}`;
    await observer.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,staging_deleted_at)
       VALUES($1,$2,$3,$4,32,$5,$6,'ready',now(),now())`,
      [id, owner, filename, contentType, `staging-${id}`, rawKey],
    );
    if (options.direct !== false)
      await observer.query(
        'INSERT INTO mio_asset_direct_uploads(asset_id,owner_id) VALUES($1,$2)',
        [id, owner],
      );
    return { id, owner, filename, contentType, rawKey };
  };
  const history = async (owner: string, mediaAsset: { id: string }) => {
    const outputId = randomUUID();
    await observer.query(
      `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id,completed_at)
       VALUES($1,$2,'drama-consumer-fixture',$3,0,$4,now())`,
      [outputId, owner, randomUUID(), mediaAsset.id],
    );
    const historyId = randomUUID();
    await observer.query(
      `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,completed_at,source_snapshot)
       VALUES($1,$2,$3,$4,'生成图','image',now(),'{}'::jsonb)`,
      [historyId, owner, outputId, mediaAsset.id],
    );
    return historyId;
  };
  const snapshot = async () =>
    (
      await observer.query(
        `SELECT jsonb_build_object(
          'assets',(SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM mio_assets a),
          'refs',(SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM mio_library_references r),
          'items',(SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY id),'[]') FROM mio_personal_items i),
          'saves',(SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY owner_id,request_id),'[]') FROM mio_personal_save_requests s))`,
      )
    ).rows[0]!;
  return { database, observer, folders, downloads, drama, asset, history, snapshot, sign };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function projectWithCandidate(f: Fixture, owner = 'owner') {
  const project = await f.drama.createProject(owner, {
    requestId: randomUUID(),
    name: '跨域漫剧',
  });
  const subject = await f.drama.createSubject(owner, project.projectId, {
    requestId: randomUUID(),
    type: 'character',
    name: '林序',
  });
  const media = await f.asset(owner);
  const candidate = await f.drama.addSubjectCandidate(owner, subject.subjectId, {
    requestId: randomUUID(),
    source: direct(media.id),
  });
  const current = await f.drama.getSubject(owner, subject.subjectId);
  const finalized = await f.drama.setSubjectPrimary(owner, subject.subjectId, {
    candidateId: candidate.candidateId,
    baseRevision: current.revision,
  });
  return { project, subject, media, candidate, revision: finalized.revision };
}

it('keeps project resolution and download alive after the source history is deleted', async () => {
  const f = await fixture();
  const project = await f.drama.createProject('owner', {
    requestId: randomUUID(),
    name: '历史来源',
  });
  const subject = await f.drama.createSubject('owner', project.projectId, {
    requestId: randomUUID(),
    type: 'character',
    name: '主角',
  });
  const media = await f.asset('owner', 'image/png', { direct: false });
  const historyId = await f.history('owner', media);
  const candidate = await f.drama.addSubjectCandidate('owner', subject.subjectId, {
    requestId: randomUUID(),
    source: { kind: 'generation_history', historyId },
  });
  await f.observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [
    historyId,
  ]);
  const resolved = await f.drama.resolveProjectAssets('owner', project.projectId, [media.id]);
  expect(resolved.items[0]).toMatchObject({ assetId: media.id, available: true });
  expect(resolved.items[0]?.downloadUrl).toContain('signed.test');
  const download = await f.downloads.resolve('owner', dramaResult(project.projectId, media.id));
  expect(download).toMatchObject({ assetId: media.id, filename: media.filename });
  expect(download.downloadUrl).toContain('download.test');
  expect(candidate.assetId).toBe(media.id);
});

it('saves a project source to the personal library idempotently and isolates owners', async () => {
  const f = await fixture();
  const { project, media } = await projectWithCandidate(f);
  const source = dramaResult(project.projectId, media.id);
  const requestId = randomUUID();
  const first = await f.folders.saveSources('owner', { requestId, sources: [source] });
  const replay = await f.folders.saveSources('owner', { requestId, sources: [source] });
  expect(replay).toEqual(first);
  const items = (
    await f.observer.query<{ id: string; asset_id: string; source_kind: string }>(
      'SELECT id,asset_id,source_kind FROM mio_personal_items WHERE owner_id=$1',
      ['owner'],
    )
  ).rows;
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ asset_id: media.id, source_kind: 'drama_result' });
  await expect(
    f.folders.saveSources('owner', {
      requestId,
      sources: [dramaResult(project.projectId, randomUUID())],
    }),
  ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
  await expect(
    f.folders.saveSources('other-owner', { requestId: randomUUID(), sources: [source] }),
  ).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
  const otherProject = await f.drama.createProject('owner', {
    requestId: randomUUID(),
    name: '未绑定项目',
  });
  await expect(
    f.folders.saveSources('owner', {
      requestId: randomUUID(),
      sources: [dramaResult(otherProject.projectId, media.id)],
    }),
  ).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
});

it('rejects stale-only references and a project whose source position was removed', async () => {
  const f = await fixture();
  const { project, subject, media } = await projectWithCandidate(f);
  await f.observer.query('DELETE FROM mio_drama_subject_candidates WHERE subject_id=$1', [
    subject.subjectId,
  ]);
  const refs = await f.observer.query(
    "SELECT 1 FROM mio_library_references WHERE asset_id=$1 AND consumer_kind='drama-subject-candidate'",
    [media.id],
  );
  expect(refs.rowCount).toBe(1);
  await expect(
    f.folders.saveSources('owner', {
      requestId: randomUUID(),
      sources: [dramaResult(project.projectId, media.id)],
    }),
  ).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
});

it('retains save and download while rejecting candidate removal after archive', async () => {
  const f = await fixture();
  const { project, subject, media, candidate } = await projectWithCandidate(f);
  await f.folders.saveSources('owner', {
    requestId: randomUUID(),
    sources: [dramaResult(project.projectId, media.id)],
  });
  const item = (
    await f.observer.query<{ id: string }>(
      "SELECT id FROM mio_personal_items WHERE owner_id='owner' AND asset_id=$1",
      [media.id],
    )
  ).rows[0]!;
  const archived = await f.drama.archiveProject('owner', project.projectId, {
    requestId: randomUUID(),
    baseRevision: project.revision,
  });
  expect(archived.archived).toBe(true);
  expect(
    (await f.drama.resolveProjectAssets('owner', project.projectId, [media.id])).items[0],
  ).toMatchObject({ available: true });
  await expect(
    f.folders.saveSources('owner', {
      requestId: randomUUID(),
      sources: [dramaResult(project.projectId, media.id)],
    }),
  ).resolves.toMatchObject({ items: [expect.objectContaining({ assetId: media.id })] });
  await expect(
    f.downloads.resolve('owner', dramaResult(project.projectId, media.id)),
  ).resolves.toMatchObject({ assetId: media.id });
  await expect(
    f.drama.deleteSubjectCandidate('owner', subject.subjectId, candidate.candidateId, {
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED' });
  const personalDownload = await f.downloads.resolve('owner', {
    kind: 'personal_library',
    libraryItemId: item.id,
  });
  expect(personalDownload).toMatchObject({ assetId: media.id });
  expect(
    (await f.drama.resolveProjectAssets('owner', project.projectId, [media.id])).items[0],
  ).toMatchObject({ assetId: media.id, available: true });
});

it('audits drama positions exactly and reports a missing hold', async () => {
  const f = await fixture();
  const { project, subject, media, candidate } = await projectWithCandidate(f);
  await f.observer.query(
    "DELETE FROM mio_library_references WHERE consumer_kind='drama-subject-candidate' AND position_key=$1",
    [candidate.candidateId],
  );
  const pages: ReferenceAuditAsset[][] = [];
  const summary = await auditAssetReferences(f.database.url, {
    assetIds: [media.id],
    onPage: async (page) => {
      pages.push(page.items);
    },
  });
  expect(summary.status).toBe('complete');
  expect(summary.observedSources).toContain('drama');
  const asset = pages.flat()[0]!;
  expect(asset.sources.drama).toMatchObject({ observed: '2', missingReference: '1' });
  expect(asset.holds.business).toBe('3');
  expect(project.projectId).toBeTruthy();
  expect(subject.subjectId).toBeTruthy();
});

it('fails closed when project signing is unavailable', async () => {
  const f = await fixture();
  const { project, media } = await projectWithCandidate(f);
  const broken = await createDramaStore(f.database.url, secret, {
    objects: {
      downloadUrl: () => {
        throw new Error('SIGN_FAILED');
      },
    },
  });
  onTestFinished(() => broken.close());
  expect(
    (await broken.resolveProjectAssets('owner', project.projectId, [media.id])).items[0],
  ).toEqual({
    assetId: media.id,
    available: false,
  });
});
