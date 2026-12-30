import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Pool } from 'pg';
import type { PoolClient, QueryResult } from 'pg';
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { DramaDatabase } from '../../src/drama/database.ts';
import { dramaSchemaSQL } from '../../src/drama/schema.ts';
import { withDramaTaskLock } from '../../src/drama/media-task-lock.ts';
import { createDramaService } from '../../src/drama/service.ts';
import type { DramaPorts } from '../../src/drama/service.ts';
import type { StructureSubject } from '../../src/drama/script-contracts.ts';
import { emptyCreationForm, shotDirectorMeta } from '../../src/drama/storyboard-contracts.ts';
import {
  MAX_EPISODE_TEXT_BYTES,
  MAX_STRUCTURE_BYTES,
  MAX_STRUCTURE_SUBJECT_DESCRIPTION_BYTES,
} from '../../src/drama/structure-limits.ts';
import { episodeRegenerateSpec } from '../../src/drama/structure-spec.ts';
import { DramaStore } from '../../src/drama/store.ts';
import { remainingScriptPromptTokens } from '../../src/drama/task-plan.ts';
import { DramaTaskRunner } from '../../src/drama/task-runner.ts';
import type { DramaConversations } from '../../src/drama/dialogue.ts';
import type { DramaImages } from '../../src/drama/subject-images.ts';
import type { DramaProviders } from '../../src/drama/tasks.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { estimateTokens } from '../../src/prompts/budget.ts';
import type { PromptModelCaller } from '../../src/prompts/contracts.ts';
import { createPromptRuntime } from '../../src/prompts/runner.ts';
import type { PromptExecution } from '../../src/prompts/runner.ts';
import { authDatabase } from '../support/auth-database.ts';
import { episodeDraft, episodeOutlines, scriptBlueprint } from './script-plan-fixture.ts';

const modelRef = 'drama-stabilization-fixture';
const voice = async () => {};
async function isolatedStore() {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url, max: 3, connectionTimeoutMillis: 1000 });
  const close = async () => {
    await pool.end();
    await database.close();
  };
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(dramaSchemaSQL);
    await pool.query(generationSchemaSQL);
    return { database, pool, store: new DramaStore(pool, voice), close };
  } catch (error) {
    await close();
    throw error;
  }
}

let fixture: Awaited<ReturnType<typeof isolatedStore>>;
let pool: Pool;
let store: DramaStore;
beforeAll(async () => {
  fixture = await isolatedStore();
  ({ pool, store } = fixture);
}, 45000);
afterAll(async () => fixture?.close());

function blockedCall() {
  const entered = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    resume: resumed.resolve,
    async wait() {
      entered.resolve();
      await resumed.promise;
    },
  };
}

function providers(wait = async () => {}): DramaProviders {
  return {
    selectChat: vi.fn(async () => {
      await wait();
      return { modelRef } as Awaited<ReturnType<DramaProviders['selectChat']>>;
    }),
    resolveChat: async () =>
      ({
        modelRef,
        providerConfigId: 'fixture',
        credentialVersion: 1,
        contextWindow: 32768,
        maxOutputTokens: 2048,
        apiKey: 'fixture',
      }) as Awaited<ReturnType<DramaProviders['resolveChat']>>,
    snapshotAccount: async () =>
      ({ providerConfigId: 'fixture', credentialVersion: 1 }) as Awaited<
        ReturnType<DramaProviders['snapshotAccount']>
      >,
    openAccountSnapshot: () => 'fixture',
    assertChatRouteAvailable: vi.fn(),
  };
}

async function scene(storeForTest = store) {
  const ownerId = randomUUID();
  const actor = { userId: ownerId, sessionId: 'fixture' };
  const project = await storeForTest.projects.create(ownerId, {
    requestId: randomUUID(),
    name: '加固回归',
    description: '',
    coverAssetId: null,
    narratorVoiceRef: null,
    aspectRatio: '16:9',
    creationMode: 'dialogue',
    visualStyle: '水墨',
    language: 'zh-CN',
    notes: '',
  });
  const workspace = await storeForTest.scripts.text(ownerId, project.id, {
    requestId: randomUUID(),
    baseRevision: 1,
    text: '角色走进山城。',
  });
  const draft = await storeForTest.episodes.create(ownerId, project.id, {
    requestId: randomUUID(),
    episodeNumber: 1,
    title: '山城',
    summary: '',
  });
  const episode = await storeForTest.episodes.script(ownerId, draft.id, {
    requestId: randomUUID(),
    baseRevision: draft.revision,
    text: workspace.text,
  });
  return { actor, ownerId, project, workspace, episode };
}

it.each(['script', 'subject', 'storyboard'] as const)(
  'admits %s outside the preparation lock, preserving replay and rejecting a changed source',
  async (kind) => {
    const { actor, ownerId, project, workspace, episode } = await scene();
    const submit = (
      requestId: string,
      baseRevision: number,
      provider: DramaProviders,
      model = modelRef,
    ) => {
      if (kind === 'script') {
        return store.tasks.create(
          actor,
          project.id,
          'script_confirm',
          null,
          {
            requestId,
            baseRevision,
            modelRef: model,
          },
          provider,
        );
      }
      if (kind === 'subject') {
        return store.subjectTasks.create(
          actor,
          project.id,
          'subject_extract',
          {
            requestId,
            sourceRevision: baseRevision,
            episodeIds: [episode.id],
            modelRef: model,
          },
          provider,
        );
      }
      return store.storyboardTasks.create(
        actor,
        episode.id,
        'storyboard_generate',
        {
          requestId,
          modelRef: model,
        },
        provider,
      );
    };
    const updateSource = (revision: number) => {
      const input = { requestId: randomUUID(), baseRevision: revision, text: '改稿。' };
      return kind === 'script'
        ? store.scripts.text(ownerId, project.id, input)
        : store.episodes.script(ownerId, episode.id, input);
    };
    const replayGate = blockedCall();
    const requestId = randomUUID();
    const first = submit(requestId, workspace.revision, providers(replayGate.wait));
    let updated = kind === 'script' ? workspace.revision : episode.revision;
    try {
      await Promise.race([replayGate.entered, first]);
      expect(pool.idleCount).toBe(pool.totalCount);
      const fast = providers();
      const winner = await submit(requestId, workspace.revision, fast);
      updated = (await updateSource(updated)).revision;
      await expect(
        submit(requestId, workspace.revision, fast, 'changed-model'),
      ).rejects.toMatchObject({
        status: 409,
        code: 'REQUEST_CONFLICT',
      });
      expect(fast.selectChat).toHaveBeenCalledOnce();
      replayGate.resume();
      expect(await first).toEqual(winner);
    } finally {
      replayGate.resume();
      await first.catch(() => {});
    }

    const staleGate = blockedCall();
    const staleId = randomUUID();
    const stale = submit(
      staleId,
      kind === 'script' ? updated : workspace.revision,
      providers(staleGate.wait),
    );
    try {
      await Promise.race([staleGate.entered, stale]);
      await updateSource(updated);
      staleGate.resume();
      await expect(stale).rejects.toMatchObject({ status: 409, code: 'REVISION_CONFLICT' });
      const { rowCount } = await pool.query(
        'SELECT 1 FROM mio_drama_tasks WHERE owner_id=$1 AND request_id=$2',
        [ownerId, staleId],
      );
      expect(rowCount).toBe(0);
    } finally {
      staleGate.resume();
      await stale.catch(() => {});
    }

    await new AccountDomainStore(pool).closeAccount(ownerId, new Date());
    const inactive = providers();
    for (const model of [modelRef, 'changed-model']) {
      await expect(submit(requestId, workspace.revision, inactive, model)).rejects.toMatchObject({
        status: 403,
        code: 'ACCOUNT_DELETED',
      });
    }
    expect(inactive.selectChat).not.toHaveBeenCalled();
  },
);

function createSubject(ownerId: string, projectId: string, storeForTest = store) {
  return storeForTest.subjects.create(ownerId, projectId, {
    requestId: randomUUID(),
    kind: 'character',
    name: '阿青',
    description: '侦探',
    attributes: {},
    displayPrompt: '阿青',
    generationMode: 'single',
    voiceRef: null,
    materialId: null,
  });
}

it.each(['subject removal', 'shot edit', 'set switch'])('rejects rework on %s', async (kind) => {
  const { actor, ownerId, project, episode } = await scene();
  const subject = await createSubject(ownerId, project.id);
  const shot = await store.storyboardEditor.create(ownerId, episode.id, {
    requestId: randomUUID(),
    fields: {
      shotNumber: 1,
      description: `@[${subject.id}] 走进山城。`,
      framing: '中景',
      cameraMotion: '固定机位',
      angle: '平视拍摄',
      composition: '中心构图',
      lighting: '',
      ambientSound: '',
      dialogues: [],
      durationSeconds: 4,
      imagePrompt: '',
      videoPrompt: '',
      subjectIds: [],
      creationForm: emptyCreationForm,
      ...shotDirectorMeta({}),
    },
  });
  const gate = blockedCall();
  const admission = store.storyboardTasks.create(
    actor,
    episode.id,
    'storyboard_rework',
    {
      requestId: randomUUID(),
      modelRef,
      baseSetRevision: shot.setRevision,
      mode: 'execute',
      instruction: '修改镜头构图。',
      targetShotIds: [shot.id],
    },
    providers(gate.wait),
  );
  try {
    await Promise.race([gate.entered, admission]);
    if (kind === 'shot edit') {
      await store.storyboardEditor.patch(ownerId, shot.id, {
        requestId: randomUUID(),
        baseRevision: shot.revision,
        fields: { composition: '三分法构图' },
      });
    } else {
      if (kind === 'set switch') {
        const setId = randomUUID();
        await pool.query(
          `INSERT INTO mio_drama_storyboard_sets(id,owner_id,project_id,episode_id,version,is_current)
           VALUES($1,$2,$3,$4,2,false)`,
          [setId, ownerId, project.id, episode.id],
        );
        await store.storyboardEditor.restore(ownerId, episode.id, setId, {
          requestId: randomUUID(),
          baseSetRevision: shot.setRevision,
        });
      }
      await store.subjects.remove(ownerId, subject.id, subject.revision);
    }
    gate.resume();
    await expect(admission).rejects.toMatchObject({
      status: 409,
      code:
        kind === 'subject removal'
          ? 'STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST'
          : 'REVISION_CONFLICT',
    });
  } finally {
    gate.resume();
    await admission.catch(() => {});
  }
});

function conversations(
  readCompletedTurnText: DramaConversations['readCompletedTurnText'],
  latestCompletedRequestId: DramaConversations['latestCompletedRequestId'] = async () => null,
): DramaConversations {
  return {
    create: async () => {
      throw new Error('unexpected conversation creation');
    },
    readCompletedTurnText,
    latestCompletedRequestId,
  };
}

it('settles only editable structures when a completed split reaches the episode byte limit', async () => {
  const { actor, ownerId, project, workspace } = await scene();
  const texts = ['🗝'.repeat(MAX_EPISODE_TEXT_BYTES / 4), '雨'.repeat(60_000)];
  const saved = await store.scripts.text(ownerId, project.id, {
    requestId: randomUUID(),
    baseRevision: workspace.revision,
    text: texts.join(''),
  });
  const items = texts.map((text, index) => ({
    ...episodeDraft(index + 1),
    text,
    summary: '调查钥匙',
    itemId: randomUUID(),
  }));
  for (const oversized of [true, false]) {
    const task = await store.tasks.create(
      actor,
      project.id,
      'script_confirm',
      null,
      {
        requestId: randomUUID(),
        baseRevision: saved.revision,
        modelRef,
      },
      providers(),
    );
    const session = await pool.connect();
    try {
      const row = await store.tasks.claim(session, task.id);
      if (row?.action !== 'script_confirm') throw new Error('expected a claimed confirmation');
      await store.tasks.settle(
        session,
        row,
        'succeeded',
        {
          schema: 'mio.drama.structure.v1',
          ...scriptBlueprint,
          items: oversized ? [{ ...items[0]!, text: texts[0] + 'x' }, items[1]!] : items,
        },
        null,
        null,
      );
    } finally {
      session.release();
    }
    const result = await store.tasks.get(ownerId, project.id, task.id);
    if (oversized) {
      expect(result).toMatchObject({
        state: 'failed',
        errorCode: 'STRUCTURE_OUTPUT_TOO_LARGE',
        settledRevision: null,
      });
      const unchanged = await store.scripts.get(ownerId, project.id);
      expect(unchanged.revision).toBe(saved.revision);
      expect(unchanged.structure?.data).toBeFalsy();
    } else {
      expect(result).toMatchObject({ state: 'succeeded', settledRevision: saved.revision + 1 });
    }
  }
  const edited = await store.scripts.patch(ownerId, project.id, {
    requestId: randomUUID(),
    baseRevision: saved.revision + 1,
    operations: [{ op: 'update', itemId: items[1]!.itemId, changes: { text: '雨停了。' } }],
  });
  expect(edited.structure.items.map(({ text }) => text)).toEqual([texts[0], '雨停了。']);
});

it('rejects a merged roster above 8 MiB without trimming subjects or replacing the script', async () => {
  const { actor, ownerId, project, workspace } = await scene();
  const names = Array.from({ length: 2 }, (_, batch) =>
    Array.from({ length: 260 }, (_, i) => '站员' + (batch * 260 + i)),
  );
  const text = Array.from(
    { length: 9 },
    (_, i) =>
      '第' +
      (i + 1) +
      '集　山门\n' +
      (i === 0 ? names[0]!.join('、') : i === 8 ? names[1]!.join('、') : '路人进站。'),
  ).join('\n');
  const saved = await store.scripts.text(ownerId, project.id, {
    requestId: randomUUID(),
    baseRevision: workspace.revision,
    text,
  });
  const { tasks } = store;
  const provider = providers();
  const task = await tasks.create(
    actor,
    project.id,
    'script_confirm',
    null,
    { requestId: randomUUID(), baseRevision: saved.revision, modelRef },
    provider,
  );
  const description = 'a'.repeat(MAX_STRUCTURE_SUBJECT_DESCRIPTION_BYTES);
  const outlines = episodeOutlines(9, '山门', []).episodes.map(
    ({ episodeNumber, title, keyPlotPoints, cliffhanger }) => ({
      episodeNumber,
      title,
      keyPlotPoints,
      cliffhanger,
    }),
  );
  const batches = names.map((list, batch) => ({
    subjects: list.map((name) => ({
      kind: 'character',
      name,
      displayRole: '',
      description,
      episodeNumbers: [batch * 8 + 1],
    })),
    episodes: outlines.slice(batch * 8, batch * 8 + 8),
  }));
  expect(
    batches.every((batch) => Buffer.byteLength(JSON.stringify(batch)) < MAX_STRUCTURE_BYTES),
  ).toBe(true);
  expect(names.flat().length * Buffer.byteLength(description)).toBeGreaterThan(MAX_STRUCTURE_BYTES);
  const callModel = vi.fn<PromptModelCaller>(async ({ input, purpose, observe }) => {
    const output = input.prompt.includes('第 1 至 8 集')
      ? batches[0]
      : input.prompt.includes('第 9 至 9 集')
        ? batches[1]
        : { scriptDesign: scriptBlueprint.scriptDesign };
    const observation = { purpose, finish: 'stop' };
    await observe(observation);
    return { status: 'succeeded', text: JSON.stringify(output), observation };
  });
  const runtime = createPromptRuntime({ callModel, recordVerification: vi.fn() });
  onTestFinished(() => runtime.close());
  await new DramaTaskRunner(tasks, runtime, provider, store.subjectTasks).round();
  expect(await tasks.get(ownerId, project.id, task.id)).toMatchObject({
    state: 'failed',
    errorCode: 'STRUCTURE_OUTPUT_TOO_LARGE',
    output: null,
  });
  expect(await store.scripts.get(ownerId, project.id)).toMatchObject({
    revision: saved.revision,
    text,
  });
  expect(callModel.mock.calls.every(([request]) => request.purpose === 'structured')).toBe(true);
});

it.each([
  ['旅客396', 'succeeded'],
  ['未登记的旅客', 'failed'],
] as const)(
  'regenerates within budget from 400 subjects and checks %s against the full roster',
  async (name, state) => {
    const { actor, ownerId, project, workspace } = await scene();
    const detail = '山城暴雨封路，列车停驶。'.repeat(100);
    const referenced: StructureSubject[] = [
      {
        kind: 'character',
        name: '阿青',
        displayRole: '主角',
        description: '侦探追查线索。' + detail,
      },
      { kind: 'scene', name: '旧车站', displayRole: '', description: '候车厅灯光昏暗。' + detail },
      { kind: 'prop', name: '铜戒', displayRole: '', description: '戒指内侧刻着日期。' + detail },
    ];
    const subjects = [
      ...referenced,
      ...Array.from({ length: 397 }, (_, index) => ({
        kind: 'character' as const,
        name: index === 0 ? '旧车站' : '旅客' + index,
        displayRole: '配角',
        description: '本集之外的人物资料' + index + detail,
      })),
    ];
    expect(subjects).toHaveLength(400);
    const fullRosterTokens = estimateTokens(JSON.stringify(subjects));
    const other = {
      ...episodeDraft(1, '候车', ['旅客396']),
      itemId: randomUUID(),
      summary: '候车',
    };
    const target = {
      ...episodeDraft(2),
      scenes: ['旧车站'],
      props: ['铜戒'],
      itemId: randomUUID(),
      summary: '找到铜戒',
    };
    const { tasks } = store;
    const saved = await tasks.workspace.db.write(ownerId, (client) =>
      tasks.workspace.save(client, ownerId, project.id, {
        text: workspace.text,
        stage: 'structured',
        source: 'confirm',
        structure: {
          schema: 'mio.drama.structure.v1',
          ...scriptBlueprint,
          subjects,
          items: [other, target],
        },
      }),
    );
    const provider = providers();
    const task = await tasks.create(
      actor,
      project.id,
      'episode_regenerate',
      target.itemId,
      { requestId: randomUUID(), baseRevision: saved.revision, modelRef },
      provider,
    );
    const draft = episodeDraft(2, '重写', [name]);
    const callModel = vi.fn<PromptModelCaller>(async ({ purpose, observe }) => {
      const observation = { purpose, finish: 'stop' };
      await observe(observation);
      return { status: 'succeeded', text: JSON.stringify(draft), observation };
    });
    const runtime = createPromptRuntime({ callModel, recordVerification: vi.fn() });
    onTestFinished(() => runtime.close());
    await new DramaTaskRunner(tasks, runtime, provider, store.subjectTasks).round();
    const result = await tasks.get(ownerId, project.id, task.id);
    expect(result.state).toBe(state);
    expect(callModel.mock.calls.map(([request]) => request.purpose)).toEqual(
      state === 'succeeded' ? ['structured'] : ['structured', 'structured-repair'],
    );
    for (const [{ input, snapshot }] of callModel.mock.calls) {
      expect(fullRosterTokens).toBeGreaterThan(snapshot.contextWindow!);
      expect(estimateTokens(input.prompt)).toBeLessThanOrEqual(
        remainingScriptPromptTokens(snapshot, input, episodeRegenerateSpec),
      );
      for (const subject of referenced) expect(input.sharedContext).toContain(subject.description);
      expect(input.sharedContext).toContain('"displayRole":"主角"');
      expect(input.sharedContext).not.toContain('"displayRole":"配角"');
      expect(JSON.stringify(input)).not.toContain('本集之外的人物资料');
    }
    const current = await store.scripts.get(ownerId, project.id);
    expect(current.structure?.data?.subjects).toEqual(subjects);
    expect(current.structure?.data?.items[0]).toEqual(other);
    if (state === 'succeeded') {
      expect(current.revision).toBe(saved.revision + 1);
      expect(current.structure?.data?.items[1]).toMatchObject({ ...draft, itemId: target.itemId });
    } else {
      expect(result.errorCode).toBe('MODEL_OUTPUT_INVALID');
      expect(result.observations).toMatchObject(
        ['structured', 'structured-repair'].map((purpose) => ({
          purpose,
          validationIssues: [{ path: ['characters', 0], code: 'STRUCTURE_SUBJECT_UNKNOWN' }],
        })),
      );
      expect(current.revision).toBe(saved.revision);
      expect(current.structure?.data?.items[1]).toEqual(target);
    }
  },
);

it('adopts without pinning the owner lock and replays before checking a newer revision', async () => {
  const { actor, ownerId, project, workspace } = await scene();
  const conversationId = randomUUID();
  await pool.query(
    'UPDATE mio_drama_script_workspaces SET conversation_id=$2 WHERE project_id=$1',
    [project.id, conversationId],
  );
  const input = {
    requestId: randomUUID(),
    baseRevision: workspace.revision,
    conversationId,
    turnRequestId: randomUUID(),
  };
  const adopt = (source: DramaConversations, data = input) =>
    store.dialogue.adopt(actor, project.id, data, source);
  const read = vi.fn(async () => ({ userText: '重写整稿', text: '## 第1集：山城\n已采用。' }));
  const fast = conversations(read);
  const gate = blockedCall();
  const waiting = adopt(
    conversations(async () => {
      await gate.wait();
      return { userText: '重写整稿', text: '## 第1集：山城\n竞争的正文。' };
    }),
  );
  let saved;
  try {
    await Promise.race([gate.entered, waiting]);
    expect(pool.idleCount).toBe(pool.totalCount);
    saved = await adopt(fast);
    gate.resume();
    expect(await waiting).toEqual(saved);
  } finally {
    gate.resume();
    await waiting.catch(() => {});
  }
  await expect(adopt(fast, { ...input, turnRequestId: randomUUID() })).rejects.toMatchObject({
    status: 409,
    code: 'REQUEST_CONFLICT',
  });
  expect(read).toHaveBeenCalledOnce();

  const stale = blockedCall();
  const staleInput = { ...input, requestId: randomUUID(), baseRevision: saved.revision };
  const rejected = adopt(
    conversations(async () => {
      await stale.wait();
      return { userText: '重写整稿', text: '## 第1集：山城\n旧正文。' };
    }),
    staleInput,
  );
  let edit;
  try {
    await Promise.race([stale.entered, rejected]);
    edit = await store.scripts.text(ownerId, project.id, {
      requestId: randomUUID(),
      baseRevision: saved.revision,
      text: '新正文。',
    });
    stale.resume();
    await expect(rejected).rejects.toMatchObject({ status: 409, code: 'REVISION_CONFLICT' });
  } finally {
    stale.resume();
    await rejected.catch(() => {});
  }
  await expect(
    adopt(
      conversations(async () => ({
        userText: '重写整稿',
        text: '## 第1集：山城\n' + '字'.repeat(300_001),
      })),
      {
        ...staleInput,
        baseRevision: edit.revision,
      },
    ),
  ).rejects.toMatchObject({ status: 413, code: 'SCRIPT_TOO_LARGE' });
  expect(await store.scripts.get(ownerId, project.id)).toMatchObject({
    text: edit.text,
    revision: edit.revision,
  });
  await new AccountDomainStore(pool).closeAccount(ownerId, new Date());
  for (const adoption of [input, { ...input, turnRequestId: randomUUID() }]) {
    await expect(adopt(fast, adoption)).rejects.toMatchObject({
      status: 403,
      code: 'ACCOUNT_DELETED',
    });
  }
  expect(read).toHaveBeenCalledOnce();
});

it.each(['disconnect', 'unlock-false', 'unlock-error', 'healthy'] as const)(
  'handles a %s task session and removes the checked-out error listener',
  async (outcome) => {
    const client = Object.assign(new EventEmitter(), {
      query: vi.fn().mockResolvedValueOnce({ rows: [{ locked: true }] }),
      release: vi.fn(),
    });
    if (outcome === 'unlock-error') client.query.mockRejectedValueOnce(new Error('fixture unlock'));
    else client.query.mockResolvedValueOnce({ rows: [{ unlocked: outcome !== 'unlock-false' }] });

    await withDramaTaskLock(
      { connect: async () => client } as unknown as Pool,
      randomUUID(),
      async () => {
        expect(client.listenerCount('error')).toBe(1);
        if (outcome === 'disconnect') client.emit('error', new Error('fixture connection loss'));
      },
    );

    expect(client.listenerCount('error')).toBe(0);
    expect(client.release).toHaveBeenCalledExactlyOnceWith(outcome !== 'healthy');
    expect(client.query).toHaveBeenCalledTimes(outcome === 'disconnect' ? 1 : 2);
  },
);

it('discards the session on rollback failure even when unlocking would succeed', async () => {
  const problem = new Error('original business error');
  const client = Object.assign(new EventEmitter(), {
    query: vi.fn(async (sql: string) => {
      if (sql === 'ROLLBACK') throw new Error('local query timeout');
      return { rows: [{ locked: true, unlocked: true }], rowCount: 1 };
    }),
    release: vi.fn(),
  });
  const taskPool = { connect: async () => client } as unknown as Pool;
  const db = new DramaDatabase(taskPool, voice);

  await withDramaTaskLock(taskPool, randomUUID(), async (session) => {
    const reject = async () => {
      throw problem;
    };
    await expect(db.writeOnSession(session, 'fixture', reject)).rejects.toBe(problem);
    const queryCount = client.query.mock.calls.length;
    await expect(db.writeOnSession(session, 'fixture', reject)).rejects.toThrow(
      'DRAMA_TASK_SESSION_UNUSABLE',
    );
    expect(client.query).toHaveBeenCalledTimes(queryCount);
    expect(client.release).not.toHaveBeenCalled();
  });

  expect(client.query).toHaveBeenCalledWith('ROLLBACK');
  expect(client.query.mock.calls.some(([sql]) => sql.includes('pg_advisory_unlock'))).toBe(false);
  expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
  expect(client.listenerCount('error')).toBe(0);
});

function waitAtSessionLocks(workerPool: Pool) {
  const released = Promise.withResolvers<void>();
  const clients = new Set<PoolClient>();
  const work = new Map<string, string[]>();
  const unlockedWork: string[] = [];
  workerPool.on('connect', (client: PoolClient) => {
    const query = client.query.bind(client);
    let taskId: string | undefined;
    vi.spyOn(client, 'query').mockImplementation(((statement: unknown, ...args: unknown[]) => {
      const result = Reflect.apply(query, client, [statement, ...args]) as Promise<
        QueryResult<{ locked: boolean }>
      >;
      if (typeof statement !== 'string') return result;
      if (statement.startsWith('SELECT pg_try_advisory_lock')) {
        return result.then(async (lock) => {
          if (lock.rows[0]?.locked) {
            taskId = (args[0] as [string])[0];
            work.set(taskId, []);
            clients.add(client);
            await released.promise;
          }
          return lock;
        });
      }
      if (statement.startsWith('SELECT pg_advisory_unlock')) taskId = undefined;
      if (statement === 'BEGIN' || statement.includes('SET observations=')) {
        const trace = taskId === undefined ? unlockedWork : work.get(taskId)!;
        trace.push(statement);
      }
      return result;
    }) as PoolClient['query']);
  });
  return { clients, work, unlockedWork, release: released.resolve };
}

it('lets the three service lanes claim and settle while every connection holds a task lock', async () => {
  const { database, pool, store, close } = await isolatedStore();
  onTestFinished(close);
  const active = await scene(store);
  const archived = await scene(store);
  const { actor, ownerId, project, workspace } = active;
  const llm = await store.tasks.create(
    actor,
    project.id,
    'script_confirm',
    null,
    {
      requestId: randomUUID(),
      baseRevision: workspace.revision,
      modelRef,
    },
    providers(),
  );
  const subject = await createSubject(ownerId, project.id, store);
  const image = await store.subjectImages.create(ownerId, subject.id, {
    requestId: randomUUID(),
    baseRevision: subject.revision,
    modelRef,
    parameters: {},
  });
  const exportId = randomUUID();
  await pool.query(
    "INSERT INTO mio_drama_exports(id,owner_id,project_id,episode_id,source,request_id,snapshot) VALUES ($1,$2,$3,$4,'storyboard',$5,'{}')",
    [exportId, archived.ownerId, archived.project.id, archived.episode.id, randomUUID()],
  );
  await store.projects.archive(archived.ownerId, archived.project.id, archived.project.revision);

  const workerPool = new Pool({
    connectionString: database.url,
    max: 3,
    connectionTimeoutMillis: 500,
  });
  const locks = waitAtSessionLocks(workerPool);
  const worker = new DramaStore(workerPool, voice);
  const executeStructuredPrompt = vi.fn(async ({ observe }: PromptExecution) => {
    await observe({ status: 502, finish: 'error' });
    return { status: 'failed', error: 'FIXTURE_LLM_FAILED' };
  });
  const receipt = { jobId: randomUUID(), status: 'accepted', errorCode: null } as Awaited<
    ReturnType<DramaImages['createBusinessImage']>
  >;
  const createBusinessImage = vi.fn(async () => receipt);
  const service = createDramaService(worker, {
    providers: providers(),
    runtime: { executeStructuredPrompt } as unknown as NonNullable<DramaPorts['runtime']>,
    images: () => ({
      createBusinessImage,
      getBusinessImage: async () => ({
        ...receipt,
        outputs: [],
        execution: { modelRef: 'fixture', modelName: 'fixture', ratio: null, resolution: null },
      }),
      findImage: async () => receipt,
    }),
    objects: () =>
      ({
        putArchive: async () => {
          throw new Error('archived project must remain inactive');
        },
      }) as unknown as AssetObjectStore,
  });
  try {
    await vi.waitFor(() => expect(locks.clients.size).toBe(3), { timeout: 1200 });
    expect(workerPool.totalCount).toBe(3);
    expect(workerPool.idleCount).toBe(0);
    locks.release();

    await vi.waitFor(
      async () => {
        expect(await store.tasks.get(ownerId, project.id, llm.id)).toMatchObject({
          state: 'failed',
          errorCode: 'FIXTURE_LLM_FAILED',
          observations: [{ status: 502, finish: 'error' }],
        });
        expect(await store.tasks.get(ownerId, project.id, image.id)).toMatchObject({
          state: 'running',
          output: [{ jobId: receipt.jobId, status: 'processing' }],
        });
        const { rows } = await pool.query(
          'SELECT state,error_code FROM mio_drama_exports WHERE id=$1',
          [exportId],
        );
        expect(rows).toEqual([{ state: 'conflicted', error_code: 'PROJECT_ARCHIVED' }]);
      },
      { timeout: 1900 },
    );
    expect(executeStructuredPrompt).toHaveBeenCalledOnce();
    expect(createBusinessImage).toHaveBeenCalledOnce();
    expect(locks.unlockedWork).toEqual([]);
    expect(locks.work.get(llm.id)).toEqual([
      'BEGIN',
      expect.stringContaining('SET observations='),
      'BEGIN',
    ]);
    expect(locks.work.get(image.id)).toEqual(['BEGIN', 'BEGIN']);
    expect(locks.work.get(exportId)).toEqual(['BEGIN']);
  } finally {
    locks.release();
    await service.close();
  }
});
