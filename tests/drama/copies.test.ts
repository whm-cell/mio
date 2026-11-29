import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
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
  f = await dramaFixture();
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

it('reserves the frozen copy snapshot across source edits and restart, remapping all episode positions and multi-asset slots', async () => {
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
    await transaction(f.pool, (client) =>
      syncDramaReferences(
        client,
        f.owner.userId,
        p.id,
        kinds.map((kind) => ({
          position: { kind, id: randomUUID(), episodeId: e.id },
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
    expect(holds).toHaveLength(17);
    expect(holds.filter((row) => row.holder_id === 'cover')).toEqual([
      { holder_id: 'cover', asset_id: cover },
    ]);
    expect(
      holds.filter((row) => row.holder_id.startsWith(`episode/${targetEpisode}/`)),
    ).toHaveLength(16);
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
