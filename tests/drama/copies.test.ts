import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import type { CandidateRow, SubjectRow } from '../../src/drama/subject-contracts.ts';
import type { ShotCandidate, ShotRow } from '../../src/drama/storyboard-contracts.ts';
import { emptyCreationForm } from '../../src/drama/storyboard-contracts.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import { findFixtureRoute } from '../providers/fixtures/onelink-routes-fixture.ts';
import { dramaFixture } from './fixture.ts';
import { syncDramaReferences } from '../../src/drama/references.ts';
import { transaction } from '../../src/generations/transaction.ts';
import type {
  CopySnapshot,
  EpisodeRow,
  OperationRow,
  ProjectRow,
  StyleRow,
} from '../../src/drama/contracts.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
beforeAll(async () => {
  f = await dramaFixture({ images: true, imports: true });
}, 45000);
afterAll(async () => {
  await f?.close();
});
const call = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
  f.api(path, body, f.owner.cookie, method);
async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json() as Promise<T>;
}

it('reserves the frozen copy snapshot across edits and restart and excludes holds without copied business records', async () => {
  const resume = await f.pauseCopies();
  try {
    const style = await json<StyleRow>(
      await call('/api/v1/visual-styles', {
        requestId: randomUUID(),
        name: '复制画风',
        profile: '水彩',
      }),
      201,
    );
    const cover = await f.asset(),
      first = await f.asset(),
      second = await f.asset();
    const p = await json<ProjectRow>(
      await call('/api/v1/drama-projects', {
        requestId: randomUUID(),
        name: '待复制源',
        aspectRatio: '9:16',
        creationMode: 'narration',
        visualStyle: `custom:${style.id}`,
        coverAssetId: cover,
      }),
      201,
    );
    const e = await json<EpisodeRow>(
      await call(`/api/v1/drama-projects/${p.id}/episodes`, {
        requestId: randomUUID(),
        episodeNumber: 1,
        title: '第一集',
      }),
      201,
    );
    await json(
      await call(
        `/api/v1/drama-episodes/${e.id}/script`,
        { requestId: randomUUID(), baseRevision: 1, text: '复制受理前正文' },
        'PUT',
      ),
    );
    const kinds = [
      'source',
      'subject',
      'shot-candidate',
      'creation-form',
      'shot-audio',
      'composition',
      'render',
      'export',
    ] as const;
    const positionIds = new Map(kinds.map((kind) => [kind, randomUUID()]));
    await transaction(f.pool, (client) =>
      syncDramaReferences(
        client,
        f.owner.userId,
        p.id,
        kinds.map((kind) => ({
          position: { kind, id: positionIds.get(kind)!, episodeId: e.id },
          assetIds: [first, second],
        })),
      ),
    );
    const op = await json<OperationRow>(
      await call(`/api/v1/drama-projects/${p.id}/copies`, {
        requestId: randomUUID(),
        baseRevision: 1,
      }),
      202,
    );
    const snapshot = (
      await f.pool.query<{ state: string; snapshot: CopySnapshot }>(
        'SELECT state,snapshot FROM mio_drama_operations WHERE id=$1',
        [op.id],
      )
    ).rows[0]!;
    expect(snapshot.state).toBe('pending');
    const targetEpisode = snapshot.snapshot.episodes[0]!.id;
    expect(targetEpisode).not.toBe(e.id);
    const holds = (
      await f.pool.query<{ holder_id: string; asset_id: string }>(
        'SELECT holder_id,asset_id FROM mio_asset_holders WHERE holder_type=$1 ORDER BY holder_id,asset_id',
        [`drama_project:${op.projectId}`],
      )
    ).rows;
    const inherited = [
      'source',
      'subject',
      'shot-candidate',
      'creation-form',
      'shot-audio',
    ] as const;
    const expected = [
      { holder_id: 'cover', asset_id: cover },
      ...inherited.flatMap((kind) =>
        [first, second].map((asset_id) => ({
          holder_id: `episode/${targetEpisode}/${kind}/${positionIds.get(kind)!}`,
          asset_id,
        })),
      ),
    ];
    expect(holds).toHaveLength(expected.length);
    expect(holds).toEqual(expect.arrayContaining(expected));
    const sourceOnly = (
      await f.pool.query<{ holder_id: string; asset_id: string }>(
        `SELECT holder_id,asset_id FROM mio_asset_holders
        WHERE holder_type=$1 AND split_part(holder_id,'/',3) IN ('composition','render','export')`,
        [`drama_project:${p.id}`],
      )
    ).rows;
    expect(sourceOnly).toHaveLength(6);
    expect(sourceOnly).toEqual(
      expect.arrayContaining(
        (['composition', 'render', 'export'] as const)
          .map((kind) => `episode/${e.id}/${kind}/${positionIds.get(kind)!}`)
          .flatMap((holder_id) => [first, second].map((asset_id) => ({ holder_id, asset_id }))),
      ),
    );
    await json(
      await call(
        `/api/v1/drama-projects/${p.id}`,
        { baseRevision: 1, coverAssetId: null, visualStyle: '水墨' },
        'PATCH',
      ),
    );
    await json(
      await call(
        `/api/v1/drama-episodes/${e.id}/script`,
        { requestId: randomUUID(), baseRevision: 2, text: '复制受理后改稿' },
        'PUT',
      ),
    );
    const styleDeletion = await call(
      `/api/v1/visual-styles/${style.id}`,
      { baseRevision: 1 },
      'DELETE',
    );
    expect(await json(styleDeletion, 409)).toMatchObject({ error: { code: 'STYLE_IN_USE' } });
    // Stop the actual plugin with work pending; startup must recover that durable operation.
    await f.reload();
    await expect
      .poll(
        async () =>
          (await json<OperationRow>(await call(`/api/v1/drama-operations/${op.id}`))).state,
      )
      .toBe('succeeded');
    expect(await json(await call(`/api/v1/drama-projects/${op.projectId}`))).toMatchObject({
      coverAssetId: cover,
      visualStyle: `custom:${style.id}`,
      revision: 1,
    });
    const episodes = await json<{ items: EpisodeRow[] }>(
      await call(`/api/v1/drama-projects/${op.projectId}/episodes`),
    );
    expect(episodes.items).toEqual([
      expect.objectContaining({
        id: targetEpisode,
        text: '复制受理前正文',
        status: 'scripted',
        revision: 1,
      }),
    ]);
    expect(
      (
        await f.pool.query(
          'SELECT holder_id,asset_id FROM mio_asset_holders WHERE holder_type=$1 ORDER BY holder_id,asset_id',
          [`drama_project:${op.projectId}`],
        )
      ).rows,
    ).toEqual(holds);
    const operation = (
      await f.pool.query('SELECT snapshot FROM mio_drama_operations WHERE id=$1', [op.id])
    ).rows[0]!;
    expect(operation.snapshot).toEqual({});
    expect(f.objects.copy).not.toHaveBeenCalled();
    expect(f.providerTransport).not.toHaveBeenCalled();
  } finally {
    resume();
  }
});

it('does not execute a pending copy after source archive and releases only its reserved target holds', async () => {
  const resume = await f.pauseCopies();
  try {
    const coverAssetId = await f.asset();
    const p = await json<ProjectRow>(
      await call('/api/v1/drama-projects', {
        requestId: randomUUID(),
        name: '归档中的源',
        aspectRatio: '1:1',
        creationMode: 'dialogue',
        visualStyle: '水彩',
        coverAssetId,
      }),
      201,
    );
    const op = await json<OperationRow>(
      await call(`/api/v1/drama-projects/${p.id}/copies`, {
        requestId: randomUUID(),
        baseRevision: 1,
      }),
      202,
    );
    await json(await call(`/api/v1/drama-projects/${p.id}`, { baseRevision: 1 }, 'DELETE'));
    resume();
    await expect
      .poll(
        async () =>
          (await json<OperationRow>(await call(`/api/v1/drama-operations/${op.id}`))).state,
      )
      .toBe('failed');
    expect(await json(await call(`/api/v1/drama-operations/${op.id}`))).toMatchObject({
      errorCode: 'PROJECT_ARCHIVED',
    });
    expect(
      (
        await f.pool.query(
          'SELECT holder_type FROM mio_asset_holders WHERE asset_id=$1 ORDER BY holder_type',
          [coverAssetId],
        )
      ).rows,
    ).toEqual([{ holder_type: 'asset' }, { holder_type: `drama_project:${p.id}` }]);
    expect((await call(`/api/v1/drama-projects/${op.projectId}`)).status).toBe(404);
    expect(
      await json(
        await call('/api/v1/assets/resolve', { assetIds: [coverAssetId], dramaProjectId: p.id }),
      ),
    ).toMatchObject({ assets: [{ available: true }] });
  } finally {
    resume();
  }
});

async function imageProject() {
  return json<ProjectRow>(
    await call('/api/v1/drama-projects', {
      requestId: randomUUID(),
      name: '图片快照',
      aspectRatio: '16:9',
      creationMode: 'dialogue',
      visualStyle: 'PRIVATE_STYLE',
    }),
    201,
  );
}

async function imageSubject(projectId: string, kind: string, name: string) {
  return json<SubjectRow>(
    await call(`/api/v1/drama-projects/${projectId}/subjects`, {
      requestId: randomUUID(),
      kind,
      name,
      displayPrompt: name + '设定图',
    }),
    201,
  );
}

async function uploadImage(name: string) {
  const png = await sharp({ create: { width: 4, height: 3, channels: 3, background: 'blue' } })
    .png()
    .toBuffer();
  return f.uploadOriginal(name + '.png', 'image/png', png);
}

async function generate(projectId: string, url: string, body: object) {
  const accepted = await json<{ id: string }>(
    await call(url, { requestId: randomUUID(), ...body }),
    202,
  );
  const result = await vi.waitFor(
    async () => {
      const current = await json<{ state: string; output: { jobId: string }[] }>(
        await call(`/api/v1/drama-projects/${projectId}/tasks/${accepted.id}`),
      );
      expect(current.state, JSON.stringify(current.output)).toBe('succeeded');
      return current;
    },
    { timeout: 8000 },
  );
  const jobId = result.output[0]!.jobId;
  const { rows } = await f.pool.query<{
    assetId: string;
    completedAt: Date;
    historyId: string;
    registeredAt: Date;
  }>(
    `SELECT o.asset_id AS "assetId",a.created_at AS "completedAt",h.id AS "historyId",h.completed_at AS "registeredAt"
     FROM mio_image_outputs o JOIN mio_assets a ON a.id=o.asset_id
     JOIN mio_asset_history h ON h.business_task_id=o.job_id::text AND h.output_index=o.output_index
     WHERE o.job_id=$1 AND o.output_index=0`,
    [jobId],
  );
  expect(rows).toHaveLength(1);
  const { assetId, completedAt, registeredAt, historyId } = rows[0]!;
  expect(completedAt).toEqual(registeredAt);
  expect(await json(await call('/api/v1/compute/images/' + jobId))).toEqual({
    jobId,
    status: 'completed',
    requestedCount: 1,
    errorCode: null,
    errorMessage: null,
    recoverable: false,
    assetIds: [assetId],
    outputs: [{ index: 0, assetId }],
  });
  return { taskId: accepted.id, assetId, completedAt: completedAt.toISOString(), historyId };
}

async function deleteHistory(path: string, historyIds: string[]) {
  await json(
    await call('/api/v1/asset-history/deletions', { requestId: randomUUID(), historyIds }),
  );
  expect(await json(await call(path + '/generation-history'))).toMatchObject({ items: [] });
}

async function expectHeld(projectId: string, position: string, assetIds: string[]) {
  const { rows } = await f.pool.query<{ asset_id: string }>(
    'SELECT asset_id FROM mio_asset_holders WHERE holder_type=$1 AND holder_id=$2 ORDER BY asset_id',
    ['drama_project:' + projectId, position],
  );
  expect(rows.map(({ asset_id }) => asset_id)).toEqual([...assetIds].sort());
  expect(
    await json(await call('/api/v1/assets/resolve', { dramaProjectId: projectId, assetIds })),
  ).toMatchObject({
    assets: assetIds.map((assetId) => ({
      assetId,
      available: true,
      originalUrl: expect.stringContaining('https://cos.invalid/'),
    })),
  });
}

async function copyAndArchive(project: ProjectRow) {
  const path = '/api/v1/drama-projects/' + project.id;
  const { revision } = await json<ProjectRow>(await call(path));
  const op = await json<OperationRow>(
    await call(path + '/copies', { requestId: randomUUID(), baseRevision: revision }),
    202,
  );
  await expect
    .poll(
      async () => (await json<OperationRow>(await call('/api/v1/drama-operations/' + op.id))).state,
      { timeout: 8000 },
    )
    .toBe('succeeded');
  expect(await json(await call(path, { baseRevision: revision }, 'DELETE'))).toMatchObject({
    status: 'archived',
  });
  return op.projectId;
}

it('freezes both provider names and subject inputs, releases only obsolete references and copies adopted snapshots', async () => {
  const p = await imageProject();
  const s = await imageSubject(p.id, 'character', '阿青');
  const path = '/api/v1/drama-subjects/' + s.id;
  const candidates = async (id: string) =>
    json<{ items: CandidateRow[]; revision: number }>(
      await call('/api/v1/drama-subjects/' + id + '/candidates'),
    );
  const refs = async (assetIds: string[]) =>
    json<{ revision: number }>(
      await call(
        path + '/references',
        {
          baseRevision: (await candidates(s.id)).revision,
          assetIds,
          primaryAssetId: assetIds.at(-1) ?? null,
        },
        'PUT',
      ),
    );
  const modelA = await f.imageModel();
  const provider = vi.mocked(createProviderService).mock.results.at(-1)!.value as ReturnType<
    typeof createProviderService
  >;
  const route = findFixtureRoute('gpt-image-2', 'image.generate');
  await provider.importRoutes([
    {
      ...route,
      paramSpec: {
        ...route.paramSpec,
        allowedSizes: ['2K'],
        allowedAspectRatios: ['16:9'],
        resolutionSizeMap: { '2K': { '16:9': '2560x1440' } },
      },
    },
  ]);
  await f.pool.query(
    "UPDATE mio_provider_catalog_models SET display_label='目录模型 A' WHERE raw_model_id='gpt-image-2'",
  );
  await writeCustomProviderPolicy(f.pool, {
    enabled: true,
    expectedRevision: 0,
    updatedBy: 'snapshot-test',
  });
  const card = await json<{ id: string }>(
    await call('/api/v1/providers/custom', {
      displayName: 'Relay',
      baseUrl: 'https://relay.example.com/v1',
      authMode: 'bearer',
      apiKey: 'fixture-image-key',
      defaultProtocol: 'openai-chat',
    }),
    201,
  );
  const { model } = await json<{ model: { modelRef: string } }>(
    await call(`/api/v1/providers/custom/${card.id}/models`, {
      rawModelId: 'custom-portrait',
      displayName: '自定义 B',
      usage: 'image',
      driver: 'openai-images',
      operation: 'image.generate',
    }),
    201,
  );
  const a = await uploadImage('A'),
    b = await uploadImage('B'),
    shared = await uploadImage('shared');
  const first = await generate(p.id, path + '/generations', {
    baseRevision: (await refs([shared, a])).revision,
    modelRef: modelA,
    parameters: { aspect_ratio: '16:9', size: '2K' },
  });
  await f.pool.query(
    "UPDATE mio_provider_catalog_models SET display_label=NULL WHERE raw_model_id='gpt-image-2'",
  );
  const second = await generate(p.id, path + '/generations', {
    baseRevision: (await refs([shared, b])).revision,
    modelRef: model.modelRef,
    generationMode: 'three_view',
    parameters: { aspect_ratio: '9:16', size: '4K' },
  });
  expect(second.completedAt).not.toBe(first.completedAt);
  await refs([]);
  await deleteHistory(path, [first.historyId, second.historyId]);
  const listed = await candidates(s.id);
  const images = [first, second];
  expect(listed.items).toMatchObject(
    images.map(({ assetId, taskId }) => ({ assetId, taskId, outputIndex: 0 })),
  );
  for (const item of listed.items)
    expect(new Date(item.createdAt).toISOString()).toBe(item.createdAt);
  expect(listed.items.map((item) => item.generation)).toEqual([
    {
      modelRef: modelA,
      modelName: '目录模型 A',
      ratio: '16:9',
      resolution: '2K',
      generationMode: 'single',
      completedAt: first.completedAt,
      references: [a, shared].map((assetId) => ({ assetId, role: 'reference_image' })),
    },
    {
      modelRef: model.modelRef,
      modelName: '自定义 B',
      ratio: '9:16',
      resolution: '4K',
      generationMode: 'three_view',
      completedAt: second.completedAt,
      references: [b, shared].map((assetId) => ({ assetId, role: 'reference_image' })),
    },
  ]);
  expect(JSON.stringify(listed)).not.toMatch(
    /PRIVATE_STYLE|providerPrompt|https:|fixture-image-key|command/,
  );
  await expectHeld(p.id, 'subject/' + s.id, [a, b, shared, first.assetId, second.assetId]);
  const removed = await json<{ revision: number }>(
    await call(
      path + '/candidates/' + listed.items[0]!.id,
      { baseRevision: listed.revision },
      'DELETE',
    ),
  );
  expect(
    await json(await call('/api/v1/assets/resolve', { dramaProjectId: p.id, assetIds: [a, b] })),
  ).toMatchObject({
    assets: [
      { assetId: a, available: false },
      { assetId: b, available: true, originalUrl: expect.any(String) },
    ],
  });
  const remaining = [b, shared, second.assetId];
  await expectHeld(p.id, 'subject/' + s.id, remaining);
  const primary = await json<{ revision: number }>(
    await call(
      path + '/primary',
      { baseRevision: removed.revision, candidateId: listed.items[1]!.id },
      'PUT',
    ),
  );
  const clone = await json<SubjectRow>(
    await call(path + '/copies', { requestId: randomUUID(), baseRevision: primary.revision }),
    201,
  );
  await json(await call(path, { baseRevision: primary.revision }, 'DELETE'));
  const adopted = {
    assetId: second.assetId,
    generation: listed.items[1]!.generation,
    taskId: null,
    outputIndex: null,
  };
  expect((await candidates(clone.id)).items).toMatchObject([adopted]);
  await expectHeld(p.id, 'subject/' + clone.id, remaining);
  const copied = await copyAndArchive(p);
  const { items } = await json<{ items: SubjectRow[] }>(
    await call('/api/v1/drama-projects/' + copied + '/subjects'),
  );
  expect(items).toHaveLength(1);
  expect((await candidates(items[0]!.id)).items).toMatchObject([adopted]);
  await expectHeld(copied, 'subject/' + items[0]!.id, remaining);
}, 25000);

it('keeps the accepted shot names and deduplicated reference roles across draft changes, shot deletion and project archive', async () => {
  const p = await imageProject();
  const modelRef = await f.imageModel();
  const episode = await json<EpisodeRow>(
    await call(`/api/v1/drama-projects/${p.id}/episodes`, {
      requestId: randomUUID(),
      episodeNumber: 1,
      title: '第一集',
    }),
    201,
  );
  const primary = async (kind: string, name: string) => {
    const subject = await imageSubject(p.id, kind, name);
    const url = '/api/v1/drama-subjects/' + subject.id;
    const assetId = await uploadImage(name);
    const candidate = await json<CandidateRow & { revision: number }>(
      await call(url + '/candidates', {
        requestId: randomUUID(),
        baseRevision: subject.revision,
        assetId,
        source: 'project_upload',
      }),
      201,
    );
    const selected = await json<{ revision: number }>(
      await call(
        url + '/primary',
        { baseRevision: candidate.revision, candidateId: candidate.id },
        'PUT',
      ),
    );
    return { subject, url, assetId, candidate, revision: selected.revision };
  };
  const role = await primary('character', '阿青');
  const scene = await primary('scene', '古城');
  const draft = await uploadImage('草稿图');
  const shot = await json<ShotRow>(
    await call(`/api/v1/drama-episodes/${episode.id}/shots`, {
      requestId: randomUUID(),
      shotNumber: 1,
      description: '镜头',
      framing: '中景',
      cameraMotion: '固定机位',
      angle: '平视拍摄',
      composition: '中心构图',
      durationSeconds: 4,
      imagePrompt: `@[${role.subject.id}]走进@[${scene.subject.id}]，@[${role.subject.id}]回头`,
      subjectIds: [scene.subject.id, role.subject.id],
      creationForm: {
        ...emptyCreationForm,
        references: [
          { assetId: draft, mediaType: 'image', role: '  色调  ' },
          { assetId: role.assetId, mediaType: 'image', role: '重复引用' },
        ],
      },
    }),
    201,
  );
  const path = '/api/v1/drama-shots/' + shot.id;
  const candidates = async (id: string) =>
    json<{ revision: number; items: ShotCandidate[] }>(
      await call('/api/v1/drama-shots/' + id + '/candidates'),
    );
  const result = await generate(p.id, path + '/image-generations', {
    baseRevision: shot.revision,
    modelRef,
  });
  expect(await json(await call(path + '/generation-history'))).toMatchObject({
    items: [{ displayPrompt: '@阿青走进@古城，@阿青回头' }],
  });
  await deleteHistory(path, [result.historyId]);
  for (const { url, subject, candidate, revision } of [role, scene]) {
    const cleared = await json<{ revision: number }>(
      await call(url + '/primary', { baseRevision: revision }, 'DELETE'),
    );
    const removed = await json<{ revision: number }>(
      await call(url + '/candidates/' + candidate.id, { baseRevision: cleared.revision }, 'DELETE'),
    );
    await json(
      await call(url, { baseRevision: removed.revision, name: subject.name + '改名' }, 'PATCH'),
    );
  }
  const changed = await json<ShotRow>(
    await call(
      path,
      {
        requestId: randomUUID(),
        baseRevision: (await candidates(shot.id)).revision,
        creationForm: emptyCreationForm,
        imagePrompt: '改稿',
        subjectIds: [],
      },
      'PATCH',
    ),
  );
  const original = (await candidates(shot.id)).items[0]!;
  expect(new Date(original.createdAt).toISOString()).toBe(original.createdAt);
  expect(original).toMatchObject({
    taskId: result.taskId,
    outputIndex: 0,
    displayPrompt: '@阿青走进@古城，@阿青回头',
  });
  expect(original.generation).toEqual({
    modelRef,
    modelName: 'gpt-image-2',
    ratio: null,
    resolution: null,
    completedAt: result.completedAt,
    references: [
      { assetId: role.assetId, role: 'character', name: '阿青' },
      { assetId: scene.assetId, role: 'scene', name: '古城' },
      { assetId: draft, role: 'reference_image', name: '色调' },
    ],
  });
  const held = [result.assetId, role.assetId, scene.assetId, draft];
  await expectHeld(p.id, `episode/${episode.id}/shot-candidate/${shot.id}`, held);
  const invalid = await call(path + '/candidates', {
    requestId: randomUUID(),
    baseRevision: changed.revision,
    assetId: draft,
    mediaType: 'video',
    source: 'library_selected',
  });
  expect(await json(invalid, 404)).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
  const noRefs = await generate(p.id, path + '/image-generations', {
    baseRevision: changed.revision,
    modelRef,
    promptOverride: `  @[${role.subject.id}]离开  `,
  });
  const latest = await candidates(shot.id);
  expect(latest.items[0]).toEqual(original);
  expect(latest.items[1]!.displayPrompt).toBe('@阿青改名离开');
  expect(latest.items[1]!.generation).toEqual({
    modelRef,
    modelName: 'gpt-image-2',
    ratio: null,
    resolution: null,
    completedAt: noRefs.completedAt,
    references: [],
  });
  const selected = await json<{ revision: number }>(
    await call(
      path + '/final',
      {
        requestId: randomUUID(),
        baseRevision: latest.revision,
        mediaType: 'image',
        candidateId: original.id,
      },
      'PUT',
    ),
  );
  const clone = await json<ShotRow>(
    await call(path + '/copies', { requestId: randomUUID(), baseRevision: selected.revision }),
    201,
  );
  await json(await call(path, { baseRevision: selected.revision }, 'DELETE'));
  const adopted = {
    taskId: null,
    outputIndex: null,
    generation: original.generation,
    assetId: result.assetId,
    displayPrompt: original.displayPrompt,
  };
  expect((await candidates(clone.id)).items).toMatchObject([adopted]);
  await expectHeld(p.id, `episode/${episode.id}/shot-candidate/${clone.id}`, held);
  const copied = await copyAndArchive(p);
  const { items } = await json<{ items: EpisodeRow[] }>(
    await call('/api/v1/drama-projects/' + copied + '/episodes'),
  );
  const episodeId = items[0]!.id;
  const { shots } = await json<{ shots: ShotRow[] }>(
    await call(`/api/v1/drama-episodes/${episodeId}/storyboard`),
  );
  expect(shots).toHaveLength(1);
  const copyId = shots[0]!.id;
  expect((await candidates(copyId)).items).toMatchObject([adopted]);
  await expectHeld(copied, `episode/${episodeId}/shot-candidate/${copyId}`, held);
}, 25000);

it('uses the surviving original output index on partial results and leaves snapshotless history null', async () => {
  const p = await imageProject();
  const s = await imageSubject(p.id, 'prop', '铜戒');
  const path = '/api/v1/drama-subjects/' + s.id;
  const modelRef = await f.imageModel();
  const png = await sharp({ create: { width: 4, height: 3, channels: 3, background: 'blue' } })
    .png()
    .toBuffer();
  f.imageTransport.mockResolvedValueOnce(
    Response.json({ data: [{ b64_json: 'YmFk' }, { b64_json: png.toString('base64') }] }),
  );
  const accepted = await json<{ id: string }>(
    await call(path + '/generations', {
      requestId: randomUUID(),
      baseRevision: s.revision,
      modelRef,
      parameters: { n: 2 },
    }),
    202,
  );
  const task = await vi.waitFor(
    async () => {
      const state = await json<{ state: string; output: { jobId: string }[] }>(
        await call(`/api/v1/drama-projects/${p.id}/tasks/${accepted.id}`),
      );
      expect(state.state).toBe('failed');
      return state;
    },
    { timeout: 8000 },
  );
  const jobId = task.output[0]!.jobId;
  const { rows } = await f.pool.query(
    `SELECT o.output_index,o.asset_id,a.created_at FROM mio_image_outputs o
     JOIN mio_assets a ON a.id=o.asset_id WHERE o.job_id=$1`,
    [jobId],
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].output_index).toBe(1);
  expect(await json(await call('/api/v1/compute/images/' + jobId))).toMatchObject({
    status: 'partial',
    outputs: [{ index: 1, assetId: rows[0].asset_id }],
  });
  // This unregistered spelling is rejected by the existing HTTP boundary.
  expect(await json(await call('/api/v1/generations/images/' + jobId), 403)).toMatchObject({
    error: { code: 'ORIGIN_DENIED' },
  });
  const read = async () => json<{ items: CandidateRow[] }>(await call(path + '/candidates'));
  const { items } = await read();
  expect(items).toMatchObject([
    {
      source: 'generated',
      taskId: accepted.id,
      outputIndex: 1,
      assetId: rows[0].asset_id,
      generation: {
        modelRef,
        completedAt: rows[0].created_at.toISOString(),
        generationMode: 'single',
        references: [],
      },
    },
  ]);
  // Simulate a pre-migration candidate with a task identity and no stored snapshot.
  await f.pool.query(
    'UPDATE mio_drama_subject_candidates SET generation_snapshot=NULL WHERE id=$1',
    [items[0]!.id],
  );
  expect((await read()).items).toEqual([{ ...items[0], generation: null }]);
});
