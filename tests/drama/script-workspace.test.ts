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
import { executeScriptTask } from '../../src/drama/script-task-runner.ts';
import { createPromptRuntime } from '../../src/prompts/runner.ts';
import type { PromptModelCaller } from '../../src/prompts/contracts.ts';
import { snapshot as promptSnapshot } from '../prompts/fixture.ts';
import { emptyEpisodeDetails, MAX_DRAMA_EPISODES } from '../../src/drama/script-contracts.ts';
import {
  episodeDraft,
  episodeOutlines,
  promptMessages,
  queueEpisodeBodies,
  scriptBlueprint,
} from './script-plan-fixture.ts';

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
function queueSplit(count: number, title?: string) {
  f.respond(JSON.stringify(episodeOutlines(count, title)));
  queueEpisodeBodies(f.modelResponses, count, title);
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
  f.respond(JSON.stringify(scriptBlueprint));
  queueSplit(count);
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
  expect(frozen.input).toMatchObject({
    text: p.workspace.text,
    episodeCount: 3,
    previousItems: [],
  });
  let structure = await json<ActiveStructure>(await call(`${path}/structure`));
  const [one, two, three] = structure.data.items;
  expect(structure.data).toMatchObject({ schema: 'mio.drama.structure.v1', ...scriptBlueprint });
  expect(one).toMatchObject({
    keyPlotPoints: ['沿途查证', '发现线索1'],
    summary: '沿途查证、发现线索1',
    characters: ['阿青'],
  });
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
            changes: {
              title: '开端',
              summary: '',
              text: '更新正文',
              characters: ['r'.repeat(300)],
            },
          },
          { op: 'remove', itemId: extra.itemId },
          { op: 'reorder', itemIds: [three!.itemId, one!.itemId, two!.itemId] },
        ],
      },
      'PATCH',
    ),
  );
  expect(edited).toMatchObject({
    revision: 4,
    structure: { items: [expect.anything(), { characters: ['r'.repeat(300)] }, expect.anything()] },
  });
  await error(
    await call(
      `${path}/structure`,
      {
        requestId: randomUUID(),
        baseRevision: 4,
        operations: [
          {
            op: 'update',
            itemId: one!.itemId,
            changes: { characters: ['超'.repeat(101)] },
          },
        ],
      },
      'PATCH',
    ),
    400,
    'BODY_INVALID',
  );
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
  const resplitBefore = f.modelRequests.length;
  queueSplit(3, '重拆');
  const resplit = await json<TaskRow>(
    await call(`${path}/structure/resplit`, {
      requestId: randomUUID(),
      baseRevision: 6,
      modelRef: chat.modelRef,
      episodeCount: 3,
      episodeDurationSeconds: 60,
      instruction: '让折返段提前',
    }),
    202,
  );
  expect(await task(p.id, resplit.id)).toMatchObject({
    state: 'succeeded',
    templateVersion: 'drama.script_resplit@v1',
    settledRevision: 7,
  });
  expect(f.modelRequests.slice(resplitBefore).map(({ body }) => body.temperature)).toEqual([
    0.3, 0.35, 0.35, 0.35,
  ]);
  expect(promptMessages(f.modelRequests[resplitBefore]!.body).at(-1)).toContain('让折返段提前');
  expect(promptMessages(f.modelRequests[resplitBefore]!.body).at(-1)).toContain(
    'episodeDurationSeconds: 60',
  );
  structure = await json<ActiveStructure>(await call(`${path}/structure`));
  const untouched = structure.data.items.slice(1);
  const regenerateBefore = f.modelRequests.length;
  f.respond(JSON.stringify(episodeDraft(1, '重写')));
  const regenerated = await json<TaskRow>(
    await call(`${path}/structure/items/${structure.data.items[0]!.itemId}/regenerate`, {
      requestId: randomUUID(),
      baseRevision: 7,
      modelRef: chat.modelRef,
      instruction: '保留本集钩子并强调悬疑',
    }),
    202,
  );
  expect(await task(p.id, regenerated.id)).toMatchObject({
    state: 'succeeded',
    templateVersion: 'drama.episode_regenerate@v1',
    settledRevision: 8,
  });
  expect(f.modelRequests.slice(regenerateBefore).map(({ body }) => body.temperature)).toEqual([
    0.7,
  ]);
  const rewrite = promptMessages(f.modelRequests[regenerateBefore]!.body).at(-1);
  expect(rewrite).toContain('保留本集钩子并强调悬疑');
  expect(rewrite).toContain(structure.data.items[0]!.cliffhanger);
  expect(rewrite).toContain(structure.data.items[0]!.summary);
  expect(
    (await json<ActiveStructure>(await call(`${path}/structure`))).data.items.slice(1),
  ).toEqual(untouched);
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
  f.respond(JSON.stringify(scriptBlueprint));
  const invalid = episodeOutlines(3);
  invalid.episodes[0]!.characters = ['未登记角色'];
  f.respond(JSON.stringify(invalid));
  queueSplit(3);
  const input = {
    requestId: randomUUID(),
    baseRevision: 2,
    modelRef: chat.modelRef,
    episodeCount: 3,
  };
  const accepted = await json<TaskRow>(await call(`${path}/confirm`, input), 202);
  expect(await task(p.id, accepted.id)).toMatchObject({
    state: 'succeeded',
    observations: [
      { purpose: 'structured' },
      { purpose: 'structured' },
      { purpose: 'structured-repair' },
      { purpose: 'structured' },
      { purpose: 'structured' },
      { purpose: 'structured' },
    ],
  });
  expect(f.modelRequests.slice(before).map(({ body }) => body.temperature)).toEqual([
    0.2, 0.3, 0.1, 0.35, 0.35, 0.35,
  ]);
  expect(promptMessages(f.modelRequests[before + 2]!.body).at(-1)).toContain(
    '"legalCandidates":["阿青"]',
  );
  expect(await json(await call(`${path}/confirm`, input), 202)).toEqual(accepted);
  await error(
    await call(`${path}/confirm`, { ...input, episodeCount: 2 }),
    409,
    'REQUEST_CONFLICT',
  );
  expect(f.modelRequests.length - before).toBe(6);
  const q = await project();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.modelResponses.push(async (request) => {
    entered.resolve();
    await release.promise;
    return protocolResponse(request, JSON.stringify(scriptBlueprint));
  });
  queueSplit(3);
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
      mode === 'invalid' ? '{}' : JSON.stringify(scriptBlueprint),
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

it('rejects a model window that cannot hold the complete source before dispatch', async () => {
  const smallChat = await f.chat(f.other.userId, 8192);
  const text = Array.from(
    { length: 7 },
    (_, index) => `场景${index + 1}\n${'线索与人物动作。'.repeat(300)}\n\n`,
  ).join('');
  const p = await project(text, f.other.cookie);
  const before = f.modelRequests.length;
  await error(
    await call(
      `${base(p.id)}/script/confirm`,
      { requestId: randomUUID(), baseRevision: 2, modelRef: smallChat.modelRef },
      'POST',
      f.other.cookie,
    ),
    409,
    'MODEL_CONTEXT_BUDGET_INSUFFICIENT',
  );
  expect(f.modelRequests).toHaveLength(before);
  expect(
    (await f.pool.query('SELECT id FROM mio_drama_tasks WHERE project_id=$1', [p.id])).rows,
  ).toEqual([]);
});

it('writes only the frozen 200 outlines with at most four active episodes and a stable prefix', async () => {
  const p = await project('完整剧本原稿：阿青到达山城。');
  const before = f.modelRequests.length;
  f.respond(JSON.stringify(scriptBlueprint));
  f.respond(JSON.stringify(episodeOutlines(MAX_DRAMA_EPISODES)));
  let active = 0;
  let peak = 0;
  const firstWave = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  for (let index = 0; index < MAX_DRAMA_EPISODES; index++) {
    f.modelResponses.push(async (request) => {
      const messages = promptMessages(await request.json());
      const sequence = Number(/"episodeNumber":(\d+)/u.exec(messages.at(-1)!)![1]);
      active++;
      peak = Math.max(peak, active);
      if (active === 4) firstWave.resolve();
      await release.promise;
      active--;
      return protocolResponse(request, JSON.stringify(episodeDraft(sequence)));
    });
  }
  const path = `${base(p.id)}/script`;
  const accepted = await json<TaskRow>(
    await call(`${path}/confirm`, {
      requestId: randomUUID(),
      baseRevision: 2,
      modelRef: chat.modelRef,
    }),
    202,
  );
  try {
    await expect.poll(() => f.modelRequests.length - before, { timeout: 5000 }).toBe(6);
    await firstWave.promise;
    expect(peak).toBe(4);
  } finally {
    release.resolve();
  }
  const result = await task(p.id, accepted.id);
  expect(result).toMatchObject({ state: 'succeeded', settledRevision: 3 });
  expect(result.observations).toHaveLength(MAX_DRAMA_EPISODES + 2);
  expect(result.output!.items.map(({ text }) => text)).toEqual(
    Array.from({ length: MAX_DRAMA_EPISODES }, (_, index) => `正文${index + 1}`),
  );
  expect(new Set(result.output!.items.map(({ itemId }) => itemId)).size).toBe(MAX_DRAMA_EPISODES);
  const requests = f.modelRequests.slice(before);
  expect(requests.every(({ body }) => body.model === chat.modelId)).toBe(true);
  expect(promptMessages(requests[1]!.body).at(-1)).toContain('episodeCount: null');
  const bodies = requests.slice(2).map(({ body }) => promptMessages(body));
  expect(
    bodies.every((messages) => messages[0] === bodies[0]![0] && messages[1] === bodies[0]![1]),
  ).toBe(true);
  expect(bodies[0]![1]).toContain(p.workspace.text);
  const second = bodies.find((messages) => messages.at(-1)!.includes('"episodeNumber":2,'))!;
  expect(second.at(-1)).toContain('沿途查证、发现线索1');
}, 30_000);

it('stops Stage 3 after a failed repair and leaves no partial structure', async () => {
  const p = await project();
  const path = `${base(p.id)}/script`;
  const before = f.modelRequests.length;
  f.respond(JSON.stringify(scriptBlueprint));
  f.respond(JSON.stringify(episodeOutlines(5)));
  const hold = Promise.withResolvers<void>();
  // Occupy all four initial slots. Invalid output from the first slot triggers its single repair.
  f.respond('{}');
  for (let index = 0; index < 3; index++)
    f.modelResponses.push(async (request) => {
      await hold.promise;
      return protocolResponse(
        request,
        JSON.stringify(episodeDraft(2)),
        false,
        index === 0 ? { ending: 'incomplete' } : {},
      );
    });
  f.respond('{}');
  const accepted = await json<TaskRow>(
    await call(`${path}/confirm`, {
      requestId: randomUUID(),
      baseRevision: 2,
      modelRef: chat.modelRef,
    }),
    202,
  );
  try {
    await expect.poll(() => f.modelRequests.length - before, { timeout: 5000 }).toBe(7);
    await expect
      .poll(
        async () =>
          (
            await f.pool.query(
              'SELECT jsonb_array_length(observations) AS n FROM mio_drama_tasks WHERE id=$1',
              [accepted.id],
            )
          ).rows[0]!.n,
        { timeout: 5000 },
      )
      .toBe(4);
  } finally {
    hold.resolve();
  }
  expect(await task(p.id, accepted.id)).toMatchObject({
    state: 'failed',
    errorCode: 'SCRIPT_DAG_EPISODES_INCOMPLETE',
    output: null,
    settledRevision: null,
    observations: expect.arrayContaining([
      expect.objectContaining({ finish: 'unknown', purpose: 'structured' }),
    ]),
  });
  expect(
    f.modelRequests
      .slice(before)
      .map(({ body }) => body.temperature)
      .filter((t) => t === 0.1),
  ).toHaveLength(1);
  expect(f.modelRequests.length - before).toBe(7);
  expect(await json(await call(path))).toMatchObject({
    stage: 'draft',
    revision: 2,
    structure: null,
  });
});

it('propagates an observation exception even when another episode already failed', async () => {
  const snapshot = promptSnapshot('openai-chat', { contextWindow: 32768 });
  const { apiKey, ...frozen } = snapshot;
  const queued: TaskRow = {
    id: randomUUID(),
    requestId: randomUUID(),
    ownerId: f.owner.userId,
    projectId: randomUUID(),
    baseRevision: 3,
    itemId: null,
    state: 'running',
    modelRef: snapshot.modelRef,
    templateVersion: 'drama.script_resplit@v1',
    snapshot: frozen,
    output: null,
    observations: [],
    errorCode: null,
    settledRevision: null,
    action: 'script_resplit',
    input: {
      text: '阿青离开山城寻找信物。',
      project: '山城',
      previousItems: [],
      episodeCount: 2,
      episodeDurationSeconds: null,
      instruction: '',
      blueprint: scriptBlueprint,
    },
  };
  const failure = new Error('observation write unexpectedly threw');
  const observation = { finish: 'stop' };
  const callModel = vi
    .fn<PromptModelCaller>()
    .mockResolvedValueOnce({
      status: 'succeeded',
      text: JSON.stringify(episodeOutlines(2)),
      observation,
    })
    .mockResolvedValueOnce({ status: 'failed', error: 'MODEL_UPSTREAM_ERROR' })
    .mockImplementationOnce(async ({ observe }) => {
      await observe(observation);
      return { status: 'succeeded', text: JSON.stringify(episodeDraft(2)), observation };
    });
  const runtime = createPromptRuntime({ callModel, recordVerification: vi.fn() });
  const observe = vi.fn(async () => {
    throw failure;
  });
  await expect(executeScriptTask(queued, { ...frozen, apiKey }, runtime, observe)).rejects.toBe(
    failure,
  );
  expect(callModel).toHaveBeenCalledTimes(3);
  expect(callModel.mock.calls[1]?.[0].input.prompt).toContain('"episodeNumber":1,');
  expect(callModel.mock.calls[2]?.[0].input.prompt).toContain('"episodeNumber":2,');
  expect(observe).toHaveBeenCalledExactlyOnceWith(observation);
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
    return protocolResponse(request, JSON.stringify(scriptBlueprint));
  });
  queueSplit(3);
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
  expect(f.modelRequests.length - before).toBe(5);
});

it('replays a structure add using the same defaults from the HTTP boundary', async () => {
  const p = await project();
  await confirm(p.id, 2, 1);
  const path = `${base(p.id)}/script/structure`;
  const item = { itemId: randomUUID(), title: '新增分集', summary: '', text: '' };
  const input = {
    requestId: randomUUID(),
    baseRevision: 3,
    operations: [{ op: 'add', index: 1, item }],
  };
  const added = await json(await call(path, input, 'PATCH'));
  const fullItem = { ...item, ...emptyEpisodeDetails };
  expect(added).toMatchObject({
    revision: 4,
    structure: { items: [expect.anything(), fullItem] },
  });
  expect(
    await json(
      await call(
        path,
        { ...input, operations: [{ ...input.operations[0], item: fullItem }] },
        'PATCH',
      ),
    ),
  ).toEqual(added);
  await error(
    await call(
      path,
      {
        ...input,
        operations: [{ ...input.operations[0], item: { ...fullItem, characters: ['阿青'] } }],
      },
      'PATCH',
    ),
    409,
    'REQUEST_CONFLICT',
  );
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
    { episodeCount: 201 },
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
    `UPDATE mio_drama_structures SET data=jsonb_set(data,'{scriptDesign,worldSetting}',to_jsonb(repeat('界',23000))) WHERE project_id=$1`,
    [p.id],
  );
  await error(
    await call(`${path}/dialogue`, { modelRef: chat.modelRef }),
    413,
    'CONVERSATION_CONTEXT_TOO_LARGE',
  );
  expect(await json(await call(path))).toMatchObject({ conversationId: null });
  expect(f.modelRequests.length - before).toBe(5);
});

async function bulkDraft(
  id: string,
  revision: number,
  itemIds: readonly string[],
  bodySize: number,
) {
  // Bypass the separate 2 MiB HTTP request cap while testing a multi-request workspace near 8 MiB.
  const path = `${base(id)}/script/structure`;
  for (let index = 0; index < itemIds.length; index += 6) {
    const result = await json<WorkspaceRow>(
      await call(
        path,
        {
          requestId: randomUUID(),
          baseRevision: revision,
          operations: itemIds.slice(index, index + 6).map((itemId) => ({
            op: 'update',
            itemId,
            changes: { text: 'x'.repeat(bodySize) },
          })),
        },
        'PATCH',
      ),
    );
    revision = result.revision;
  }
  return revision;
}

it('rejects a final edited structure over 8 MiB without saving any revision', async () => {
  const p = await project();
  const path = `${base(p.id)}/script`;
  await confirm(p.id, 2, 33);
  const { data } = await json<ActiveStructure>(await call(`${path}/structure`));
  const ids = data.items.map(({ itemId }) => itemId);
  const revision = await bulkDraft(p.id, 3, ids.slice(1), 254 * 1024);
  const before = await json(await call(path));
  const revisions = await json(await call(`${path}/revisions`));
  await error(
    await call(
      `${path}/structure`,
      {
        requestId: randomUUID(),
        baseRevision: revision,
        operations: [
          {
            op: 'update',
            itemId: ids[0],
            changes: { text: 'y'.repeat(128 * 1024) },
          },
        ],
      },
      'PATCH',
    ),
    413,
    'STRUCTURE_TOO_LARGE',
  );
  expect(await json(await call(path))).toEqual(before);
  expect(await json(await call(`${path}/revisions`))).toEqual(revisions);
});

it('checks the full structure after regenerating one individually valid item', async () => {
  const p = await project();
  const path = `${base(p.id)}/script`;
  await confirm(p.id, 2, 33);
  const { data } = await json<ActiveStructure>(await call(`${path}/structure`));
  const ids = data.items.map(({ itemId }) => itemId);
  const revision = await bulkDraft(p.id, 3, ids.slice(1), 254 * 1024);
  const before = await json(await call(path));
  const revisions = await json(await call(`${path}/revisions`));
  const value = { ...episodeDraft(1), text: 'y'.repeat(128 * 1024) };
  f.respond(JSON.stringify(value));
  const countBefore = f.modelRequests.length;
  const accepted = await json<TaskRow>(
    await call(`${path}/structure/items/${ids[0]}/regenerate`, {
      requestId: randomUUID(),
      baseRevision: revision,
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
  expect(result.output!.items[0]!.text).toBe(value.text);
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
  expect(context!.snapshot.worldbuilding).toContain('视觉风格：水墨');
  expect(context!.snapshot.worldbuilding).toContain('创作模式：dialogue');
  expect(context!.snapshot.worldbuilding).toContain('画幅：16:9');
  expect(context!.snapshot.scriptSummary?.match(/^第\d+集：/gmu)).toHaveLength(3);
  expect(context!.snapshot.characters).toEqual(['角色 阿青：年轻侦探']);
  const modelBody = f.modelRequests.at(-1)!.body;
  expect(modelBody.tools ?? []).toEqual([]);
  expect(promptMessages(modelBody).join('\n')).not.toMatch(
    /【生图与改图能力】|【图片素材查看能力】|【视频生成能力】/u,
  );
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
    scriptDesign: {
      storySynopsis: '开场设计',
      storyBackground: '城里封锁',
      worldSetting: '山城',
      coreConflict: '争夺钥匙',
    },
    items: [
      {
        ...emptyEpisodeDetails,
        itemId: first,
        title: '甲',
        summary: '先发生',
        text: '私有正文甲'.repeat(12_000),
      },
      {
        ...emptyEpisodeDetails,
        itemId: second,
        title: '乙',
        summary: '再发生',
        text: '私有正文乙'.repeat(12_000),
      },
    ],
    subjects: [{ kind: 'prop', name: '钥匙', description: '铜制', displayRole: '' }],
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
    [
      '故事梗概：开场设计',
      '故事背景：城里封锁',
      '核心冲突：争夺钥匙',
      ...story.items.map(
        ({ title, summary }, index) => `第${episodeNumbers[index]}集：${title}\n${summary}`,
      ),
    ].join('\n');
  expect(await resolve()).toEqual({
    ownerId,
    conversationId,
    snapshot: {
      scriptSummary: summary([8, 4]),
      worldbuilding: [
        '世界观设定：山城',
        `视觉风格：${p.visualStyle}`,
        `风格名称：${p.visualStyle}`,
        `风格说明：${p.visualStyle}`,
        `创作模式：${p.creationMode}`,
        `画幅：${p.aspectRatio}`,
        `语言：${p.language}`,
        `项目备注：${p.notes}`,
      ].join('\n'),
      characters: ['道具 钥匙：铜制'],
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
    '故事梗概：\n故事背景：\n核心冲突：\n第4集：正式乙\n正式概要乙\n第8集：正式甲\n正式概要甲',
  );
});

it.each([
  ['## 第1集：起程\n旧正文\n\n## 第2集：到站\n旧续集  \n', '## 第4集：归来\n续写', true],
  ['## 第1集：起程\n旧正文\n\n## 第2集：到站\n旧续集  \n', '\n\n## 第3集：归来\n续写', true],
  ['## 第1集：起程\n旧正文', '## 第1集：改写\n新正文', false],
  ['## 第1集：起程\n旧正文\n\n## 第3集：跳集\n旧续集', '## 第4集：归来\n续写', false],
  ['## 第1集：起程\n旧正文', '这里先讨论\n## 第2集：到站\n新正文', false],
])(
  'adopts only a higher leading heading after a contiguous existing draft',
  async (draft, reply, append) => {
    const p = await project(draft);
    const path = `${base(p.id)}/script`;
    const { conversationId } = await json<{ conversationId: string }>(
      await call(path + '/dialogue', { modelRef: chat.modelRef }),
      201,
    );
    const conversation = `/api/v1/conversations/${conversationId}`;
    const turnRequestId = 'continue-script';
    f.respond(reply);
    await json(
      await call(conversation + '/messages', { requestId: turnRequestId, text: '本轮修改' }),
      202,
    );
    await expect
      .poll(
        async () =>
          (await json<{ status: string }>(await call(conversation + '/requests/' + turnRequestId)))
            .status,
      )
      .toBe('completed');
    const adoption = { requestId: randomUUID(), baseRevision: 3, conversationId, turnRequestId };
    const accepted = await json<WorkspaceRow>(await call(path + '/adoptions', adoption), 201);
    expect(accepted).toMatchObject({
      text: append ? draft.trimEnd() + '\n\n' + reply.trimStart() : reply,
      revision: 4,
    });
    expect(await json(await call(path + '/adoptions', adoption), 201)).toEqual(accepted);
  },
);

it('rejects a continuation whose combined UTF-8 text exceeds 256 KiB', async () => {
  const p = await project('## 第1集：起程\n旧正文');
  const path = `${base(p.id)}/script`;
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const conversation = `/api/v1/conversations/${conversationId}`;
  const turnRequestId = 'overflow-continuation';
  f.respond('## 第2集：到站\n一段续写');
  await json(
    await call(conversation + '/messages', { requestId: turnRequestId, text: '接着写' }),
    202,
  );
  await expect
    .poll(
      async () =>
        (await json<{ status: string }>(await call(conversation + '/requests/' + turnRequestId)))
          .status,
    )
    .toBe('completed');
  const headline = '## 第1集：起程\n';
  const text = headline + 'a'.repeat(256 * 1024 - Buffer.byteLength(headline));
  await json(await call(path + '/text', { requestId: randomUUID(), baseRevision: 3, text }, 'PUT'));
  const revisions = await json(await call(path + '/revisions'));
  await error(
    await call(path + '/adoptions', {
      requestId: randomUUID(),
      baseRevision: 4,
      conversationId,
      turnRequestId,
    }),
    413,
    'SCRIPT_TOO_LARGE',
  );
  expect(await json(await call(path))).toMatchObject({ text, revision: 4 });
  expect(await json(await call(path + '/revisions'))).toEqual(revisions);
});
