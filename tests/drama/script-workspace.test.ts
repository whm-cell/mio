import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import { dramaFixture } from './fixture.ts';
import { protocolResponse } from '../onelink/fixture.ts';
import { makeChatRouteFixture } from '../providers/fixtures/onelink-routes-fixture.ts';
import type { ProjectRow, WorkspaceRow, EpisodeRow } from '../../src/drama/contracts.ts';
import type {
  ScriptRevision,
  ScriptProgressView,
  ScriptWorkspaceRow,
  ScriptStructure,
  StructureRow,
  TaskRow,
} from '../../src/drama/script-contracts.ts';
type ActiveStructure = StructureRow & { readonly data: ScriptStructure };
import { syncDramaReferences } from '../../src/drama/references.ts';
import { transaction } from '../../src/generations/transaction.ts';
import { DramaTaskRunner } from '../../src/drama/task-runner.ts';
import { executeScriptTask } from '../../src/drama/script-task-runner.ts';
import { readDialogueTurn } from '../../src/drama/script-dialogue-turn.ts';
import { createDramaPromptRunner } from '../../src/drama/prompt-execution.ts';
import { createPromptRuntime } from '../../src/prompts/runner.ts';
import type { PromptModelCaller } from '../../src/prompts/contracts.ts';
import { formatDataBlock } from '../../src/prompts/envelope.ts';
import { snapshot as promptSnapshot } from '../prompts/fixture.ts';
import { emptyEpisodeDetails, MAX_DRAMA_EPISODES } from '../../src/drama/script-contracts.ts';
import {
  emptyCharacterAudit,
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

it('does not mark a non-draft single-episode phrase as an explicit count', () => {
  const turn = readDialogueTurn('换个单集剧本，讲一个新故事', {
    episodeCount: 3,
    episodeDurationSeconds: null,
  }).initial;
  expect(turn.scope.kind).not.toBe('draft');
  expect(turn.settings.episodeCount).toBe(3);
  expect(turn.episodeCountSpecified).toBe(false);
});

it('binds new ordinary and script conversations to the current platform default and keeps saved bindings', async () => {
  const before = f.modelRequests.length;
  const set = (rawModelId: string) =>
    f.pool.query(
      "INSERT INTO mio_provider_platform_defaults(usage,raw_model_id) VALUES('chat',$1) ON CONFLICT(provider_type,usage) DO UPDATE SET raw_model_id=EXCLUDED.raw_model_id",
      [rawModelId],
    );
  const other = await f.chat();
  await set(chat.modelId);
  try {
    const conversationPath = '/api/v1/conversations';
    const original = await json<{ id: string; modelRef: string }>(
      await call(conversationPath, {}),
      201,
    );
    expect(original.modelRef).toBe(chat.modelRef);
    const script = base((await project('')).id) + '/script/dialogue';
    const linked = await json<{ conversationId: string }>(await call(script, {}), 201);
    const binding = async (id: string) =>
      (
        await f.pool.query<{ model_ref: string }>(
          "SELECT model_binding->>'modelRef' AS model_ref FROM mio_conversations WHERE id=$1",
          [id],
        )
      ).rows[0]!.model_ref;
    expect(await binding(linked.conversationId)).toBe(chat.modelRef);

    await set(other.modelId);
    expect(await json(await call(conversationPath, {}), 201)).toMatchObject({
      modelRef: other.modelRef,
    });
    expect(
      await json(await call(conversationPath, { modelRef: chat.modelRef }), 201),
    ).toMatchObject({ modelRef: chat.modelRef });
    expect(await json(await call(script, {}), 201)).toEqual(linked);
    expect(await binding(linked.conversationId)).toBe(chat.modelRef);
    expect(await binding(original.id)).toBe(chat.modelRef);
    await f.pool.query(
      "DELETE FROM mio_provider_platform_defaults WHERE provider_type='onelink' AND usage='chat'",
    );
    await error(await call(conversationPath, {}), 409, 'MODEL_DEFAULT_NOT_SET');
    await error(
      await call(base((await project('')).id) + '/script/dialogue', {}),
      409,
      'MODEL_DEFAULT_NOT_SET',
    );
    expect(f.modelRequests).toHaveLength(before);
  } finally {
    await f.pool.query(
      "DELETE FROM mio_provider_platform_defaults WHERE provider_type='onelink' AND usage='chat'",
    );
  }
});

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
  f.respond(emptyCharacterAudit);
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

it.each([
  [1_048_576, 393_216],
  [204_800, 131_072],
])(
  'admits a full script and sends stage budgets within a %i-token window',
  async (contextWindow, maxOutputTokens) => {
    const route = makeChatRouteFixture('script-budget-' + contextWindow, 'deepseek', {
      contextWindow,
      maxOutputTokens,
    });
    const { modelRef } = await f.chat(f.owner.userId, undefined, route);
    const source = '阿青穿过山城，找到一枚铜戒。'.repeat(100);
    const p = await project(source);
    const first = f.modelRequests.length;
    f.respond(JSON.stringify(scriptBlueprint));
    f.respond(emptyCharacterAudit);
    queueSplit(1);
    const accepted = await json<TaskRow>(
      await call(base(p.id) + '/script/confirm', {
        requestId: randomUUID(),
        baseRevision: 2,
        episodeCount: 1,
        modelRef,
      }),
      202,
    );
    expect(await task(p.id, accepted.id)).toMatchObject({ state: 'succeeded', errorCode: null });
    const { rows } = await f.pool.query('SELECT input, snapshot FROM mio_drama_tasks WHERE id=$1', [
      accepted.id,
    ]);
    expect(rows[0]!.input.text).toBe(source);
    expect(rows[0]!.input).not.toHaveProperty('sourcePartEnds');
    expect(rows[0]!.snapshot).toMatchObject({ contextWindow, maxOutputTokens });
    expect(rows[0]!.snapshot).not.toHaveProperty('apiKey');
    const posts = f.modelRequests.slice(first).map(({ body }) => body);
    expect(posts.map((body) => body.max_tokens)).toEqual([32_768, 16_384, 16_384, 32_768]);
    for (const body of posts) {
      expect(body.thinking).toEqual({ type: 'disabled' });
      expect(body).not.toHaveProperty('reasoning_effort');
    }
  },
);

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
  const artDirection = '低饱和靛蓝与手工铜版线条，人物边缘有粗纸纹理。';
  const style = await json<{ id: string }>(
    await call('/api/v1/visual-styles', {
      requestId: randomUUID(),
      name: '手工剧本风格',
      profile: artDirection,
    }),
    201,
  );
  await json(
    await call(base(p.id), { baseRevision: 1, visualStyle: 'custom:' + style.id }, 'PATCH'),
  );
  const before = f.modelRequests.length;
  const structured = await confirm(p.id);
  expect(structured).toMatchObject({ stage: 'structured', revision: 3 });
  const rawRequest = f.modelRequests[before]!;
  expect(rawRequest.body).toMatchObject({ model: chat.modelId });
  expect(rawRequest.body).not.toHaveProperty('reasoning_effort');
  expect(rawRequest.body).not.toHaveProperty('tools');
  expect(promptMessages(rawRequest.body)[1]).toContain(artDirection);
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
  const consistentFormal = '分集页手修：阿青当天亲自拿到了完整证据。';
  await json(
    await call(
      '/api/v1/drama-episodes/' + episodes.items[0]!.id + '/script',
      {
        requestId: randomUUID(),
        baseRevision: episodes.items[0]!.revision,
        text: consistentFormal,
      },
      'PUT',
    ),
  );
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
  const rescopedSource = promptMessages(f.modelRequests[resplitBefore]!.body)[1]!;
  expect(rescopedSource).toContain('## 第2集：开端');
  expect(rescopedSource).toContain('更新正文');
  expect(rescopedSource).toContain(consistentFormal);
  expect(rescopedSource).not.toContain(p.workspace.text);
  expect(rescopedSource).toContain(artDirection);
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
  f.respond(emptyCharacterAudit);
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
      { purpose: 'structured' },
      { purpose: 'structured-repair' },
      { purpose: 'structured' },
      { purpose: 'structured' },
      { purpose: 'structured' },
    ],
  });
  expect(f.modelRequests.slice(before).map(({ body }) => body.temperature)).toEqual([
    0.2, 0.2, 0.3, 0.1, 0.35, 0.35, 0.35,
  ]);
  const repairMessages = promptMessages(f.modelRequests[before + 3]!.body);
  expect(repairMessages[1]).toContain(
    formatDataBlock('blueprint', JSON.stringify(scriptBlueprint)),
  );
  expect(repairMessages.at(-1)).toContain('名称取自共享蓝图的同类主体');
  expect(await json(await call(`${path}/confirm`, input), 202)).toEqual(accepted);
  await error(
    await call(`${path}/confirm`, { ...input, episodeCount: 2 }),
    409,
    'REQUEST_CONFLICT',
  );
  expect(f.modelRequests.length - before).toBe(7);
  const q = await project();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.modelResponses.push(async (request) => {
    entered.resolve();
    await release.promise;
    return protocolResponse(request, JSON.stringify(scriptBlueprint));
  });
  f.respond(emptyCharacterAudit);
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

it('rejects a model window that cannot fit a source part and repair before dispatch', async () => {
  const smallChat = await f.chat(f.other.userId, 4096);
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
  f.respond(emptyCharacterAudit);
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
    await expect.poll(() => f.modelRequests.length - before, { timeout: 5000 }).toBe(7);
    await firstWave.promise;
    expect(peak).toBe(4);
  } finally {
    release.resolve();
  }
  const result = await task(p.id, accepted.id);
  expect(result).toMatchObject({ state: 'succeeded', settledRevision: 3 });
  expect(result.observations).toHaveLength(MAX_DRAMA_EPISODES + 3);
  expect(result.output!.items.map(({ text }) => text)).toEqual(
    Array.from({ length: MAX_DRAMA_EPISODES }, (_, index) => `正文${index + 1}`),
  );
  expect(new Set(result.output!.items.map(({ itemId }) => itemId)).size).toBe(MAX_DRAMA_EPISODES);
  const requests = f.modelRequests.slice(before);
  expect(requests.every(({ body }) => body.model === chat.modelId)).toBe(true);
  expect(promptMessages(requests[2]!.body).at(-1)).toContain('episodeCount: null');
  const bodies = requests.slice(3).map(({ body }) => promptMessages(body));
  expect(
    bodies.every((messages) => messages[0] === bodies[0]![0] && messages[1] === bodies[0]![1]),
  ).toBe(true);
  expect(bodies[0]![1]).toContain(p.workspace.text);
  const second = bodies.find((messages) => messages.at(-1)!.includes('"episodeNumber":2,'))!;
  expect(second.at(-1)).toContain('沿途查证、发现线索1');
  expect(second.at(-1)).toContain(episodeOutlines(1).episodes[0]!.cliffhanger);
}, 30_000);

it('stops Stage 3 after a failed repair and leaves no partial structure', async () => {
  const p = await project();
  const path = `${base(p.id)}/script`;
  const before = f.modelRequests.length;
  f.respond(JSON.stringify(scriptBlueprint));
  f.respond(emptyCharacterAudit);
  f.respond(JSON.stringify(episodeOutlines(5)));
  const hold = Promise.withResolvers<void>();
  // Route concurrent Stage 3 slots by episode number so episode 1's fast repair never steals a held slot.
  const stage3Response = async (request: Request) => {
    const number = Number(
      /"episodeNumber":(\d+)/u.exec(promptMessages(await request.json()).at(-1)!)![1],
    );
    if (number === 1) return protocolResponse(request, '{}');
    await hold.promise;
    return protocolResponse(
      request,
      JSON.stringify(episodeDraft(number)),
      false,
      number === 2 ? { ending: 'incomplete' } : {},
    );
  };
  for (let index = 0; index < 5; index++) f.modelResponses.push(stage3Response);
  const accepted = await json<TaskRow>(
    await call(`${path}/confirm`, {
      requestId: randomUUID(),
      baseRevision: 2,
      modelRef: chat.modelRef,
    }),
    202,
  );
  try {
    await expect.poll(() => f.modelRequests.length - before, { timeout: 5000 }).toBe(8);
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
      .toBe(5);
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
  expect(f.modelRequests.length - before).toBe(8);
  const recoveryPath = base(p.id) + '/tasks/' + accepted.id;
  const mixed = await json<{ scriptProgress: ScriptProgressView }>(await call(recoveryPath));
  expect(mixed.scriptProgress).toMatchObject({ canRecover: false });
  expect(mixed.scriptProgress.failedEpisodeNumbers).toHaveLength(1);
  expect(mixed.scriptProgress.unknownEpisodeNumbers).toHaveLength(1);
  await error(
    await call(recoveryPath + '/episode-recovery', {
      requestId: randomUUID(),
      baseRevision: 2,
    }),
    409,
    'SCRIPT_EPISODE_RECOVERY_UNAVAILABLE',
  );
  expect(f.modelRequests.length - before).toBe(8);

  expect(await json(await call(path))).toMatchObject({
    stage: 'draft',
    revision: 2,
    structure: null,
  });
});

it('keeps two outline failures attributable without exposing raw repair data in storage or logs', async () => {
  const privateScript = 'OUTLINE_PRIVATE_SCRIPT';
  const privateKey = 'OUTLINE_PRIVATE_FIELD';
  const privateBody = 'OUTLINE_PRIVATE_BODY';
  const privateName = 'OUTLINE_PRIVATE_SUBJECT';
  const p = await project('阿青沿山城旧路追查线索。' + privateScript);
  const [first, second] = episodeOutlines(2).episodes;
  const initial = JSON.stringify({
    episodes: [
      {
        ...first,
        episodeNumber: 3,
        text: privateBody,
        [privateKey]: privateBody,
        characters: Array.from({ length: 21 }, (_, index) => privateName + index),
      },
      second,
    ],
  });
  const retry = JSON.stringify({
    episodes: [first, { ...second, keyPlotPoints: [], cliffhanger: '火'.repeat(501) }],
  });
  const before = f.modelRequests.length;
  f.respond(JSON.stringify(scriptBlueprint));
  f.respond(emptyCharacterAudit);
  f.respond(initial);
  f.respond(retry);
  const log = vi.spyOn(process.stderr, 'write');
  try {
    const queued = await json<TaskRow>(
      await call(base(p.id) + '/script/confirm', {
        requestId: randomUUID(),
        baseRevision: 2,
        episodeCount: 2,
        modelRef: chat.modelRef,
      }),
      202,
    );
    const result = await task(p.id, queued.id);
    expect(result).toMatchObject({
      state: 'failed',
      errorCode: 'MODEL_OUTPUT_INVALID',
      output: null,
    });
    expect(f.modelRequests).toHaveLength(before + 4);
    const messages = promptMessages(f.modelRequests[before + 3]!.body);
    expect(messages[1]).toContain(formatDataBlock('blueprint', JSON.stringify(scriptBlueprint)));
    const repair = messages.at(-1)!;
    expect(repair).toContain(formatDataBlock('invalid_output', initial));
    expect(repair).toContain('"path":["episodes",0,"' + privateKey + '"]');
    expect(repair).toContain('名称取自共享蓝图的同类主体');
    expect(repair).toContain('第 1 集的 characters 第 1 项不匹配本类型的蓝图主体');

    const [original, repaired] = result.observations.slice(2);
    expect(original).toMatchObject({ purpose: 'structured', status: 200, finish: 'stop' });
    expect(original!.validationIssues).toHaveLength(10);
    expect(original!.validationIssues!.slice(0, 4)).toEqual([
      {
        path: ['episodes', 0, '*'],
        code: 'STRUCTURE_FIELD_UNEXPECTED',
        message: 'Unexpected script structure field.',
      },
      {
        path: ['episodes', 0, '*'],
        code: 'STRUCTURE_FIELD_UNEXPECTED',
        message: 'Unexpected script structure field.',
      },
      {
        path: ['episodes', 0, 'episodeNumber'],
        code: 'STRUCTURE_EPISODE_NUMBER_INVALID',
        message: 'Episode number does not match its position.',
      },
      {
        path: ['episodes', 0, 'characters', 0],
        code: 'STRUCTURE_SUBJECT_UNKNOWN',
        message: 'Subject name does not match the frozen blueprint kind.',
      },
    ]);
    expect(repaired).toMatchObject({
      purpose: 'structured-repair',
      status: 200,
      finish: 'stop',
      validationIssues: [
        {
          path: ['episodes', 1, 'keyPlotPoints'],
          code: 'STRUCTURE_PLOT_POINTS_INVALID',
          message: 'Invalid episode plot points.',
        },
        {
          path: ['episodes', 1, 'cliffhanger'],
          code: 'STRUCTURE_CLIFFHANGER_INVALID',
          message: 'Invalid episode cliffhanger.',
        },
      ],
    });
    const {
      rows: [stored],
    } = await f.pool.query<Pick<TaskRow, 'observations'>>(
      'SELECT observations FROM mio_drama_tasks WHERE id=$1',
      [result.id],
    );
    expect(stored!.observations).toEqual(result.observations);
    const line = log.mock.calls
      .map(([value]) => String(value))
      .find((value) => value.includes('MODEL_OUTPUT_INVALID') && value.includes(result.id));
    expect(JSON.parse(line!)).toMatchObject({
      component: 'drama',
      event: 'MODEL_OUTPUT_INVALID',
      taskId: result.id,
      action: 'script_confirm',
      stage: 'outlines',
      validationIssues: {
        structured: original!.validationIssues,
        'structured-repair': repaired!.validationIssues,
      },
    });
    const publicData = line + JSON.stringify(result) + JSON.stringify(stored);
    for (const value of [
      privateScript,
      privateKey,
      privateBody,
      privateName,
      '阿青',
      'legalCandidates',
      '火'.repeat(501),
    ])
      expect(publicData).not.toContain(value);
  } finally {
    log.mockRestore();
  }
});

it('adds validation issues to the two originating attempts across interleaved episode observations', async () => {
  const p = await project();
  f.respond(JSON.stringify(scriptBlueprint));
  f.respond(emptyCharacterAudit);
  f.respond(JSON.stringify(episodeOutlines(2)));
  const repairStarted = Promise.withResolvers<void>();
  const selectiveResponse = async (request: Request) => {
    const body = (await request.json()) as Record<string, unknown>;
    const prompt = promptMessages(body).at(-1)!;
    const number = Number(/"episodeNumber":(\d+)/u.exec(prompt)![1]);
    const repaired = body.temperature === 0.1;
    const attempt = repaired ? 'episode-one-repair' : 'episode-' + number;
    if (number === 2) await repairStarted.promise;
    if (repaired) {
      repairStarted.resolve();
      await vi.waitFor(
        async () => {
          expect(
            (
              await f.pool.query(
                `SELECT observations FROM mio_drama_tasks
           WHERE project_id=$1 AND observations @> '[{"providerRequestId":"episode-2"}]'`,
                [p.id],
              )
            ).rowCount,
          ).toBe(1);
        },
        { timeout: 3000 },
      );
    }
    const response = protocolResponse(
      request,
      number === 2
        ? JSON.stringify(episodeDraft(2))
        : repaired
          ? JSON.stringify({ ...episodeDraft(1), text: undefined })
          : 'invalid-episode-text',
    );
    response.headers.set('x-request-id', attempt);
    return response;
  };
  f.modelResponses.push(selectiveResponse, selectiveResponse, selectiveResponse);
  const queued = await json<TaskRow>(
    await call(base(p.id) + '/script/confirm', {
      requestId: randomUUID(),
      baseRevision: 2,
      episodeCount: 2,
      modelRef: chat.modelRef,
    }),
    202,
  );
  const result = await task(p.id, queued.id);
  expect(result).toMatchObject({ state: 'failed', errorCode: 'SCRIPT_DAG_EPISODES_INCOMPLETE' });
  const episodes = result.observations.slice(3);
  expect(episodes.map(({ providerRequestId }) => providerRequestId)).toEqual([
    'episode-1',
    'episode-2',
    'episode-one-repair',
  ]);
  expect(episodes[0]).toMatchObject({
    purpose: 'structured',
    validationIssues: [{ code: 'INVALID_JSON' }],
  });
  expect(episodes[1]).not.toHaveProperty('validationIssues');
  expect(episodes[2]).toMatchObject({
    purpose: 'structured-repair',
    validationIssues: [{ path: ['text'], code: 'STRUCTURE_FIELD_REQUIRED' }],
  });
});

it('keeps the concrete route failure when an episode repair loses authorization during parallel drafting', async () => {
  const p = await project();
  const selection = await f.chat();
  const before = f.modelRequests.length;
  f.respond(JSON.stringify(scriptBlueprint));
  f.respond(emptyCharacterAudit);
  f.respond(JSON.stringify(episodeOutlines(2)));
  const started = Promise.withResolvers<void>();
  let inFlight = 0;
  const respond = async (request: Request) => {
    const prompt = promptMessages((await request.json()) as Record<string, unknown>).at(-1)!;
    const number = Number(/"episodeNumber":(\d+)/u.exec(prompt)![1]);
    if (++inFlight === 2) started.resolve();
    await started.promise;
    if (number === 1) {
      await f.pool.query(
        'UPDATE mio_provider_catalog_models SET user_visible=false WHERE raw_model_id=$1',
        [selection.modelId],
      );
      return protocolResponse(request, '{}');
    }
    return protocolResponse(request, JSON.stringify(episodeDraft(number)));
  };
  f.modelResponses.push(respond, respond);
  const queued = await json<TaskRow>(
    await call(base(p.id) + '/script/confirm', {
      requestId: randomUUID(),
      baseRevision: 2,
      episodeCount: 2,
      modelRef: selection.modelRef,
    }),
    202,
  );
  const result = await task(p.id, queued.id);
  expect(result).toMatchObject({ state: 'failed', errorCode: 'MODEL_HIDDEN' });
  expect(result.observations).toHaveLength(5);
  expect(f.modelRequests).toHaveLength(before + 5);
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
    errorMessage: null,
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
  const execution = createDramaPromptRunner(
    runtime,
    queued,
    { ...frozen, apiKey },
    {
      beforeAttempt: vi.fn(),
      observe,
      recordValidationIssues: vi.fn(),
    },
  );
  await expect(executeScriptTask(queued, snapshot, execution)).rejects.toBe(failure);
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
    await f.pool.query(
      "UPDATE mio_drama_tasks SET state='running',script_progress=$2 WHERE id=$1",
      [
        accepted.id,
        {
          blueprint: scriptBlueprint,
          outlines: [],
          recoveryUsed: false,
          states: { 1: 'succeeded', 2: 'running' },
          drafts: { 1: episodeDraft(1) },
        },
      ],
    );
  } finally {
    round.mockRestore();
  }
  const before = f.modelRequests.length;
  f.drama.wake();
  expect(await task(p.id, accepted.id)).toMatchObject({
    state: 'unknown',
    errorCode: 'EXECUTION_INTERRUPTED',
    scriptProgress: {
      completedEpisodeNumbers: [1],
      failedEpisodeNumbers: [],
      unknownEpisodeNumbers: [2],
      canRecover: false,
    },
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
  f.respond(emptyCharacterAudit);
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
        assertChatRouteAvailable: vi.fn(),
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
  expect(f.modelRequests.length - before).toBe(6);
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

it('persists authored episodes with longer copy and merged subject references without a repair', async () => {
  const p = await project(
    '第1集　来客\n未知来客带着3.8式步枪进门。\n第2集　归途\n未知来客带枪离开。',
  );
  const path = base(p.id) + '/script';
  const keyPlotPoints = ['进门', '灯灭', '回头', '雨'.repeat(41)];
  const cliffhanger = '🚪'.repeat(81);
  const scriptDesign = {
    ...scriptBlueprint.scriptDesign,
    storySynopsis: '雨'.repeat(221),
    worldSetting: '现实',
  };
  const visitor = {
    kind: 'character',
    name: '未知来客',
    displayRole: '旅客',
    description: '未知来客进门。',
  };
  const prop = { kind: 'prop', name: '3.8式步枪', displayRole: '武器', description: '来客的枪。' };
  f.respond(
    JSON.stringify({
      episodes: [
        { episodeNumber: 1, title: '', keyPlotPoints, cliffhanger },
        { episodeNumber: 2, title: '题'.repeat(401), keyPlotPoints, cliffhanger },
      ],
      subjects: [
        { ...visitor, episodeNumbers: [2] },
        { ...prop, episodeNumbers: [2, 1] },
        { ...visitor, name: '未知　来客', description: '后来离开。', episodeNumbers: [1] },
      ],
    }),
  );
  f.respond(JSON.stringify({ scriptDesign }));
  const before = f.modelRequests.length;
  const accepted = await json<TaskRow>(
    await call(path + '/confirm', {
      requestId: randomUUID(),
      baseRevision: 2,
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect(await task(p.id, accepted.id)).toMatchObject({ state: 'succeeded' });
  expect(f.modelRequests).toHaveLength(before + 2);
  const { data } = await json<ActiveStructure>(await call(path + '/structure'));
  expect(data.scriptDesign).toEqual(scriptDesign);
  expect(data.subjects).toEqual([visitor, { ...prop, displayRole: '' }]);
  expect(data.items).toMatchObject(
    ['来客', '归途'].map((title) => ({
      title,
      keyPlotPoints,
      summary: keyPlotPoints.join('、'),
      cliffhanger,
      characters: [visitor.name],
      props: [prop.name],
    })),
  );
});

it('saves and clears structure edits with up to 3000 joined plot code points and a 500-code-point hook', async () => {
  const p = await project();
  const workspace = await confirm(p.id, 2, 1);
  const path = base(p.id) + '/script/structure';
  const original = (await json<ActiveStructure>(await call(path))).data.items[0]!;
  const extraId = randomUUID();
  const bounds = {
    keyPlotPoints: ['首', '转', '🗝'.repeat(2994), '转'],
    cliffhanger: '🚪'.repeat(499) + '？',
  };
  const patch = (baseRevision: number, operations: unknown) =>
    call(path, { requestId: randomUUID(), baseRevision, operations }, 'PATCH');
  expect(
    await json(
      await patch(workspace.revision, [
        {
          op: 'add',
          index: 1,
          item: { itemId: extraId, title: '新增分集', summary: '', text: '', ...bounds },
        },
        { op: 'update', itemId: original.itemId, changes: bounds },
      ]),
    ),
  ).toMatchObject({
    revision: workspace.revision + 1,
    structure: {
      items: [
        { itemId: original.itemId, ...bounds, summary: bounds.keyPlotPoints.join('、') },
        { itemId: extraId, ...bounds, summary: '' },
      ],
    },
  });
  for (const changes of [
    { keyPlotPoints: '单条' },
    { keyPlotPoints: ['雨'.repeat(2999), '风'] },
    { keyPlotPoints: ['雨'.repeat(3001)] },
    { keyPlotPoints: ['灯灭', null] },
    { keyPlotPoints: [' '] },
    { cliffhanger: '门'.repeat(501) },
  ])
    await error(
      await patch(workspace.revision + 1, [{ op: 'update', itemId: extraId, changes }]),
      400,
      'BODY_INVALID',
    );
  expect(
    await json(
      await patch(workspace.revision + 1, [
        { op: 'update', itemId: extraId, changes: { keyPlotPoints: [], cliffhanger: '' } },
      ]),
    ),
  ).toMatchObject({
    revision: workspace.revision + 2,
    structure: {
      items: [
        expect.objectContaining(bounds),
        { itemId: extraId, keyPlotPoints: [], cliffhanger: '' },
      ],
    },
  });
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

it('persists and reloads a normalized 300,000-code-point manuscript sent as escaped JSON', async () => {
  const p = await project('旧稿');
  const path = base(p.id) + '/script';
  const body = JSON.stringify({
    requestId: randomUUID(),
    baseRevision: 2,
    text: '\ufeff🌙\r\n尾',
  }).replace('🌙', '\\ud83c\\udf19'.repeat(299_998));
  expect(Buffer.byteLength(body)).toBeGreaterThan(2 * 1024 * 1024);
  expect(Buffer.byteLength(body)).toBeLessThan(4 * 1024 * 1024);
  const response = await fetch(f.origin + path + '/text', {
    method: 'PUT',
    headers: { origin: f.origin, cookie: f.owner.cookie, 'content-type': 'application/json' },
    body,
  });
  const text = '🌙'.repeat(299_998) + '\n尾';
  expect(await json(response)).toMatchObject({ revision: 3, text });
  expect(await json(await call(path))).toMatchObject({ revision: 3, text, activeTasks: [] });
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
  const rejected = await call(
    `${path}/text`,
    { requestId: randomUUID(), baseRevision: 2, text: '剧'.repeat(300_001) },
    'PUT',
  );
  expect(await json(rejected, 413)).toMatchObject({
    error: { code: 'SCRIPT_TOO_LARGE', message: '剧本正文超过 30 万字符，请精简内容后重试。' },
  });
  expect(await json(await call(path))).toMatchObject({
    text: p.workspace.text,
    revision: 2,
    activeTasks: [],
  });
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
  expect(f.modelRequests.length - before).toBe(6);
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
  const before = await json<WorkspaceRow>(await call(path));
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
    expect(await json(await call(path))).toEqual({
      ...before,
      latestCompletedTurnRequestId: turnRequestId,
    });
    expect(await json(await call(`${path}/revisions`))).toEqual(revisions);
  }
  expect((await f.pool.query('SELECT count(*) FROM mio_asset_history')).rows[0]!.count).toBe(
    historyCount,
  );
});

async function withSingleDialogueRead<T>(read: () => Promise<T>, ...ids: string[]) {
  const statements = vi.spyOn(Client.prototype, 'query');
  try {
    const result = await read();
    const calls: readonly (readonly unknown[])[] = statements.mock.calls;
    const reads = calls.flatMap(([sql, values]) =>
      typeof sql === 'string' &&
      (sql.startsWith('SELECT') || sql.startsWith('WITH')) &&
      Array.isArray(values) &&
      ids.some((id) => values.includes(id))
        ? [sql]
        : [],
    );
    for (const table of ['mio_drama_structures', 'mio_drama_episodes'])
      expect(
        reads.filter((sql) => sql.includes(table)),
        table,
      ).toHaveLength(1);
    return result;
  } finally {
    statements.mockRestore();
  }
}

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
    ['older-turn', '## 第1集：再开场\n第一轮正文'],
    ['newer-turn', '## 第1集：新开场\n第二轮正文'],
  ] as const) {
    f.respond(text);
    await json(
      await call(`${conversationPath}/messages`, { requestId, text: '请重写整稿，改成一集' }),
      202,
    );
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
  const adopted = await withSingleDialogueRead(
    async () => json<WorkspaceRow>(await call(`${path}/adoptions`, adoption), 201),
    p.id,
  );
  expect(adopted).toMatchObject({
    text: '## 第1集：再开场\n第一轮正文',
    applied: true,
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
      '当前修订：2',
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
        '项目名称：剧本工作区',
        '世界观设定：山城',
        `视觉风格：${p.visualStyle}`,
        `风格名称：${p.visualStyle}`,
        `风格说明：${p.visualStyle}`,
        `创作模式：${p.creationMode}`,
        `画幅：${p.aspectRatio}`,
        `语言：${p.language}`,
        `项目备注：${p.notes}`,
        '本轮操作：讨论或待明确范围',
        '目标集数：自动',
        '单集时长：自动',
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
    '当前修订：2\n故事梗概：\n故事背景：\n核心冲突：\n第4集：正式乙\n正式概要乙\n第8集：正式甲\n正式概要甲\n当前有效剧本：\n' +
      p.workspace.text,
  );
});

async function completedScriptTurn(
  conversationId: string,
  userText: string,
  reply: string,
  ending?: 'max-tokens',
  reasoningEffort?: 'low' | 'high',
) {
  const conversation = '/api/v1/conversations/' + conversationId;
  const turnRequestId = randomUUID();
  f.respond(reply, ending);
  await json(
    await call(conversation + '/messages', {
      requestId: turnRequestId,
      text: userText,
      ...(reasoningEffort && { reasoningEffort }),
    }),
    202,
  );
  await expect
    .poll(
      async () =>
        (await json<{ status: string }>(await call(conversation + '/requests/' + turnRequestId)))
          .status,
      { timeout: 12000 },
    )
    .toBe('completed');
  return turnRequestId;
}

async function completedDialogue(
  path: string,
  conversationId: string,
  workspace: Pick<WorkspaceRow, 'revision'>,
  userText: string,
  reply: string,
  ending?: 'max-tokens',
  reasoningEffort?: 'low' | 'high',
) {
  const input = {
    requestId: randomUUID(),
    baseRevision: workspace.revision,
    conversationId,
    turnRequestId: await completedScriptTurn(
      conversationId,
      userText,
      reply,
      ending,
      reasoningEffort,
    ),
  };
  const response = await json<ScriptWorkspaceRow & { applied: boolean }>(
    await call(path + '/adoptions', input),
    201,
  );
  expect(await json(await call(path + '/adoptions', input), 201)).toEqual(response);
  return response;
}

it('adopts an auto DNF full draft, preserves scoped edits and distinct continuations, and skips unsafe completed bodies', async () => {
  const p = await project('');
  const path = base(p.id) + '/script';
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const setup = '【目标集数：自动；单集时长：自动】\n为我写一个dnf奶爸与主C的搞笑剧本';
  const first = '## 第1集：约定\n奶爸答应护送主C过河。';
  const second =
    '## 第2集：过河\n### 第1场：码头\n奶爸误带鱼竿。\n\n### 第2场：小船\n主C捞起丢掉的钓线。';
  const third = '## 第3集：假冠军\n两人发现抢走奖品的是误入舞台的兔子。';
  const fourth =
    '## 第4集：谢幕\n**奶爸把奖品分给全队。**\n下集预告：主C指着这四个字，笑着关掉了投影。';
  const script = [first, second, third, fourth].join('\n\n');

  const emptyEpisode = await completedDialogue(
    path,
    conversationId,
    { revision: 3 },
    setup,
    '## 第1集：约定\n### 第1场：河边\n',
  );
  expect(emptyEpisode).toMatchObject({ applied: false, text: '', revision: 3 });
  const draft = await completedDialogue(
    path,
    conversationId,
    emptyEpisode,
    setup,
    '# 奶爸与主C\n\n' + script,
  );
  expect(draft).toMatchObject({
    applied: true,
    revision: 4,
    text: '# 奶爸与主C\n\n' + script,
    dialogueSettings: { episodeCount: null, episodeDurationSeconds: null },
  });
  expect(f.modelRequests.at(-1)!.body).not.toHaveProperty('thinking');
  const wire = promptMessages(f.modelRequests.at(-1)!.body).join('\n');
  for (const prefix of [
    '项目名称：剧本工作区',
    '目标集数：自动',
    '单集时长：自动',
    '本轮操作：整稿创作',
    '最后一集要演出主冲突的结果',
    setup,
  ])
    expect(wire).toContain(prefix);

  const discuss = await completedDialogue(
    path,
    conversationId,
    draft,
    '你觉得怎么修改第2集？先给建议',
    first,
  );
  const beforeCutoff = f.modelRequests.length;
  const truncated = await completedDialogue(
    path,
    conversationId,
    draft,
    '请重写整稿，改成一集',
    first,
    'max-tokens',
  );
  expect(f.modelRequests).toHaveLength(beforeCutoff + 1);
  const wrong = await completedDialogue(path, conversationId, draft, '只改第2集', first);
  const shortened = await completedDialogue(path, conversationId, draft, '请改写得更搞笑', first);
  for (const unchanged of [discuss, truncated, wrong, shortened])
    expect(unchanged).toMatchObject({ applied: false, revision: 4, text: draft.text });
  expect(truncated).toMatchObject({ truncation: { reason: 'max-tokens' } });
  for (const ambiguous of [
    '重写整个开场，让角色更鲜明',
    '重写所有对白，其他内容保持原样',
    '重写整稿会更好吗？',
    '整稿重写开场的部分',
    '全剧改写 对白部分',
    '全文重写一遍开场',
    '整稿重写：只改开场',
    '整稿重写：开场部分',
    '整稿重写：“开场和对白”',
    '重写整稿，算了，别重写整稿',
    '重写整稿为一集，压成两集',
    'rewrite the whole script’s dialogue',
  ]) {
    const result = await completedDialogue(path, conversationId, draft, ambiguous, first);
    expect(result).toMatchObject({ applied: false, text: draft.text, revision: draft.revision });
  }

  const missingEpisodes = await completedDialogue(
    path,
    conversationId,
    draft,
    '【目标集数：自动】\n请重写整稿',
    first + '\n\n' + second,
  );
  expect(missingEpisodes).toMatchObject({
    applied: false,
    text: draft.text,
    revision: draft.revision,
  });
  expect(promptMessages(f.modelRequests.at(-1)!.body).join('\n')).toContain('本轮操作：整稿重写');

  const editedScene = second.replace('主C捞起丢掉的钓线。', '主C在河里捞到奶爸的旧锅。');
  const scene = await completedDialogue(
    path,
    conversationId,
    draft,
    '只改第二集的第2场，把钓线改成旧锅。',
    '### 第2场：小船\n主C在河里捞到奶爸的旧锅。',
  );
  expect(scene).toMatchObject({
    applied: true,
    revision: 5,
    text: draft.text.replace(second, editedScene),
  });
  expect(promptMessages(f.modelRequests.at(-1)!.body).join('\n')).toContain(
    '本轮操作：分场局改 第2集 第2场',
  );

  const editedEpisode = '## 第2集：雨中渡河\n大雨来临，奶爸用借来的鱼竿举起雨布。';
  const edited = await completedDialogue(
    path,
    conversationId,
    scene,
    '只改第2集为雨天',
    editedEpisode,
  );
  expect(edited).toMatchObject({
    applied: true,
    revision: 6,
    text: scene.text.replace(editedScene, editedEpisode),
  });
  const continued = await completedDialogue(
    path,
    conversationId,
    edited,
    '续写下一集',
    '新一集如下\n\n' + fourth + '\n\n## 第1集：补给清单\n主C背着空包回营地，奶爸从身后拿出午饭。',
  );
  expect(continued).toMatchObject({
    applied: true,
    revision: 7,
    text: edited.text + '\n\n## 第5集：补给清单\n主C背着空包回营地，奶爸从身后拿出午饭。',
  });
  const duplicate = await completedDialogue(
    path,
    conversationId,
    continued,
    '接着写',
    '## 第2集：补给清单\n主C背着空包回营地，奶爸从身后拿出午饭。',
  );
  expect(duplicate).toMatchObject({ applied: false, revision: 7, text: continued.text });
  const fullRewrite = continued.text.replace('奶爸答应护送主C过河。', '奶爸背起主C走向渡口。');
  const reworked = await completedDialogue(
    path,
    conversationId,
    continued,
    '全剧重写：单集时长：60秒',
    fullRewrite,
  );
  expect(reworked).toMatchObject({
    applied: true,
    revision: 8,
    text: fullRewrite,
    dialogueSettings: { episodeCount: null, episodeDurationSeconds: 60 },
  });
  const rewritten = await completedDialogue(
    path,
    conversationId,
    reworked,
    '把整部剧本压成一集',
    first,
  );
  expect(rewritten).toMatchObject({ applied: true, revision: 9, text: first });
  const revisions = await json<{ items: ScriptRevision[] }>(await call(path + '/revisions'));
  expect(
    revisions.items.filter((item) => item.source === 'dialogue').map((item) => item.revision),
  ).toEqual([9, 8, 7, 6, 5, 4]);
}, 20000);

it('adopts unchanged scene estimates and narration and restores the requested duration across confirmation', async () => {
  const p = await project('');
  const path = base(p.id) + '/script';
  await json(await call(base(p.id), { baseRevision: 1, creationMode: 'narration' }, 'PATCH'));
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const prompt = '【单集时长：60秒】\n只写一分钟单集小品，标注每场秒数，描写阿青在操场找到信。';
  const reply =
    '## 第1集：操场\n### 第1场：操场（约40秒）\n阿青从看台捡起信。\n### 第2场：教室（约30秒）\n阿青把信交给同学。';
  const adopted = await completedDialogue(path, conversationId, { revision: 3 }, prompt, reply);
  expect(adopted).toMatchObject({
    applied: true,
    revision: 4,
    text: reply,
    dialogueSettings: { episodeCount: 1, episodeDurationSeconds: 60 },
  });
  const wire = promptMessages(f.modelRequests.at(-1)!.body).join('\n');
  expect(wire).toContain('创作模式：narration');
  expect(wire).toContain('目标集数：1集');
  expect(wire).toContain('单集时长：60秒');
  const reloaded = await json<ScriptWorkspaceRow>(await call(path));
  expect(reloaded).toMatchObject({
    revision: 4,
    text: reply,
    dialogueSettings: adopted.dialogueSettings,
  });
  const { episodeNumber, title, keyPlotPoints, cliffhanger } = episodeOutlines(1).episodes[0]!;
  const batch = JSON.stringify({
    episodes: [{ episodeNumber, title, keyPlotPoints, cliffhanger }],
    subjects: [{ ...scriptBlueprint.subjects[0], episodeNumbers: [1] }],
  });
  const design = JSON.stringify({ scriptDesign: scriptBlueprint.scriptDesign });
  f.respond(batch);
  f.respond(design);
  const before = f.modelRequests.length;
  const accepted = await json<TaskRow>(
    await call(path + '/confirm', {
      requestId: randomUUID(),
      baseRevision: reloaded.revision,
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect(await task(p.id, accepted.id)).toMatchObject({
    state: 'succeeded',
    output: { items: [{ title: '操场', text: reply.slice(reply.indexOf('\n') + 1) }] },
  });
  const frozen = await f.pool.query('SELECT input FROM mio_drama_tasks WHERE id=$1', [accepted.id]);
  expect(frozen.rows[0].input).toMatchObject({
    episodeCount: 1,
    episodeDurationSeconds: 60,
    episodeBatchEnds: [1],
  });
  expect(f.modelRequests.slice(before)).toHaveLength(2);
  expect(promptMessages(f.modelRequests[before]!.body)[1]).toContain('"episodeDurationSeconds":60');

  f.respond(batch);
  f.respond(design);
  const explicit = await json<TaskRow>(
    await call(path + '/confirm', {
      requestId: randomUUID(),
      baseRevision: 5,
      modelRef: chat.modelRef,
      episodeCount: null,
      episodeDurationSeconds: null,
    }),
    202,
  );
  expect(await task(p.id, explicit.id)).toMatchObject({ state: 'succeeded' });
  const cleared = await f.pool.query('SELECT input FROM mio_drama_tasks WHERE id=$1', [
    explicit.id,
  ]);
  expect(cleared.rows[0].input).toMatchObject({
    episodeCount: null,
    episodeDurationSeconds: null,
    episodeBatchEnds: [1],
  });
  expect(f.modelRequests.slice(before)).toHaveLength(4);
  expect(await json(await call(path))).toMatchObject({
    dialogueSettings: { episodeCount: null, episodeDurationSeconds: null },
  });
  const revisions = await json<{ items: ScriptRevision[] }>(await call(path + '/revisions'));
  const prior = revisions.items.find((item) => item.revision === 4)!;
  expect(
    await json(
      await call(path + '/restore', {
        requestId: randomUUID(),
        baseRevision: 6,
        revisionId: prior.id,
      }),
      201,
    ),
  ).toMatchObject({ dialogueSettings: adopted.dialogueSettings });
});

it('rejects a continuation whose combined manuscript exceeds 300,000 code points', async () => {
  const p = await project('## 第1集：起程\n旧正文');
  const path = `${base(p.id)}/script`;
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const turnRequestId = await completedScriptTurn(
    conversationId,
    '接着写',
    '## 第2集：到站\n一段续写',
  );
  const headline = '## 第1集：起程\n';
  const text = headline + 'a'.repeat(300_000 - headline.length);
  await json(await call(path + '/text', { requestId: randomUUID(), baseRevision: 3, text }, 'PUT'));
  const revisions = await json(await call(path + '/revisions'));
  const rejected = await call(path + '/adoptions', {
    requestId: randomUUID(),
    baseRevision: 4,
    conversationId,
    turnRequestId,
  });
  expect(await json(rejected, 413)).toMatchObject({
    error: { code: 'SCRIPT_TOO_LARGE', message: '剧本正文超过 30 万字符，请精简内容后重试。' },
  });
  expect(await json(await call(path))).toMatchObject({ text, revision: 4 });
  expect(await json(await call(path + '/revisions'))).toEqual(revisions);
});

it('rejects a scene change that pushes one episode over 256 KiB without changing the draft', async () => {
  const p = await project();
  const path = base(p.id) + '/script';
  await confirm(p.id);
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const { data } = await json<ActiveStructure>(await call(path + '/structure'));
  const first = '### 第1场：长场\n';
  const last = '\n### 第2场：终章\n完';
  const text = first + 'a'.repeat(256 * 1024 - Buffer.byteLength(first + last)) + last;
  const draft = await json<WorkspaceRow>(
    await call(
      path + '/structure',
      {
        requestId: randomUUID(),
        baseRevision: 4,
        operations: [{ op: 'update', itemId: data.items[0]!.itemId, changes: { text } }],
      },
      'PATCH',
    ),
  );
  const before = await json<WorkspaceRow>(await call(path));
  const turnRequestId = await completedScriptTurn(
    conversationId,
    '只改第1集第2场',
    '### 第2场：终章\n完。',
  );
  await error(
    await call(path + '/adoptions', {
      requestId: randomUUID(),
      baseRevision: draft.revision,
      conversationId,
      turnRequestId,
    }),
    413,
    'STRUCTURE_TOO_LARGE',
  );
  expect(await json(await call(path))).toEqual({
    ...before,
    latestCompletedTurnRequestId: turnRequestId,
  });
});

it('requires all configured episodes and keeps an interrupted model turn out of manuscript history', async () => {
  const p = await project('');
  const path = base(p.id) + '/script';
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const instruction = '【目标集数：3集；单集时长：60秒】\n请创作一部城市漫剧。';
  const episodes = [
    '## 第1集：下班\n阿青收到陌生号码发来的钥匙照片。',
    '## 第2集：错门\n阿青在旧剧院里发现寻钥匙的人。',
    '## 第3集：回家\n阿青和失主一起打开上锁的剧院。',
  ];
  const rejected = await completedDialogue(
    path,
    conversationId,
    { revision: 3 },
    instruction,
    episodes[0]!,
  );
  expect(rejected).toMatchObject({ applied: false, text: '', revision: 3 });
  const accepted = await completedDialogue(
    path,
    conversationId,
    rejected,
    instruction,
    episodes.join('\n\n'),
  );
  expect(accepted).toMatchObject({
    applied: true,
    text: episodes.join('\n\n'),
    revision: 4,
    dialogueSettings: { episodeCount: 3, episodeDurationSeconds: 60 },
  });
  const conversation = '/api/v1/conversations/' + conversationId;
  const turnRequestId = 'interrupted-writing';
  f.respond('## 第4集：影院\n阿青在试映时发现', 'incomplete');
  await json(
    await call(conversation + '/messages', { requestId: turnRequestId, text: '续写下一集' }),
    202,
  );
  await expect
    .poll(
      async () =>
        (await json<{ status: string }>(await call(conversation + '/requests/' + turnRequestId)))
          .status,
    )
    .toMatch(/^(?:failed|unknown)$/u);
  await error(
    await call(path + '/adoptions', {
      requestId: randomUUID(),
      baseRevision: 4,
      conversationId,
      turnRequestId,
    }),
    409,
    'CONVERSATION_TURN_NOT_COMPLETED',
  );
  expect(await json(await call(path))).toMatchObject({ text: accepted.text, revision: 4 });
});

it('uses the hand-edited current structure in the conversation and preserves unchanged item identities', async () => {
  const p = await project('旧整稿出现旧钥匙。');
  const path = base(p.id) + '/script';
  await confirm(p.id);
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const old = (await json<ActiveStructure>(await call(path + '/structure'))).data;
  const edited = await json<ScriptWorkspaceRow>(
    await call(
      path + '/structure',
      {
        requestId: randomUUID(),
        baseRevision: 4,
        operations: [
          {
            op: 'update',
            itemId: old.items[0]!.itemId,
            changes: { text: '## 第1集：门前\r\n  第一行\r\n第二行  ' },
          },
          {
            op: 'update',
            itemId: old.items[1]!.itemId,
            changes: { text: '阿青发现钥匙是少年亲手交给他的。' },
          },
        ],
      },
      'PATCH',
    ),
  );
  const before = (await json<ActiveStructure>(await call(path + '/structure'))).data;
  const replacement = '## 第2集：反转\n阿青把少年的钥匙交给母亲，两人辨认出铜牌。';
  const response = await completedDialogue(
    path,
    conversationId,
    edited,
    '请修改第二集为反转',
    replacement,
  );
  const captured = promptMessages(f.modelRequests.at(-1)!.body).join('\n');
  expect(captured).toContain('阿青发现钥匙是少年亲手交给他的。');
  expect(captured).not.toContain('旧整稿出现旧钥匙。');
  expect(response).toMatchObject({ applied: true, revision: 6 });
  expect(response.text).toContain('第一行\n第二行');
  const after = (await json<ActiveStructure>(await call(path + '/structure'))).data;
  expect(after.items).toEqual([
    before.items[0],
    {
      ...before.items[1],
      title: '反转',
      text: '阿青把少年的钥匙交给母亲，两人辨认出铜牌。',
    },
    before.items[2],
  ]);
});

it('fits complete snapshots above 48 KiB, then uses exact long-draft targets or its ending', async () => {
  const p = await project();
  const path = base(p.id) + '/script';
  await confirm(p.id);
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const resolve = async (userText: string) =>
    (await f.ctx.mioConversationProjectContext({
      ownerId: f.owner.userId,
      conversationId,
      userText,
      signal: new AbortController().signal,
    }))!.snapshot;
  const { data } = await json<ActiveStructure>(await call(path + '/structure'));
  async function update(revision: number, texts: string[]) {
    return json<ScriptWorkspaceRow>(
      await call(
        path + '/structure',
        {
          requestId: randomUUID(),
          baseRevision: revision,
          operations: texts.map((text, index) => ({
            op: 'update',
            itemId: data.items[index]!.itemId,
            changes: { text },
          })),
        },
        'PATCH',
      ),
    );
  }
  const first = '保留上文：' + '字'.repeat(19_500);
  const second = '不要替换的正文：阿青在操场门口遇见信使。';
  const last = '最后一集独有：信使把信交给阿青。';
  const nearLimit = await update(4, [first, second, last]);
  const complete = await resolve('只修改第二集');
  expect(complete.scriptSummary).toContain(first);
  expect(complete.scriptSummary).toContain(last);
  expect(Buffer.byteLength(JSON.stringify(complete))).toBeGreaterThan(48 * 1024);
  expect(Buffer.byteLength(JSON.stringify(complete))).toBeLessThan(64 * 1024);

  const longScene = '### 第1场：写字室\n' + '字'.repeat(23_000);
  const shortScene = '### 第2场：放映厅\n银幕和故事中的古铜钥匙有关。';
  const long = await update(nearLimit.revision, [longScene + '\n\n' + shortScene, second, last]);
  const target = await withSingleDialogueRead(() => resolve('只修改第二集'), p.id, conversationId);
  expect(target.scriptSummary).toContain(second);
  expect(target.scriptSummary).not.toContain(shortScene);
  const scene = await resolve('只修改第一集第2场');
  expect(scene.scriptSummary).toContain(shortScene);
  expect(scene.scriptSummary).not.toContain(longScene);
  const end = await resolve('续写下一集');
  expect(end.scriptSummary).toContain(last);
  expect(end.scriptSummary).not.toContain(second);
  const before = f.modelRequests.length;
  await error(
    await call('/api/v1/conversations/' + conversationId + '/messages', {
      requestId: randomUUID(),
      text: '请重写整稿',
    }),
    413,
    'CONVERSATION_CONTEXT_TOO_LARGE',
  );
  expect(f.modelRequests).toHaveLength(before);

  const replacement = '### 第2场：放映厅\n阿青从银幕后找到了铜钥匙。';
  const adopted = await completedDialogue(
    path,
    conversationId,
    long,
    '只修改第一集第2场',
    replacement,
  );
  expect(adopted.applied).toBe(true);
  const wire = promptMessages(f.modelRequests.at(-1)!.body).join('\n');
  expect(wire).toContain('银幕和故事中的古铜钥匙有关。');
  expect(wire).not.toContain('写字室');
  const reloaded = (await json<ActiveStructure>(await call(path + '/structure'))).data;
  expect(reloaded.items[0]!.text).toBe(longScene + '\n\n' + replacement);
  expect(reloaded.items.slice(1).map(({ text }) => text)).toEqual([second, last]);
});

it('uses direct formal episode edits until the linked working item has its own body change', async () => {
  const p = await project('上传原稿中的旧钥匙。');
  const path = base(p.id) + '/script';
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  await confirm(p.id, 3);
  await json(
    await call(path + '/structure/publish', {
      requestId: randomUUID(),
      baseRevision: 4,
      impactPolicy: 'preserve_downstream',
    }),
    201,
  );
  const { items } = await json<{ items: EpisodeRow[] }>(await call(base(p.id) + '/episodes'));
  const first = items[0]!;
  const formal = '正式分集手工更新：给阿青铜钥匙的人其实是母亲。';
  await json(
    await call(
      '/api/v1/drama-episodes/' + first.id + '/script',
      {
        requestId: randomUUID(),
        baseRevision: first.revision,
        text: formal,
      },
      'PUT',
    ),
  );
  const opened = await json<ScriptWorkspaceRow>(
    await call(path + '/reopen', {
      requestId: randomUUID(),
      baseRevision: 5,
    }),
    201,
  );
  const resolve = async () =>
    (await f.ctx.mioConversationProjectContext({
      ownerId: f.owner.userId,
      conversationId,
      userText: '只改第1集',
      signal: new AbortController().signal,
    }))!.snapshot.scriptSummary!;
  expect(await resolve()).toContain(formal);
  const draft = '编排手工更新：铜钥匙是阿青在抽屉中亲手发现的。';
  await json(
    await call(
      path + '/structure',
      {
        requestId: randomUUID(),
        baseRevision: opened.revision,
        operations: [{ op: 'update', itemId: first.itemId, changes: { text: draft } }],
      },
      'PATCH',
    ),
  );
  const snapshot = await resolve();
  expect(snapshot).toContain(draft);
  expect(snapshot).not.toContain(formal);
});

async function longFormalDraft(body: string) {
  const p = await project('');
  const path = base(p.id) + '/script';
  const originals: EpisodeRow[] = [];
  for (const number of [1, 2]) {
    const episode = await json<EpisodeRow>(
      await call(base(p.id) + '/episodes', {
        requestId: randomUUID(),
        episodeNumber: number,
        title: '独立剧集' + number,
      }),
      201,
    );
    const text =
      '### 第1场：长场\n' + body + '\n\n### 第2场：结尾\n独有句子留在第' + number + '集。';
    originals.push(
      await json(
        await call(
          '/api/v1/drama-episodes/' + episode.id + '/script',
          {
            requestId: randomUUID(),
            baseRevision: episode.revision,
            text,
          },
          'PUT',
        ),
      ),
    );
  }
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  return { p, path, conversationId, originals };
}

it('retains every formal episode when a continuation exceeds 256 KiB in total', async () => {
  const { path, conversationId, originals } = await longFormalDraft('字'.repeat(47_000));
  const continuation = '## 第3集：下一天\n阿青给信使送回原信。';
  const result = await completedDialogue(
    path,
    conversationId,
    { revision: 3 },
    '续写下一集',
    '\ufeff' + continuation.replace('\n', '\r\n'),
  );
  const text = [
    ...originals.map(
      ({ episodeNumber, title, text }) => '## 第' + episodeNumber + '集：' + title + '\n' + text,
    ),
    continuation,
  ].join('\n\n');
  expect(Buffer.byteLength(text)).toBeGreaterThan(256 * 1024);
  expect(result).toMatchObject({ applied: true, text, revision: 4 });
  expect(await json(await call(path))).toMatchObject({ text, revision: 4 });
});

it('refuses to adopt a partial source when combined formal bodies exceed manuscript storage', async () => {
  const { p, path, conversationId, originals } = await longFormalDraft('a'.repeat(150_000));
  const revisions = await json(await call(path + '/revisions'));
  for (const [userText, reply] of [
    ['续写下一集', '## 第3集：下一天\n阿青给信使送回原信。'],
    ['只改第2集第2场', '### 第2场：新版结尾\n阿青把收到的钥匙装回盒子。'],
  ] as const) {
    const turnRequestId = await completedScriptTurn(conversationId, userText, reply);
    expect(promptMessages(f.modelRequests.at(-1)!.body).join('\n')).toContain(
      '独有句子留在第2集。',
    );
    await error(
      await call(path + '/adoptions', {
        requestId: randomUUID(),
        baseRevision: 3,
        conversationId,
        turnRequestId,
      }),
      413,
      'SCRIPT_TOO_LARGE',
    );
  }
  expect(await json(await call(path))).toMatchObject({ text: '', revision: 3, structure: null });
  expect(await json(await call(path + '/revisions'))).toEqual(revisions);
  expect((await json<{ items: EpisodeRow[] }>(await call(base(p.id) + '/episodes'))).items).toEqual(
    originals as EpisodeRow[],
  );
}, 20000);

it('appends after the last legal high episode number and counts episodes independently of numbering', async () => {
  const prior = '## 第205集：迟到\n奶爸在散场前赶到。';
  const p = await project(prior);
  const path = base(p.id) + '/script';
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const appended = await completedDialogue(
    path,
    conversationId,
    { revision: 3 },
    '追加一集',
    '## 第1集：见面\n奶爸与主C在站台重聚。',
  );
  expect(appended).toMatchObject({
    applied: true,
    revision: 4,
    text: prior + '\n\n## 第206集：见面\n奶爸与主C在站台重聚。',
  });
});

it('edits blueprint fields and propagates roster changes, then refreshes only the blueprint', async () => {
  const p = await project('上传原稿：钥匙落在山下。');
  const path = base(p.id) + '/script';
  await confirm(p.id);
  const { data: initial } = await json<ActiveStructure>(await call(path + '/structure'));
  const newText = '人工编排的新反转：阿青亲手把钥匙托付给老师。';
  const newProp = { kind: 'prop', name: '丢失的铜钥匙', displayRole: '', description: '铜制钥匙' };
  const edit = {
    requestId: randomUUID(),
    baseRevision: 3,
    operations: [
      { op: 'updateDesign', changes: { coreConflict: '人物需要决定是否把钥匙交给陌生人。' } },
      { op: 'addSubject', subject: newProp },
      {
        op: 'update',
        itemId: initial.items[1]!.itemId,
        changes: { text: newText, props: [newProp.name] },
      },
      {
        op: 'updateSubject',
        kind: 'character',
        name: '阿青',
        changes: { name: '青禾', displayRole: '主人公', description: '手戴护腕的侦探' },
      },
      { op: 'updateSubject', kind: 'prop', name: newProp.name, changes: { name: '家传铜钥匙' } },
    ],
  };
  const saved = await json<ScriptWorkspaceRow & { structure: ScriptStructure }>(
    await call(path + '/structure', edit, 'PATCH'),
  );
  expect(await json(await call(path + '/structure', edit, 'PATCH'))).toEqual(saved);
  expect(saved).toMatchObject({
    revision: 4,
    structure: { scriptDesign: { coreConflict: '人物需要决定是否把钥匙交给陌生人。' } },
  });
  expect(saved.structure.items.map(({ itemId, characters }) => [itemId, characters])).toEqual(
    initial.items.map(({ itemId }) => [itemId, ['青禾']]),
  );
  expect(saved.structure.items[1]).toMatchObject({ text: newText, props: ['家传铜钥匙'] });
  expect(saved.structure.subjects).toContainEqual({
    kind: 'character',
    name: '青禾',
    displayRole: '主人公',
    description: '手戴护腕的侦探',
  });
  await error(
    await call(
      path + '/structure',
      {
        requestId: randomUUID(),
        baseRevision: 4,
        operations: [{ op: 'addSubject', subject: { ...newProp, name: '家传铜钥匙' } }],
      },
      'PATCH',
    ),
    409,
    'STRUCTURE_SUBJECT_CONFLICT',
  );

  const refreshedBlueprint = {
    scriptDesign: scriptBlueprint.scriptDesign,
    subjects: [
      {
        kind: 'scene',
        name: '山上的教室',
        displayRole: '',
        description: '老师独自整理书柜的教室。',
      },
    ],
  };
  f.respond(JSON.stringify(refreshedBlueprint));
  const before = f.modelRequests.length;
  const job = await json<TaskRow>(
    await call(path + '/structure/blueprint/extractions', {
      requestId: randomUUID(),
      baseRevision: 4,
      modelRef: chat.modelRef,
      instruction: '突出教室背景',
    }),
    202,
  );
  expect(job).toMatchObject({
    action: 'script_blueprint_refresh',
    templateVersion: 'drama.script_blueprint_refresh@v1',
  });
  expect(await task(p.id, job.id)).toMatchObject({ state: 'succeeded', settledRevision: 5 });
  expect(f.modelRequests).toHaveLength(before + 1);
  const messages = promptMessages(f.modelRequests[before]!.body);
  expect(messages[1]).toContain(newText);
  expect(messages[1]).not.toContain(p.workspace.text);
  expect(messages.at(-1)).toContain('突出教室背景');
  const { data: refreshed } = await json<ActiveStructure>(await call(path + '/structure'));
  expect(refreshed.items).toEqual(saved.structure.items);
  expect(refreshed.scriptDesign).toEqual(refreshedBlueprint.scriptDesign);
  expect(refreshed.subjects.map(({ name }) => name)).toEqual(['山上的教室', '青禾', '家传铜钥匙']);

  const removed = await json<ScriptWorkspaceRow & { structure: ScriptStructure }>(
    await call(
      path + '/structure',
      {
        requestId: randomUUID(),
        baseRevision: 5,
        operations: [{ op: 'removeSubject', kind: 'prop', name: '家传铜钥匙' }],
      },
      'PATCH',
    ),
  );
  expect(removed.structure.items[1]).toMatchObject({
    itemId: initial.items[1]!.itemId,
    text: newText,
    props: [],
  });
  expect(removed.structure.subjects.map(({ name }) => name)).toEqual(['山上的教室', '青禾']);
});

it('keeps all 54 verified subjects when a long blueprint refresh must retain one more character', async () => {
  const p = await project();
  const path = base(p.id) + '/script/structure';
  await confirm(p.id, 2, 2);
  const { data } = await json<ActiveStructure>(await call(path));
  const passengers = Array.from({ length: 54 }, (_, index) => ({
    kind: 'character',
    name: '旅客' + (index + 1),
    displayRole: '乘客',
    description: '乘车前往山城。',
  }));
  const parts = [passengers.slice(0, 27), passengers.slice(27)];
  const saved = await json<ScriptWorkspaceRow & { structure: ScriptStructure }>(
    await call(
      path,
      {
        requestId: randomUUID(),
        baseRevision: 3,
        operations: data.items.map(({ itemId }, index) => ({
          op: 'update',
          itemId,
          changes: {
            text: parts[index]!.map(({ name }) => name + '上车。')
              .join('')
              .padEnd(18_000, '雨'),
          },
        })),
      },
      'PATCH',
    ),
  );
  expect(saved.structure.items.map(({ characters }) => characters)).toEqual([['阿青'], ['阿青']]);
  for (const subjects of parts) f.respond(JSON.stringify({ facts: '旅客在雨中上车。', subjects }));
  f.respond(JSON.stringify({ scriptDesign: scriptBlueprint.scriptDesign }));
  const before = f.modelRequests.length;
  const job = await json<TaskRow>(
    await call(path + '/blueprint/extractions', {
      requestId: randomUUID(),
      baseRevision: saved.revision,
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect(await task(p.id, job.id)).toMatchObject({
    action: 'script_blueprint_refresh',
    state: 'succeeded',
    errorCode: null,
    settledRevision: 5,
  });
  expect(f.modelRequests).toHaveLength(before + 3);
  const [system, context] = promptMessages(f.modelRequests.at(-1)!.body);
  expect(system).toContain('唯一根字段为 scriptDesign');
  expect(context).toContain('旅客在雨中上车。');
  expect(context).not.toContain('分集已引用主体');
  const { data: refreshed } = await json<ActiveStructure>(await call(path));
  expect(refreshed.subjects).toEqual([...passengers, ...scriptBlueprint.subjects]);
  expect(refreshed.items).toEqual(saved.structure.items);
});

it('checks the structure, budget and revision before a published refresh and protects a concurrent edit', async () => {
  const p = await project('');
  const path = base(p.id) + '/script';
  const refresh = (baseRevision: number, modelRef = chat.modelRef) =>
    call(path + '/structure/blueprint/extractions', {
      requestId: randomUUID(),
      baseRevision,
      modelRef,
    });
  await error(await refresh(2), 409, 'STRUCTURE_REQUIRED');
  await json(
    await call(
      path + '/text',
      {
        requestId: randomUUID(),
        baseRevision: 2,
        text: '阿青追查山城失踪案。',
      },
      'PUT',
    ),
  );
  await confirm(p.id, 3);
  await json(
    await call(path + '/structure/publish', {
      requestId: randomUUID(),
      baseRevision: 4,
      impactPolicy: 'preserve_downstream',
    }),
    201,
  );
  const before = f.modelRequests.length;
  await error(await refresh(4), 409, 'REVISION_CONFLICT');
  await error(
    await call(path + '/structure/resplit', {
      requestId: randomUUID(),
      baseRevision: 5,
      modelRef: chat.modelRef,
    }),
    409,
    'SCRIPT_PUBLISHED',
  );
  const small = await f.chat(f.owner.userId, 4096);
  await error(await refresh(5, small.modelRef), 409, 'MODEL_CONTEXT_BUDGET_INSUFFICIENT');
  expect(f.modelRequests).toHaveLength(before);

  const release = Promise.withResolvers<void>();
  f.modelResponses.push(async (request) => {
    await release.promise;
    return protocolResponse(request, JSON.stringify(scriptBlueprint));
  });
  const accepted = await json<TaskRow>(await refresh(5), 202);
  const coreConflict = '并发保存的新冲突';
  try {
    await json(
      await call(
        path + '/structure',
        {
          requestId: randomUUID(),
          baseRevision: 5,
          operations: [{ op: 'updateDesign', changes: { coreConflict } }],
        },
        'PATCH',
      ),
    );
  } finally {
    release.resolve();
  }
  expect(await task(p.id, accepted.id)).toMatchObject({
    state: 'conflicted',
    settledRevision: null,
  });
  const saved = await json<ActiveStructure>(await call(path + '/structure'));
  expect(saved.publishedRevision).toBe(6);
  expect(saved.publishedData).toEqual(saved.data);
  expect(saved.data.scriptDesign.coreConflict).toBe(coreConflict);
});

it.each([100, 1000])(
  'parses, edits, publishes and reads back all %i blueprint subjects',
  async (count) => {
    const route = makeChatRouteFixture('large-roster-' + count, 'deepseek', {
      contextWindow: 1_000_000,
      maxOutputTokens: 384_000,
    });
    const { modelRef } = await f.chat(f.owner.userId, undefined, route);
    const people = Array.from({ length: count }, (_, index) => ({
      ...scriptBlueprint.subjects[0]!,
      name: '旅客' + index,
    }));
    const names = people.map(({ name }) => name);
    const p = await project(names.join('、') + '一起走下列车。');
    const path = base(p.id) + '/script';
    const before = f.modelRequests.length;
    f.respond(JSON.stringify({ ...scriptBlueprint, subjects: people }));
    f.respond(emptyCharacterAudit);
    f.respond(JSON.stringify(episodeOutlines(1, '下车', names)));
    f.respond(JSON.stringify(episodeDraft(1, '下车', names)));
    const accepted = await json<TaskRow>(
      await call(path + '/confirm', {
        requestId: randomUUID(),
        baseRevision: 2,
        episodeCount: 1,
        modelRef,
      }),
      202,
    );
    expect(await task(p.id, accepted.id)).toMatchObject({ state: 'succeeded', settledRevision: 3 });
    expect(f.modelRequests).toHaveLength(before + 4);
    const { data } = await json<ActiveStructure>(await call(path + '/structure'));
    expect(data.subjects).toEqual(people);
    expect(data.items[0]!.characters).toEqual(names);
    const characters = names.toReversed();
    const edited = await json<ScriptWorkspaceRow & { structure: ScriptStructure }>(
      await call(
        path + '/structure',
        {
          requestId: randomUUID(),
          baseRevision: 3,
          operations: [{ op: 'update', itemId: data.items[0]!.itemId, changes: { characters } }],
        },
        'PATCH',
      ),
    );
    expect(edited.structure.items[0]!.characters).toEqual(characters);
    await json(
      await call(path + '/structure/publish', {
        requestId: randomUUID(),
        baseRevision: edited.revision,
        impactPolicy: 'preserve_downstream',
      }),
      201,
    );
    const published = await json<ActiveStructure>(await call(path + '/structure'));
    expect(published.data.subjects).toEqual(people);
    expect(published.publishedData).toEqual(edited.structure);
    expect(published.publishedRevision).toBe(5);
  },
);

it('repairs simultaneous subject errors with one complete diagnostic list and one repair call', async () => {
  const p = await project('阿青走过山城，翻看旧信。');
  const path = base(p.id) + '/script';
  const before = f.modelRequests.length;
  const subjects = [
    ...scriptBlueprint.subjects,
    { kind: 'scene', name: '山城', displayRole: '', description: '城门封闭。' },
    { kind: 'prop', name: '旧信', displayRole: '', description: '写着山城地址。' },
  ];
  f.respond(
    JSON.stringify({
      ...scriptBlueprint,
      subjects: [
        { ...subjects[0], name: '　' },
        { ...subjects[1], displayRole: null },
        { ...subjects[2], description: '' },
      ],
    }),
  );
  f.respond(JSON.stringify({ ...scriptBlueprint, subjects }));
  f.respond(emptyCharacterAudit);
  queueSplit(1);
  const accepted = await json<TaskRow>(
    await call(path + '/confirm', {
      requestId: randomUUID(),
      baseRevision: 2,
      episodeCount: 1,
      modelRef: chat.modelRef,
    }),
    202,
  );
  const result = await task(p.id, accepted.id);
  expect(result.state).toBe('succeeded');
  expect(result.observations.map(({ purpose }) => purpose)).toEqual([
    'structured',
    'structured-repair',
    'structured',
    'structured',
    'structured',
  ]);
  const repair = promptMessages(f.modelRequests[before + 1]!.body).at(-1)!;
  for (const [index, field] of ['name', 'displayRole', 'description'].entries())
    expect(repair).toContain(JSON.stringify(['subjects', index, field]));
  expect((await json<ActiveStructure>(await call(path + '/structure'))).data.subjects).toEqual(
    subjects,
  );
});

it('records safe field diagnoses for both failed blueprint attempts', async () => {
  const p = await project();
  const before = f.modelRequests.length;
  const invalid = JSON.stringify({
    ...scriptBlueprint,
    subjects: [
      { ...scriptBlueprint.subjects[0], kind: 'private-kind' },
      { ...scriptBlueprint.subjects[0], name: ' ', description: '' },
    ],
  });
  f.respond(invalid);
  f.respond(invalid);
  const accepted = await json<TaskRow>(
    await call(base(p.id) + '/script/confirm', {
      requestId: randomUUID(),
      baseRevision: 2,
      modelRef: chat.modelRef,
    }),
    202,
  );
  const failed = await task(p.id, accepted.id);
  expect(failed).toMatchObject({
    state: 'failed',
    errorCode: 'MODEL_OUTPUT_INVALID',
    output: null,
  });
  expect(f.modelRequests).toHaveLength(before + 2);
  expect(failed.observations).toHaveLength(2);
  for (const observation of failed.observations) {
    expect(observation.validationIssues).toEqual([
      {
        path: ['subjects', 0, 'kind'],
        code: 'SUBJECT_KIND_INVALID',
        message: 'Invalid subject kind.',
      },
      {
        path: ['subjects', 1, 'name'],
        code: 'SUBJECT_NAME_INVALID',
        message: 'Invalid subject name.',
      },
      {
        path: ['subjects', 1, 'description'],
        code: 'SUBJECT_FIELD_INVALID',
        message: 'Invalid subject field value.',
      },
    ]);
  }
  expect(JSON.stringify(failed.observations)).not.toContain('private-kind');
});

it('adds the 55th character after checking evidence against the whole original and closes references', async () => {
  const evidence = '老魏接过空药罐，从抽屉里掏出那张有油污的地址。';
  const p = await project('阿青离开山城调查钥匙。\n\n她绕过车站，来到最后一间药铺。' + evidence);
  const path = base(p.id) + '/script';
  const lateCharacter = {
    name: '老魏',
    displayRole: '药铺掌柜',
    description: '把地址交给阿青的老掌柜。',
  };
  const roster = [
    ...scriptBlueprint.subjects,
    ...Array.from({ length: 53 }, (_, index) => ({
      ...scriptBlueprint.subjects[0]!,
      name: '旅客' + index,
    })),
  ];
  const before = f.modelRequests.length;
  f.respond(JSON.stringify({ ...scriptBlueprint, subjects: roster }));
  f.respond(
    JSON.stringify({ missingCharacters: [{ ...lateCharacter, evidence: '老魏来自南方。' }] }),
  );
  f.respond(JSON.stringify({ missingCharacters: [{ ...lateCharacter, evidence }] }));
  const outline = episodeOutlines(2);
  outline.episodes[1]!.characters = ['阿青', '老魏'];
  f.respond(JSON.stringify(outline));
  for (const index of [1, 2]) {
    f.modelResponses.push(async (request) => {
      const text = promptMessages(await request.json()).at(-1)!;
      const sequence = Number(/"episodeNumber":(\d+)/u.exec(text)![1]);
      return protocolResponse(
        request,
        JSON.stringify(episodeDraft(sequence, '分集', outline.episodes[sequence - 1]!.characters)),
      );
    });
    void index;
  }
  const admitted = await json<TaskRow>(
    await call(path + '/confirm', {
      requestId: randomUUID(),
      baseRevision: 2,
      modelRef: chat.modelRef,
      episodeCount: 2,
    }),
    202,
  );
  expect(await task(p.id, admitted.id)).toMatchObject({ state: 'succeeded' });
  const calls = f.modelRequests.slice(before).map(({ body }) => promptMessages(body));
  expect(calls).toHaveLength(6);
  expect(calls[1]![1]).toContain(evidence);
  expect(calls[1]!.at(-1)).toContain('阿青');
  expect(calls[2]!.at(-1)).toContain('逐字保留证据');
  expect(calls[3]![1]).toContain('老魏');
  const { data } = await json<ActiveStructure>(await call(path + '/structure'));
  expect(data.subjects).toEqual([...roster, { ...lateCharacter, kind: 'character' }]);
  expect(data.items.map(({ characters }) => characters)).toEqual([['阿青'], ['阿青', '老魏']]);
});

it.each([true, false])(
  'compiles a manuscript beyond the selected route window, with authored headings %s',
  async (titled) => {
    const small = await f.chat(f.other.userId, titled ? 11_264 : 8192);
    const bodies = [
      '首个事实：阿青拿到一把铜钥匙。\n' + '石'.repeat(4_300) + '\n\n',
      '故事继续：阿青沿铁路线寻找所有者。\n' +
        '沙'.repeat(4_300) +
        '\n最后事实：老魏交还了铜钥匙。',
    ];
    const titles = ['门前拾物', '故事终点'];
    const instruction = '在第二集揭晓钥匙的来历';
    const prologue = '场前序幕：推开山门的人埋下铜钥匙。\n\n';
    const source = titled
      ? prologue +
        bodies
          .map((body, index) => '## 第' + (index + 1) + '集：' + titles[index] + '\n' + body)
          .join('')
      : bodies.join('');
    const p = await project(source, f.other.cookie);
    const path = base(p.id) + '/script';
    const read = (url: string, payload?: unknown) =>
      call(url, payload, payload === undefined ? 'GET' : 'POST', f.other.cookie);
    const paused = vi.spyOn(DramaTaskRunner.prototype, 'round').mockResolvedValue();
    let accepted: TaskRow;
    let partEnds: number[];
    try {
      accepted = await json<TaskRow>(
        await read(path + '/confirm', {
          requestId: randomUUID(),
          baseRevision: 2,
          modelRef: small.modelRef,
          episodeCount: 2,
          ...(titled ? {} : { instruction }),
        }),
        202,
      );
      const { rows } = await f.pool.query('SELECT input FROM mio_drama_tasks WHERE id=$1', [
        accepted.id,
      ]);
      const input = rows[0]!.input;
      partEnds = titled ? input.episodeBatchEnds : input.sourcePartEnds;
      if (titled) {
        expect(partEnds).toEqual([1, 2]);
        expect(input).not.toHaveProperty('sourcePartEnds');
      } else {
        expect(partEnds.length).toBeGreaterThan(1);
        expect(partEnds.at(-1)).toBe(source.length);
      }
      expect(rows[0]!.input.text).toBe(source);
    } finally {
      paused.mockRestore();
    }
    const oldWei = {
      kind: 'character' as const,
      name: '老魏',
      displayRole: '掌柜',
      description: '在故事最后归还钥匙的人。',
    };
    const invented = { ...oldWei, name: '白衣祭司' };
    const firstLine = '首个事实：阿青拿到一把铜钥匙。';
    const lastLine = '最后事实：老魏交还了铜钥匙。';
    const extraField = { ...oldWei, evidence: lastLine };
    const outlines = episodeOutlines(2);
    outlines.episodes[1]!.characters = ['阿青', '老魏'];
    if (titled) {
      const answer = async (request: Request) => {
        const messages = promptMessages(await request.json());
        const first = messages[1]!.includes(firstLine);
        const { episodeNumber, title, keyPlotPoints, cliffhanger } =
          outlines.episodes[first ? 0 : 1]!;
        const repair = messages.at(-1)!.includes('validation_issues');
        const subjects = first
          ? [{ ...scriptBlueprint.subjects[0], episodeNumbers: [1] }]
          : [
              { ...scriptBlueprint.subjects[0], episodeNumbers: repair ? [2] : [1] },
              { ...(repair ? oldWei : extraField), episodeNumbers: [2] },
            ];
        return protocolResponse(
          request,
          JSON.stringify({
            episodes: [{ episodeNumber, title, keyPlotPoints, cliffhanger }],
            subjects,
          }),
        );
      };
      f.modelResponses.push(answer, answer, answer);
      f.respond(JSON.stringify({ scriptDesign: scriptBlueprint.scriptDesign }));
    } else {
      for (const [index, end] of partEnds.entries()) {
        const initial = index === 0;
        const final = index === partEnds.length - 1;
        const originalPart = source.slice(partEnds[index - 1] ?? 0, end);
        const facts = initial
          ? '第一片段阿青拿到铜钥匙。'
          : final
            ? '最后片段老魏交还铜钥匙。'
            : '阿青沿着铁轨查访。';
        const subjects = originalPart.includes(firstLine) ? [...scriptBlueprint.subjects] : [];
        if (final) {
          expect(originalPart).toContain(lastLine);
          expect(originalPart).not.toContain(firstLine);
          f.respond(JSON.stringify({ facts, subjects: [...subjects, extraField] }));
          subjects.push(oldWei);
        }
        f.respond(JSON.stringify({ facts, subjects }));
      }
      f.respond(JSON.stringify({ ...scriptBlueprint, subjects: [invented] }));
      f.respond(JSON.stringify({ scriptDesign: scriptBlueprint.scriptDesign }));
      const ranges = outlines.episodes.map((outline, index) => ({
        ...outline,
        endPart: index === 0 ? 1 : partEnds.length,
      }));
      f.respond(JSON.stringify({ episodes: [ranges[0], { ...ranges[1], endPart: 1 }] }));
      f.respond(JSON.stringify({ episodes: ranges }));
    }
    const before = f.modelRequests.length;
    f.drama.wake();
    await expect
      .poll(
        async () => (await json<TaskRow>(await read(base(p.id) + '/tasks/' + accepted.id))).state,
        { timeout: 12000 },
      )
      .toBe('succeeded');
    const calls = f.modelRequests.slice(before).map(({ body }) => promptMessages(body));
    if (titled) {
      expect(calls).toHaveLength(4);
      const batches = calls.slice(0, -1);
      expect(batches.every(([system]) => system!.includes('根字段恰为 episodes 和 subjects'))).toBe(
        true,
      );
      const initial = batches.find((messages) => messages[1]!.includes(firstLine))!;
      expect(initial[1]).not.toContain('场前序幕');
      expect(initial[1]).not.toContain(lastLine);
      const second = batches.filter((messages) => messages[1]!.includes(lastLine));
      expect(second).toHaveLength(2);
      expect(second[0]!.at(-1)).not.toContain('validation_issues');
      expect(second[1]!.at(-1)).toContain('STRUCTURE_FIELD_UNEXPECTED');
      expect(second[1]!.at(-1)).toContain('SUBJECT_EPISODE_REF_INVALID');
      expect(second[1]!.at(-1)).toContain('["subjects",0,"episodeNumbers",0]');
      const summary = calls.at(-1)!;
      expect(summary[0]).toContain('唯一根字段为 scriptDesign');
      expect(summary[1]).toContain(
        '第1集 门前拾物：沿途查证、发现线索1\n第2集 故事终点：沿途查证、发现线索2',
      );
      expect(summary[1]).toContain('场前序幕');
      expect(summary[1]).not.toContain('石石石');
      expect(summary[1]).not.toContain('老魏');
    } else {
      expect(calls).toHaveLength(partEnds.length + 5);
      const allParts = calls
        .slice(0, partEnds.length)
        .map((messages) => messages[1])
        .join('\n');
      expect(allParts).toContain('首个事实');
      expect(calls[partEnds.length - 1]![1]).toContain('最后事实');
      expect(calls[partEnds.length]!.at(-1)).toContain('STRUCTURE_FIELD_UNEXPECTED');
      expect(calls[partEnds.length + 1]![1]).toContain('第一片段阿青拿到铜钥匙');
      expect(calls[partEnds.length + 1]![1]).toContain('最后片段老魏交还铜钥匙');
      expect(calls[partEnds.length + 2]!.at(-1)).toContain('请仅提供 scriptDesign');
      expect(calls[partEnds.length + 1]!.join('\n')).not.toContain(instruction);
      expect(calls[partEnds.length + 3]!.at(-1)).toContain(instruction);
      const firstOutlineContext = calls[partEnds.length + 3]![1];
      expect(firstOutlineContext).toContain('老魏');
      expect(firstOutlineContext).not.toContain(invented.name);
    }
    const { data } = await json<ActiveStructure>(await read(path + '/structure'));
    expect(data.subjects).toEqual([...scriptBlueprint.subjects, oldWei]);
    expect(data.items.at(-1)?.characters).toEqual(['阿青', '老魏']);
    expect(data.items).toHaveLength(2);
    expect(data.items.every((item) => !Object.hasOwn(item, 'episodeNumber'))).toBe(true);
    if (titled) {
      expect(data.items.map((item) => item.title)).toEqual(titles);
      expect(data.items.map((item) => item.text)).toEqual(bodies);
    } else expect(data.items.map((item) => item.text).join('')).toBe(source);
  },
);

it('preserves an episode refusal without persisting private response fields and clears it on recovery', async () => {
  const p = await project();
  const errorMessage = '请调整剧本内容后重试';
  f.respond(JSON.stringify(scriptBlueprint));
  f.respond(emptyCharacterAudit);
  f.respond(JSON.stringify(episodeOutlines(1)));
  f.modelResponses.push(() =>
    Response.json(
      {
        error: { message: errorMessage },
        thought: 'private-diagnostic',
      },
      { status: 400 },
    ),
  );
  const accepted = await json<TaskRow>(
    await call(base(p.id) + '/script/confirm', {
      requestId: randomUUID(),
      baseRevision: 2,
      modelRef: chat.modelRef,
      episodeCount: 1,
    }),
    202,
  );
  const failed = await task(p.id, accepted.id);
  expect(failed).toMatchObject({
    state: 'failed',
    errorCode: 'SCRIPT_DAG_EPISODES_INCOMPLETE',
    errorMessage,
  });
  expect(JSON.stringify(failed)).not.toContain('private-diagnostic');
  f.respond(JSON.stringify(episodeDraft(1)));
  const recovery = await json<TaskRow>(
    await call(base(p.id) + '/tasks/' + accepted.id + '/episode-recovery', {
      requestId: randomUUID(),
      baseRevision: 2,
    }),
    202,
  );
  expect(recovery).toMatchObject({ state: 'pending', errorCode: null, errorMessage: null });
  expect(await task(p.id, accepted.id)).toMatchObject({
    state: 'succeeded',
    errorCode: null,
    errorMessage: null,
  });
});

it('explicitly replaces a completed draft while keeping automatic adoption discussion-safe', async () => {
  const p = await project('');
  const path = base(p.id) + '/script';
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const firstTurnRequestId = await completedScriptTurn(
    conversationId,
    '写一个三集故事',
    [
      '## 第1集：旧信\n阿青在山门捡到旧信。',
      '## 第2集：追踪\n阿青沿铁路线追踪寄信人。',
      '## 第3集：回家\n阿青带着答案回到山城。',
    ].join('\n\n'),
  );
  const first = await json<ScriptWorkspaceRow & { applied: boolean }>(
    await call(path + '/adoptions', {
      requestId: randomUUID(),
      baseRevision: 3,
      conversationId,
      turnRequestId: firstTurnRequestId,
    }),
    201,
  );
  expect(first.applied).toBe(true);
  const current = await json<WorkspaceRow & { latestCompletedTurnRequestId: string | null }>(
    await call(path),
  );
  expect(current.latestCompletedTurnRequestId).toBe(firstTurnRequestId);

  const replacement = '## 第1集：新雪\n阿青在雪夜救下一只迷路的小狗。';
  const replacementTurnRequestId = await completedScriptTurn(
    conversationId,
    '换个故事',
    replacement,
  );
  const automatic = await json<ScriptWorkspaceRow & { applied: boolean }>(
    await call(path + '/adoptions', {
      requestId: randomUUID(),
      baseRevision: current.revision,
      conversationId,
      turnRequestId: replacementTurnRequestId,
    }),
    201,
  );
  expect(automatic).toMatchObject({ applied: false, revision: current.revision });
  expect(automatic.text).toBe(current.text);

  const replaced = await json<ScriptWorkspaceRow & { applied: boolean }>(
    await call(path + '/adoptions', {
      requestId: randomUUID(),
      baseRevision: current.revision,
      conversationId,
      turnRequestId: replacementTurnRequestId,
      mode: 'replace',
    }),
    201,
  );
  expect(replaced).toMatchObject({
    applied: true,
    revision: current.revision + 1,
    text: replacement,
    stage: 'dialogue',
    dialogueSettings: { episodeCount: null },
  });
  expect((await json<WorkspaceRow & { structure: null }>(await call(path))).structure).toBeNull();

  const idempotent = await json<ScriptWorkspaceRow & { applied: boolean }>(
    await call(path + '/adoptions', {
      requestId: randomUUID(),
      baseRevision: replaced.revision,
      conversationId,
      turnRequestId: replacementTurnRequestId,
      mode: 'replace',
    }),
    201,
  );
  expect(idempotent).toMatchObject({ applied: true, revision: replaced.revision });
  expect(
    await json<WorkspaceRow & { latestCompletedTurnRequestId: string | null }>(await call(path)),
  ).toMatchObject({ latestCompletedTurnRequestId: replacementTurnRequestId });
});

it('clears an edited structure when replace receives the unchanged dialogue text', async () => {
  const source = [
    '## 第1集：门前\n阿青在山门前捡到旧信。',
    '## 第2集：追踪\n阿青沿铁路线追踪寄信人。',
    '## 第3集：回家\n阿青带着答案回到山城。',
  ].join('\n\n');
  const p = await project(source);
  const path = base(p.id) + '/script';
  f.respond(
    JSON.stringify({
      episodes: episodeOutlines(3).episodes.map(
        ({ episodeNumber, title, keyPlotPoints, cliffhanger }) => ({
          episodeNumber,
          title,
          keyPlotPoints,
          cliffhanger,
        }),
      ),
      subjects: [{ ...scriptBlueprint.subjects[0], episodeNumbers: [1, 2, 3] }],
    }),
  );
  f.respond(JSON.stringify({ scriptDesign: scriptBlueprint.scriptDesign }));
  const accepted = await json<TaskRow>(
    await call(path + '/confirm', {
      requestId: randomUUID(),
      baseRevision: 2,
      modelRef: chat.modelRef,
      episodeCount: 3,
    }),
    202,
  );
  expect((await task(p.id, accepted.id)).state).toBe('succeeded');
  const structured = await json<WorkspaceRow>(await call(path));
  const edited = await json<WorkspaceRow>(
    await call(
      path + '/structure',
      {
        requestId: randomUUID(),
        baseRevision: structured.revision,
        operations: [{ op: 'updateDesign', changes: { coreConflict: '已改写的核心冲突。' } }],
      },
      'PATCH',
    ),
  );
  expect(edited.stage).toBe('structured');
  const reopened = await json<WorkspaceRow>(
    await call(path + '/reopen', { requestId: randomUUID(), baseRevision: edited.revision }),
    201,
  );
  expect(reopened).toMatchObject({ stage: 'dialogue', text: structured.text });
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const bound = await json<WorkspaceRow>(await call(path));
  const turnRequestId = await completedScriptTurn(conversationId, '换个故事', reopened.text);
  const replaced = await json<ScriptWorkspaceRow & { applied: boolean }>(
    await call(path + '/adoptions', {
      requestId: randomUUID(),
      baseRevision: bound.revision,
      conversationId,
      turnRequestId,
      mode: 'replace',
    }),
    201,
  );
  expect(replaced).toMatchObject({
    applied: true,
    revision: bound.revision + 1,
    stage: 'dialogue',
    text: reopened.text,
  });
  const cleared = await json<WorkspaceRow & { structure: { data: null } | null }>(await call(path));
  expect(cleared.structure?.data ?? null).toBeNull();
  await error(await call(path + '/structure'), 409, 'STRUCTURE_REQUIRED');
});

it('rejects explicit replacement for discussion and truncated turns before saving', async () => {
  const p = await project('');
  const path = base(p.id) + '/script';
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const discussion = await completedScriptTurn(
    conversationId,
    '你觉得这个故事怎么样？',
    '可以先讨论人物关系。',
  );
  const initial = await json<WorkspaceRow>(await call(path));
  await error(
    await call(path + '/adoptions', {
      requestId: randomUUID(),
      baseRevision: initial.revision,
      conversationId,
      turnRequestId: discussion,
      mode: 'replace',
    }),
    409,
    'SCRIPT_DRAFT_REQUIRED',
  );
  const truncated = await completedScriptTurn(
    conversationId,
    '换个故事',
    '## 第1集：截断\n新故事正文',
    'max-tokens',
  );
  await error(
    await call(path + '/adoptions', {
      requestId: randomUUID(),
      baseRevision: initial.revision,
      conversationId,
      turnRequestId: truncated,
      mode: 'replace',
    }),
    409,
    'SCRIPT_TURN_TRUNCATED',
  );
});

it('honors an explicit replacement episode count even when it matches the inherited count', async () => {
  const p = await project('');
  const path = base(p.id) + '/script';
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  const firstTurnRequestId = await completedScriptTurn(
    conversationId,
    '【目标集数：3集】\n写一个故事',
    [
      '## 第1集：旧信\n阿青在山门捡到旧信。',
      '## 第2集：追踪\n阿青沿铁路线追踪寄信人。',
      '## 第3集：回家\n阿青带着答案回到山城。',
    ].join('\n\n'),
  );
  const first = await json<ScriptWorkspaceRow & { applied: boolean }>(
    await call(path + '/adoptions', {
      requestId: randomUUID(),
      baseRevision: 3,
      conversationId,
      turnRequestId: firstTurnRequestId,
    }),
    201,
  );
  expect(first.dialogueSettings.episodeCount).toBe(3);
  const current = await json<WorkspaceRow>(await call(path));
  const replacementTurnRequestId = await completedScriptTurn(
    conversationId,
    '【目标集数：3集】\n换个故事',
    '## 第1集：新雪\n阿青在雪夜救下一只迷路的小狗。',
  );
  const replaced = await json<ScriptWorkspaceRow & { applied: boolean }>(
    await call(path + '/adoptions', {
      requestId: randomUUID(),
      baseRevision: current.revision,
      conversationId,
      turnRequestId: replacementTurnRequestId,
      mode: 'replace',
    }),
    201,
  );
  expect(replaced).toMatchObject({ applied: true, dialogueSettings: { episodeCount: 3 } });
});

it('resumes known failed and unstarted episodes on the original task after restart', async () => {
  const p = await project();
  const path = base(p.id) + '/script';
  const before = f.modelRequests.length;
  f.respond(JSON.stringify(scriptBlueprint));
  f.respond(emptyCharacterAudit);
  f.respond(JSON.stringify(episodeOutlines(5)));
  const firstWave = Promise.withResolvers<void>();
  const readNumber = async (request: Request) =>
    Number(/"episodeNumber":(\d+)/u.exec(promptMessages(await request.json()).at(-1)!)![1]);
  const initial = async (request: Request) => {
    const number = await readNumber(request);
    if (number === 2) return protocolResponse(request, '{}');
    await firstWave.promise;
    return protocolResponse(request, JSON.stringify(episodeDraft(number, '保留')));
  };
  for (let index = 0; index < 5; index++) f.modelResponses.push(initial);
  const decision = await json<TaskRow>(
    await call(path + '/confirm', {
      requestId: randomUUID(),
      baseRevision: 2,
      modelRef: chat.modelRef,
      episodeCount: 5,
    }),
    202,
  );
  const taskPath = base(p.id) + '/tasks/' + decision.id;
  try {
    await expect
      .poll(
        async () =>
          (await json<{ scriptProgress?: ScriptProgressView }>(await call(taskPath))).scriptProgress
            ?.failedEpisodeNumbers,
        { timeout: 12000 },
      )
      .toEqual([2]);
  } finally {
    firstWave.resolve();
  }
  expect(await task(p.id, decision.id)).toMatchObject({
    state: 'failed',
    errorCode: 'SCRIPT_DAG_EPISODES_INCOMPLETE',
    settledRevision: null,
    scriptProgress: {
      completedEpisodeNumbers: [1, 3, 4],
      failedEpisodeNumbers: [2],
      unknownEpisodeNumbers: [],
      canRecover: true,
    },
  });
  expect(await json(await call(path))).toMatchObject({
    stage: 'draft',
    revision: 2,
    structure: null,
  });
  expect(f.modelRequests).toHaveLength(before + 8);
  await f.reload();

  const recoveryInput = { requestId: randomUUID(), baseRevision: 2 };
  const recovery = Promise.withResolvers<void>();
  const rerun: number[] = [];
  const completeEpisode = async (request: Request) => {
    const number = await readNumber(request);
    rerun.push(number);
    await recovery.promise;
    return protocolResponse(request, JSON.stringify(episodeDraft(number, '恢复')));
  };
  f.modelResponses.push(completeEpisode, completeEpisode);
  try {
    const accepted = await json<TaskRow>(
      await call(taskPath + '/episode-recovery', recoveryInput),
      202,
    );
    expect(accepted).toMatchObject({
      id: decision.id,
      requestId: decision.requestId,
      state: 'pending',
    });
    expect(await json(await call(taskPath + '/episode-recovery', recoveryInput), 202)).toEqual(
      accepted,
    );
    await expect.poll(() => [...rerun].sort()).toEqual([2, 5]);
    await error(
      await call(taskPath + '/episode-recovery', {
        requestId: randomUUID(),
        baseRevision: 2,
      }),
      409,
      'SCRIPT_EPISODE_RECOVERY_UNAVAILABLE',
    );
  } finally {
    recovery.resolve();
  }
  const final = await task(p.id, decision.id);
  expect(final).toMatchObject({ state: 'succeeded', settledRevision: 3 });
  expect(final.output!.items.map(({ title }) => title)).toEqual([
    '保留1',
    '恢复2',
    '保留3',
    '保留4',
    '恢复5',
  ]);
  expect(final.output!.items.map(({ text }) => text)).toEqual([
    '正文1',
    '正文2',
    '正文3',
    '正文4',
    '正文5',
  ]);
  expect(f.modelRequests).toHaveLength(before + 10);
});

it('repartitions a long hand-edited structure without restoring the uploaded manuscript', async () => {
  const p = await project('旧上传稿：阿青没有拿到旧钥匙。');
  const path = base(p.id) + '/script';
  await confirm(p.id);
  const { data } = await json<ActiveStructure>(await call(path + '/structure'));
  const texts = [
    '用户手稿头：阿青找到了失踪者。\n' + '雨'.repeat(4_100),
    '人工改写的反转：写信的人其实是阿青的老师。\n' + '雪'.repeat(4_100),
    '用户手稿尾：阿青与老师完成约定。',
  ];
  await json(
    await call(
      path + '/structure',
      {
        requestId: randomUUID(),
        baseRevision: 3,
        operations: data.items.map(({ itemId }, index) => ({
          op: 'update',
          itemId,
          changes: { text: texts[index]! },
        })),
      },
      'PATCH',
    ),
  );
  const small = await f.chat(f.owner.userId, 8192);
  const paused = vi.spyOn(DramaTaskRunner.prototype, 'round').mockResolvedValue();
  let accepted: TaskRow;
  let ends: readonly number[];
  try {
    accepted = await json<TaskRow>(
      await call(path + '/structure/resplit', {
        requestId: randomUUID(),
        baseRevision: 4,
        modelRef: small.modelRef,
        episodeCount: 2,
        instruction: '把现行三集拆成两集',
      }),
      202,
    );
    const stored = (
      await f.pool.query('SELECT input FROM mio_drama_tasks WHERE id=$1', [accepted.id])
    ).rows[0]!.input;
    expect(stored.text).toBe(texts.join('\n\n'));
    expect(stored.blueprint).toEqual(scriptBlueprint);
    ends = stored.sourcePartEnds;
    expect(ends.length).toBeGreaterThan(2);
  } finally {
    paused.mockRestore();
  }

  for (const [index] of ends.entries())
    f.respond(JSON.stringify({ facts: '人工改稿片段 ' + (index + 1), subjects: [] }));
  f.respond(
    JSON.stringify({
      episodes: episodeOutlines(2, '新版').episodes.map((episode, index) => ({
        ...episode,
        endPart: index === 0 ? 1 : ends.length,
      })),
    }),
  );
  const before = f.modelRequests.length;
  f.drama.wake();
  expect(await task(p.id, accepted.id)).toMatchObject({ state: 'succeeded', settledRevision: 5 });
  const calls = f.modelRequests.slice(before).map(({ body }) => promptMessages(body).join('\n'));
  expect(calls).toHaveLength(ends.length + 1);
  expect(calls.join('\n')).toContain('人工改写的反转：写信的人其实是阿青的老师。');
  expect(calls.join('\n')).not.toContain(p.workspace.text);
  expect(calls.at(-1)).toContain('把现行三集拆成两集');
  const { data: result } = await json<ActiveStructure>(await call(path + '/structure'));
  expect(result).toMatchObject(scriptBlueprint);
  expect(result.items.map(({ itemId }) => itemId)).toEqual(
    data.items.slice(0, 2).map(({ itemId }) => itemId),
  );
  expect(result.items.map(({ text }) => text).join('')).toBe(texts.join('\n\n'));
});

it('publishes the actual formal hand edit after a scoped dialogue change and a structure title edit', async () => {
  const p = await project();
  const path = base(p.id) + '/script';
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: chat.modelRef }),
    201,
  );
  await confirm(p.id, 3, 2);
  const publish = (revision: number) =>
    call(path + '/structure/publish', {
      requestId: randomUUID(),
      baseRevision: revision,
      impactPolicy: 'preserve_downstream',
    });
  await json(await publish(4), 201);
  const readEpisodes = async () =>
    (await json<{ items: EpisodeRow[] }>(await call(base(p.id) + '/episodes'))).items;
  const originals = await readEpisodes();
  const changedFirst = '这是正式分集页已保存的首集修订。保留第一集的新版情节。';
  await json(
    await call(
      '/api/v1/drama-episodes/' + originals[0]!.id + '/script',
      {
        requestId: randomUUID(),
        baseRevision: originals[0]!.revision,
        text: changedFirst,
      },
      'PUT',
    ),
  );
  const opened = await json<ScriptWorkspaceRow>(
    await call(path + '/reopen', {
      requestId: randomUUID(),
      baseRevision: 5,
    }),
    201,
  );
  const newSecond = '专门修改的第二集正文。';
  const adopted = await completedDialogue(
    path,
    conversationId,
    opened,
    '只改第二集',
    '## 第2集：返程\n' + newSecond,
  );
  expect(adopted).toMatchObject({ applied: true, revision: 7 });
  expect(adopted.text).toContain(changedFirst);
  const { data } = await json<ActiveStructure>(await call(path + '/structure'));
  expect(data.items[0]).toMatchObject({ itemId: originals[0]!.itemId, text: changedFirst });
  const titleEdit = await json<ScriptWorkspaceRow>(
    await call(
      path + '/structure',
      {
        requestId: randomUUID(),
        baseRevision: 7,
        operations: [
          { op: 'update', itemId: originals[1]!.itemId, changes: { title: '返程新标题' } },
        ],
      },
      'PATCH',
    ),
  );
  await json(await publish(titleEdit.revision), 201);
  const published = await readEpisodes();
  expect(published.map(({ id }) => id)).toEqual(originals.map(({ id }) => id));
  expect(published.map(({ text }) => text)).toEqual([changedFirst, newSecond]);
});

it('writes a generated script only into the selected blank formal episode', async () => {
  const p = await project('现成整稿仍然独立保存。');
  await json(
    await call(
      base(p.id),
      {
        baseRevision: 1,
        creationMode: 'narration',
        visualStyle: '灰蓝色水彩和手绘灯光',
      },
      'PATCH',
    ),
  );
  const episodePath = base(p.id) + '/episodes';
  const first = await json<EpisodeRow>(
    await call(episodePath, {
      requestId: randomUUID(),
      episodeNumber: 1,
      title: '前集',
    }),
    201,
  );
  const target = await json<EpisodeRow>(
    await call(episodePath, {
      requestId: randomUUID(),
      episodeNumber: 2,
      title: '夜站',
      summary: '阿青通过深夜的检票口。',
    }),
    201,
  );
  const entry = '/api/v1/drama-episodes/' + target.id + '/script/generations';
  const draft = '### 第1场：夜站\n旁白：阿青在最后一班列车开进时抬起头。';
  const input = {
    requestId: randomUUID(),
    baseRevision: 1,
    modelRef: chat.modelRef,
    episodeDurationSeconds: 60,
    instruction: '保留乘客悄悄换票的动作',
  };
  await error(await call(entry, input, 'POST', f.other.cookie), 404, 'EPISODE_NOT_FOUND');
  f.respond(JSON.stringify({ text: draft }));
  const before = f.modelRequests.length;
  const accepted = await json<TaskRow>(await call(entry, input), 202);
  expect(accepted).toMatchObject({
    action: 'episode_script_generate',
    itemId: target.id,
    baseRevision: 1,
  });
  expect(await json(await call(entry, input), 202)).toEqual(accepted);
  expect(await task(p.id, accepted.id)).toMatchObject({
    state: 'succeeded',
    settledRevision: 2,
    output: { episodeId: target.id, text: draft },
  });
  const wire = promptMessages(f.modelRequests[before]!.body).join('\n');
  for (const value of [
    '灰蓝色水彩和手绘灯光',
    'narration',
    '夜站',
    '深夜的检票口',
    'episodeDurationSeconds',
    '保留乘客悄悄换票的动作',
  ])
    expect(wire).toContain(value);
  expect(f.modelRequests).toHaveLength(before + 1);
  expect((await json<{ items: EpisodeRow[] }>(await call(episodePath))).items).toEqual([
    first,
    { ...target, text: draft, status: 'scripted', revision: 2 },
  ]);
  await error(
    await call(entry, { ...input, baseRevision: 2, requestId: randomUUID() }),
    409,
    'EPISODE_SCRIPT_EXISTS',
  );
  expect(await json(await call(base(p.id) + '/script'))).toMatchObject({
    revision: 2,
    text: '现成整稿仍然独立保存。',
  });
});

it('keeps a formal episode owner edit when asynchronous writing completes on its old revision', async () => {
  const p = await project('');
  const target = await json<EpisodeRow>(
    await call(base(p.id) + '/episodes', {
      requestId: randomUUID(),
      episodeNumber: 1,
      title: '并发试稿',
    }),
    201,
  );
  const path = '/api/v1/drama-episodes/' + target.id + '/script';
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.modelResponses.push(async (request) => {
    entered.resolve();
    await release.promise;
    return protocolResponse(request, JSON.stringify({ text: '已经过时的模型正文。' }));
  });
  const admitted = await json<TaskRow>(
    await call(path + '/generations', {
      requestId: randomUUID(),
      baseRevision: 1,
      modelRef: chat.modelRef,
      instruction: '写新作',
    }),
    202,
  );
  try {
    await entered.promise;
    await json(
      await call(
        path,
        { requestId: randomUUID(), baseRevision: 1, text: '由作者现场改过的稿件。' },
        'PUT',
      ),
    );
  } finally {
    release.resolve();
  }
  expect(await task(p.id, admitted.id)).toMatchObject({
    state: 'conflicted',
    settledRevision: null,
    output: { episodeId: target.id, text: '已经过时的模型正文。' },
  });
  const { items } = await json<{ items: EpisodeRow[] }>(await call(base(p.id) + '/episodes'));
  expect(items[0]).toMatchObject({ id: target.id, revision: 2, text: '由作者现场改过的稿件。' });
});

it('uses the conversation budgets and one DeepSeek policy for writing, discussion and general turns', async () => {
  const route = makeChatRouteFixture('deepseek-fixture-unlisted-variant', 'deepseek', {
    contextWindow: 204_800,
    maxOutputTokens: 131_072,
  });
  const selection = await f.chat(f.owner.userId, undefined, route);
  const p = await project('');
  const path = base(p.id) + '/script';
  const { conversationId } = await json<{ conversationId: string }>(
    await call(path + '/dialogue', { modelRef: selection.modelRef }),
    201,
  );
  const before = f.modelRequests.length;
  const truncated = await completedDialogue(
    path,
    conversationId,
    { revision: 3 },
    '为我写一个dnf奶爸与主C的搞笑剧本',
    '## 第1集：组队\n人群里挤出江白，一身白板装备',
    'max-tokens',
  );
  expect(truncated).toMatchObject({ applied: false, text: '', revision: 3 });
  expect(f.modelRequests).toHaveLength(before + 1);
  expect(f.modelRequests.at(-1)!.body).toMatchObject({
    thinking: { type: 'disabled' },
    max_tokens: 16_384,
    model: route.rawModelId,
  });
  expect(f.modelRequests.at(-1)!.body).not.toHaveProperty('reasoning_effort');

  const draft = '## 第1集：渡河\n奶爸误带鱼竿，最后用它拉回船。主C把奖品分给了奶爸。';
  const saved = await completedDialogue(path, conversationId, truncated, '写一个渡河小品', draft);
  expect(saved).toMatchObject({ applied: true, revision: 4, text: draft });
  const discussion = await completedDialogue(path, conversationId, saved, '你觉得怎么样？', draft);
  expect(discussion).toMatchObject({ applied: false, revision: 4, text: draft });
  expect(f.modelRequests.at(-1)!.body).toMatchObject({
    max_tokens: 16_384,
    thinking: { type: 'disabled' },
  });

  const general = await json<{ id: string }>(
    await call('/api/v1/conversations', { modelRef: selection.modelRef }),
    201,
  );
  const requestId = randomUUID();
  const generalPath = '/api/v1/conversations/' + general.id;
  f.respond(draft);
  await json(await call(generalPath + '/messages', { requestId, text: '写一个渡河小品' }), 202);
  await expect
    .poll(
      async () =>
        (await json<{ status: string }>(await call(generalPath + '/requests/' + requestId))).status,
    )
    .toBe('completed');
  expect(f.modelRequests.at(-1)!.body).toMatchObject({
    max_tokens: 16_384,
    thinking: { type: 'disabled' },
  });

  await f.chat(f.owner.userId, undefined, {
    ...route,
    capabilityMetadata: {
      ...route.capabilityMetadata,
      reasoning: { supported: true, efforts: ['high'] },
    },
  });
  await completedDialogue(
    path,
    conversationId,
    saved,
    '请重写整稿',
    draft.replace('鱼竿', '鱼网'),
    undefined,
    'high',
  );
  expect(f.modelRequests.at(-1)!.body).toMatchObject({
    thinking: { type: 'enabled' },
    reasoning_effort: 'high',
    max_tokens: 32_768,
  });
});
