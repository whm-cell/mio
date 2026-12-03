import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import { dramaFixture } from './fixture.ts';
import { protocolResponse } from '../onelink/fixture.ts';
import type { ProjectRow, WorkspaceRow, EpisodeRow } from '../../src/drama/contracts.ts';
import type {
  ScriptRevision,
  ScriptStructure,
  StructureRow,
  TaskRow,
} from '../../src/drama/script-contracts.ts';
type ActiveStructure = StructureRow & { readonly data: ScriptStructure };
import { syncDramaReferences } from '../../src/drama/references.ts';
import { transaction } from '../../src/generations/transaction.ts';
import { DramaTaskRunner } from '../../src/drama/task-runner.ts';
import { estimateTokens } from '../../src/prompts/budget.ts';
import { structureSpec } from '../../src/drama/structure-spec.ts';
import type { StructurePromptInput } from '../../src/drama/script-contracts.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
let chat: Awaited<ReturnType<Awaited<ReturnType<typeof dramaFixture>>['chat']>>;
beforeAll(async () => {
  f = await dramaFixture({ dialogue: true });
  chat = await f.chat();
}, 45000);
afterAll(async () => {
  await f?.close();
});
const base = (id: string) => `/api/v1/drama-projects/${id}`;
const call = (
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  cookie = f.owner.cookie,
) => f.api(path, body, cookie, method);
async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json() as Promise<T>;
}
async function error(response: Response, status: number, code: string) {
  expect(await json(response, status)).toMatchObject({ error: { code } });
}
function output(count = 3, title = '分集') {
  return JSON.stringify({
    schema: 'mio.drama.structure.v1',
    worldbuilding: '山城',
    scriptDesign: '寻找失踪的人',
    subjects: [{ kind: 'character', name: '阿青', description: '年轻侦探' }],
    items: Array.from({ length: count }, (_, index) => ({
      ref: `E${String(index + 1).padStart(2, '0')}`,
      title: `${title}${index + 1}`,
      summary: `摘要${index + 1}`,
      text: `正文${index + 1}`,
    })),
  });
}
async function project(
  text = '第一集，阿青离开山城。第二集，寻找线索。第三集，回到家乡。',
  cookie = f.owner.cookie,
) {
  const created = await json<ProjectRow>(
    await call(
      '/api/v1/drama-projects',
      {
        requestId: randomUUID(),
        name: '剧本工作区',
        aspectRatio: '16:9',
        creationMode: 'dialogue',
        visualStyle: '水墨',
      },
      'POST',
      cookie,
    ),
    201,
  );
  const workspace = await json<WorkspaceRow>(
    await call(
      `${base(created.id)}/script/text`,
      { requestId: randomUUID(), baseRevision: 1, text },
      'PUT',
      cookie,
    ),
  );
  return { ...created, workspace };
}
async function task(id: string, taskId: string) {
  let last: TaskRow | undefined;
  await vi.waitFor(
    async () => {
      last = await json<TaskRow>(await call(`${base(id)}/tasks/${taskId}`));
      expect(last.state).not.toBe('pending');
      expect(last.state).not.toBe('running');
    },
    { timeout: 12000, interval: 50 },
  );
  return last!;
}
async function confirm(id: string, baseRevision = 2, count = 3) {
  f.respond(output(count));
  const accepted = await json<TaskRow>(
    await call(`${base(id)}/script/confirm`, {
      requestId: randomUUID(),
      baseRevision,
      modelRef: chat.modelRef,
      episodeCount: count,
    }),
    202,
  );
  expect((await task(id, accepted.id)).state).toBe('succeeded');
  return json<WorkspaceRow>(await call(`${base(id)}/script`));
}

it('runs confirm, ordered structure edits, publish/reopen, resplit/regenerate and immutable restore through authenticated HTTP', async () => {
  const p = await project();
  const path = `${base(p.id)}/script`;
  const initial = await json<WorkspaceRow>(await call(path));
  expect(initial).toMatchObject({ text: p.workspace.text, stage: 'draft', revision: 2 });
  await error(await call(path, undefined, 'GET', f.other.cookie), 404, 'PROJECT_NOT_FOUND');
  await error(
    await call(`${path}/text`, { requestId: randomUUID(), baseRevision: 1, text: '过期' }, 'PUT'),
    409,
    'REVISION_CONFLICT',
  );
  const before = f.modelRequests.length;
  const structured = await confirm(p.id);
  expect(structured).toMatchObject({ stage: 'structured', revision: 3 });
  const rawRequest = f.modelRequests[before]!;
  expect(rawRequest.body).toMatchObject({ model: chat.modelId });
  expect(rawRequest.body).not.toHaveProperty('reasoning_effort');
  expect(rawRequest.body).not.toHaveProperty('tools');
  const frozen = (
    await f.pool.query(
      'SELECT snapshot,credential_snapshot,input FROM mio_drama_tasks WHERE project_id=$1',
      [p.id],
    )
  ).rows[0]!;
  expect(frozen.snapshot).not.toHaveProperty('apiKey');
  expect(JSON.stringify(frozen)).not.toContain('synthetic-drama-key');
  expect(frozen.input).toHaveLength(1);
  let structure = await json<ActiveStructure>(await call(`${path}/structure`));
  const [one, two, three] = structure.data.items;
  const extra = { itemId: randomUUID(), title: '插入', summary: '', text: '' };
  const edited = await json<WorkspaceRow>(
    await call(
      `${path}/structure`,
      {
        requestId: randomUUID(),
        baseRevision: 3,
        operations: [
          { op: 'add', index: 1, item: extra },
          {
            op: 'update',
            itemId: one!.itemId,
            changes: { title: '开端', summary: '', text: '更新正文' },
          },
          { op: 'remove', itemId: extra.itemId },
          { op: 'reorder', itemIds: [three!.itemId, one!.itemId, two!.itemId] },
        ],
      },
      'PATCH',
    ),
  );
  expect(edited.revision).toBe(4);
  await error(
    await call(
      `${path}/structure`,
      {
        requestId: randomUUID(),
        baseRevision: 3,
        operations: [{ op: 'remove', itemId: one!.itemId }],
      },
      'PATCH',
    ),
    409,
    'REVISION_CONFLICT',
  );
  const publishInput = {
    requestId: randomUUID(),
    baseRevision: 4,
    impactPolicy: 'preserve_downstream',
  };
  const published = await json<WorkspaceRow>(
    await call(`${path}/structure/publish`, publishInput),
    201,
  );
  expect(published).toMatchObject({ revision: 5, stage: 'published' });
  expect(await json(await call(`${path}/structure/publish`, publishInput), 201)).toEqual(published);
  let episodes = await json<{ items: EpisodeRow[] }>(await call(`${base(p.id)}/episodes`));
  expect(episodes.items.map((episode) => [episode.itemId, episode.status])).toEqual([
    [three!.itemId, 'scripted'],
    [one!.itemId, 'scripted'],
    [two!.itemId, 'scripted'],
  ]);
  const episodeIds = episodes.items.map((episode) => episode.id);
  await error(
    await call(`${path}/text`, { requestId: randomUUID(), baseRevision: 5, text: '锁定' }, 'PUT'),
    409,
    'SCRIPT_PUBLISHED',
  );
  await json(await call(`${path}/reopen`, { requestId: randomUUID(), baseRevision: 5 }), 201);
  f.respond(output(3, '重拆'));
  const resplit = await json<TaskRow>(
    await call(`${path}/structure/resplit`, {
      requestId: randomUUID(),
      baseRevision: 6,
      modelRef: chat.modelRef,
      episodeCount: 3,
    }),
    202,
  );
  expect(await task(p.id, resplit.id)).toMatchObject({
    state: 'succeeded',
    templateVersion: 'drama.script_resplit@v1',
    settledRevision: 7,
  });
  structure = await json<ActiveStructure>(await call(`${path}/structure`));
  f.respond(output(1, '重写'));
  const regenerated = await json<TaskRow>(
    await call(`${path}/structure/items/${structure.data.items[0]!.itemId}/regenerate`, {
      requestId: randomUUID(),
      baseRevision: 7,
      modelRef: chat.modelRef,
      instruction: '强调悬疑',
    }),
    202,
  );
  expect(await task(p.id, regenerated.id)).toMatchObject({
    state: 'succeeded',
    templateVersion: 'drama.episode_regenerate@v1',
    settledRevision: 8,
  });
  await json(
    await call(`${path}/structure/publish`, {
      requestId: randomUUID(),
      baseRevision: 8,
      impactPolicy: 'preserve_downstream',
    }),
    201,
  );
  episodes = await json<{ items: EpisodeRow[] }>(await call(`${base(p.id)}/episodes`));
  expect(episodes.items.map((episode) => episode.id)).toEqual(episodeIds);
  expect(episodes.items[0]!.title).toBe('重写1');
  const history = await json<{ items: ScriptRevision[] }>(await call(`${path}/revisions`));
  const original = history.items.find((revision) => revision.revision === 2)!;
  const revision = await json<ScriptRevision>(await call(`${path}/revisions/${original.id}`));
  expect(revision).toMatchObject({ source: 'manual', text: p.workspace.text });
  const restored = await json<WorkspaceRow>(
    await call(`${path}/restore`, {
      requestId: randomUUID(),
      baseRevision: 9,
      revisionId: original.id,
    }),
    201,
  );
  expect(restored).toMatchObject({ revision: 10, text: revision.text, stage: 'dialogue' });
  expect((await json<{ items: EpisodeRow[] }>(await call(`${base(p.id)}/episodes`))).items).toEqual(
    episodes.items,
  );
  expect(await json(await call(`${path}/revisions/${original.id}`))).toEqual(revision);
});

it('uses only 1+1 repair, freezes request identity and settles concurrent edits as conflicted without overwrite', async () => {
  const p = await project();
  const path = `${base(p.id)}/script`;
  const before = f.modelRequests.length;
  f.respond(output().replace('"ref":"E01"', '"ref":"E99"'));
  f.respond(output());
  const input = {
    requestId: randomUUID(),
    baseRevision: 2,
    modelRef: chat.modelRef,
    episodeCount: 3,
  };
  const accepted = await json<TaskRow>(await call(`${path}/confirm`, input), 202);
  expect(await task(p.id, accepted.id)).toMatchObject({
    state: 'succeeded',
    observations: [{ purpose: 'structured' }, { purpose: 'structured-repair' }],
  });
  expect(f.modelRequests.length - before).toBe(2);
  expect(await json(await call(`${path}/confirm`, input), 202)).toEqual(accepted);
  await error(
    await call(`${path}/confirm`, { ...input, episodeCount: 2 }),
    409,
    'REQUEST_CONFLICT',
  );
  expect(f.modelRequests.length - before).toBe(2);
  const q = await project();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.modelResponses.push(async (request) => {
    entered.resolve();
    await release.promise;
    return protocolResponse(request, output());
  });
  const pending = await json<TaskRow>(
    await call(`${base(q.id)}/script/confirm`, { ...input, requestId: randomUUID() }),
    202,
  );
  try {
    await entered.promise;
    await json(
      await call(
        `${base(q.id)}/script/text`,
        { requestId: randomUUID(), baseRevision: 2, text: '用户并发新稿' },
        'PUT',
      ),
    );
  } finally {
    release.resolve();
  }
  expect(await task(q.id, pending.id)).toMatchObject({
    state: 'conflicted',
    output: { schema: 'mio.drama.structure.v1' },
    settledRevision: null,
  });
  expect(await json(await call(`${base(q.id)}/script`))).toMatchObject({
    revision: 3,
    text: '用户并发新稿',
    stage: 'draft',
  });
});

it('never resends unknown executions, does not repair max-tokens, and stops after a second invalid output', async () => {
  for (const mode of ['unknown', 'truncated', 'invalid'] as const) {
    const p = await project();
    const before = f.modelRequests.length;
    f.respond(
      mode === 'invalid' ? '{}' : output(),
      mode === 'unknown' ? 'incomplete' : mode === 'truncated' ? 'max-tokens' : undefined,
    );
    if (mode === 'invalid') f.respond('{}');
    const input = { requestId: randomUUID(), baseRevision: 2, modelRef: chat.modelRef };
    const accepted = await json<TaskRow>(await call(`${base(p.id)}/script/confirm`, input), 202);
    expect(await task(p.id, accepted.id)).toMatchObject({
      state: mode === 'unknown' ? 'unknown' : 'failed',
    });
    expect(f.modelRequests.length - before).toBe(mode === 'invalid' ? 2 : 1);
    await json(await call(`${base(p.id)}/script/confirm`, input), 202);
    await f.reload();
    expect((await task(p.id, accepted.id)).state).toBe(mode === 'unknown' ? 'unknown' : 'failed');
    expect(f.modelRequests.length - before).toBe(mode === 'invalid' ? 2 : 1);
  }
});

it('preserves matched downstream holders and blocks removed downstream episodes unless explicitly archived', async () => {
  const p = await project();
  const path = `${base(p.id)}/script`;
  await confirm(p.id);
  const structure = await json<ActiveStructure>(await call(`${path}/structure`));
  await json(
    await call(`${path}/structure/publish`, {
      requestId: randomUUID(),
      baseRevision: 3,
      impactPolicy: 'preserve_downstream',
    }),
    201,
  );
  const episodes = (await json<{ items: EpisodeRow[] }>(await call(`${base(p.id)}/episodes`)))
    .items;
  const assetId = await f.asset();
  await transaction(f.pool, (client) =>
    syncDramaReferences(client, f.owner.userId, p.id, [
      {
        position: { kind: 'creation-form', episodeId: episodes[0]!.id, id: 'shot' },
        assetIds: [assetId],
      },
      { position: { kind: 'render', episodeId: episodes[1]!.id, id: 'v1' }, assetIds: [assetId] },
    ]),
  );
  await json(await call(`${path}/reopen`, { requestId: randomUUID(), baseRevision: 4 }), 201);
  await json(
    await call(
      `${path}/structure`,
      {
        requestId: randomUUID(),
        baseRevision: 5,
        operations: [
          { op: 'remove', itemId: structure.data.items[1]!.itemId },
          { op: 'update', itemId: structure.data.items[0]!.itemId, changes: { title: '保留下游' } },
        ],
      },
      'PATCH',
    ),
  );
  await error(
    await call(`${path}/structure/publish`, {
      requestId: randomUUID(),
      baseRevision: 6,
      impactPolicy: 'preserve_downstream',
    }),
    409,
    'STRUCTURE_DOWNSTREAM_CONFLICT',
  );
  await json(
    await call(`${path}/structure/publish`, {
      requestId: randomUUID(),
      baseRevision: 6,
      impactPolicy: 'archive_removed',
    }),
    201,
  );
  const holds = (
    await f.pool.query(
      'SELECT holder_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2',
      [f.owner.userId, `drama_project:${p.id}`],
    )
  ).rows;
  expect(holds).toEqual([{ holder_id: `episode/${episodes[0]!.id}/creation-form/shot` }]);
  expect(
    (await json<{ items: EpisodeRow[] }>(await call(`${base(p.id)}/episodes`))).items.map(
      (episode) => episode.id,
    ),
  ).toEqual([episodes[0]!.id, episodes[2]!.id]);
});

it('plans long text before dispatch, preserves chunk order and keeps the selected model on every request', async () => {
  const smallChat = await f.chat(f.other.userId, 8192);
  const text = Array.from(
    { length: 7 },
    (_, index) => `场景${index + 1}\n${'线索与人物动作。'.repeat(300)}\n\n`,
  ).join('');
  const p = await project(text, f.other.cookie);
  const round = vi.spyOn(DramaTaskRunner.prototype, 'round').mockResolvedValue();
  const before = f.modelRequests.length;
  let accepted: TaskRow;
  let plan: StructurePromptInput[];
  try {
    accepted = await json<TaskRow>(
      await call(
        `${base(p.id)}/script/confirm`,
        {
          requestId: randomUUID(),
          baseRevision: 2,
          modelRef: smallChat.modelRef,
          episodeCount: 3,
        },
        'POST',
        f.other.cookie,
      ),
      202,
    );
    plan = (
      await f.pool.query<{ input: StructurePromptInput[] }>(
        'SELECT input FROM mio_drama_tasks WHERE id=$1',
        [accepted.id],
      )
    ).rows[0]!.input;
    expect(f.modelRequests.length).toBe(before);
    expect(plan.length).toBeGreaterThan(1);
    expect(plan.map((chunk) => chunk.text).join('')).toBe(text);
    for (const chunk of plan) {
      const built = structureSpec('script_confirm').buildInput(chunk);
      expect(
        estimateTokens(built.system) +
          estimateTokens(built.sharedContext ?? '') +
          estimateTokens(built.prompt) +
          2048 * 2 +
          1024,
      ).toBeLessThanOrEqual(8192);
    }
    for (const [index] of plan.entries()) {
      const value = JSON.parse(output()) as { items: { text: string }[] };
      value.items.forEach((item) => {
        item.text = `chunk-${index}`;
      });
      f.respond(JSON.stringify(value));
    }
  } finally {
    round.mockRestore();
  }
  f.drama.wake();
  let settled: TaskRow | undefined;
  await vi.waitFor(
    async () => {
      settled = await json<TaskRow>(
        await call(`${base(p.id)}/tasks/${accepted.id}`, undefined, 'GET', f.other.cookie),
      );
      expect(settled.state).toBe('succeeded');
    },
    { timeout: 12000, interval: 50 },
  );
  expect(f.modelRequests.slice(before).map(({ body }) => body.model)).toEqual(
    plan.map(() => smallChat.modelId),
  );
  expect(settled!.output!.items[0]!.text).toBe(plan.map((_, index) => `chunk-${index}`).join('\n'));
});

it('recovers running work as unknown without dispatch and serializes two competing runners', async () => {
  const p = await project();
  const round = vi.spyOn(DramaTaskRunner.prototype, 'round').mockResolvedValue();
  let accepted: TaskRow;
  try {
    accepted = await json<TaskRow>(
      await call(`${base(p.id)}/script/confirm`, {
        requestId: randomUUID(),
        baseRevision: 2,
        modelRef: chat.modelRef,
      }),
      202,
    );
    await f.pool.query("UPDATE mio_drama_tasks SET state='running' WHERE id=$1", [accepted.id]);
  } finally {
    round.mockRestore();
  }
  const before = f.modelRequests.length;
  f.drama.wake();
  expect(await task(p.id, accepted.id)).toMatchObject({
    state: 'unknown',
    errorCode: 'EXECUTION_INTERRUPTED',
  });
  expect(f.modelRequests.length).toBe(before);
  const q = await project();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.modelResponses.push(async (request) => {
    entered.resolve();
    await release.promise;
    return protocolResponse(request, output());
  });
  const pending = await json<TaskRow>(
    await call(`${base(q.id)}/script/confirm`, {
      requestId: randomUUID(),
      baseRevision: 2,
      modelRef: chat.modelRef,
    }),
    202,
  );
  try {
    await entered.promise;
    const peer = new DramaTaskRunner(
      f.dramaStore.tasks,
      f.ctx.mioPromptRuntime,
      {
        selectChat: vi.fn(),
        resolveChat: vi.fn(),
        snapshotAccount: vi.fn(),
        openAccountSnapshot: vi.fn(),
      },
      f.dramaStore.subjectTasks,
    );
    await peer.round();
    expect(f.modelRequests.length - before).toBe(1);
    expect(await json(await call(`${base(q.id)}/tasks/${pending.id}`))).toMatchObject({
      state: 'running',
    });
  } finally {
    release.resolve();
  }
  expect((await task(q.id, pending.id)).state).toBe('succeeded');
  expect(f.modelRequests.length - before).toBe(1);
});

it('clears stale draft structure after manual text/restore while retaining the published snapshot and copied structure', async () => {
  const p = await project();
  const path = `${base(p.id)}/script`;
  await confirm(p.id);
  await json(
    await call(`${path}/structure/publish`, {
      requestId: randomUUID(),
      baseRevision: 3,
      impactPolicy: 'preserve_downstream',
    }),
    201,
  );
  const published = await json<ActiveStructure>(await call(`${path}/structure`));
  const copy = await json<{ id: string; projectId: string }>(
    await call(`${base(p.id)}/copies`, { requestId: randomUUID(), baseRevision: p.revision }),
    202,
  );
  await vi.waitFor(async () => {
    expect(await json(await call(`/api/v1/drama-operations/${copy.id}`))).toMatchObject({
      state: 'succeeded',
    });
  });
  const copied = await json<ActiveStructure>(
    await call(`${base(copy.projectId)}/script/structure`),
  );
  expect(copied).toMatchObject({
    data: published.data,
    publishedData: published.publishedData,
    revision: 1,
    publishedRevision: 1,
  });
  expect(await json(await call(`${base(copy.projectId)}/script`))).toMatchObject({
    conversationId: null,
    activeTasks: [],
  });
  await json(await call(`${path}/reopen`, { requestId: randomUUID(), baseRevision: 4 }), 201);
  await json(
    await call(
      `${path}/text`,
      { requestId: randomUUID(), baseRevision: 5, text: '完全新稿' },
      'PUT',
    ),
  );
  expect(await json(await call(path))).toMatchObject({
    structure: { data: null, publishedData: published.data },
  });
  await error(await call(`${path}/structure`), 409, 'STRUCTURE_REQUIRED');
  await error(
    await call(
      `${path}/structure`,
      {
        requestId: randomUUID(),
        baseRevision: 6,
        operations: [{ op: 'remove', itemId: published.data.items[0]!.itemId }],
      },
      'PATCH',
    ),
    409,
    'STRUCTURE_REQUIRED',
  );
  const history = await json<{ items: ScriptRevision[] }>(await call(`${path}/revisions`));
  const original = history.items.find((revision) => revision.revision === 2)!;
  await json(
    await call(`${path}/restore`, {
      requestId: randomUUID(),
      baseRevision: 6,
      revisionId: original.id,
    }),
    201,
  );
  expect(await json(await call(path))).toMatchObject({
    structure: { data: null, publishedData: published.data },
  });
});

it('rejects oversized context and invalid HTTP fields before model dispatch', async () => {
  const p = await project();
  const path = `${base(p.id)}/script`;
  const before = f.modelRequests.length;
  for (const changes of [
    { episodeCount: 0 },
    { episodeCount: 11 },
    { episodeDurationSeconds: 0 },
    { reasoningEffort: 'high' },
    { modelRef: '' },
  ])
    await error(
      await call(`${path}/confirm`, {
        requestId: randomUUID(),
        baseRevision: 2,
        modelRef: chat.modelRef,
        ...changes,
      }),
      400,
      'BODY_INVALID',
    );
  await error(
    await call(`${path}/structure/publish`, {
      requestId: randomUUID(),
      baseRevision: 2,
      impactPolicy: 'delete_anything',
    }),
    400,
    'BODY_INVALID',
  );
  await error(
    await call(
      `${path}/text`,
      { requestId: randomUUID(), baseRevision: 2, text: '剧'.repeat(90000) },
      'PUT',
    ),
    413,
    'BODY_TOO_LARGE',
  );
  await confirm(p.id);
  await f.pool.query(
    `UPDATE mio_drama_structures SET data=jsonb_set(data,'{worldbuilding}',to_jsonb(repeat('界',23000))) WHERE project_id=$1`,
    [p.id],
  );
  await error(
    await call(`${path}/dialogue`, { modelRef: chat.modelRef }),
    413,
    'CONVERSATION_CONTEXT_TOO_LARGE',
  );
  expect(await json(await call(path))).toMatchObject({ conversationId: null });
  expect(f.modelRequests.length - before).toBe(1);
});

it('rejects a final edited structure over 1 MiB without saving any revision', async () => {
  const p = await project();
  const path = `${base(p.id)}/script`;
  await confirm(p.id, 2, 5);
  const before = await json<WorkspaceRow & { structure: ActiveStructure }>(await call(path));
  const revisions = await json(await call(`${path}/revisions`));
  const operations = before.structure.data.items.map(({ itemId }) => ({
    op: 'update',
    itemId,
    changes: { text: 'x'.repeat(230 * 1024) },
  }));
  await error(
    await call(
      `${path}/structure`,
      {
        requestId: randomUUID(),
        baseRevision: before.revision,
        operations,
      },
      'PATCH',
    ),
    413,
    'STRUCTURE_TOO_LARGE',
  );
  expect(await json(await call(path))).toEqual(before);
  expect(await json(await call(`${path}/revisions`))).toEqual(revisions);
});

it.each(['worldbuilding', 'scriptDesign'] as const)(
  'fails a chunked task whose combined %s exceeds 64 KiB',
  async (field) => {
    const p = await project('剧情'.repeat(22000));
    const path = `${base(p.id)}/script`;
    const before = await json(await call(path));
    const revisions = await json(await call(`${path}/revisions`));
    const countBefore = f.modelRequests.length;
    const held = vi.spyOn(DramaTaskRunner.prototype, 'round').mockResolvedValue();
    let accepted: TaskRow;
    let chunks: StructurePromptInput[];
    try {
      accepted = await json<TaskRow>(
        await call(`${path}/confirm`, {
          requestId: randomUUID(),
          baseRevision: 2,
          modelRef: chat.modelRef,
        }),
        202,
      );
      chunks = (
        await f.pool.query<{ input: StructurePromptInput[] }>(
          'SELECT input FROM mio_drama_tasks WHERE id=$1',
          [accepted.id],
        )
      ).rows[0]!.input;
      expect(chunks.length).toBeGreaterThan(1);
      for (let index = 0; index < chunks.length; index++) {
        const value = JSON.parse(output()) as { worldbuilding: string; scriptDesign: string };
        value[field] = 's'.repeat(40 * 1024);
        f.respond(JSON.stringify(value));
      }
    } finally {
      held.mockRestore();
    }
    f.drama.wake();
    const result = await task(p.id, accepted.id);
    expect(result).toMatchObject({
      state: 'failed',
      errorCode: 'STRUCTURE_OUTPUT_TOO_LARGE',
      settledRevision: null,
    });
    expect(Buffer.byteLength(result.output![field])).toBeGreaterThan(64 * 1024);
    expect(Buffer.byteLength(JSON.stringify(result.output))).toBeLessThan(1024 * 1024);
    expect(f.modelRequests.length - countBefore).toBe(chunks.length);
    expect(await json(await call(path))).toEqual(before);
    expect(await json(await call(`${path}/revisions`))).toEqual(revisions);
  },
);

it('checks the full structure after regenerating one individually valid item', async () => {
  const p = await project();
  const path = `${base(p.id)}/script`;
  await confirm(p.id, 2, 5);
  const structure = await json<ActiveStructure>(await call(`${path}/structure`));
  await json(
    await call(
      `${path}/structure`,
      {
        requestId: randomUUID(),
        baseRevision: 3,
        operations: structure.data.items.slice(1).map(({ itemId }) => ({
          op: 'update',
          itemId,
          changes: { text: 'x'.repeat(240 * 1024) },
        })),
      },
      'PATCH',
    ),
  );
  const before = await json(await call(path));
  const revisions = await json(await call(`${path}/revisions`));
  const value = JSON.parse(output(1)) as { items: { text: string }[] };
  value.items[0]!.text = 'y'.repeat(128 * 1024);
  f.respond(JSON.stringify(value));
  const countBefore = f.modelRequests.length;
  const accepted = await json<TaskRow>(
    await call(`${path}/structure/items/${structure.data.items[0]!.itemId}/regenerate`, {
      requestId: randomUUID(),
      baseRevision: 4,
      modelRef: chat.modelRef,
    }),
    202,
  );
  const result = await task(p.id, accepted.id);
  expect(result).toMatchObject({
    state: 'failed',
    errorCode: 'STRUCTURE_OUTPUT_TOO_LARGE',
    settledRevision: null,
  });
  expect(result.output!.items[0]!.text).toBe(value.items[0]!.text);
  expect(f.modelRequests.length - countBefore).toBe(1);
  expect(await json(await call(path))).toEqual(before);
  expect(await json(await call(`${path}/revisions`))).toEqual(revisions);
});

it('rejects completed turns without body text and leaves the draft, structure and revisions unchanged', async () => {
  const p = await project();
  const path = `${base(p.id)}/script`;
  await confirm(p.id);
  const { conversationId } = await json<{ conversationId: string }>(
    await call(`${path}/dialogue`, { modelRef: chat.modelRef }),
    201,
  );
  const before = await json<WorkspaceRow>(await call(path));
  const revisions = await json(await call(`${path}/revisions`));
  const historyCount = (await f.pool.query('SELECT count(*) FROM mio_asset_history')).rows[0]!
    .count;
  const nativeId = (
    await f.pool.query<{ id: string }>(
      'SELECT dsh_session_id AS id FROM mio_conversations WHERE id=$1',
      [conversationId],
    )
  ).rows[0]!.id;
  // A completed receipt does not prove that the persisted turn has usable text.
  // Seed valid native log/receipt pairs: the wire adapter itself may reject empty output.
  for (const [index, [turnRequestId, text]] of [
    ['empty-body', ''],
    ['whitespace-body', ' \n\t'],
  ].entries()) {
    const input = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: '继续写剧本' }],
    });
    const handle = await f.ctx.mioKernel.resume(nativeId, {});
    try {
      const session = handle.agent.session;
      const turn = index + 1;
      session.append('turn/start', { turn });
      session.append('step/start', { turn, step: 1 });
      session.append('user/message', input, { surfaceOp: 'append' });
      session.append(
        'assistant/message',
        {
          turn,
          step: 1,
          message: createAssistantMessage({
            source: { provider: 'mio-test-only', model: 'scripted' },
            content: [{ type: 'text', text: text! }],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      );
      session.append('step/end', { turn, step: 1 });
      session.append('turn/end', { turn, reason: { kind: 'completed' } });
      await f.ctx.mioKernel.flush(session);
    } finally {
      await handle.dispose();
    }
    await f.pool.query(
      `INSERT INTO mio_conversation_requests(conversation_id,request_id,digest,status,input_message_id)
      VALUES($1,$2,'fixture','completed',$3)`,
      [conversationId, turnRequestId, input.id],
    );
    expect(
      await json(await call(`/api/v1/conversations/${conversationId}/requests/${turnRequestId}`)),
    ).toMatchObject({ status: 'completed' });
    await error(
      await call(`${path}/adoptions`, {
        requestId: randomUUID(),
        baseRevision: before.revision,
        conversationId,
        turnRequestId,
      }),
      409,
      'CONVERSATION_TURN_UNAVAILABLE',
    );
    expect(await json(await call(path))).toEqual(before);
    expect(await json(await call(`${path}/revisions`))).toEqual(revisions);
  }
  expect((await f.pool.query('SELECT count(*) FROM mio_asset_history')).rows[0]!.count).toBe(
    historyCount,
  );
});

it('binds drama-script context with exactly three keys, adopts an explicit completed old turn and adds no media history', async () => {
  const p = await project();
  await confirm(p.id);
  const path = `${base(p.id)}/script`;
  const beforeHistory = (await f.pool.query('SELECT count(*) FROM mio_asset_history')).rows[0]!
    .count;
  const linked = await json<{ conversationId: string }>(
    await call(`${path}/dialogue`, { modelRef: chat.modelRef }),
    201,
  );
  expect(await json(await call(`${path}/dialogue`, {}), 201)).toEqual(linked);
  const conversationPath = `/api/v1/conversations/${linked.conversationId}`;
  for (const [requestId, text] of [
    ['older-turn', '第一轮正文'],
    ['newer-turn', '第二轮正文'],
  ] as const) {
    f.respond(text);
    await json(await call(`${conversationPath}/messages`, { requestId, text: '同样的输入' }), 202);
    await vi.waitFor(
      async () => {
        expect(await json(await call(`${conversationPath}/requests/${requestId}`))).toMatchObject({
          status: 'completed',
        });
      },
      { timeout: 12000, interval: 50 },
    );
  }
  const context = await f.ctx.mioConversationProjectContext({
    ownerId: f.owner.userId,
    conversationId: linked.conversationId,
    signal: new AbortController().signal,
  });
  expect(Object.keys(context!.snapshot)).toEqual(['scriptSummary', 'worldbuilding', 'characters']);
  expect(JSON.parse(context!.snapshot.worldbuilding!)).toMatchObject({
    visualStyle: '水墨',
    creationMode: 'dialogue',
    aspectRatio: '16:9',
  });
  expect(JSON.parse(context!.snapshot.scriptSummary!).episodes).toHaveLength(3);
  expect(context!.snapshot.characters).toEqual([
    JSON.stringify({ kind: 'character', name: '阿青', description: '年轻侦探' }),
  ]);
  expect(Buffer.byteLength(JSON.stringify(context!.snapshot))).toBeLessThanOrEqual(64 * 1024);
  const current = await json<WorkspaceRow>(await call(path));
  const adoption = {
    requestId: randomUUID(),
    baseRevision: current.revision,
    conversationId: linked.conversationId,
    turnRequestId: 'older-turn',
  };
  const adopted = await json<WorkspaceRow>(await call(`${path}/adoptions`, adoption), 201);
  expect(adopted).toMatchObject({
    text: '第一轮正文',
    stage: 'dialogue',
    revision: current.revision + 1,
  });
  expect(await json(await call(`${path}/adoptions`, adoption), 201)).toEqual(adopted);
  expect((await f.pool.query('SELECT count(*) FROM mio_asset_history')).rows[0]!.count).toBe(
    beforeHistory,
  );
  const q = await project();
  await error(
    await call(`${base(q.id)}/script/adoptions`, {
      ...adoption,
      requestId: randomUUID(),
      baseRevision: 2,
    }),
    409,
    'SCRIPT_CONVERSATION_MISMATCH',
  );
  await error(
    await call(
      `${path}/adoptions`,
      { ...adoption, requestId: randomUUID(), baseRevision: adopted.revision },
      'POST',
      f.other.cookie,
    ),
    404,
    'PROJECT_NOT_FOUND',
  );
  const history = await json<{ items: ScriptRevision[] }>(await call(`${path}/revisions`));
  expect(history.items[0]!.source).toBe('dialogue');
  expect(f.providerTransport).not.toHaveBeenCalled();
  expect(f.modelResponses).toHaveLength(0);
});

it('keeps dialogue context bytes and published numbering while projecting out script bodies', async () => {
  const p = await project();
  const ownerId = f.owner.userId;
  const conversationId = randomUUID(),
    first = randomUUID(),
    second = randomUUID();
  const story: ScriptStructure = {
    schema: 'mio.drama.structure.v1',
    worldbuilding: '山城',
    scriptDesign: '开场设计',
    items: [
      { itemId: first, title: '甲', summary: '先发生', text: '私有正文甲'.repeat(12_000) },
      { itemId: second, title: '乙', summary: '再发生', text: '私有正文乙'.repeat(12_000) },
    ],
    subjects: [{ kind: 'prop', name: '钥匙', description: '铜制' }],
  };
  await f.pool.query(
    'UPDATE mio_drama_script_workspaces SET conversation_id=$2 WHERE project_id=$1',
    [p.id, conversationId],
  );
  await f.pool.query(
    `INSERT INTO mio_drama_episodes
    (owner_id,project_id,episode_number,title,summary,text,item_id)
    VALUES ($1,$2,8,'正式甲','正式概要甲',$3,$4),($1,$2,4,'正式乙','正式概要乙',$3,$5)`,
    [ownerId, p.id, '未参与对话的分集正文字节'.repeat(8000), first, second],
  );
  await f.pool.query(
    `INSERT INTO mio_drama_structures
    (owner_id,project_id,revision,data,published_revision,published_data)
    VALUES($1,$2,1,$3,1,$3)`,
    [ownerId, p.id, JSON.stringify(story)],
  );
  const resolve = () =>
    f.dramaStore.dialogue.resolveContext({
      ownerId,
      conversationId,
      signal: new AbortController().signal,
    });
  const summary = (episodeNumbers: readonly number[]) =>
    JSON.stringify({
      scriptDesign: story.scriptDesign,
      episodes: story.items.map(({ itemId, title, summary }, index) => ({
        itemId,
        episodeNumber: episodeNumbers[index],
        title,
        summary,
      })),
    });
  expect(await resolve()).toEqual({
    ownerId,
    conversationId,
    snapshot: {
      scriptSummary: summary([8, 4]),
      worldbuilding: JSON.stringify({
        visualStyle: p.visualStyle,
        creationMode: p.creationMode,
        aspectRatio: p.aspectRatio,
        setting: '山城',
        visualStyleName: p.visualStyle,
        visualStyleDna: p.visualStyle,
        language: p.language,
        notes: p.notes,
      }),
      characters: ['{"kind":"prop","name":"钥匙","description":"铜制"}'],
    },
  });

  await f.pool.query('UPDATE mio_drama_structures SET published_data=$2 WHERE project_id=$1', [
    p.id,
    JSON.stringify({ ...story, items: [...story.items].reverse() }),
  ]);
  expect((await resolve())?.snapshot.scriptSummary).toBe(summary([1, 2]));

  await f.pool.query(
    'UPDATE mio_drama_structures SET data=NULL,published_data=NULL WHERE project_id=$1',
    [p.id],
  );
  expect((await resolve())?.snapshot.scriptSummary).toBe(
    JSON.stringify({
      scriptDesign: '',
      episodes: [
        { itemId: second, episodeNumber: 4, title: '正式乙', summary: '正式概要乙' },
        { itemId: first, episodeNumber: 8, title: '正式甲', summary: '正式概要甲' },
      ],
    }),
  );
});
