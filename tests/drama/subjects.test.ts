import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { dramaFixture } from './fixture.ts';
import type { ProjectRow, EpisodeRow, WorkspaceRow } from '../../src/drama/contracts.ts';
import type { CandidateRow, SubjectRow } from '../../src/drama/subject-contracts.ts';
import {
  subjectCardsSpec,
  subjectDiscoverSpec,
  subjectFieldsSpec,
} from '../../src/drama/subject-spec.ts';
import type { ModelObservation } from '../../src/providers/contracts.ts';
import { summarizeModelValidationIssues } from '@mio/foundation/logging';
import {
  combineSubjectContributions,
  prepareSubjectDiscovery,
  subjectMentionIndex,
  subjectTaskOutput,
} from '../../src/drama/subject-extraction.ts';
import { compileSubjectPrompt } from '../../src/drama/subject-compiler.ts';
import { imagePromptWithinBudget } from '../../src/generations/image/contracts.ts';
import * as ImageRunner from '../../src/generations/image/runner.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { SubjectImageRunner } from '../../src/drama/subject-image-runner.ts';
import { DramaTaskRunner } from '../../src/drama/task-runner.ts';
import { executeSubjectTask } from '../../src/drama/subject-task-runner.ts';
import { SUBJECT_EXTRACT_TEMPLATE } from '../../src/drama/subject-tasks.ts';
import type { ClaimedSubjectTask } from '../../src/drama/subject-tasks.ts';
import { createDramaPromptRunner } from '../../src/drama/prompt-execution.ts';
import { createPromptRuntime } from '../../src/prompts/runner.ts';
import type { PromptModelCaller } from '../../src/prompts/contracts.ts';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { snapshot as promptSnapshot } from '../prompts/fixture.ts';
import type { SubjectImageResult, SubjectImageTaskRow } from '../../src/drama/subject-contracts.ts';
import { DramaError } from '../../src/drama/contracts.ts';
import {
  emptyCharacterAudit,
  episodeDraft,
  promptMessages,
  scriptBlueprint,
} from './script-plan-fixture.ts';
import {
  bindImageSceneFixture,
  findFixtureRoute,
  makeChatRouteFixture,
  makeKlingExpandRoute,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { protocolResponse } from '../onelink/fixture.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
beforeAll(async () => {
  f = await dramaFixture({ images: true, materials: true });
}, 45000);
afterAll(async () => {
  await f?.close();
});
const lastOriginalImage = () =>
  f.objects.putImage.mock.calls.findLast(([key]) => !key.startsWith('mio/thumbnails/'))![1];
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
const path = (id: string) => `/api/v1/drama-subjects/${id}`;
async function project(visualStyle = '水墨') {
  return json<ProjectRow>(
    await call('/api/v1/drama-projects', {
      requestId: randomUUID(),
      name: '主体测试',
      aspectRatio: '16:9',
      creationMode: 'dialogue',
      visualStyle,
    }),
    201,
  );
}
async function subject(projectId: string, changes: Record<string, unknown> = {}) {
  return json<SubjectRow>(
    await call(`/api/v1/drama-projects/${projectId}/subjects`, {
      requestId: randomUUID(),
      kind: 'character',
      name: '阿青',
      description: '年轻侦探',
      displayPrompt: '黑发，蓝色长衫',
      ...changes,
    }),
    201,
  );
}
async function get(id: string) {
  return json<SubjectRow>(await call(path(id)));
}
async function candidate(id: string, assetId: string, source = 'project_upload') {
  const current = await get(id);
  return json<CandidateRow>(
    await call(`${path(id)}/candidates`, {
      requestId: randomUUID(),
      baseRevision: current.revision,
      assetId,
      source,
    }),
    201,
  );
}
async function episode(
  projectId: string,
  episodeNumber: number,
  text = '阿青在古城调查一枚铜戒。',
) {
  const row = await json<EpisodeRow>(
    await call(`/api/v1/drama-projects/${projectId}/episodes`, {
      requestId: randomUUID(),
      episodeNumber,
      title: `第${episodeNumber}集`,
    }),
    201,
  );
  return json<EpisodeRow>(
    await call(
      `/api/v1/drama-episodes/${row.id}/script`,
      { requestId: randomUUID(), baseRevision: row.revision, text },
      'PUT',
    ),
  );
}
interface Task {
  id: string;
  state: string;
  output: unknown;
  errorCode: string | null;
  observations: readonly ModelObservation[];
}
async function task(projectId: string, id: string) {
  let result: Task;
  await vi.waitFor(
    async () => {
      result = await json<Task>(await call(`/api/v1/drama-projects/${projectId}/tasks/${id}`));
      expect(['pending', 'running']).not.toContain(result.state);
    },
    { timeout: 12000 },
  );
  return result!;
}
function extracted(name = '阿青', kind = 'character', refs = ['E01']) {
  return {
    kind,
    name,
    description: '剧本中出现的主体',
    attributes: { appearance: '黑发' },
    displayPrompt: '黑发，蓝色长衫',
    artStyle: 'PRIVATE_STYLE_DNA',
    constraint: 'PRIVATE_CONSTRAINT',
    episodeRefs: refs,
  };
}
async function extractEpisodes(projectId: string, episodeIds: string[], modelRef: string) {
  const admitted = await json<Task>(
    await call(`/api/v1/drama-projects/${projectId}/script/extract-subjects`, {
      requestId: randomUUID(),
      sourceRevision: 1,
      episodeIds,
      modelRef,
    }),
    202,
  );
  return task(projectId, admitted.id);
}

const expandedCharacter =
  '肤色微暖，眉骨分明，黑发在耳侧收起。深色棉布长衫的衣襟和衣袖保留细密织纹。'.repeat(7);

const addedSubject = (name = '阿青', kind = 'character', mention?: string) => ({
  kind,
  name,
  ...(mention === undefined ? {} : { mention }),
});
function parseDiscovery(
  raw: string,
  parameters: Parameters<typeof subjectDiscoverSpec.parseAndValidate>[1],
) {
  const parsed = subjectDiscoverSpec.parseAndValidate(raw, parameters);
  if (!parsed.ok) return parsed;
  return {
    ok: true as const,
    value: {
      output: parsed.value.output.map(({ subject }) => subject),
      issues: parsed.value.issues,
    },
  };
}

const card = (ref = 'S01', data: Record<string, unknown> = {}) => ({
  ref,
  description: '剧本中出现的主体',
  attributes: { appearance: '黑发' },
  displayPrompt: expandedCharacter,
  ...data,
});

function cardRows(prompt: string) {
  const data = /<mio_material name="subjects">(.+)<\/mio_material>/u.exec(prompt)?.[1];
  if (!data) throw new Error('Expected visual card request.');
  return JSON.parse(data) as { ref: string; name: string; scriptExcerpts: string }[];
}

it('merges discoveries before cards, reuses a complete known prop, and keeps each episode original evidence', async () => {
  const p = await project();
  const base = '/api/v1/drama-projects/' + p.id;
  const prop = await subject(p.id, {
    kind: 'prop',
    name: '铜戒',
    description: '关键线索',
    attributes: { importance: '关键线索' },
    displayPrompt: '有刮痕的铜圈，无背景',
  });
  const texts = [
    '阿青在古城调查一枚铜戒。',
    '阿青请船夫递来铜戒。船夫袖口缝有一圈红线。',
    '阿青在雨夜再次检查铜戒。',
  ];
  const episodes = await Promise.all(texts.map((text, index) => episode(p.id, index + 1, text)));
  const { modelRef } = await f.chat();
  const before = f.modelRequests.length;
  for (let index = 0; index < episodes.length; index++) {
    f.modelResponses.push(async (request) => {
      const prompt = promptMessages(await request.json()).at(-1)!;
      return protocolResponse(
        request,
        JSON.stringify({
          added: [addedSubject(), ...(prompt.includes('船夫') ? [addedSubject('船夫')] : [])],
        }),
      );
    });
  }
  f.respond(
    JSON.stringify({
      items: [
        card(),
        card('S02', {
          description: '',
          displayPrompt: '灰发，短衫',
          attributes: { 服饰: '蓝灰棉衣' },
        }),
        card('S02', { displayPrompt: '重复且丢弃' }),
        card('S99', { displayPrompt: '超出引用表' }),
      ],
      artStyle: 'PRIVATE_MODEL_STYLE',
    }),
  );
  const body = {
    requestId: randomUUID(),
    sourceRevision: 1,
    episodeIds: episodes.map(({ id }) => id),
    modelRef,
  };
  const admitted = await json<Task>(await call(base + '/script/extract-subjects', body), 202);
  const settled = await task(p.id, admitted.id);
  expect(settled).toMatchObject({
    state: 'succeeded',
    templateVersion: 'drama.subject_extract@v3',
  });
  const captured = f.modelRequests.slice(before).map(({ body }) => promptMessages(body).join('\n'));
  expect(captured).toHaveLength(4);
  for (const request of captured.slice(0, 3)) {
    expect(request).toContain('local_verified_names">{"prop":["铜戒"]}');
    expect(request).not.toMatch(/visual_style|既有描述|displayPrompt|关键线索/);
  }
  const cardsPrompt = captured[3]!;
  expect(cardsPrompt).toContain('"name":"船夫"');
  expect(cardsPrompt).toContain('阿青请船夫递来铜戒。');
  expect(cardsPrompt).toContain('"name":"阿青"');
  expect(cardsPrompt).not.toContain('"name":"铜戒"');
  expect(settled.observations.map(({ purpose }) => purpose)).toEqual(Array(4).fill('structured'));
  expect(settled.observations[3]!.validationIssues).toBeUndefined();
  expect(await json(await call(base + '/script/extract-subjects', body), 202)).toMatchObject({
    id: admitted.id,
  });
  const list = await json<{ items: SubjectRow[] }>(
    await call(base + '/subjects?kind=character&episodeId=' + episodes[1]!.id),
  );
  expect(list.items.map(({ name }) => name).sort()).toEqual(['船夫', '阿青']);
  const role = list.items.find(({ name }) => name === '阿青')!;
  const boatman = list.items.find(({ name }) => name === '船夫')!;
  expect(boatman).toMatchObject({
    description: '',
    displayPrompt: '灰发，短衫',
    attributes: { 服饰: '蓝灰棉衣' },
  });
  expect(await get(prop.id)).toMatchObject({
    displayPrompt: prop.displayPrompt,
    attributes: prop.attributes,
  });
  const detail = await json(await call(path(role.id)));
  expect(detail).toMatchObject({
    episodeIds: expect.arrayContaining(episodes.map(({ id }) => id)),
    appearances: expect.arrayContaining(
      episodes.map(({ id }, index) =>
        expect.objectContaining({
          episodeId: id,
          facts: [
            expect.objectContaining({
              evidence: [texts[index]!.split('。')[0]! + '。'],
              displayPrompt: expandedCharacter,
              attributes: { appearance: '黑发' },
            }),
          ],
        }),
      ),
    ),
  });
  expect(detail).not.toHaveProperty('artStyle');
  expect(detail).not.toHaveProperty('constraint');
  expect(JSON.stringify(settled)).not.toContain('PRIVATE_');
  expect(
    (
      await f.pool.query('SELECT status FROM mio_drama_episodes WHERE project_id=$1', [p.id])
    ).rows.map(({ status }) => status),
  ).toEqual(['extracted', 'extracted', 'extracted']);

  f.respond(
    JSON.stringify({
      subjects: [{ ...extracted(), attributes: { appearance: '银发', personality: '沉稳' } }],
    }),
  );
  const fields = await json<Task>(
    await call(path(role.id) + '/extract-fields', {
      requestId: randomUUID(),
      baseRevision: role.revision,
      modelRef,
    }),
    202,
  );
  expect((await task(p.id, fields.id)).state).toBe('succeeded');
  expect((await get(role.id)).attributes).toMatchObject({ appearance: '银发' });
  expect(promptMessages(f.modelRequests.at(-1)!.body)[0]).toContain('影视角色设定整理助手');
});

it.each([
  'invalid-discovery',
  'invalid-cards',
  'truncated-discovery',
  'truncated-cards',
  'unknown-cards',
] as const)('settles %s once, preserving preexisting appearances', async (mode) => {
  const p = await project();
  const base = '/api/v1/drama-projects/' + p.id;
  const e = await episode(p.id, 1, '阿青在古城调查一枚铜戒。侍卫打开城门。');
  const { modelRef } = await f.chat();
  f.respond(JSON.stringify({ added: [addedSubject()] }));
  f.respond(JSON.stringify({ items: [card()] }));
  expect((await extractEpisodes(p.id, [e.id], modelRef)).state).toBe('succeeded');
  const prior = await json(await call(base + '/subjects?episodeId=' + e.id));

  const input = { requestId: randomUUID(), sourceRevision: 1, episodeIds: [e.id], modelRef };
  const before = f.modelRequests.length;
  const discovery = mode.endsWith('discovery');
  const invalid = mode.startsWith('invalid');
  const unknown = mode.startsWith('unknown');
  if (!discovery) f.respond(JSON.stringify({ added: [addedSubject('侍卫')] }));
  const raw = discovery ? '{"added":42}' : '{"items":42}';
  const ending = unknown ? 'incomplete' : invalid ? undefined : 'max-tokens';
  f.respond(raw, ending);
  if (invalid) f.respond(raw);
  const admitted = await json<Task>(await call(base + '/script/extract-subjects', input), 202);
  const settled = await task(p.id, admitted.id);
  expect(settled).toMatchObject({
    state: unknown ? 'unknown' : 'failed',
    errorCode: unknown
      ? 'MODEL_STREAM_INTERRUPTED'
      : invalid
        ? 'MODEL_OUTPUT_INVALID'
        : 'MODEL_OUTPUT_TRUNCATED',
    output: null,
  });
  const purposes = [
    ...(discovery ? [] : ['structured']),
    'structured',
    ...(invalid ? ['structured-repair'] : []),
  ];
  expect(settled.observations.map(({ purpose }) => purpose)).toEqual(purposes);
  expect(await json(await call(base + '/subjects?episodeId=' + e.id))).toEqual(prior);
  expect(await json(await call(base + '/script/extract-subjects', input), 202)).toMatchObject({
    id: admitted.id,
  });
  expect(f.modelRequests.length - before).toBe(purposes.length);
});

it.each([false, true])(
  'keeps folded appearances on their registered identities with two subjects=%s',
  async (twoSubjects) => {
    const p = await project();
    const before = f.modelRequests.length;
    const existingName = '型号 A  01';
    const addedName = '型号 A 01';
    const known = await subject(p.id, {
      kind: 'prop',
      name: existingName,
      description: '旧型号',
      displayPrompt: '',
    });
    const secondKnown = twoSubjects
      ? await subject(p.id, {
          kind: 'prop',
          name: addedName,
          description: '新型号',
          displayPrompt: '',
        })
      : undefined;
    const firstQuote = '第一柜有 ' + existingName + '。';
    const secondQuote = '第二柜有 ' + addedName + '。';
    const ep = await episode(p.id, 1, firstQuote + secondQuote);
    const { modelRef } = await f.chat();
    f.respond(JSON.stringify({ added: [addedSubject(addedName, 'prop')] }));
    f.modelResponses.push(async (request) => {
      const entries = cardRows(promptMessages(await request.json()).at(-1)!);
      return protocolResponse(
        request,
        JSON.stringify({
          items: entries.map(({ ref, name }) =>
            card(ref, { displayPrompt: name === existingName ? '旧型号铜壳' : '新型号铝壳' }),
          ),
        }),
      );
    });
    const settled = await extractEpisodes(p.id, [ep.id], modelRef);
    expect(settled).toMatchObject({
      state: 'succeeded',
      output: expect.arrayContaining([
        expect.objectContaining({
          name: existingName,
          displayPrompt: '旧型号铜壳',
          evidence: [
            { episodeId: ep.id, quotes: twoSubjects ? [firstQuote] : [firstQuote, secondQuote] },
          ],
        }),
        ...(twoSubjects
          ? [
              expect.objectContaining({
                name: addedName,
                displayPrompt: '新型号铝壳',
                evidence: [{ episodeId: ep.id, quotes: [secondQuote] }],
              }),
            ]
          : []),
      ]),
    });
    expect(settled.output).toHaveLength(twoSubjects ? 2 : 1);
    const captures = f.modelRequests.slice(before);
    expect(captures).toHaveLength(2);
    const entries = cardRows(promptMessages(captures[1]!.body).at(-1)!);
    expect(entries).toHaveLength(twoSubjects ? 2 : 1);
    expect(entries.find(({ name }) => name === existingName)?.scriptExcerpts).toBe(
      twoSubjects ? firstQuote : firstQuote + '\n' + secondQuote,
    );
    if (twoSubjects)
      expect(entries.find(({ name }) => name === addedName)?.scriptExcerpts).toBe(secondQuote);
    const { items } = await json<{ items: SubjectRow[] }>(
      await call('/api/v1/drama-projects/' + p.id + '/subjects?episodeId=' + ep.id),
    );
    expect(items).toHaveLength(twoSubjects ? 2 : 1);
    expect(items.find(({ name }) => name === existingName)?.id).toBe(known.id);
    expect(items.find(({ name }) => name === addedName)?.id).toBe(secondKnown?.id);
  },
);

it.each([
  [60, 2],
  [100, 24],
])(
  'merges %i subjects over %i episodes and budgets only the receipt',
  async (count, episodeCount) => {
    const p = await project();
    const names = Array.from(
      { length: count },
      (_, index) => '角色' + String(index).padStart(3, '0'),
    );
    const known = await subject(p.id, { name: names[0], displayPrompt: '保留旧卡' });
    const episodes: string[] = [];
    const expected = new Map<string, string>();
    for (let i = 1; i <= episodeCount; i++) {
      const lines = Array.from(
        { length: count / 10 },
        (_, group) =>
          names.slice(group * 10, group * 10 + 10).join('、') +
          '在第' +
          i +
          '集登船，' +
          '甲'.repeat(60) +
          '。',
      );
      const ep = await episode(p.id, i, lines.join('\n'));
      episodes.push(ep.id);
      names.forEach((name, index) => expected.set(ep.id + name, lines[Math.floor(index / 10)]!));
    }
    const { modelRef } = await f.chat();
    const before = f.modelRequests.length;
    for (let i = 0; i < episodeCount; i++)
      f.respond(JSON.stringify({ added: names.slice(1).map((name) => addedSubject(name)) }));
    const batches: string[][] = [];
    const batchCount = Math.ceil((count - 1) / 8);
    for (let i = 0; i < batchCount; i++) {
      f.modelResponses.push(async (request) => {
        const rows = cardRows(promptMessages(await request.json()).at(-1)!);
        batches.push(rows.map(({ name }) => name));
        return protocolResponse(
          request,
          JSON.stringify({ items: rows.map(({ ref }) => card(ref)) }),
        );
      });
    }
    const settled = await extractEpisodes(p.id, episodes, modelRef);
    expect(settled.state).toBe('succeeded');
    expect(f.modelRequests.length - before).toBe(episodeCount + batchCount);
    expect(batches.every((batch) => batch.length <= 8)).toBe(true);
    expect(batches.flat().sort()).toEqual(names.slice(1));
    const output = settled.output as { name: string; episodeIds: string[]; evidence?: unknown }[];
    expect(output.map((row) => row.name).sort()).toEqual(names);
    expect(output.every((row) => row.episodeIds.join() === episodes.join())).toBe(true);
    expect(output.find((row) => row.name === known.name)).toMatchObject({
      displayPrompt: '保留旧卡',
    });
    expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(512 * 1024);
    const stored = await f.pool.query('SELECT output FROM mio_drama_tasks WHERE id=$1', [
      settled.id,
    ]);
    expect(Buffer.byteLength(JSON.stringify(stored.rows[0].output))).toBeLessThan(512 * 1024);
    if (episodeCount === 24) {
      expect(Buffer.byteLength(JSON.stringify([...expected.values()]))).toBeGreaterThan(512 * 1024);
      expect(output.some((row) => !row.evidence)).toBe(true);
    }
    const links = await f.pool.query<{
      name: string;
      id: string;
      episode_id: string;
      quotes: string[];
    }>(
      `SELECT s.name,s.id,e.episode_id,e.extraction->'facts'->0->'evidence' AS quotes
       FROM mio_drama_subjects s JOIN mio_drama_episode_subjects e ON s.id=e.subject_id
       WHERE s.project_id=$1`,
      [p.id],
    );
    expect(new Set(links.rows.map((row) => row.id)).size).toBe(count);
    expect(links.rows.find((row) => row.name === known.name)?.id).toBe(known.id);
    expect(links.rows).toHaveLength(count * episodeCount);
    for (const { name, episode_id, quotes } of links.rows) {
      const key = episode_id + name;
      expect(quotes).toEqual([expected.get(key)]);
      expected.delete(key);
    }
    expect(expected.size).toBe(0);
  },
);

it('keeps complete receipt rows when even the mandatory fields exceed the snapshot budget', () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({
    ...extracted('角色' + index),
    kind: 'character' as const,
    episodeIds: [randomUUID()],
    description: '甲'.repeat(3000),
  }));
  const snapshot = subjectTaskOutput(rows);
  expect(snapshot.length).toBeGreaterThan(0);
  expect(snapshot.length).toBeLessThan(rows.length);
  expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(512 * 1024);
  expect(snapshot.at(-1)?.description).toBe(rows[0]!.description);
  expect(rows).toHaveLength(100);
});

it('executes a pending historical v2 snapshot with the same two stages', async () => {
  const p = await project();
  const ep = await episode(p.id, 1);
  const { modelRef } = await f.chat();
  const paused = vi.spyOn(DramaTaskRunner.prototype, 'round').mockResolvedValue();
  const before = f.modelRequests.length;
  let admitted: Task;
  try {
    admitted = await json<Task>(
      await call('/api/v1/drama-projects/' + p.id + '/script/extract-subjects', {
        requestId: randomUUID(),
        sourceRevision: 1,
        episodeIds: [ep.id],
        modelRef,
      }),
      202,
    );
    await f.pool.query(
      "UPDATE mio_drama_tasks SET template_version='drama.subject_extract@v2',input=input - 'knownCards' WHERE id=$1",
      [admitted.id],
    );
    f.respond(JSON.stringify({ added: [addedSubject()] }));
    f.respond(JSON.stringify({ items: [card('S01', { displayPrompt: '黑发，蓝色长衫' })] }));
  } finally {
    paused.mockRestore();
  }
  expect(await task(p.id, admitted.id)).toMatchObject({
    templateVersion: 'drama.subject_extract@v2',
    state: 'succeeded',
    output: [{ name: '阿青', displayPrompt: '黑发，蓝色长衫' }],
  });
  expect(f.modelRequests.length - before).toBe(2);
  expect(promptMessages(f.modelRequests[before]!.body)[0]).toContain('逐场辨识本集');
  expect(promptMessages(f.modelRequests[before + 1]!.body)[0]).toContain('可编辑生图卡');
});

it.each([false, true])(
  'honors existing card revisions in a historical pending snapshot after edit=%s',
  async (edited) => {
    const p = await project();
    const base = '/api/v1/drama-projects/' + p.id;
    const oldCard = await subject(p.id, {
      description: '冻结时的已有描述',
      displayPrompt: '浅青背心，短黑发',
    });
    const ep = await episode(p.id, 1);
    const { modelRef } = await f.chat();
    const paused = vi.spyOn(DramaTaskRunner.prototype, 'round').mockResolvedValue();
    const before = f.modelRequests.length;
    let admitted: Task;
    try {
      admitted = await json<Task>(
        await call(base + '/script/extract-subjects', {
          requestId: randomUUID(),
          sourceRevision: 1,
          episodeIds: [ep.id],
          modelRef,
        }),
        202,
      );
      await f.pool.query(
        "UPDATE mio_drama_tasks SET template_version='drama.subject_extract@v2',input=input - 'knownCards' WHERE id=$1",
        [admitted.id],
      );
      if (edited)
        await json(
          await call(
            path(oldCard.id),
            {
              baseRevision: oldCard.revision,
              description: '受理之后的手改',
            },
            'PATCH',
          ),
        );
      f.respond('{}');
      if (edited) f.respond(JSON.stringify({ items: [card()] }));
    } finally {
      paused.mockRestore();
    }
    const settled = await task(p.id, admitted.id);
    const captured = f.modelRequests.slice(before);
    if (edited) {
      expect(settled.state).toBe('conflicted');
      expect(captured).toHaveLength(2);
      const visual = promptMessages(captured[1]!.body).at(-1)!;
      expect(visual).not.toContain('受理之后的手改');
      expect(visual).toContain('"existingDescription":""');
      expect(await get(oldCard.id)).toMatchObject({
        description: '受理之后的手改',
        displayPrompt: oldCard.displayPrompt,
        episodeIds: [],
      });
    } else {
      expect(settled).toMatchObject({
        state: 'succeeded',
        output: [
          {
            name: '阿青',
            description: oldCard.description,
            displayPrompt: oldCard.displayPrompt,
          },
        ],
      });
      expect(captured).toHaveLength(1);
      expect(await get(oldCard.id)).toMatchObject({
        description: oldCard.description,
        displayPrompt: oldCard.displayPrompt,
        episodeIds: [ep.id],
      });
    }
  },
);

it('runs four discoveries and four card batches concurrently and covers each repeated subject only once', async () => {
  const p = await project();
  const base = '/api/v1/drama-projects/' + p.id;
  const props = Array.from({ length: 6 }, (_, episode) =>
    Array.from({ length: 5 }, (_, index) => '铜印' + (episode * 5 + index + 1)),
  );
  const episodes = await Promise.all(
    props.map((names, index) =>
      episode(p.id, index + 1, '第' + (index + 1) + '段。阿青取出' + names.join('、') + '。'),
    ),
  );
  const { modelRef } = await f.chat();
  const before = f.modelRequests.length;
  const peaks = { discover: 0, cards: 0 };
  const active = { discover: 0, cards: 0 };
  const releaseDiscovery = Promise.withResolvers<void>();
  const releaseCards = Promise.withResolvers<void>();
  const cardEntries: string[][] = [];
  for (let index = 0; index < episodes.length; index++) {
    f.modelResponses.push(async (request) => {
      const prompt = promptMessages(await request.json()).at(-1)!;
      const index = Number(/第(\d)段/u.exec(prompt)?.[1]) - 1;
      peaks.discover = Math.max(peaks.discover, ++active.discover);
      await releaseDiscovery.promise;
      active.discover--;
      return protocolResponse(
        request,
        JSON.stringify({
          added: [addedSubject(), ...props[index]!.map((name) => addedSubject(name, 'prop'))],
        }),
      );
    });
  }
  for (let batch = 0; batch < 4; batch++) {
    f.modelResponses.push(async (request) => {
      const prompt = promptMessages(await request.json()).at(-1)!;
      const rows = [...prompt.matchAll(/"ref":"(S\d+)","kind":"[^"]+","name":"([^"]+)"/gu)];
      cardEntries.push(rows.map(([, , name]) => name!));
      peaks.cards = Math.max(peaks.cards, ++active.cards);
      await releaseCards.promise;
      active.cards--;
      return protocolResponse(
        request,
        JSON.stringify({
          items: rows.map(([, ref, name]) => card(ref, { displayPrompt: name + '，石纹细密' })),
        }),
      );
    });
  }
  const admitted = await json<Task>(
    await call(base + '/script/extract-subjects', {
      requestId: randomUUID(),
      sourceRevision: 1,
      episodeIds: episodes.map(({ id }) => id),
      modelRef,
    }),
    202,
  );
  try {
    await vi.waitFor(() => expect(peaks.discover).toBe(4));
    expect(f.modelRequests.length - before).toBe(4);
    releaseDiscovery.resolve();
    await vi.waitFor(() => expect(peaks.cards).toBe(4));
    expect(f.modelRequests.length - before).toBe(10);
  } finally {
    releaseDiscovery.resolve();
    releaseCards.resolve();
  }
  const settled = await task(p.id, admitted.id);
  expect(settled).toMatchObject({ state: 'succeeded' });
  expect(settled.observations).toHaveLength(10);
  expect(cardEntries.map((batch) => batch.length).sort((a, b) => a - b)).toEqual([7, 8, 8, 8]);
  expect(cardEntries.flat().filter((name) => name === '阿青')).toHaveLength(1);
  expect(new Set(cardEntries.flat()).size).toBe(31);
  const repeated = (settled.output as { name: string }[]).find(({ name }) => name === '阿青');
  expect(repeated).toMatchObject({
    evidence: episodes.map(({ id, text }) => ({
      episodeId: id,
      quotes: [text.slice(text.indexOf('。') + 1)],
    })),
  });
});

it('joins an in-flight card batch before it settles a peer failure and never saves a partial result', async () => {
  const p = await project();
  const base = '/api/v1/drama-projects/' + p.id;
  const names = Array.from({ length: 10 }, (_, index) => '侍从' + (index + 1));
  const ep = await episode(p.id, 1, names.map((name) => name + '登船。').join(''));
  const { modelRef } = await f.chat();
  const before = f.modelRequests.length;
  f.respond(JSON.stringify({ added: names.map((name) => addedSubject(name)) }));
  const release = Promise.withResolvers<void>();
  for (let batch = 0; batch < 2; batch++) {
    f.modelResponses.push(async (request) => {
      const prompt = promptMessages(await request.json()).at(-1)!;
      if (prompt.includes('"name":"侍从1"')) return protocolResponse(request, '[]');
      await release.promise;
      return protocolResponse(request, JSON.stringify({ items: [card(), card('S02')] }));
    });
  }
  f.respond('[]');
  const admitted = await json<Task>(
    await call(base + '/script/extract-subjects', {
      requestId: randomUUID(),
      sourceRevision: 1,
      episodeIds: [ep.id],
      modelRef,
    }),
    202,
  );
  try {
    await vi.waitFor(async () => {
      const running = await json<Task>(await call(base + '/tasks/' + admitted.id));
      expect(running.observations).toHaveLength(3);
      expect(running.state).toBe('running');
    });
    const session = await f.pool.connect();
    try {
      const {
        rows: [row],
      } = await session.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock(7401,hashtext($1)) AS acquired',
        [admitted.id],
      );
      if (row!.acquired)
        await session.query('SELECT pg_advisory_unlock(7401,hashtext($1))', [admitted.id]);
      expect(row!.acquired).toBe(false);
    } finally {
      session.release();
    }
  } finally {
    release.resolve();
  }
  const settled = await task(p.id, admitted.id);
  expect(settled).toMatchObject({
    state: 'failed',
    errorCode: 'MODEL_OUTPUT_INVALID',
    output: null,
  });
  expect(settled.observations).toHaveLength(4);
  expect(f.modelRequests.length - before).toBe(4);
  expect(await json(await call(base + '/subjects'))).toEqual({ items: [] });
});

it.each([0, 1])(
  'uses the requeue boundary when %i discovery attempts reached the model',
  async (admitted) => {
    const { apiKey, ...snapshot } = promptSnapshot('openai-chat', { contextWindow: 32768 });
    const episodes = [1, 2].map((episodeNumber) => ({
      id: randomUUID(),
      revision: 1,
      episodeNumber,
    }));
    const task: ClaimedSubjectTask = {
      id: randomUUID(),
      ownerId: 'fixture-owner',
      projectId: randomUUID(),
      requestId: randomUUID(),
      baseRevision: 1,
      itemId: null,
      state: 'running',
      modelRef: snapshot.modelRef,
      templateVersion: SUBJECT_EXTRACT_TEMPLATE,
      snapshot,
      output: null,
      observations: [],
      errorCode: null,
      errorMessage: null,
      settledRevision: null,
      action: 'subject_extract',
      credential: {
        providerConfigId: snapshot.providerConfigId,
        credentialVersion: snapshot.credentialVersion,
        credential: {
          cipherFormat: 1,
          masterKeyId: 'fixture',
          nonce: '',
          ciphertext: '',
          authTag: '',
        },
      },
      input: {
        projectRevision: 1,
        sourceRevision: 1,
        subjects: [],
        episodes,
        knownCards: [],
        chunks: episodes.map(({ id, episodeNumber }) => ({
          text: '阿青来了。',
          context: '',
          styleProfile: '',
          subject: null,
          episodes: [{ id, label: String(episodeNumber) }],
          roster: { known: [], listed: [], reviewed: [] },
        })),
      },
    };
    const observation = { status: 200, finish: 'stop', purpose: 'structured' as const };
    const callModel = vi.fn<PromptModelCaller>(async (request) => {
      await request.observe(observation);
      return { status: 'succeeded' as const, text: '{}', observation };
    });
    const prompt = createPromptRuntime({ callModel, recordVerification: vi.fn(async () => {}) });
    let slots = admitted;
    const observe = vi.fn(async () => 0);
    const execution = createDramaPromptRunner(
      {
        ...prompt,
        executeStructuredPrompt(request) {
          if (slots-- <= 0)
            throw new HttpError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'PROMPT_RUNTIME_UNAVAILABLE');
          return prompt.executeStructuredPrompt(request);
        },
      },
      task,
      { ...snapshot, apiKey },
      {
        beforeAttempt: vi.fn(async () => {}),
        observe,
        recordValidationIssues: vi.fn(async () => {}),
      },
    );
    const outcome = await executeSubjectTask(task, execution.run);
    expect(outcome).toEqual(
      admitted === 0 ? { state: 'pending' } : { state: 'unknown', error: 'EXECUTION_INTERRUPTED' },
    );
    expect(callModel).toHaveBeenCalledTimes(admitted);
    expect(observe).toHaveBeenCalledTimes(admitted);
  },
);

it('accepts established character names even when the same words can describe transient effects', () => {
  const episodeId = randomUUID();
  const text = '守山的两位小妖名叫残影和黑影。残影问黑影：“今天谁来值守？”';
  const discovery = prepareSubjectDiscovery({
    text,
    context: '',
    styleProfile: '',
    subject: null,
    episodes: [{ id: episodeId, label: '第一集' }],
    roster: { known: [], listed: [], reviewed: [] },
  });
  expect(
    parseDiscovery(JSON.stringify({ added: [addedSubject('残影'), addedSubject('黑影')] }), {
      episodeId,
      text,
      discovery,
    }),
  ).toMatchObject({
    ok: true,
    value: { output: [{ name: '残影' }, { name: '黑影' }], issues: [] },
  });
});

it('uses raw episode offsets for folded mentions and requires both names in a continuous alias quote', () => {
  const text =
    '张 · 三丰来过。Anna 和 Ann2 没开门。A·12 报到。Ann 转身。\n伊 ・ 娃说：「我是小·伊。」\n最后一名守夜人抬灯。';
  const item = (name: string) => ({ kind: 'character' as const, name });
  const episodeId = randomUUID();
  const discovery = prepareSubjectDiscovery({
    text,
    context: '',
    styleProfile: '',
    subject: null,
    episodes: [{ id: episodeId, label: '测试' }],
    roster: {
      listed: [item('张三'), item('Ann'), item('12'), item('伊娃')],
      known: [{ ...item('张三丰'), aliases: [] }],
      reviewed: [{ ...item('守夜员'), displayRole: '', description: '旧设定' }],
    },
  });
  expect([...discovery.local.values()].map(({ quote }) => quote)).toEqual([
    '张 · 三丰来过。',
    'Ann 转身。',
    '伊 ・ 娃说：「我是小·伊。」',
  ]);
  const parsed = parseDiscovery(
    JSON.stringify({
      matched: [{ name: '守夜员', mention: '最后一名 守夜人' }],
      added: [
        { kind: 'character', name: '张三', mention: '张三' },
        { kind: 'character', name: 'Ann', mention: 'Ann' },
        { kind: 'invalid', name: 'Ann' },
      ],
      aliases: [
        { name: '伊娃', alias: '小伊', quote: '伊娃说：「我是小伊。」' },
        { name: '伊娃', alias: 'Ann', quote: '伊娃说：「我是小伊。」' },
        { name: '伊娃', alias: '小伊', quote: '伊娃说：我是小伊。' },
      ],
    }),
    { episodeId, text, discovery },
  );
  expect(parsed).toMatchObject({
    ok: true,
    value: {
      output: [
        { name: '守夜员', appearances: [{ facts: [{ evidence: ['最后一名守夜人抬灯。'] }] }] },
        { name: 'Ann', appearances: [{ facts: [{ evidence: ['Ann 转身。'] }] }] },
        { name: '伊娃', aliases: ['小·伊'] },
      ],
      issues: [
        { path: ['added', 0, 'mention'], code: 'SUBJECT_EVIDENCE_NAME_MISSING' },
        { path: ['added', 2], code: 'SUBJECT_ITEM_INVALID' },
        { path: ['aliases', 1, 'quote'], code: 'SUBJECT_ALIAS_EVIDENCE_MISSING' },
        { path: ['aliases', 2, 'quote'], code: 'SUBJECT_ALIAS_EVIDENCE_MISSING' },
      ],
    },
  });
  if (!parsed.ok) throw new Error('expected valid discovery object');
  expect(parsed.value.output[0]).not.toHaveProperty('aliases');
});

it('folds only ASCII letters and name spacing while keeping punctuation and word boundaries', () => {
  const text =
    '李: 明早出门。\n1-1 和 A-1 已登记。\nA1 报到，A·12 留档。\nB:1 B/1 B—1 B–1。\né馆关门。';
  const episodeId = randomUUID();
  const roster = {
    known: [],
    reviewed: [],
    listed: ['李明早', '李:明早', '11', '1-1', 'A-1', 'A1', '12', 'A12', 'B1', 'É馆'].map(
      (name) => ({ kind: 'prop' as const, name }),
    ),
  };
  const discovery = prepareSubjectDiscovery({
    text,
    context: '',
    styleProfile: '',
    subject: null,
    episodes: [{ id: episodeId, label: '第一集' }],
    roster,
  });
  expect([...discovery.local.values()].map(({ subject, quote }) => [subject.name, quote])).toEqual([
    ['李:明早', '李: 明早出门。'],
    ['1-1', '1-1 和 A-1 已登记。'],
    ['A-1', '1-1 和 A-1 已登记。'],
    ['A1', 'A1 报到，A·12 留档。'],
    ['A12', 'A1 报到，A·12 留档。'],
  ]);
  const parsed = parseDiscovery(
    JSON.stringify({
      added: ['李明早', '11', '12', 'B1', 'É馆'].map((name) => addedSubject(name, 'prop')),
    }),
    { text, episodeId, discovery },
  );
  expect(parsed).toMatchObject({
    ok: true,
    value: {
      output: [],
      issues: Array.from({ length: 5 }, (_, index) => ({
        path: ['added', index, 'mention'],
        code: 'SUBJECT_EVIDENCE_NAME_MISSING',
      })),
    },
  });
});

it.each([false, true])(
  'uses ASCII case folded scene evidence only for a unique owner, collision=%s',
  async (collision) => {
    const p = await project();
    const main = await subject(p.id, { kind: 'scene', name: 'BOSS房', displayPrompt: '' });
    if (collision) await subject(p.id, { kind: 'scene', name: 'boss房', displayPrompt: '' });
    const verified = '𠮷字匾立在' + (collision ? 'BOSS房' : 'boss房') + '正门。';
    const unowned = 'Boss房里铺着来源不清的红毯。';
    const ep = await episode(p.id, 1, verified + (collision ? unowned : ''));
    const { modelRef } = await f.chat();
    const before = f.modelRequests.length;
    f.respond('{}');
    f.respond(JSON.stringify({ items: [card()] }));
    expect(await extractEpisodes(p.id, [ep.id], modelRef)).toMatchObject({
      state: 'succeeded',
      output: [{ name: 'BOSS房', evidence: [{ episodeId: ep.id, quotes: [verified] }] }],
    });
    const requests = f.modelRequests.slice(before);
    expect(requests).toHaveLength(2);
    expect(cardRows(promptMessages(requests[1]!.body).at(-1)!)).toEqual([
      expect.objectContaining({ name: 'BOSS房', scriptExcerpts: verified }),
    ]);
    expect(await get(main.id)).toMatchObject({ episodeIds: [ep.id] });
  },
);

it('checks an alias quote against the actual spelling of a shared folded owner', () => {
  const first = 'BOSS房又名后台。';
  const second = 'boss房又名后台。';
  const text = first + second;
  const episodeId = randomUUID();
  const discovery = prepareSubjectDiscovery({
    text,
    context: '',
    styleProfile: '',
    subject: null,
    episodes: [{ id: episodeId, label: '第一集' }],
    roster: {
      known: ['BOSS房', 'boss房'].map((name) => ({ kind: 'scene', name, aliases: [] })),
      listed: [],
      reviewed: [],
    },
  });
  expect(
    parseDiscovery(
      JSON.stringify({
        aliases: [
          { kind: 'scene', name: 'boss房', alias: '后台', quote: first },
          { kind: 'scene', name: 'boss房', alias: '后台', quote: second },
        ],
      }),
      { text, episodeId, discovery },
    ),
  ).toMatchObject({
    ok: true,
    value: {
      output: [
        { name: 'boss房', aliases: ['后台'], appearances: [{ facts: [{ evidence: [second] }] }] },
      ],
      issues: [{ path: ['aliases', 0, 'quote'], code: 'SUBJECT_ALIAS_EVIDENCE_MISSING' }],
    },
  });
});

it('requires kind to resolve a name shared with a local subject and logs rejected items without source text', async () => {
  const p = await project();
  await subject(p.id, { name: '青龙' });
  const objectQuote = '柜中玉件刻着青龙，又称鱼纹玉。';
  const childQuote = '井边童子抱着布包，邻里唤他小井。';
  const ep = await episode(p.id, 1, '青龙脱下蓝大氅。' + objectQuote + childQuote);
  await f.pool.query(
    'INSERT INTO mio_drama_structures(owner_id,project_id,revision,published_revision,published_data) VALUES($1,$2,1,1,$3)',
    [
      f.owner.userId,
      p.id,
      {
        items: [],
        subjects: [
          { kind: 'prop', name: '青龙', displayRole: '', description: '' },
          { kind: 'character', name: '井边童子', displayRole: '', description: '' },
        ],
      },
    ],
  );
  const { modelRef } = await f.chat();
  const before = f.modelRequests.length;
  const match = { name: '青龙', mention: '玉件' };
  const alias = { name: '青龙', alias: '鱼纹玉', quote: objectQuote };
  f.respond(
    JSON.stringify({
      matched: [
        match,
        { ...match, kind: 'character' },
        { ...match, kind: 'scene' },
        { ...match, kind: 'prop' },
        { name: '井边童子', kind: 'prop', mention: '布包' },
        { name: '井边童子', kind: 'invalid', mention: '小井' },
      ],
      aliases: [
        alias,
        { ...alias, kind: 'scene' },
        { ...alias, kind: 'prop' },
        { name: '井边童子', kind: 'scene', alias: '小井', quote: childQuote },
      ],
    }),
  );
  f.respond(JSON.stringify({ items: [card(), card('S02')] }));
  const log = vi.spyOn(process.stderr, 'write');
  try {
    const settled = await extractEpisodes(p.id, [ep.id], modelRef);
    expect(settled).toMatchObject({
      state: 'succeeded',
      output: [
        { kind: 'character', name: '青龙', evidence: [{ quotes: ['青龙脱下蓝大氅。'] }] },
        { kind: 'prop', name: '青龙', evidence: [{ quotes: [objectQuote] }] },
        { kind: 'character', name: '井边童子', evidence: [{ quotes: [childQuote] }] },
      ],
    });
    const requests = f.modelRequests.slice(before);
    expect(requests).toHaveLength(2);
    const prompt = promptMessages(requests[0]!.body).at(-1)!;
    expect(prompt).toContain('local_verified_names">{"character":["青龙"]}');
    expect(prompt).toContain('other_project_names">{"prop":["青龙"],"character":["井边童子"]}');
    const records = log.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes(settled.id) && line.includes('MODEL_OUTPUT_INVALID'));
    expect(records).toHaveLength(1);
    expect(records[0]).not.toMatch(/青龙|鱼纹玉|木件|玉件|小井|井边童子/u);
    expect(JSON.parse(records[0]!)).toMatchObject({
      stage: 'source:1',
      validationIssues: {
        structured: [
          ...[0, 1, 2, 5].map((index) => ({
            path: ['*', index, 'name'],
            code: 'SUBJECT_NAME_INVALID',
          })),
          ...[0, 1].map((index) => ({
            path: ['aliases', index, 'name'],
            code: 'SUBJECT_NAME_INVALID',
          })),
        ],
      },
    });
    const { rows } = await f.pool.query(
      'SELECT kind,name,extraction FROM mio_drama_subjects WHERE project_id=$1 ORDER BY kind,name',
      [p.id],
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'prop',
          name: '青龙',
          extraction: expect.objectContaining({ aliases: ['鱼纹玉'] }),
        }),
        expect.objectContaining({
          kind: 'character',
          name: '井边童子',
          extraction: expect.objectContaining({ aliases: ['小井'] }),
        }),
        expect.objectContaining({
          kind: 'character',
          name: '青龙',
          extraction: expect.objectContaining({ aliases: [] }),
        }),
      ]),
    );
  } finally {
    log.mockRestore();
  }
});

it('uses a literal matched mention for one card and keeps it out of durable aliases', async () => {
  const p = await project();
  const guardName = '校门值夜人';
  const propName = '木盒与钥匙';
  const guard = await subject(p.id, { name: guardName, displayPrompt: '' });
  const box = await subject(p.id, { kind: 'prop', name: propName, displayPrompt: '' });
  const orphanQuote = '值夜人又名更夫。';
  const ep = await episode(p.id, 1, '值夜人提起木盒，拿出钥匙。' + orphanQuote);
  const { modelRef } = await f.chat();
  const before = f.modelRequests.length;
  f.respond(
    JSON.stringify({
      matched: [
        { name: guardName, mention: '值夜人' },
        { name: propName, mention: '木盒，拿出钥匙' },
      ],
      added: [addedSubject('值夜人')],
      aliases: [{ name: '值夜人', alias: '更夫', quote: orphanQuote }],
    }),
  );
  f.respond(
    JSON.stringify({ items: [card(), card('S02', { displayPrompt: '木盒里放着旧铜钥匙' })] }),
  );
  const settled = await extractEpisodes(p.id, [ep.id], modelRef);
  expect(settled).toMatchObject({
    state: 'succeeded',
    output: expect.arrayContaining([
      expect.objectContaining({ name: guardName, episodeIds: [ep.id] }),
      expect.objectContaining({ name: propName, episodeIds: [ep.id] }),
    ]),
  });
  expect(settled.output).toHaveLength(2);
  const captured = f.modelRequests.slice(before);
  expect(captured).toHaveLength(2);
  const discovery = promptMessages(captured[0]!.body);
  expect(discovery).toHaveLength(2);
  expect(discovery[1]).toContain('episode_unresolved_names">{}');
  expect(discovery[1]).toContain('other_project_names">');
  expect(discovery[1]).toContain(propName);
  expect(discovery[1]).toContain(ep.text);
  const visual = promptMessages(captured[1]!.body).at(-1)!;
  expect(visual).not.toContain('"name":"值夜人"');
  const { rows } = await f.pool.query(
    'SELECT id,extraction FROM mio_drama_subjects WHERE project_id=$1 ORDER BY id',
    [p.id],
  );
  expect(rows.map(({ id }) => id).sort()).toEqual([guard.id, box.id].sort());
  expect(rows.every(({ extraction }) => extraction.aliases.length === 0)).toBe(true);
});

it('retains a distinct new name that shares only the matched original mention', async () => {
  const p = await project();
  await subject(p.id, { name: '面馆掌柜', displayPrompt: '' });
  const line = '老板穿浅灰围裙，向等餐的客人收款。';
  const ep = await episode(p.id, 1, line);
  const { modelRef } = await f.chat();
  const before = f.modelRequests.length;
  f.respond(
    JSON.stringify({
      matched: [{ name: '面馆掌柜', mention: '老板' }],
      added: [addedSubject('钱老板', 'character', '老板')],
    }),
  );
  f.respond(JSON.stringify({ items: [card(), card('S02')] }));
  expect(await extractEpisodes(p.id, [ep.id], modelRef)).toMatchObject({
    state: 'succeeded',
    output: [
      { name: '面馆掌柜', evidence: [{ episodeId: ep.id, quotes: [line] }] },
      { name: '钱老板', evidence: [{ episodeId: ep.id, quotes: [line] }] },
    ],
  });
  const requests = f.modelRequests.slice(before);
  expect(requests).toHaveLength(2);
  expect(cardRows(promptMessages(requests[1]!.body).at(-1)!)).toMatchObject([
    { name: '面馆掌柜', scriptExcerpts: line },
    { name: '钱老板', scriptExcerpts: line },
  ]);
});

it('keeps the verified mention for a registered subject returned in added', async () => {
  const p = await project();
  const known = await subject(p.id, { name: '周全', displayPrompt: '' });
  const first = '斗笠客在檐下脱下大氅。';
  const second = '斗笠客露出银发。';
  const ep = await episode(p.id, 1, first + second);
  const { modelRef } = await f.chat();
  const before = f.modelRequests.length;
  f.respond(JSON.stringify({ added: [addedSubject('周全', 'character', '斗笠客')] }));
  f.respond(JSON.stringify({ items: [card()] }));
  expect(await extractEpisodes(p.id, [ep.id], modelRef)).toMatchObject({
    state: 'succeeded',
    output: [{ name: '周全', evidence: [{ episodeId: ep.id, quotes: [first] }] }],
  });
  const requests = f.modelRequests.slice(before);
  expect(requests).toHaveLength(2);
  expect(cardRows(promptMessages(requests[1]!.body).at(-1)!)).toMatchObject([
    { name: '周全', scriptExcerpts: first + '\n' + second },
  ]);
  const { items } = await json<{ items: SubjectRow[] }>(
    await call('/api/v1/drama-projects/' + p.id + '/subjects?episodeId=' + ep.id),
  );
  expect(items.map(({ id, name }) => ({ id, name }))).toEqual([{ id: known.id, name: '周全' }]);
});

it('accepts a later discovery chunk alias for a new subject verified by the earlier chunk', async () => {
  const p = await project();
  const early = '药铺老板推开木门。';
  const later = '药铺老板又名陈掌柜。';
  const first = early + '暮色渐深。'.repeat(290) + '\n\n';
  const second = '柜外吹过一阵风。'.repeat(170) + later;
  const ep = await episode(p.id, 1, first + second);
  const { modelRef } = await f.chat(f.owner.userId, 8192);
  const before = f.modelRequests.length;
  f.respond(JSON.stringify({ added: [addedSubject('药铺老板')] }));
  f.respond(
    JSON.stringify({
      aliases: [{ kind: 'character', name: '药铺老板', alias: '陈掌柜', quote: later }],
    }),
  );
  f.respond(JSON.stringify({ items: [card()] }));
  expect(await extractEpisodes(p.id, [ep.id], modelRef)).toMatchObject({
    state: 'succeeded',
    output: [{ name: '药铺老板', evidence: [{ episodeId: ep.id, quotes: [early, later] }] }],
  });
  const requests = f.modelRequests.slice(before);
  expect(requests).toHaveLength(3);
  expect(promptMessages(requests[0]!.body).at(-1)).toContain(early);
  expect(promptMessages(requests[0]!.body).at(-1)).not.toContain(later);
  expect(promptMessages(requests[1]!.body).at(-1)).toContain(later);
  const { rows } = await f.pool.query(
    'SELECT name,extraction FROM mio_drama_subjects WHERE project_id=$1',
    [p.id],
  );
  expect(rows).toMatchObject([{ name: '药铺老板', extraction: { aliases: ['陈掌柜'] } }]);
});

it('uses a merged alias for excerpts in another episode without persisting extra evidence', async () => {
  const p = await project();
  const firstQuote = '周全掀开风衣。';
  const aliasQuote = '周全又名黑鹰。';
  const secondQuote = '周全到渡口。';
  const costume = '黑鹰换上雪白衣袍。';
  const first = await episode(p.id, 1, firstQuote + aliasQuote);
  const second = await episode(p.id, 2, secondQuote + costume);
  const { modelRef } = await f.chat();
  const before = f.modelRequests.length;
  for (let index = 0; index < 2; index++) {
    f.modelResponses.push(async (request) => {
      const prompt = promptMessages(await request.json()).at(-1)!;
      return protocolResponse(
        request,
        JSON.stringify({
          added: [addedSubject('周全')],
          aliases: prompt.includes(aliasQuote)
            ? [{ name: '周全', alias: '黑鹰', quote: aliasQuote }]
            : [],
        }),
      );
    });
  }
  f.respond(JSON.stringify({ items: [card()] }));
  expect(await extractEpisodes(p.id, [first.id, second.id], modelRef)).toMatchObject({
    state: 'succeeded',
    output: [
      {
        name: '周全',
        evidence: [
          { episodeId: first.id, quotes: [firstQuote, aliasQuote] },
          { episodeId: second.id, quotes: [secondQuote] },
        ],
      },
    ],
  });
  const requests = f.modelRequests.slice(before);
  expect(requests).toHaveLength(3);
  expect(cardRows(promptMessages(requests[2]!.body).at(-1)!)).toMatchObject([
    {
      name: '周全',
      scriptExcerpts: [firstQuote, secondQuote, aliasQuote, costume].join('\n'),
    },
  ]);
});

it('round-robins visual excerpts across episodes and keeps scene descriptions and later outfits out of stored evidence', async () => {
  const p = await project();
  const character = await subject(p.id, { name: '白守一', displayPrompt: '' });
  const scene = await subject(p.id, { kind: 'scene', name: '旧剧场', displayPrompt: '' });
  await subject(p.id, { kind: 'scene', name: '新看台' });
  await subject(p.id, { kind: 'scene', name: '旧仓', displayPrompt: '' });
  const dialogue = '白守一：嗯。';
  const aliasQuote = '白守一也叫老白。';
  const heading = '### 旧剧场';
  const scenery = '吊灯忽明忽暗，雨水沿铁架滴落\n座椅下积着浅水。';
  const warehouse = 'INT. 旧仓';
  const warehouseScenery = '墙面是裸露的青砖，';
  const darkCoat = '老白披着墨色短褂，';
  const disguise = '戏班伙计换上白色戏服，';
  const autumnWear = '白守一系赭色宽腰带，';
  const winterWear = '白守一穿起毛领灰袄，';
  const action = (lead: string) => lead + '手背有细线织纹，'.repeat(26) + '沿墙走过。';
  const texts = [
    [
      dialogue,
      action(darkCoat),
      action('白守一束着蓝发绳，'),
      aliasQuote,
      heading,
      '出场人物：白守一、引路人',
      scenery,
      '场景：新看台',
      '新看台刷满鲜红油漆。',
      warehouse,
      '人物:出场者',
      warehouseScenery + '水'.repeat(190) + '。',
    ].join('\n'),
    action(disguise),
    action(autumnWear),
    action(winterWear),
  ];
  const episodes = await Promise.all(texts.map((text, index) => episode(p.id, index + 1, text)));
  const { modelRef } = await f.chat();
  const before = f.modelRequests.length;
  for (let index = 0; index < episodes.length; index++) {
    f.modelResponses.push(async (request) => {
      const prompt = promptMessages(await request.json()).at(-1)!;
      let rows = {};
      if (prompt.includes(darkCoat))
        rows = { aliases: [{ name: '白守一', alias: '老白', quote: aliasQuote }] };
      if (prompt.includes(disguise)) rows = { matched: [{ name: '白守一', mention: '戏班伙计' }] };
      return protocolResponse(request, JSON.stringify(rows));
    });
  }
  f.respond(JSON.stringify({ items: [card(), card('S02'), card('S03')] }));
  const settled = await extractEpisodes(
    p.id,
    episodes.map(({ id }) => id),
    modelRef,
  );
  expect(settled).toMatchObject({ state: 'succeeded' });
  const requests = f.modelRequests.slice(before);
  expect(requests).toHaveLength(5);
  const rows = cardRows(promptMessages(requests[4]!.body).at(-1)!);
  const visual = rows.find(({ name }) => name === '白守一')!.scriptExcerpts;
  expect(Array.from(visual)).toHaveLength(600);
  const excerpts = visual.split('\n');
  expect(excerpts).toHaveLength(4);
  [darkCoat, disguise, autumnWear, winterWear].forEach((start, index) => {
    expect(excerpts[index]!.startsWith(start)).toBe(true);
  });
  expect(visual).not.toContain(dialogue);
  expect(rows.find(({ name }) => name === '旧剧场')!.scriptExcerpts).toBe(heading + '\n' + scenery);
  expect(rows.find(({ name }) => name === '旧仓')!.scriptExcerpts).toBe(
    warehouse + '\n' + warehouseScenery + '水'.repeat(180 - warehouseScenery.length),
  );
  const stage1 = settled.output as {
    name: string;
    evidence: { episodeId: string; quotes: string[] }[];
  }[];
  const forRole = stage1.find(({ name }) => name === '白守一')!;
  expect(forRole.evidence[0]).toEqual({
    episodeId: episodes[0]!.id,
    quotes: [dialogue, aliasQuote],
  });
  expect(forRole.evidence.slice(1).map(({ quotes }) => quotes)).toMatchObject(
    [disguise, autumnWear, winterWear].map((start) => [expect.stringContaining(start)]),
  );
  expect(stage1.find(({ name }) => name === '旧剧场')!.evidence).toEqual([
    { episodeId: episodes[0]!.id, quotes: [heading] },
  ]);
  const { rows: stored } = await f.pool.query(
    'SELECT subject_id,extraction FROM mio_drama_episode_subjects WHERE episode_id=$1',
    [episodes[0]!.id],
  );
  const evidence = new Map(
    stored.map(({ subject_id, extraction }) => [subject_id, extraction.facts[0].evidence]),
  );
  expect(evidence.get(character.id)).toEqual([dialogue, aliasQuote]);
  expect(evidence.get(scene.id)).toEqual([heading]);
  expect(JSON.stringify(settled.output)).not.toMatch(/scriptExcerpts|吊灯忽明忽暗|墨色短褂/u);
});

it('splits a full batch of 600-character card excerpts to fit an 8K model window', async () => {
  const p = await project();
  const names = Array.from({ length: 8 }, (_, index) => '石印' + (index + 1));
  const episodes = await Promise.all(
    [1, 2, 3].map((index) =>
      episode(
        p.id,
        index,
        names
          .map((name) => name + '在第' + index + '处留痕，' + '纹'.repeat(215) + '。')
          .join('\n'),
      ),
    ),
  );
  const route = makeChatRouteFixture('cards-8k-' + randomUUID(), 'openai', {
    contextWindow: 8192,
    maxOutputTokens: 1920,
  });
  const { modelRef } = await f.chat(f.owner.userId, 8192, route);
  const before = f.modelRequests.length;
  for (let index = 0; index < episodes.length; index++)
    f.respond(JSON.stringify({ added: names.map((name) => addedSubject(name, 'prop')) }));
  for (let index = 0; index < 2; index++) {
    f.modelResponses.push(async (request) => {
      const rows = cardRows(promptMessages(await request.json()).at(-1)!);
      return protocolResponse(
        request,
        JSON.stringify({
          items: rows.map(({ ref }) => card(ref, { displayPrompt: '棱角磨损的石印' })),
        }),
      );
    });
  }
  const settled = await extractEpisodes(
    p.id,
    episodes.map(({ id }) => id),
    modelRef,
  );
  expect(settled).toMatchObject({ state: 'succeeded' });
  const requests = f.modelRequests.slice(before);
  expect(requests).toHaveLength(5);
  const batches = requests.slice(3).map(({ body }) => cardRows(promptMessages(body).at(-1)!));
  expect(batches.map((rows) => rows.length)).toEqual([4, 4]);
  const groups = batches.map((rows) => rows.map(({ name }) => name));
  expect(groups.sort((a, b) => a[0]!.localeCompare(b[0]!))).toEqual([
    names.slice(0, 4),
    names.slice(4),
  ]);
  expect(settled.output).toMatchObject(names.map((name) => ({ name })));
  for (const { scriptExcerpts } of batches.flat()) {
    expect(Array.from(scriptExcerpts)).toHaveLength(600);
    expect(scriptExcerpts.split('\n')).toMatchObject(
      [1, 2, 3].map((index) => expect.stringContaining('第' + index + '处留痕')),
    );
  }
});

it('fails before sending any cards when a single card cannot fit the model window', async () => {
  const p = await project();
  await subject(p.id, {
    name: '阿青',
    displayPrompt: '',
    attributes: Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => ['设定' + index, '纹'.repeat(500)]),
    ),
  });
  const ep = await episode(p.id, 1);
  const { modelRef } = await f.chat(f.owner.userId, 8192);
  const before = f.modelRequests.length;
  f.respond('{}');
  expect(await extractEpisodes(p.id, [ep.id], modelRef)).toMatchObject({
    state: 'failed',
    errorCode: 'MODEL_CONTEXT_BUDGET_INSUFFICIENT',
    output: null,
  });
  expect(f.modelRequests.length - before).toBe(1);
});

it.each([
  ['小林冲进门。', '林', '小林', false],
  ['小林告诉小林等一下。', '林', '小林', false],
  ['小林告诉小林等一下。', '小林', '林', false],
  ['小·林告诉小 林等一下。', '林', '小林', false],
  ['林又名小林。', '林', '小林', true],
  ['小林也叫林。', '林', '小林', true],
  ['小林又名林。', '小林', '林', true],
] as const)(
  'requires standalone name and alias occurrences in %s (%s → %s)',
  (text, name, alias, accepted) => {
    const episodeId = randomUUID();
    const roster = {
      known: [{ kind: 'character' as const, name: '林', aliases: [] }],
      reviewed: [],
      listed: [],
    };
    const discovery = prepareSubjectDiscovery({
      text,
      context: '',
      styleProfile: '',
      subject: null,
      episodes: [{ id: episodeId, label: '第一集' }],
      roster,
    });
    const parsed = parseDiscovery(
      JSON.stringify({
        added: [addedSubject('小林')],
        aliases: [{ name, alias, quote: text }],
      }),
      { text, episodeId, discovery },
    );
    if (!parsed.ok) throw new Error('expected valid discovery');
    if (accepted) {
      expect(parsed.value.issues).toEqual([]);
      expect(parsed.value.output).toMatchObject([{ name: '小林' }, { name, aliases: [alias] }]);
    } else {
      expect(parsed.value.output).toMatchObject([{ name: '小林' }]);
      expect(parsed.value.issues).toMatchObject([{ code: 'SUBJECT_ALIAS_EVIDENCE_MISSING' }]);
      const combined = combineSubjectContributions([parsed.value.output], roster);
      expect(combined.map(({ name }) => name)).toEqual(['小林']);
    }
  },
);

it('requires an independent literal spelling for a new name colliding with two known spellings', () => {
  const episodeId = randomUUID();
  const names = ['型号 A  01', '型号 A 01'];
  const fullNewName = '型号 A01';
  const first = '柜台有 ' + names.join(' 和 ') + '。';
  for (const text of [first, first + '单独留档 ' + fullNewName + '。']) {
    const discovery = prepareSubjectDiscovery({
      text,
      context: '',
      styleProfile: '',
      subject: null,
      episodes: [{ id: episodeId, label: '第一集' }],
      roster: {
        known: names.map((name) => ({ kind: 'prop', name, aliases: [] })),
        reviewed: [],
        listed: [],
      },
    });
    expect(discovery.local.size).toBe(2);
    const parsed = parseDiscovery(JSON.stringify({ added: [addedSubject(fullNewName, 'prop')] }), {
      episodeId,
      text,
      discovery,
    });
    if (!parsed.ok) throw new Error('expected valid discovery');
    if (text === first) {
      expect(parsed.value.output).toEqual([]);
      expect(parsed.value.issues).toMatchObject([{ code: 'SUBJECT_EVIDENCE_NAME_MISSING' }]);
    } else {
      expect(parsed.value.output).toMatchObject([
        {
          name: fullNewName,
          appearances: [{ facts: [{ evidence: ['单独留档 ' + fullNewName + '。'] }] }],
        },
      ]);
    }
  }
});

it('gives each ambiguous known spelling its own literal evidence without blocking a distinct mention', () => {
  const episodeId = randomUUID();
  const firstName = '型号 A  01';
  const secondName = '型号 A 01';
  const firstQuote = '第一柜有' + firstName + '。';
  const secondQuote = '第二柜有' + secondName + '。';
  const alternateQuote = '卅号贴着封条。';
  const prepare = (text: string) =>
    prepareSubjectDiscovery({
      text,
      context: '',
      styleProfile: '',
      subject: null,
      episodes: [{ id: episodeId, label: '第一集' }],
      roster: {
        known: [firstName, secondName].map((name) => ({ kind: 'prop', name, aliases: [] })),
        reviewed: [],
        listed: [],
      },
    });
  const firstOnly = firstQuote + alternateQuote;
  const discovery = prepare(firstOnly);
  expect(discovery.matched.map(({ name }) => name)).toEqual([firstName]);
  expect(
    parseDiscovery(
      JSON.stringify({
        matched: [
          { name: secondName, mention: secondName },
          { name: secondName, mention: firstQuote },
          { name: secondName, mention: '卅号' },
        ],
        added: [addedSubject(secondName, 'prop')],
      }),
      { text: firstOnly, episodeId, discovery },
    ),
  ).toMatchObject({
    ok: true,
    value: {
      output: [{ name: secondName, appearances: [{ facts: [{ evidence: [alternateQuote] }] }] }],
      issues: [
        { code: 'SUBJECT_EVIDENCE_NAME_MISSING' },
        { code: 'SUBJECT_EVIDENCE_NAME_MISSING' },
        { code: 'SUBJECT_EVIDENCE_NAME_MISSING' },
      ],
    },
  });
  const text = firstQuote + secondQuote;
  expect(
    parseDiscovery(
      JSON.stringify({
        added: [addedSubject(firstName, 'prop'), addedSubject(secondName, 'prop')],
      }),
      { text, episodeId, discovery: prepare(text) },
    ),
  ).toMatchObject({
    ok: true,
    value: {
      output: [
        { name: firstName, appearances: [{ facts: [{ evidence: [firstQuote] }] }] },
        { name: secondName, appearances: [{ facts: [{ evidence: [secondQuote] }] }] },
      ],
      issues: [],
    },
  });
});

it('does not assign a shared folded name from inside a longer registered name', () => {
  const text = '大李明推门。';
  const episodeId = randomUUID();
  const discovery = prepareSubjectDiscovery({
    text,
    context: '',
    styleProfile: '',
    subject: null,
    episodes: [{ id: episodeId, label: '第一集' }],
    roster: {
      known: ['李明', '李·明', '大李明'].map((name) => ({ kind: 'character', name, aliases: [] })),
      reviewed: [],
      listed: [],
    },
  });
  expect(discovery.matched.map(({ name }) => name)).toEqual(['大李明']);
  expect(
    parseDiscovery(
      JSON.stringify({
        matched: [{ kind: 'character', name: '李明', mention: '大李明推门' }],
      }),
      { text, episodeId, discovery },
    ),
  ).toMatchObject({
    ok: true,
    value: {
      output: [],
      issues: [{ path: ['matched', 0, 'mention'], code: 'SUBJECT_EVIDENCE_NAME_MISSING' }],
    },
  });
});

it('takes a later complete mention when the first occurrence cannot fit a 240-character quote', () => {
  const episodeId = randomUUID();
  const wide = '仙' + '・ '.repeat(130) + '山';
  const short = '仙・山';
  const later = '云'.repeat(280) + short + '在雾中。';
  for (const text of [wide + '已经出现。', wide + '已经出现。\n' + later]) {
    const discovery = prepareSubjectDiscovery({
      text,
      context: '',
      styleProfile: '',
      subject: null,
      episodes: [{ id: episodeId, label: '第一集' }],
      roster: {
        known: [{ kind: 'scene', name: '仙山', aliases: [] }],
        reviewed: [],
        listed: [],
      },
    });
    const output = parseDiscovery(
      JSON.stringify({
        added: [
          addedSubject('极长引文', 'scene', wide + '已经出现'),
          addedSubject('仙山', 'scene'),
        ],
      }),
      { episodeId, text, discovery },
    );
    if (!output.ok) throw new Error('expected valid discovery shape');
    const quote = [...discovery.local.values()][0]?.quote;
    if (text.includes(later)) {
      expect(quote).toContain(short);
      expect(Array.from(quote!).length).toBe(240);
      expect(text).toContain(quote!);
      expect(output.value.output).toMatchObject([
        { name: '仙山', appearances: [{ facts: [{ evidence: [quote] }] }] },
      ]);
      expect(output.value.issues).toHaveLength(1);
    } else {
      expect(quote).toBeUndefined();
      expect(output.value.output).toEqual([]);
      expect(output.value.issues).toHaveLength(2);
    }
  }
});

it('keeps an unstorable published roster name out of discovery and saves its valid companion', async () => {
  const p = await project();
  const longName = 'A'.repeat(106);
  const ep = await episode(p.id, 1, longName + '守门。阿青走了进来。');
  const itemId = randomUUID();
  await f.pool.query('UPDATE mio_drama_episodes SET item_id=$2 WHERE id=$1', [ep.id, itemId]);
  await f.pool.query(
    `INSERT INTO mio_drama_structures(owner_id,project_id,revision,published_revision,published_data)
     VALUES($1,$2,1,1,$3)`,
    [
      f.owner.userId,
      p.id,
      {
        subjects: [
          { kind: 'character', name: longName, displayRole: '', description: '过长的已审名称' },
          { kind: 'character', name: '阿青', displayRole: '', description: '已审角色' },
        ],
        items: [{ itemId, characters: [longName, '阿青'], scenes: [], props: [] }],
      },
    ],
  );
  const { modelRef } = await f.chat();
  const before = f.modelRequests.length;
  f.respond(
    JSON.stringify({
      matched: [{ name: longName, mention: longName }],
      added: [addedSubject(longName)],
    }),
  );
  f.respond(JSON.stringify({ items: [card()] }));
  const log = vi.spyOn(process.stderr, 'write');
  try {
    expect(await extractEpisodes(p.id, [ep.id], modelRef)).toMatchObject({
      state: 'succeeded',
      output: [{ name: '阿青', episodeIds: [ep.id] }],
    });
    const requests = f.modelRequests.slice(before);
    expect(requests).toHaveLength(2);
    const discovery = promptMessages(requests[0]!.body).at(-1)!;
    expect(discovery).toContain('local_verified_names">{"character":["阿青"]}');
    expect(discovery).toContain('episode_unresolved_names">{}');
    expect(discovery).toContain('other_project_names">{}');
    expect(discovery).toContain(ep.text);
    expect(promptMessages(requests[1]!.body).at(-1)).not.toContain(longName);
    expect(
      log.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('SUBJECT_ROSTER_NAME_FILTERED')),
    ).toHaveLength(1);
    const { items } = await json<{ items: SubjectRow[] }>(
      await call('/api/v1/drama-projects/' + p.id + '/subjects?episodeId=' + ep.id),
    );
    expect(items.map(({ name }) => name)).toEqual(['阿青']);
  } finally {
    log.mockRestore();
  }
});

it.each([
  [false, false],
  [false, true],
  [true, false],
] as const)(
  'assigns alias ownership by original spelling with distinctSpellings=%s and existingAlias=%s',
  async (distinct, existingAlias) => {
    const p = await project();
    const first = await subject(p.id, { name: existingAlias ? '阿林' : '周全' });
    if (existingAlias)
      await json(
        await call(path(first.id), { baseRevision: first.revision, name: '周全' }, 'PATCH'),
      );
    const second = await subject(p.id, { name: '吴勇' });
    const firstQuote = '周全又名阿林。';
    const secondQuote = distinct ? '吴勇又名阿·林。' : '吴勇又名阿林。';
    const ep = await episode(p.id, 1, firstQuote + secondQuote);
    const { modelRef } = await f.chat();
    const before = f.modelRequests.length;
    f.respond(
      JSON.stringify({
        aliases: [
          { name: '周全', alias: '阿林', quote: firstQuote },
          { name: '吴勇', alias: '阿·林', quote: secondQuote },
        ],
      }),
    );
    const settled = await extractEpisodes(p.id, [ep.id], modelRef);
    expect(settled.state).toBe('succeeded');
    expect(f.modelRequests.length - before).toBe(1);
    const { rows } = await f.pool.query(
      'SELECT id,extraction FROM mio_drama_subjects WHERE project_id=$1',
      [p.id],
    );
    const aliases = new Map(rows.map(({ id, extraction }) => [id, extraction.aliases]));
    expect(aliases.get(first.id)).toEqual(distinct || existingAlias ? ['阿林'] : []);
    expect(aliases.get(second.id)).toEqual(distinct ? ['阿·林'] : []);
  },
);

it('keeps two independently proved spellings with the same folded form in one episode', async () => {
  const p = await project();
  const held = await subject(p.id, { name: '门房老人', displayPrompt: '' });
  const first = '李 明在东街修表。';
  const second = '李·明在门房值夜。';
  const ep = await episode(p.id, 1, first + second);
  const { modelRef } = await f.chat();
  const before = f.modelRequests.length;
  f.respond(
    JSON.stringify({
      matched: [{ name: '门房老人', mention: '李·明' }],
      added: [addedSubject('李 明')],
    }),
  );
  f.respond(JSON.stringify({ items: [card(), card('S02')] }));
  expect(await extractEpisodes(p.id, [ep.id], modelRef)).toMatchObject({
    state: 'succeeded',
    output: [
      { name: '门房老人', evidence: [{ episodeId: ep.id, quotes: [second] }] },
      { name: '李 明', evidence: [{ episodeId: ep.id, quotes: [first] }] },
    ],
  });
  expect(f.modelRequests.length - before).toBe(2);
  expect(cardRows(promptMessages(f.modelRequests[before + 1]!.body).at(-1)!)).toMatchObject([
    { name: '门房老人', scriptExcerpts: second },
    { name: '李 明', scriptExcerpts: first },
  ]);
  expect(await get(held.id)).toMatchObject({ name: '门房老人' });
});

it.each([false, true])(
  'deduplicates a temporary mention across episode chunks after added-first=%s and keeps it distinct in another episode',
  async (addedFirst) => {
    const p = await project();
    const base = '/api/v1/drama-projects/' + p.id;
    const held = await subject(p.id, { name: '北门守夜人', displayPrompt: '' });
    const texts = ['老汉举起灯笼。', '老汉同侍卫交班。'];
    const first = await episode(p.id, 1, texts.join(''));
    const other = await episode(p.id, 2, '东街的老汉拿着表盒。');
    const { modelRef } = await f.chat();
    const paused = vi.spyOn(DramaTaskRunner.prototype, 'round').mockResolvedValue();
    const before = f.modelRequests.length;
    let admitted: Task;
    try {
      admitted = await json<Task>(
        await call(base + '/script/extract-subjects', {
          requestId: randomUUID(),
          sourceRevision: 1,
          episodeIds: [first.id, other.id],
          modelRef,
        }),
        202,
      );
      const { rows } = await f.pool.query<{ input: { chunks: { text: string }[] } }>(
        'SELECT input FROM mio_drama_tasks WHERE id=$1',
        [admitted.id],
      );
      const [frozen, second] = rows[0]!.input.chunks;
      const chunks = [...texts.map((text) => ({ ...frozen, text })), second];
      await f.pool.query(
        "UPDATE mio_drama_tasks SET input=jsonb_set(input,'{chunks}',$2::jsonb) WHERE id=$1",
        [admitted.id, JSON.stringify(chunks)],
      );
      const matchedText = texts[addedFirst ? 1 : 0];
      for (let index = 0; index < chunks.length; index++) {
        f.modelResponses.push(async (request) => {
          const prompt = promptMessages(await request.json()).at(-1)!;
          return protocolResponse(
            request,
            JSON.stringify(
              prompt.includes(matchedText!)
                ? { matched: [{ name: '北门守夜人', mention: '老汉' }] }
                : { added: [addedSubject('老汉')] },
            ),
          );
        });
      }
      f.respond(JSON.stringify({ items: [card(), card('S02')] }));
    } finally {
      paused.mockRestore();
    }
    const result = await task(p.id, admitted.id);
    expect(result).toMatchObject({
      state: 'succeeded',
      output: [
        { name: '北门守夜人', episodeIds: [first.id] },
        { name: '老汉', episodeIds: [other.id] },
      ],
    });
    expect(f.modelRequests.length - before).toBe(4);
    expect(await get(held.id)).toMatchObject({ episodeIds: [first.id] });
    const { rows } = await f.pool.query('SELECT extraction FROM mio_drama_subjects WHERE id=$1', [
      held.id,
    ]);
    expect(rows[0]!.extraction.aliases).toEqual([]);
  },
);

it('clips soft visual card fields, normalizes scene attributes, and fits the fully composed image budget', () => {
  const input = {
    styleProfile: 's'.repeat(31_700),
    candidates: [
      {
        subject: { kind: 'scene' as const, name: '旧剧场' },
        existingDescription: '已审剧场梗概',
        existingAttributes: {},
        existingPrompt: '',
        scriptExcerpts: '旧剧场的灯熄了。',
      },
    ],
  };
  const attributes = {
    scene_type: '剧场',
    sceneType: false,
    time_setting: '夜间',
    bad: 133,
    ['长'.repeat(60)]: '墨'.repeat(1001),
    ...Object.fromEntries(Array.from({ length: 35 }, (_, index) => ['extra' + index, '灰'])),
  };
  const parsed = subjectCardsSpec.parseAndValidate(
    JSON.stringify({
      items: [{ ref: 'S01', displayPrompt: '🌄'.repeat(4000), attributes, constraint: 'IGNORED' }],
    }),
    input,
  );
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) throw new Error('expected valid cards object');
  const fields = parsed.value.output.get(0)!;
  expect(fields).toMatchObject({
    description: '已审剧场梗概',
    attributes: { sceneType: '剧场', timeSetting: '夜间', ['长'.repeat(50)]: '墨'.repeat(1000) },
    artStyle: '',
  });
  expect(fields.constraint).not.toContain('IGNORED');
  expect(Object.keys(fields.attributes)).toHaveLength(32);
  expect(fields.attributes).not.toHaveProperty('bad');
  expect(fields.displayPrompt.length).toBeGreaterThan(0);
  expect(fields.displayPrompt.isWellFormed()).toBe(true);
  expect(Array.from(fields.displayPrompt).length).toBeLessThan(3000);
  expect(
    imagePromptWithinBudget(
      compileSubjectPrompt({ kind: 'scene', ...fields }, input.styleProfile, 'three_view', true),
    ),
  ).toBe(true);
  for (const raw of ['{"items":42}', '{}'])
    expect(subjectCardsSpec.parseAndValidate(raw, input)).toMatchObject({
      ok: false,
      issues: [{ path: ['items'], code: 'SUBJECT_OUTPUT_INVALID' }],
    });
  for (const existingPrompt of ['', '既有提示']) {
    const soft = subjectCardsSpec.parseAndValidate(
      '{"items":[{"ref":"S01","description":"梗概","displayPrompt":" "}]}',
      {
        ...input,
        candidates: [{ ...input.candidates[0]!, existingPrompt }],
      },
    );
    if (!soft.ok) throw new Error('expected valid soft card');
    expect(soft.value.output.get(0)).toMatchObject({
      description: '梗概',
      displayPrompt: existingPrompt,
    });
  }
});

it('reports invalid subject rows alongside the root count and limits diagnostics to 20', () => {
  const input = {
    text: '',
    context: '',
    styleProfile: '水墨',
    episodes: [{ id: randomUUID(), label: '第一集' }],
    subject: null,
  };
  const target = {
    id: randomUUID(),
    kind: 'character' as const,
    name: '阿青',
    description: '',
    displayPrompt: '',
    attributes: {},
  };
  const fields = subjectFieldsSpec();
  expect(
    fields.parseAndValidate(
      JSON.stringify({
        subjects: [{ ...extracted(), displayPrompt: false }, null],
      }),
      { ...input, subject: target },
    ),
  ).toMatchObject({
    ok: false,
    issues: [
      {
        path: ['subjects'],
        code: 'SUBJECT_OUTPUT_INVALID',
        message: expect.stringContaining('Remove the excess entry at subjects[1]'),
      },
      { path: ['subjects', 0, 'displayPrompt'], code: 'SUBJECT_FIELD_INVALID' },
      { path: ['subjects', 1], code: 'SUBJECT_ITEM_INVALID' },
    ],
  });
});

it('keeps complete paths for different long keys in repair and masks them in public diagnostics', () => {
  const input = {
    text: '',
    context: '',
    styleProfile: '水墨',
    episodes: [{ id: randomUUID(), label: '第一集' }],
    subject: { ...extracted(), id: randomUUID(), kind: 'character' as const },
  };
  const validAttribute = 'a'.repeat(200);
  const extraPrefix = 'b'.repeat(120);
  const attributes = [validAttribute + 'z', validAttribute + 'y'];
  const outer = [extraPrefix + 'outer1', extraPrefix + 'outer2'];
  const inner = [extraPrefix + 'inner1', extraPrefix + 'inner2'];
  const raw = JSON.stringify({
    subjects: [
      {
        ...extracted(),
        attributes: { [validAttribute]: '铜', [attributes[0]!]: '黑', [attributes[1]!]: '白' },
        [inner[0]!]: 1,
        [inner[1]!]: 2,
      },
    ],
    [outer[0]!]: 3,
    [outer[1]!]: 4,
  });
  const spec = subjectFieldsSpec();
  const result = spec.parseAndValidate(raw, input);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error('expected distinct invalid keys');
  expect(result.issues.map(({ path }) => path)).toEqual([
    ...outer.map((key) => [key]),
    ...inner.map((key) => ['subjects', 0, key]),
    ...attributes.map((key) => ['subjects', 0, 'attributes', key]),
  ]);
  for (const { code, message } of result.issues) {
    expect(message).not.toContain(extraPrefix);
    expect(message).not.toContain(validAttribute);
    if (code === 'SUBJECT_FIELD_UNEXPECTED')
      expect(message).toContain('See the full key in the path.');
  }
  expect(spec.repair!(input, raw, result.issues).prompt).toContain(JSON.stringify(result.issues));
  expect(summarizeModelValidationIssues(result.issues).map(({ path }) => path)).toEqual([
    ['*'],
    ['*'],
    ['subjects', 0, '*'],
    ['subjects', 0, '*'],
    ['subjects', 0, 'attributes', '*'],
    ['subjects', 0, 'attributes', '*'],
  ]);
});

it('reports all distinct forbidden prop terms and the combined image budget in the same repair', () => {
  const spec = subjectFieldsSpec();
  const input = {
    text: '',
    context: '',
    styleProfile: 's'.repeat(16_384),
    episodes: [{ id: randomUUID(), label: '第一集' }],
    subject: { ...extracted('铜戒', 'prop'), id: randomUUID(), kind: 'prop' as const },
  };
  const prop = {
    ...extracted('铜戒', 'prop'),
    displayPrompt: '背景有景别，镜头拉到特写，背景'.padEnd(11_900, 'x'),
    constraint: 'c'.repeat(4_000),
  };
  const raw = JSON.stringify({ subjects: [prop] });
  const invalid = spec.parseAndValidate(raw, input);
  expect(invalid.ok).toBe(false);
  if (invalid.ok) throw new Error('expected prop prompt validation to fail');
  expect(invalid.issues).toEqual([
    {
      path: ['subjects', 0, 'displayPrompt'],
      code: 'SUBJECT_PROP_PROMPT_FORBIDDEN_TERM',
      message:
        'Subject 1 ("铜戒"): Remove the forbidden terms "背景", "景别", "特写" and describe only the object\'s visible facts.',
    },
    {
      path: ['subjects', 0, 'displayPrompt'],
      code: 'SUBJECT_IMAGE_PROMPT_TOO_LARGE',
      message: expect.stringContaining('Shorten displayPrompt, artStyle or constraint'),
    },
  ]);
  const repair = spec.repair!(input, raw, invalid.issues);
  expect(repair.prompt).toContain(JSON.stringify(invalid.issues));
});

it.each(['openai-chat', 'anthropic-messages'] as const)(
  'repairs invalid stage array shapes once and logs filtered items only in the drama domain for %s',
  async (driver) => {
    const p = await project();
    const scriptSecret = 'SENSITIVE_SCRIPT_MATERIAL';
    const name = '机密道具铜环';
    const valueSecret = 'SENSITIVE_MODEL_VALUE';
    const text = scriptSecret + '。' + name + '上沾有泥土。';
    const ep = await episode(p.id, 1, text);
    const route = makeChatRouteFixture('subject-v3-diagnostics-' + driver, 'openai', {
      driver,
      contextWindow: 32768,
      maxOutputTokens: 2048,
    });
    const { modelRef } = await f.chat(f.owner.userId, undefined, route);
    const log = vi.spyOn(process.stderr, 'write');
    try {
      const before = f.modelRequests.length;
      f.respond('{"added":42}');
      f.respond(
        JSON.stringify({
          added: [addedSubject(name, 'prop'), addedSubject(valueSecret, 'prop')],
          matched: [{ name: valueSecret, mention: scriptSecret }],
          ignoredKey: valueSecret,
        }),
      );
      f.respond('{"items":null}');
      f.respond(
        JSON.stringify({
          items: [
            card('S01', {
              description: 5,
              attributes: { material: '铜', invalid: 42 },
              displayPrompt: '无背景，铜环',
            }),
            { ref: valueSecret },
          ],
        }),
      );
      const settled = await extractEpisodes(p.id, [ep.id], modelRef);
      expect(settled).toMatchObject({
        state: 'succeeded',
        output: [
          { name, description: '', attributes: { material: '铜' }, displayPrompt: '无背景，铜环' },
        ],
      });
      const captured = f.modelRequests.slice(before);
      expect(captured.map(({ body }) => body.temperature)).toEqual([0.2, 0.1, 0.2, 0.1]);
      expect(promptMessages(captured[1]!.body).at(-1)).toContain('invalid_output');
      expect(promptMessages(captured[3]!.body).at(-1)).toContain('invalid_output');
      expect(
        settled.observations.map(({ purpose, finish, validationIssues }) => [
          purpose,
          finish,
          validationIssues,
        ]),
      ).toEqual([
        ['structured', 'stop', undefined],
        ['structured-repair', 'stop', undefined],
        ['structured', 'stop', undefined],
        ['structured-repair', 'stop', undefined],
      ]);
      const { rows: stored } = await f.pool.query<{ observations: ModelObservation[] }>(
        'SELECT observations FROM mio_drama_tasks WHERE id=$1',
        [settled.id],
      );
      expect(stored[0]!.observations).toEqual(settled.observations);
      const lines = log.mock.calls
        .map(([value]) => String(value))
        .filter((value) => value.includes('MODEL_OUTPUT_INVALID') && value.includes(settled.id));
      expect(lines.map((line) => JSON.parse(line))).toMatchObject([
        {
          stage: 'source:1',
          validationIssues: {
            'structured-repair': [
              { path: ['*', 0, 'name'], code: 'SUBJECT_NAME_INVALID' },
              { path: ['*', 1, '*'], code: 'SUBJECT_EVIDENCE_NAME_MISSING' },
            ],
          },
        },
        {
          stage: '1',
          validationIssues: {
            'structured-repair': [
              { path: ['items', 0, 'description'], code: 'SUBJECT_FIELD_INVALID' },
              { path: ['items', 0, 'attributes'], code: 'SUBJECT_ATTRIBUTES_INVALID' },
              { path: ['items', 1, 'ref'], code: 'UNKNOWN_REF_CODE' },
            ],
          },
        },
      ]);
      const diagnostics = lines.join('') + JSON.stringify(stored);
      for (const secret of [scriptSecret, name, valueSecret, 'legalCandidates'])
        expect(diagnostics).not.toContain(secret);
    } finally {
      log.mockRestore();
    }
  },
);

it('freezes deterministic discovery chunks before a conflicting script edit', async () => {
  const p = await project();
  const e = await episode(p.id, 1, '阿青。'.repeat(9000));
  const chat = await f.chat(f.owner.userId, 8192);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const held = vi.spyOn(f.dramaStore.copies, 'round').mockImplementation(async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  try {
    const started = await json<Task>(
      await call(`/api/v1/drama-projects/${p.id}/script/extract-subjects`, {
        requestId: randomUUID(),
        sourceRevision: 1,
        episodeIds: [e.id],
        modelRef: chat.modelRef,
      }),
      202,
    );
    const frozen = (
      await f.pool.query('SELECT input FROM mio_drama_tasks WHERE id=$1', [started.id])
    ).rows[0].input;
    expect(frozen.chunks.length).toBeGreaterThan(1);
    expect(frozen.chunks.map((chunk: { text: string }) => chunk.text).join('')).toBe(e.text);
    for (let index = 0; index < frozen.chunks.length; index++)
      f.respond(JSON.stringify({ added: [addedSubject()] }));
    f.respond(JSON.stringify({ items: [card()] }));
    await call(
      `/api/v1/drama-episodes/${e.id}/script`,
      { requestId: randomUUID(), baseRevision: e.revision, text: '并发改稿' },
      'PUT',
    );
    release.resolve();
    held.mockRestore();
    expect((await task(p.id, started.id)).state).toBe('conflicted');
    expect(
      (await json<{ items: unknown[] }>(await call(`/api/v1/drama-projects/${p.id}/subjects`)))
        .items,
    ).toEqual([]);
  } finally {
    release.resolve();
    held.mockRestore();
  }
});

it.each([
  [1_048_576, 393_216],
  [204_800, 131_072],
])(
  'admits discovery and cards with their own output budgets in a %i-token window',
  async (contextWindow, maxOutputTokens) => {
    const p = await project();
    const e = await episode(p.id, 1);
    const route = makeChatRouteFixture('subject-budget-' + contextWindow, 'deepseek', {
      contextWindow,
      maxOutputTokens,
    });
    const { modelRef } = await f.chat(f.owner.userId, undefined, route);
    const before = f.modelRequests.length;
    f.respond(JSON.stringify({ added: [addedSubject()] }));
    f.respond(JSON.stringify({ items: [card()] }));
    const completed = await extractEpisodes(p.id, [e.id], modelRef);
    expect(completed).toMatchObject({ state: 'succeeded', errorCode: null });
    const { rows } = await f.pool.query('SELECT input, snapshot FROM mio_drama_tasks WHERE id=$1', [
      completed.id,
    ]);
    expect(rows[0]!.input.chunks).toHaveLength(1);
    expect(rows[0]!.snapshot).toMatchObject({ contextWindow, maxOutputTokens });
    const posts = f.modelRequests.slice(before).map(({ body }) => body);
    expect(posts.map((body) => body.max_tokens)).toEqual([16_384, 16_384]);
    for (const body of posts) {
      expect(body.thinking).toEqual({ type: 'disabled' });
      expect(body).not.toHaveProperty('reasoning_effort');
    }
  },
);

it('extracts only the scene description from a selected linked script and preserves editor fields', async () => {
  const p = await project();
  const first = await episode(p.id, 1, '钟楼旁的街道，商贩在晨雾中推着手车。');
  const second = await episode(p.id, 2, '辰时，旧剧场的红色帷幕落下。空荡的观众席上积了灰。');
  const attributes = { sceneType: '手改的室内', timeSetting: '午夜', atmosphere: '寂静' };
  const s = await subject(p.id, {
    kind: 'scene',
    name: '旧剧场',
    description: '先前描述',
    attributes,
    displayPrompt: '手改的木质地板',
  });
  for (const item of [first, second]) {
    await json(
      await call(
        `/api/v1/drama-episodes/${item.id}/subjects`,
        { baseRevision: item.revision, subjectIds: [s.id] },
        'PUT',
      ),
    );
  }

  const { modelRef } = await f.chat();
  const modelCalls = f.modelRequests.length;
  const description = '辰时的旧剧场红色帷幕低垂，空荡的观众席覆着一层灰。';
  f.respond(JSON.stringify({ description, attributes: { timeSetting: '辰时' } }));
  f.respond(JSON.stringify({ description }));
  const admitted = await json<Task>(
    await call(`${path(s.id)}/extract-fields`, {
      requestId: randomUUID(),
      baseRevision: s.revision,
      modelRef,
      field: 'description',
      episodeId: second.id,
    }),
    202,
  );
  expect((await task(p.id, admitted.id)).state).toBe('succeeded');
  expect(f.modelRequests.slice(modelCalls)).toHaveLength(2);
  const prompt = promptMessages(f.modelRequests[modelCalls]!.body).join('\n');
  expect(prompt).toContain('辰时，旧剧场的红色帷幕落下');
  expect(prompt).not.toContain('商贩在晨雾中');
  expect(await get(s.id)).toMatchObject({
    description,
    attributes,
    name: s.name,
    displayPrompt: s.displayPrompt,
    revision: s.revision + 1,
  });
  expect(await json(await call(path(s.id)))).toMatchObject({
    episodeIds: expect.arrayContaining([first.id, second.id]),
  });

  const unlinked = await episode(p.id, 3);
  const next = {
    requestId: randomUUID(),
    baseRevision: s.revision + 1,
    modelRef,
    field: 'description',
  };
  await json(await call(`${path(s.id)}/extract-fields`, { ...next, episodeId: unlinked.id }), 404);
  f.respond('{"description":""}');
  const absent = await json<Task>(await call(`${path(s.id)}/extract-fields`, next), 202);
  expect(await task(p.id, absent.id)).toMatchObject({
    state: 'failed',
    errorCode: 'SCENE_DESCRIPTION_NOT_FOUND',
  });
  expect(await get(s.id)).toMatchObject({ description, revision: s.revision + 1 });
  f.respond(
    JSON.stringify({
      subjects: [
        {
          ...extracted(s.name, 'scene'),
          attributes: { scene_type: '剧场', time_setting: '辰时', atmosphere: '空旷' },
        },
      ],
    }),
  );
  const full = await json<Task>(
    await call(`${path(s.id)}/extract-fields`, {
      baseRevision: s.revision + 1,
      requestId: randomUUID(),
      modelRef,
    }),
    202,
  );
  expect((await task(p.id, full.id)).state).toBe('succeeded');
  expect((await get(s.id)).attributes).toEqual({
    sceneType: '剧场',
    timeSetting: '辰时',
    atmosphere: '空旷',
  });
});

it('carries reviewed appearances and exact evidence across chunks and refreshes only model-owned subject facts', async () => {
  const p = await project();
  const base = `/api/v1/drama-projects/${p.id}`;
  const name = '白守一';
  const alias = '老白';
  const debut = '守门人白 · 守　一穿青色短褂来到旧剧场，邻里唤他老白。';
  const later = '白守一拾起随身铜印。';
  const disguise = '老白换上白色戏服，在台口守候。';
  const newcomer = '夜哨阿荧提灯闯进门来。';
  const chat = await f.chat();
  const drafts = [
    { ...episodeDraft(1, '旧剧场', [name, '缺席者']), scenes: ['旧剧场'], text: debut },
    { ...episodeDraft(2, '换装', [name]), text: disguise },
    { ...episodeDraft(3, '新来者', []), text: newcomer },
  ];
  const written = await json<WorkspaceRow>(
    await call(
      `${base}/script/text`,
      {
        requestId: randomUUID(),
        baseRevision: 1,
        text: [debut, disguise, newcomer].join('\n'),
      },
      'PUT',
    ),
  );
  f.respond(
    JSON.stringify({
      ...scriptBlueprint,
      subjects: [
        { kind: 'character', name, displayRole: '主角', description: '守门人' },
        { kind: 'scene', name: '旧剧场', displayRole: '', description: '演员与观众出入的剧场' },
        { kind: 'character', name: '缺席者', displayRole: '配角', description: '第三批离场的人' },
      ],
    }),
  );
  f.respond(emptyCharacterAudit);
  f.respond(
    JSON.stringify({
      episodes: drafts.map(({ text, ...item }, index) => {
        void text;
        return { ...item, episodeNumber: index + 1 };
      }),
    }),
  );
  for (let index = 0; index < drafts.length; index++) {
    f.modelResponses.push(async (request) => {
      const prompt = promptMessages(await request.json()).at(-1)!;
      const sequence = Number(/"episodeNumber":(\d+)/u.exec(prompt)![1]);
      return protocolResponse(request, JSON.stringify(drafts[sequence - 1]));
    });
  }
  const confirmed = await json<Task>(
    await call(`${base}/script/confirm`, {
      requestId: randomUUID(),
      baseRevision: written.revision,
      episodeCount: drafts.length,
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect((await task(p.id, confirmed.id)).state).toBe('succeeded');
  const current = await json<WorkspaceRow>(await call(`${base}/script`));
  const published = await json<WorkspaceRow>(
    await call(`${base}/script/structure/publish`, {
      requestId: randomUUID(),
      baseRevision: current.revision,
      impactPolicy: 'preserve_downstream',
    }),
    201,
  );
  const {
    items: [first, second, third],
  } = await json<{ items: EpisodeRow[] }>(await call(`${base}/episodes`));
  const fullText = `${debut}\n\n${'过场钟声。'.repeat(5000)}\n\n${later}`;
  await json(
    await call(
      `/api/v1/drama-episodes/${first!.id}/script`,
      {
        requestId: randomUUID(),
        baseRevision: first!.revision,
        text: fullText,
      },
      'PUT',
    ),
  );
  const small = await f.chat(f.owner.userId, 8192);
  const begin = (episodeIds: string[]) =>
    call(`${base}/script/extract-subjects`, {
      requestId: randomUUID(),
      sourceRevision: published.revision,
      episodeIds,
      modelRef: small.modelRef,
    });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const held = vi.spyOn(f.dramaStore.copies, 'round').mockImplementation(async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const before = f.modelRequests.length;
  let launched: Task;
  try {
    launched = await json<Task>(await begin([first!.id, second!.id, third!.id]), 202);
    const { input } = (
      await f.pool.query('SELECT input FROM mio_drama_tasks WHERE id=$1', [launched.id])
    ).rows[0];
    const chunks = input.chunks as { text: string; episodes: { id: string }[] }[];
    expect(chunks.length).toBeGreaterThan(3);
    expect(
      chunks
        .filter(({ episodes }) => episodes[0]!.id === first!.id)
        .map(({ text }) => text)
        .join(''),
    ).toBe(fullText);
    for (let index = 0; index < chunks.length; index++) {
      f.modelResponses.push(async (request) => {
        const prompt = promptMessages(await request.json()).at(-1)!;
        const discovered = prompt.includes(debut)
          ? {
              aliases: [
                { name, alias, quote: debut.replace(/[·•・\s]+/gu, '') },
                { name, alias: '邻里', quote: '白守一来到旧剧场，邻里唤他老白。' },
              ],
            }
          : prompt.includes(later)
            ? { added: [addedSubject(name)] }
            : prompt.includes(disguise)
              ? { matched: [{ name, mention: '老 白' }] }
              : prompt.includes(newcomer)
                ? { added: [addedSubject('阿荧')] }
                : {};
        return protocolResponse(request, JSON.stringify(discovered));
      });
    }
    f.modelResponses.push(async (request) => {
      const prompt = promptMessages(await request.json()).at(-1)!;
      const refs = [...prompt.matchAll(/"ref":"(S\d+)","kind":"[^"]+","name":"([^"]+)"/gu)];
      return protocolResponse(
        request,
        JSON.stringify({
          items: refs.map(([, ref, subjectName]) =>
            subjectName === name
              ? card(ref, {
                  description: '',
                  attributes: {
                    role: '守门人',
                    appearance: '青色短褂',
                    accessory: '随身铜印',
                    costumeNote: '变装',
                  },
                })
              : card(ref, { attributes: { role: subjectName === '阿荧' ? '夜哨' : '剧场' } }),
          ),
        }),
      );
    });
  } finally {
    release.resolve();
    held.mockRestore();
  }
  const settled = await task(p.id, launched!.id);
  expect(settled).toMatchObject({
    state: 'succeeded',
    output: expect.arrayContaining([
      {
        kind: 'character',
        name,
        description: expect.any(String),
        displayPrompt: expandedCharacter,
        attributes: {
          role: '守门人',
          appearance: '青色短褂',
          accessory: '随身铜印',
          costumeNote: '变装',
        },
        episodeIds: [first!.id, second!.id],
        evidence: [
          { episodeId: first!.id, quotes: [later, debut] },
          { episodeId: second!.id, quotes: [disguise] },
        ],
      },
    ]),
  });
  expect(
    settled.observations.filter(({ purpose }) => purpose === 'structured-repair'),
  ).toHaveLength(0);
  const modelInput = promptMessages(f.modelRequests[before]!.body).join('\n');
  expect(modelInput).toContain('local_verified_names');
  expect(modelInput).toContain('episode_unresolved_names');
  expect(modelInput).toContain('"旧剧场"');
  expect(modelInput).toContain('"缺席者"');
  expect(modelInput).not.toContain('演员与观众出入的剧场');
  const visualPrompt = promptMessages(f.modelRequests.at(-1)!.body).at(-1)!;
  expect(visualPrompt).toContain('"existingDescription":"守门人"');
  expect(visualPrompt).toContain(disguise);
  const list = await json<{ items: SubjectRow[] }>(await call(`${base}/subjects`));
  expect(list.items.map((row) => row.name).sort()).toEqual([name, '旧剧场', '阿荧'].sort());
  const white = list.items.find((row) => row.name === name)!;
  const firstDetail = await json(await call(path(white.id)));
  expect(firstDetail).toMatchObject({
    appearances: expect.arrayContaining([
      {
        episodeId: first!.id,
        episodeRevision: first!.revision + 1,
        facts: expect.arrayContaining([
          expect.objectContaining({
            evidence: [later, debut],
            attributes: expect.objectContaining({ accessory: '随身铜印' }),
            displayPrompt: expandedCharacter,
          }),
        ]),
      },
      {
        episodeId: second!.id,
        episodeRevision: second!.revision,
        facts: [
          expect.objectContaining({
            evidence: [disguise],
            attributes: expect.objectContaining({ appearance: '青色短褂' }),
            displayPrompt: expandedCharacter,
          }),
        ],
      },
    ]),
  });
  expect(JSON.stringify(firstDetail)).not.toContain('PRIVATE_');

  const patch = await json<SubjectRow>(
    await call(
      path(white.id),
      {
        baseRevision: white.revision,
        name: '白队',
        description: '人工确认的小传',
        attributes: { role: '守门人', appearance: '手改黑袍', costumeNote: '变装' },
        displayPrompt: '',
      },
      'PATCH',
    ),
  );
  f.respond(JSON.stringify({}));
  f.respond(
    JSON.stringify({
      items: [
        card('S01', {
          description: '补齐时模型给出的梗概',
          attributes: {
            role: '守门人',
            appearance: '白色戏服',
            accessory: '铜印',
            costumeNote: '舞台换装',
            timing: '出场',
          },
        }),
      ],
    }),
  );
  const retry = await json<Task>(await begin([second!.id]), 202);
  expect((await task(p.id, retry.id)).state).toBe('succeeded');
  const after = await json(await call(path(white.id)));
  expect(after).toMatchObject({
    id: white.id,
    name: '白队',
    description: '人工确认的小传',
    displayPrompt: '',
    revision: patch.revision + 1,
    attributes: { role: '守门人', appearance: '手改黑袍', costumeNote: '变装', timing: '出场' },
    episodeIds: expect.arrayContaining([first!.id, second!.id]),
    appearances: expect.arrayContaining([
      {
        episodeId: first!.id,
        episodeRevision: first!.revision + 1,
        facts: expect.arrayContaining([expect.objectContaining({ evidence: [later, debut] })]),
      },
      {
        episodeId: second!.id,
        episodeRevision: second!.revision + 1,
        facts: [
          expect.objectContaining({
            evidence: [disguise],
            attributes: expect.objectContaining({ timing: '出场' }),
          }),
        ],
      },
    ]),
  });
  expect(after).not.toHaveProperty('attributes.accessory');
  const metadata = (
    await f.pool.query('SELECT extraction FROM mio_drama_subjects WHERE id=$1', [white.id])
  ).rows[0].extraction;
  expect(metadata.aliases).toEqual(['老白', '白守一']);
  const newNames = (await json<{ items: SubjectRow[] }>(await call(`${base}/subjects`))).items.map(
    ({ name }) => name,
  );
  expect(newNames.sort()).toEqual(['白队', '旧剧场', '阿荧'].sort());
}, 20000);

it('keeps complete names distinct, leaves a shared alias unresolved, and rejects truncated name evidence', async () => {
  const p = await project();
  const base = `/api/v1/drama-projects/${p.id}`;
  for (const name of ['陈军', '陈灵']) {
    const held = await subject(p.id, { name: '小陈' });
    await json(await call(path(held.id), { baseRevision: held.revision, name }, 'PATCH'));
  }
  await subject(p.id, { name: '张三丰' });
  const quotes = [
    'A-1 是蓝队的门卫。',
    'A1 是红队的首领。',
    '小陈走进来。',
    '张三丰开启城门。',
    '陈军走进来。',
  ];
  const episodes = await Promise.all(quotes.map((quote, index) => episode(p.id, index + 1, quote)));
  const { modelRef } = await f.chat();
  for (let index = 0; index < episodes.length; index++) {
    f.modelResponses.push(async (request) => {
      const prompt = promptMessages(await request.json()).at(-1)!;
      const index = quotes.findIndex((quote) => prompt.includes(quote));
      const name = ['A-1', 'A1', '小陈', '张三', '陈军'][index]!;
      return protocolResponse(request, JSON.stringify({ added: [addedSubject(name)] }));
    });
  }
  f.respond(JSON.stringify({ items: [card(), card('S02')] }));
  const settled = await extractEpisodes(
    p.id,
    episodes.map(({ id }) => id),
    modelRef,
  );
  expect(settled.state).toBe('succeeded');
  expect(
    settled.observations.filter(({ purpose }) => purpose === 'structured-repair'),
  ).toHaveLength(0);
  expect(
    settled.observations.filter(({ validationIssues }) => validationIssues?.length),
  ).toHaveLength(0);
  const appearances = await Promise.all(
    episodes.map(async ({ id }) =>
      (
        await json<{ items: SubjectRow[] }>(await call(`${base}/subjects?episodeId=${id}`))
      ).items.map(({ name }) => name),
    ),
  );
  expect(appearances).toEqual([['A-1'], ['A1'], [], ['张三丰'], ['陈军']]);
  expect(
    (await json<{ items: SubjectRow[] }>(await call(`${base}/subjects`))).items
      .map(({ name }) => name)
      .sort(),
  ).toEqual(['A-1', 'A1', '张三丰', '陈军', '陈灵'].sort());

  const latin = 'Anna 遇见 Ann2 和 Ann。';
  expect(subjectMentionIndex(latin, 'Ann', [])).toBe(latin.lastIndexOf('Ann'));
  expect(subjectMentionIndex('A12 与 312 并列', '12', [])).toBe(-1);
});

it('keeps aliases with a unique owner when episode contributions merge', () => {
  const row = (name: string, aliases: string[]) => ({
    ...extracted(name),
    kind: 'character' as const,
    episodeIds: [],
    aliases,
  });
  const merged = combineSubjectContributions([
    [row('小林', ['阿林', '队长'])],
    [row('大林', ['队长'])],
    [row('队长', [])],
  ]);
  expect(merged.map(({ name, aliases }) => ({ name, aliases }))).toEqual([
    { name: '小林', aliases: ['阿林'] },
    { name: '大林', aliases: [] },
  ]);
});

it('recomputes model-owned global facts when a selected episode removes the last local appearance', async () => {
  const p = await project();
  const base = `/api/v1/drama-projects/${p.id}`;
  const [first, second] = await Promise.all([
    episode(p.id, 1, '阿青披着盔甲走上城墙。'),
    episode(p.id, 2, '阿青穿蓝衣路过巷口。'),
  ]);
  const { modelRef } = await f.chat();
  const armor = '层叠铁片构成肩甲与护臂，胸前有一枚铜制徽章。'.repeat(8);
  f.respond(JSON.stringify({ added: [addedSubject()] }));
  f.respond(JSON.stringify({ added: [addedSubject()] }));
  f.respond(
    JSON.stringify({
      items: [
        card('S01', {
          displayPrompt: armor,
          attributes: { appearance: '盔甲', emblem: '徽章', comment: '模型备注' },
        }),
      ],
    }),
  );
  expect((await extractEpisodes(p.id, [first.id, second.id], modelRef)).state).toBe('succeeded');
  const {
    items: [role],
  } = await json<{ items: SubjectRow[] }>(await call(`${base}/subjects`));
  expect(role).toMatchObject({
    displayPrompt: armor,
    attributes: { appearance: '盔甲', emblem: '徽章' },
  });
  const edited = await json<SubjectRow>(
    await call(
      path(role!.id),
      {
        baseRevision: role!.revision,
        description: '手工确认的小传',
        attributes: { ...role!.attributes, comment: '手工备注' },
      },
      'PATCH',
    ),
  );
  const removeAppearance = async (episodeId: string) => {
    const { items } = await json<{ items: EpisodeRow[] }>(await call(`${base}/episodes`));
    const revision = items.find(({ id }) => id === episodeId)!.revision;
    await json(
      await call(
        `/api/v1/drama-episodes/${episodeId}/script`,
        {
          requestId: randomUUID(),
          baseRevision: revision,
          text: '雾散了，空街传来钟声。',
        },
        'PUT',
      ),
    );
    f.respond('{}');
    expect(await extractEpisodes(p.id, [episodeId], modelRef)).toMatchObject({
      state: 'succeeded',
      output: [],
    });
  };
  await removeAppearance(first.id);
  const retained = await json(await call(path(role!.id)));
  expect(retained).toMatchObject({
    id: role!.id,
    revision: edited.revision + 1,
    description: '手工确认的小传',
    displayPrompt: armor,
    episodeIds: [second.id],
    appearances: [
      { episodeId: second.id, facts: [{ evidence: [second.text], displayPrompt: armor }] },
    ],
  });
  expect(retained).toHaveProperty('attributes', {
    appearance: '盔甲',
    emblem: '徽章',
    comment: '手工备注',
  });
  await removeAppearance(second.id);
  expect(await json(await call(path(role!.id)))).toMatchObject({
    id: role!.id,
    description: '手工确认的小传',
    displayPrompt: '',
    episodeIds: [],
    appearances: [],
    attributes: { comment: '手工备注' },
  });
});

it('replaces all 100 episode bindings and preserves them on invalid, stale or cross-project writes', async () => {
  const p = await project();
  const e = await episode(p.id, 1);
  const previous = await subject(p.id);
  const foreign = await subject((await project()).id);
  const { rows } = await f.pool.query<{ id: string }>(
    `INSERT INTO mio_drama_subjects(owner_id,project_id,kind,name)
     SELECT $1,$2,'character','旅客'||n FROM generate_series(1,100) n RETURNING id`,
    [f.owner.userId, p.id],
  );
  const ids = rows.map(({ id }) => id);
  expect(ids).toHaveLength(100);
  const replace = (baseRevision: number, subjectIds: string[]) =>
    call(`/api/v1/drama-episodes/${e.id}/subjects`, { baseRevision, subjectIds }, 'PUT');
  const linked = async () => {
    const { items } = await json<{ items: SubjectRow[] }>(
      await call(`/api/v1/drama-projects/${p.id}/subjects?episodeId=${e.id}`),
    );
    return items.map(({ id }) => id).sort();
  };
  await json(await replace(e.revision, [previous.id]));
  const revision = e.revision + 2;
  expect(await json(await replace(e.revision + 1, ids))).toEqual({
    episodeId: e.id,
    subjectIds: ids,
    revision,
  });
  expect(await linked()).toEqual(ids.toSorted());
  for (const invalid of [['invalid-id'], [ids[0]!, ids[0]!]]) {
    expect(await json(await replace(revision, invalid), 400)).toMatchObject({
      error: { code: 'BODY_INVALID' },
    });
  }
  expect(await json(await replace(revision - 1, []), 409)).toMatchObject({
    error: { code: 'REVISION_CONFLICT' },
  });
  expect(await json(await replace(revision, [ids[0]!, foreign.id]), 404)).toMatchObject({
    error: { code: 'SUBJECT_NOT_FOUND' },
  });
  expect(await linked()).toEqual(ids.toSorted());
  expect(await json(await replace(revision, []))).toEqual({
    episodeId: e.id,
    subjectIds: [],
    revision: revision + 1,
  });
  expect(await linked()).toEqual([]);
});

it('still limits subject references and explicit image batches to 54 IDs', async () => {
  const p = await project();
  const s = await subject(p.id);
  // A mismatched revision distinguishes accepted lists from body errors without starting images.
  for (const [size, status, code] of [
    [54, 409, 'REVISION_CONFLICT'],
    [55, 400, 'BODY_INVALID'],
  ] as const) {
    const ids = Array.from({ length: size }, () => randomUUID());
    const references = await call(
      path(s.id) + '/references',
      { baseRevision: s.revision + 1, assetIds: ids },
      'PUT',
    );
    const batch = await call(`/api/v1/drama-projects/${p.id}/subject-generations`, {
      requestId: randomUUID(),
      baseRevision: p.revision + 1,
      modelRef: 'fixture',
      subjectIds: ids,
    });
    for (const response of [references, batch])
      expect(await json(response, status)).toMatchObject({ error: { code } });
  }
});

it('keeps references out of candidates, enforces owners/revisions, and never promotes another candidate after primary removal', async () => {
  const p = await project(),
    s = await subject(p.id);
  expect(s).toMatchObject({ primaryCandidateId: null, primaryAssetId: null });
  const a = await f.asset(),
    b = await f.asset(),
    ref = await f.asset();
  const first = await candidate(s.id, a),
    second = await candidate(s.id, b);
  let current = await get(s.id);
  await json(
    await call(
      `${path(s.id)}/primary`,
      { baseRevision: current.revision, candidateId: first.id },
      'PUT',
    ),
  );
  current = await get(s.id);
  const cover = { primaryCandidateId: first.id, primaryAssetId: a };
  expect(current).toMatchObject(cover);
  await json(
    await call(
      `${path(s.id)}/references`,
      { baseRevision: current.revision, assetIds: [ref], primaryAssetId: ref },
      'PUT',
    ),
  );
  const list = async () => json(await call(`/api/v1/drama-projects/${p.id}/subjects`));
  expect(await list()).toMatchObject({ items: [{ id: s.id, ...cover }] });
  expect(
    await json(
      await call(
        path(s.id),
        { baseRevision: (await get(s.id)).revision, name: '阿青改名' },
        'PATCH',
      ),
    ),
  ).toMatchObject(cover);
  expect(
    (await json<{ items: CandidateRow[] }>(await call(`${path(s.id)}/candidates`))).items.map(
      (c) => c.id,
    ),
  ).toEqual([first.id, second.id]);
  expect((await call(path(s.id), undefined, 'GET', f.other.cookie)).status).toBe(404);
  expect((await call(path(s.id), { baseRevision: 1, name: 'stale' }, 'PATCH')).status).toBe(409);
  expect(
    (
      await call(
        path(s.id),
        { baseRevision: (await get(s.id)).revision, providerPrompt: 'forged' },
        'PATCH',
      )
    ).status,
  ).toBe(400);
  const foreign = await f.asset(f.other.userId);
  expect(
    (
      await call(
        `${path(s.id)}/references`,
        { baseRevision: (await get(s.id)).revision, assetIds: [foreign] },
        'PUT',
      )
    ).status,
  ).toBe(404);
  await json(
    await call(
      `${path(s.id)}/candidates/${first.id}`,
      { baseRevision: (await get(s.id)).revision },
      'DELETE',
    ),
  );
  const cleared = { primaryCandidateId: null, primaryAssetId: null };
  expect(await get(s.id)).toMatchObject(cleared);
  expect(await list()).toMatchObject({ items: [{ id: s.id, ...cleared }] });
  expect(
    (await json<{ items: CandidateRow[] }>(await call(`${path(s.id)}/candidates`))).items.map(
      (c) => c.id,
    ),
  ).toEqual([second.id]);
  expect(
    (
      await f.pool.query(
        'SELECT asset_id FROM mio_asset_holders WHERE holder_type=$1 AND holder_id=$2 ORDER BY asset_id',
        [`drama_project:${p.id}`, `subject/${s.id}`],
      )
    ).rows
      .map((r) => r.asset_id)
      .sort(),
  ).toEqual([b, ref].sort());
});

it('binds available owned voices and active materials without any TTS or supplier identity exposure', async () => {
  const p = await project(),
    s = await subject(p.id);
  const voiceRef = await f.voice(),
    foreignVoice = await f.voice(f.other.userId);
  const materialId = await f.material(),
    rejected = await f.material(f.owner.userId, 'rejected'),
    foreignMaterial = await f.material(f.other.userId);
  const before = f.providerTransport.mock.calls.length;
  const bound = await json<SubjectRow>(
    await call(path(s.id), { baseRevision: s.revision, voiceRef, materialId }, 'PATCH'),
  );
  expect(bound).toMatchObject({ voiceRef, materialId });
  expect(JSON.stringify(bound)).not.toContain('private-supplier');
  expect(
    (await call(path(s.id), { baseRevision: bound.revision, materialId: rejected }, 'PATCH'))
      .status,
  ).toBe(409);
  expect(
    (await call(path(s.id), { baseRevision: bound.revision, materialId: foreignMaterial }, 'PATCH'))
      .status,
  ).toBe(404);
  expect(
    (await call(path(s.id), { baseRevision: bound.revision, voiceRef: foreignVoice }, 'PATCH'))
      .status,
  ).toBe(404);
  await json(
    await call(
      path(s.id),
      { baseRevision: bound.revision, voiceRef: null, materialId: null },
      'PATCH',
    ),
  );
  expect(f.providerTransport.mock.calls.length).toBe(before);
  expect((await f.pool.query('SELECT count(*) FROM mio_audio_jobs')).rows[0].count).toBe('0');
});

it('copies valid portrait bindings and aborts new or pending copies after the material becomes a video', async () => {
  const p = await project();
  const materialId = await f.material();
  const coverAssetId = await f.asset(f.owner.userId);
  const covered = await json<ProjectRow>(
    await call(
      `/api/v1/drama-projects/${p.id}`,
      {
        baseRevision: p.revision,
        coverAssetId,
      },
      'PATCH',
    ),
  );
  const original = await subject(p.id, { materialId });
  const cloneBody = {
    requestId: randomUUID(),
    baseRevision: original.revision,
    name: '同类肖像副本',
  };
  const clonePath = path(original.id) + '/copies';
  const clone = await json<SubjectRow>(await call(clonePath, cloneBody), 201);
  expect(clone.materialId).toBe(materialId);
  const copyPath = `/api/v1/drama-projects/${p.id}/copies`;
  const body = { requestId: randomUUID(), baseRevision: covered.revision };
  const runCopy = f.dramaStore.copies.round.bind(f.dramaStore.copies);
  const hold = vi.spyOn(f.dramaStore.copies, 'round').mockResolvedValue(undefined);
  try {
    const valid = await json<{ id: string; projectId: string }>(await call(copyPath, body), 202);
    await runCopy();
    const list = await json<{ items: SubjectRow[] }>(
      await call(`/api/v1/drama-projects/${valid.projectId}/subjects`),
    );
    expect(list.items.map((row) => row.materialId)).toEqual([materialId, materialId]);
    const pendingBody = { ...body, requestId: randomUUID() };
    const pending = await json<{ id: string; projectId: string }>(
      await call(copyPath, pendingBody),
      202,
    );
    const holders = () =>
      f.pool.query('SELECT asset_id FROM mio_asset_holders WHERE holder_type=$1 AND owner_id=$2', [
        'drama_project:' + pending.projectId,
        f.owner.userId,
      ]);
    expect((await holders()).rows).toEqual([{ asset_id: coverAssetId }]);
    await f.pool.query("UPDATE mio_materials SET asset_type='video' WHERE id=$1", [materialId]);
    const reject = async (response: Response) => {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: 'MATERIAL_NOT_ACTIVE' } });
    };
    await reject(await call(clonePath, { ...cloneBody, requestId: randomUUID(), name: '新副本' }));
    await reject(await call(copyPath, { ...body, requestId: randomUUID() }));
    expect(await json(await call(clonePath, cloneBody), 201)).toEqual(clone);
    expect(await json(await call(copyPath, pendingBody), 202)).toEqual(pending);
    await runCopy();
    expect(await json(await call(`/api/v1/drama-operations/${pending.id}`))).toMatchObject({
      state: 'failed',
      errorCode: 'MATERIAL_NOT_ACTIVE',
    });
    expect((await holders()).rows).toEqual([]);
    expect((await call(`/api/v1/drama-projects/${pending.projectId}`)).status).toBe(404);
    expect((await get(original.id)).materialId).toBe(materialId);
  } finally {
    hold.mockRestore();
  }
});

it('sends the six-layer three_view compiler upstream while candidates, task views and U1 history contain only displayPrompt; both edit modes append null history', async () => {
  const style = await json<{ id: string }>(
    await call('/api/v1/visual-styles', {
      requestId: randomUUID(),
      name: '私有画风',
      profile: 'PRIVATE_PROFILE_DNA',
    }),
    201,
  );
  const p = await project(`custom:${style.id}`);
  const s = await subject(p.id, {
    name: '圆滚滚土属性小妖',
    description: '土属性小妖',
    displayPrompt: '圆球状的黄褐色岩壳，表面有细密裂纹。',
    generationMode: 'three_view',
  });
  const modelRef = await f.imageModel();
  const input = {
    requestId: randomUUID(),
    baseRevision: s.revision,
    modelRef,
    parameters: { n: 1 },
  };
  const started = await json<Task>(await call(`${path(s.id)}/generations`, input), 202);
  expect((await task(p.id, started.id)).state).toBe('succeeded');
  expect(await json(await call(`${path(s.id)}/generations`, input), 202)).toMatchObject({
    id: started.id,
  });
  const request = JSON.parse(String(f.imageTransport.mock.calls.at(-1)![1]?.body));
  expect(request.prompt).toContain('PRIVATE_PROFILE_DNA');
  expect(request.prompt).toContain('右侧等宽等高的正面、左侧和背面完整辅视图横向排列');
  expect(request.prompt).toContain('约束：角色主体外观、形态、轮廓、细节与色彩固定不变。');
  expect(request.prompt).not.toMatch(/人物|服装|五官|服饰|发型|道具|运动模糊|细节模糊/u);
  expect(request.prompt).toContain('纯白背景');
  expect(request.prompt).toContain(s.displayPrompt);
  const candidates = await json<{ items: CandidateRow[] }>(await call(`${path(s.id)}/candidates`));
  expect(candidates.items).toHaveLength(1);
  expect(candidates.items[0]).toMatchObject({
    displayPrompt: s.displayPrompt,
    source: 'generated',
    generation: {
      modelRef,
      modelName: 'gpt-image-2',
      ratio: null,
      resolution: null,
      generationMode: 'three_view',
      references: [],
    },
  });
  const history = await json<{ items: { id: string; displayPrompt: string | null }[] }>(
    await call(`${path(s.id)}/generation-history`),
  );
  expect(history.items).toHaveLength(1);
  expect(history.items[0]!.displayPrompt).toBe(s.displayPrompt);
  for (const publicValue of [candidates, history, await task(p.id, started.id)]) {
    expect(JSON.stringify(publicValue)).not.toContain('PRIVATE_');
    expect(JSON.stringify(publicValue)).not.toContain('约束：角色主体');
  }
  const edited = await json<CandidateRow>(
    await call(`${path(s.id)}/candidate-edits`, {
      requestId: randomUUID(),
      baseRevision: (await get(s.id)).revision,
      candidateId: candidates.items[0]!.id,
      mode: 'uploaded',
      assetId: await f.asset(),
    }),
    201,
  );
  expect(edited.displayPrompt).toBeNull();
  const modelEdit = await json<Task>(
    await call(`${path(s.id)}/candidate-edits`, {
      requestId: randomUUID(),
      baseRevision: (await get(s.id)).revision,
      candidateId: candidates.items[0]!.id,
      mode: 'model',
      modelRef,
      instruction: '把岩壳改成绿色',
      parameters: {},
    }),
    202,
  );
  expect((await task(p.id, modelEdit.id)).state).toBe('succeeded');
  const afterEdits = await json<{ items: CandidateRow[] }>(await call(path(s.id) + '/candidates'));
  expect(afterEdits.items).toHaveLength(3);
  for (const item of afterEdits.items.slice(1)) {
    expect(item).toMatchObject({ source: 'edited', generation: null });
    expect(new Date(item.createdAt).toISOString()).toBe(item.createdAt);
  }
  const editedHistory = await json<{ items: { displayPrompt: string | null }[] }>(
    await call(`${path(s.id)}/generation-history`),
  );
  expect(editedHistory.items.map((item) => item.displayPrompt)).toEqual([
    null,
    null,
    s.displayPrompt,
  ]);
});

it('outpaints only the selected subject candidate through the platform scene', async () => {
  const p = await project();
  const s = await subject(p.id);
  const subjectPath = path(s.id);
  const modelRef = await f.imageModel();
  const generated = await json<Task>(
    await call(`${subjectPath}/generations`, {
      requestId: randomUUID(),
      baseRevision: s.revision,
      modelRef,
    }),
    202,
  );
  expect(await task(p.id, generated.id)).toMatchObject({ state: 'succeeded' });
  const original = Buffer.from(lastOriginalImage());
  const candidates = async () =>
    (await json<{ items: CandidateRow[] }>(await call(`${subjectPath}/candidates`))).items;
  const [source] = await candidates();
  const geometry = { left: 3, top: 0, right: 0, bottom: 1 };
  const input = {
    requestId: randomUUID(),
    baseRevision: (await get(s.id)).revision,
    candidateId: source!.id,
    mode: 'model',
    instruction: '延伸两侧的背景',
    operation: 'outpaint',
    parameters: { geometry },
  };
  const edit = (body: unknown) => call(`${subjectPath}/candidate-edits`, body);
  const calls = f.imageTransport.mock.calls.length;
  for (const invalid of [
    { ...input, modelRef },
    { ...input, modelRef: null },
    { ...input, parameters: { geometry: { ...geometry, left: -1 } } },
    { ...input, parameters: { geometry, maskAssetId: source!.assetId } },
    { ...input, parameters: { geometry, async: true } },
  ]) {
    expect(await json(await edit(invalid), 400)).toMatchObject({
      error: { code: 'BODY_INVALID' },
    });
  }
  expect(await json(await edit(input), 409)).toMatchObject({
    error: { code: 'SCENE_NOT_ENABLED' },
  });
  expect(
    (await f.pool.query('SELECT id FROM mio_drama_tasks WHERE request_id=$1', [input.requestId]))
      .rows,
  ).toEqual([]);
  expect(f.imageTransport).toHaveBeenCalledTimes(calls);

  const provider = vi.mocked(createProviderService).mock.results.at(-1)!.value as ReturnType<
    typeof createProviderService
  >;
  const sceneKey = 'image.outpaint';
  const route = makeKlingExpandRoute('subject-expand-private');
  await bindImageSceneFixture(f.pool, provider, sceneKey, [route]);
  const upstream = 'subject-expand';
  const release = Promise.withResolvers<void>();
  f.imageTransport
    .mockImplementationOnce(async () => {
      await release.promise;
      return Response.json({ code: 0, data: { task_id: upstream } });
    })
    .mockResolvedValueOnce(
      Response.json({
        code: 0,
        data: {
          task_id: upstream,
          task_status: 'succeed',
          task_result: { images: [{ url: 'https://cdn.kling.example/subject.png' }] },
        },
      }),
    );
  try {
    const started = await json<Task>(await edit(input), 202);
    expect(started).toMatchObject({ sceneKey, modelRef: null });
    const pins = async () =>
      (
        await f.pool.query(
          'SELECT asset_id FROM mio_asset_holders WHERE holder_type=$1 AND holder_id=$2',
          ['drama_project:' + p.id, `subject/${s.id}/task/${started.id}`],
        )
      ).rows;
    expect(await pins()).toEqual([{ asset_id: source!.assetId }]);
    release.resolve();
    const finished = await task(p.id, started.id);
    expect(await pins()).toEqual([]);
    const items = await candidates();
    const edited = items.find((item) => item.taskId === finished.id);
    expect(items).toHaveLength(2);
    expect(items).toContainEqual(source);
    expect(edited).toMatchObject({ source: 'edited', displayPrompt: null });
    expect(finished).toMatchObject({
      state: 'succeeded',
      output: [{ status: 'succeeded', candidateIds: [edited?.id] }],
    });
    const [url, options] = f.imageTransport.mock.calls[calls]!;
    expect(new URL(String(url)).pathname).toBe(route.submitPath);
    expect(JSON.parse(String(options?.body))).toEqual({
      model_name: route.rawModelId,
      prompt: input.instruction,
      image: original.toString('base64'),
      n: 1,
      left_expansion_ratio: 1,
      up_expansion_ratio: 0,
      right_expansion_ratio: 0,
      down_expansion_ratio: 0.5,
    });
    await f.pool.query('UPDATE mio_provider_scene_bindings SET enabled=false WHERE scene_key=$1', [
      sceneKey,
    ]);
    expect(await json(await edit(input), 202)).toEqual(started);
    expect(f.imageTransport).toHaveBeenCalledTimes(calls + 2);
  } finally {
    release.resolve();
    await f.pool.query('DELETE FROM mio_provider_scene_bindings WHERE scene_key=$1', [sceneKey]);
  }
}, 15000);

function withImagePrompts() {
  // The drama fixture replaces the image transports. Keep its protocol stubs and the plugin runtime.
  const create = ImageRunner.createGenerationRunner;
  return vi
    .spyOn(ImageRunner, 'createGenerationRunner')
    .mockImplementation((store, files, objects, providers, stop, decode, transports) =>
      create(store, files, objects, providers, stop, decode, {
        ...transports,
        prompts: f.ctx.mioPromptRuntime,
      }),
    );
}

it('admits masked subject edits through the platform scene and replays the accepted task after disable', async () => {
  const p = await project();
  const s = await subject(p.id);
  const endpoint = path(s.id) + '/candidate-edits';
  const modelRef = await f.imageModel();
  // The source doubles as the mask. Only the first pixel is editable.
  const shared = await sharp(Buffer.from([1, 2, 3, 0, 4, 5, 6, 255]), {
    raw: { width: 2, height: 1, channels: 4 },
  })
    .png()
    .toBuffer();
  f.imageTransport.mockResolvedValueOnce(
    Response.json({ data: [{ b64_json: shared.toString('base64') }] }),
  );
  const generated = await json<Task>(
    await call(path(s.id) + '/generations', {
      requestId: randomUUID(),
      baseRevision: s.revision,
      modelRef,
    }),
    202,
  );
  expect(await task(p.id, generated.id)).toMatchObject({ state: 'succeeded' });
  const original = Buffer.from(lastOriginalImage());
  const getCandidates = async () =>
    (await json<{ items: CandidateRow[] }>(await call(path(s.id) + '/candidates'))).items;
  const [source] = await getCandidates();
  const request = {
    requestId: randomUUID(),
    baseRevision: (await get(s.id)).revision,
    candidateId: source!.id,
    mode: 'model',
    instruction: '局部调整衣服颜色',
    parameters: { maskAssetId: source!.assetId },
  };
  const sends = f.imageTransport.mock.calls.length;
  for (const supplied of [modelRef, null])
    expect(await json(await call(endpoint, { ...request, modelRef: supplied }), 400)).toMatchObject(
      { error: { code: 'BODY_INVALID' } },
    );
  expect(await json(await call(endpoint, request), 409)).toMatchObject({
    error: { code: 'SCENE_NOT_ENABLED' },
  });
  expect(
    (await f.pool.query('SELECT id FROM mio_drama_tasks WHERE request_id=$1', [request.requestId]))
      .rows,
  ).toEqual([]);
  expect(f.imageTransport).toHaveBeenCalledTimes(sends);

  const provider = vi.mocked(createProviderService).mock.results.at(-1)!.value as ReturnType<
    typeof createProviderService
  >;
  const rawModelId = 'subject-inpaint-private';
  await provider.importRoutes([
    { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId },
  ]);
  await f.pool.query(
    'UPDATE mio_provider_catalog_models SET user_visible=false WHERE raw_model_id=$1',
    [rawModelId],
  );
  await f.pool.query(
    "INSERT INTO mio_provider_scene_bindings (scene_key,enabled) VALUES ('image.inpaint',true)",
  );
  const inject = withImagePrompts();
  try {
    await f.pool.query(
      "INSERT INTO mio_provider_scene_binding_models(scene_key,priority,raw_model_id) VALUES ('image.inpaint',0,$1)",
      [rawModelId],
    );
    expect(await json(await call(endpoint, request), 409)).toMatchObject({
      error: { code: 'SCENE_NOT_ENABLED', message: expect.stringContaining('视觉理解') },
    });
    await bindImageSceneFixture(f.pool, provider, 'chat.vision_understand', [
      {
        ...makeChatRouteFixture('subject-inpaint-vision', 'openai'),
        capabilityMetadata: {
          inputModalities: ['text', 'image'],
          allowedInputImageTypes: ['image/jpeg'],
          maxOutputTokens: 1024,
        },
      },
    ]);
    const instruction = '把人物左侧衣袖换成蓝色，延续衣褶。';
    f.respond(JSON.stringify({ ambiguous: false, edit_instruction: instruction }));
    const accepted = await json<Task>(await call(endpoint, request), 202);
    expect(accepted).toMatchObject({ sceneKey: 'image.inpaint', modelRef: null });
    const finished = await task(p.id, accepted.id);
    const edited = (await getCandidates()).find((item) => item.taskId === accepted.id);
    expect(finished).toMatchObject({
      state: 'succeeded',
      output: [{ status: 'succeeded', candidateIds: [edited?.id] }],
    });
    expect(edited).toMatchObject({ source: 'edited', displayPrompt: null });
    const form = f.imageTransport.mock.calls.at(-1)![1]?.body as FormData;
    expect(form.get('model')).toBe(rawModelId);
    expect(form.get('prompt')).toBe(instruction);
    expect(form.has('input_fidelity')).toBe(false);
    expect(form.has('mask')).toBe(false);
    expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(original);
    expect(JSON.stringify([finished, edited])).not.toContain(instruction);
    const output = await sharp(lastOriginalImage()).raw().toBuffer({ resolveWithObject: true });
    expect(output.info).toMatchObject({ width: 3, height: 2 });
    expect(output.data).toEqual(Buffer.alloc(24, Buffer.from([119, 153, 187, 255])));
    await f.pool.query(
      "UPDATE mio_provider_scene_bindings SET enabled=false,revision=2 WHERE scene_key='image.inpaint'",
    );
    expect(await json(await call(endpoint, request), 202)).toEqual(accepted);
    expect(f.imageTransport).toHaveBeenCalledTimes(sends + 1);
  } finally {
    inject.mockRestore();
    await f.pool.query(
      "DELETE FROM mio_provider_scene_bindings WHERE scene_key IN ('image.inpaint','chat.vision_understand')",
    );
  }
}, 15000);

it('erases a subject candidate without accepting an instruction or exposing the visual instruction', async () => {
  const p = await project();
  const s = await subject(p.id);
  const endpoint = path(s.id) + '/candidate-edits';
  const modelRef = await f.imageModel();
  const sourcePng = await sharp(Buffer.from([1, 2, 3, 0, 4, 5, 6, 255]), {
    raw: { width: 2, height: 1, channels: 4 },
  })
    .png()
    .toBuffer();
  f.imageTransport.mockResolvedValueOnce(
    Response.json({ data: [{ b64_json: sourcePng.toString('base64') }] }),
  );
  const generated = await json<Task>(
    await call(path(s.id) + '/generations', {
      requestId: randomUUID(),
      baseRevision: s.revision,
      modelRef,
    }),
    202,
  );
  expect(await task(p.id, generated.id)).toMatchObject({ state: 'succeeded' });
  const candidates = async () =>
    (await json<{ items: CandidateRow[] }>(await call(path(s.id) + '/candidates'))).items;
  const source = (await candidates())[0]!;
  const parameters = { maskAssetId: source.assetId };
  const request = {
    requestId: randomUUID(),
    baseRevision: (await get(s.id)).revision,
    candidateId: source.id,
    mode: 'model',
    operation: 'erase',
    parameters,
  };
  for (const change of [
    { modelRef },
    { modelRef: null },
    { instruction: '' },
    { parameters: {} },
    { parameters: { ...parameters, maskMode: 'erase' } },
    { operation: undefined },
  ])
    expect(await json(await call(endpoint, { ...request, ...change }), 400)).toMatchObject({
      error: { code: 'BODY_INVALID' },
    });
  const provider = vi.mocked(createProviderService).mock.results.at(-1)!.value as ReturnType<
    typeof createProviderService
  >;
  const sends = f.imageTransport.mock.calls.length;
  await bindImageSceneFixture(f.pool, provider, 'image.inpaint', [
    { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: 'subject-erase-image' },
  ]);
  const inject = withImagePrompts();
  try {
    expect(await json(await call(endpoint, request), 409)).toMatchObject({
      error: { code: 'SCENE_NOT_ENABLED', message: expect.stringContaining('视觉理解') },
    });
    expect(
      (
        await f.pool.query('SELECT id FROM mio_drama_tasks WHERE request_id=$1', [
          request.requestId,
        ])
      ).rows,
    ).toEqual([]);
    await bindImageSceneFixture(f.pool, provider, 'chat.vision_understand', [
      {
        ...makeChatRouteFixture('subject-erase-vision', 'openai'),
        capabilityMetadata: {
          inputModalities: ['text', 'image'],
          allowedInputImageTypes: ['image/jpeg'],
          maxOutputTokens: 1024,
        },
      },
    ]);
    const instruction = '移除右边的帽子，保留左边一顶。';
    f.respond(JSON.stringify({ ambiguous: false, edit_instruction: instruction }));
    const accepted = await json<Task>(await call(endpoint, request), 202);
    expect(accepted).toMatchObject({
      action: 'subject_edit',
      sceneKey: 'image.inpaint',
      modelRef: null,
    });
    const finished = await task(p.id, accepted.id);
    expect(finished).toMatchObject({ state: 'succeeded' });
    expect(JSON.stringify(finished)).not.toContain(instruction);
    const edited = (await candidates()).find((row) => row.taskId === accepted.id);
    expect(edited).toMatchObject({ source: 'edited', displayPrompt: null });
    const { rows } = await f.pool.query('SELECT input FROM mio_drama_tasks WHERE id=$1', [
      accepted.id,
    ]);
    expect(rows[0].input[0]).toMatchObject({
      parameters: {
        operation: 'edit',
        imageAssetId: source.assetId,
        maskAssetId: source.assetId,
        maskMode: 'erase',
      },
      history: { displayPrompt: null },
    });
    const form = f.imageTransport.mock.calls.at(-1)![1]?.body as FormData;
    expect(form.get('prompt')).toBe(instruction);
    expect(form.has('input_fidelity')).toBe(false);
    expect(f.imageTransport).toHaveBeenCalledTimes(sends + 1);
  } finally {
    inject.mockRestore();
    await f.pool.query(
      "DELETE FROM mio_provider_scene_bindings WHERE scene_key IN ('image.inpaint','chat.vision_understand')",
    );
  }
}, 15000);

it('upscales a subject candidate through the hosted scene using only its source image', async () => {
  const p = await project();
  const s = await subject(p.id);
  const modelRef = await f.imageModel();
  const generated = await json<Task>(
    await call(path(s.id) + '/generations', {
      requestId: randomUUID(),
      baseRevision: s.revision,
      modelRef,
    }),
    202,
  );
  expect(await task(p.id, generated.id)).toMatchObject({ state: 'succeeded' });
  const sourceBytes = Buffer.from(lastOriginalImage());
  const candidates = async () =>
    (await json<{ items: CandidateRow[] }>(await call(path(s.id) + '/candidates'))).items;
  const [source] = await candidates();
  const request = {
    requestId: randomUUID(),
    baseRevision: (await get(s.id)).revision,
    candidateId: source!.id,
    mode: 'model',
    operation: 'smart_upscale',
    instruction: '提高主体清晰度',
    parameters: { size: '3K', aspect_ratio: '16:9' },
  };
  const endpoint = path(s.id) + '/candidate-edits';
  for (const invalid of [
    { ...request, modelRef },
    { ...request, modelRef: null },
    { ...request, parameters: {} },
    { ...request, parameters: { ...request.parameters, maskAssetId: source!.assetId } },
    { ...request, parameters: { ...request.parameters, async: false } },
  ])
    expect(await json(await call(endpoint, invalid), 400)).toMatchObject({
      error: { code: 'BODY_INVALID' },
    });
  expect(await json(await call(endpoint, request), 409)).toMatchObject({
    error: { code: 'SCENE_NOT_ENABLED' },
  });
  expect(
    (await f.pool.query('SELECT id FROM mio_drama_tasks WHERE request_id=$1', [request.requestId]))
      .rows,
  ).toEqual([]);
  const provider = vi.mocked(createProviderService).mock.results.at(-1)!.value as ReturnType<
    typeof createProviderService
  >;
  const sceneKey = 'image.smart_upscale';
  const route = {
    ...findFixtureRoute('doubao-seedream-5.0-lite', 'image.generate'),
    rawModelId: 'subject-upscale-private',
  };
  await bindImageSceneFixture(f.pool, provider, sceneKey, [route]);
  try {
    const accepted = await json<Task>(await call(endpoint, request), 202);
    expect(accepted).toMatchObject({ sceneKey, modelRef: null });
    const finished = await task(p.id, accepted.id);
    const edited = (await candidates()).find(({ taskId }) => taskId === accepted.id);
    expect(finished).toMatchObject({
      state: 'succeeded',
      output: [{ status: 'succeeded', candidateIds: [edited?.id] }],
    });
    expect(edited).toMatchObject({ source: 'edited', displayPrompt: null });
    const { rows } = await f.pool.query('SELECT input FROM mio_drama_tasks WHERE id=$1', [
      accepted.id,
    ]);
    expect(rows[0].input[0].parameters).toEqual({
      ...request.parameters,
      prompt: request.instruction,
      imageAssetId: source!.assetId,
    });
    const [url, options] = f.imageTransport.mock.calls.at(-1)!;
    expect(new URL(String(url)).pathname).toBe(route.submitPath);
    const sent = JSON.parse(String(options?.body));
    expect(sent).toMatchObject({
      model: route.rawModelId,
      size: '3K',
      image: 'data:image/png;base64,' + sourceBytes.toString('base64'),
    });
    expect(sent).not.toHaveProperty('aspect_ratio');
    await f.pool.query('UPDATE mio_provider_scene_bindings SET enabled=false WHERE scene_key=$1', [
      sceneKey,
    ]);
    expect(await json(await call(endpoint, request), 202)).toEqual(accepted);
  } finally {
    await f.pool.query('DELETE FROM mio_provider_scene_bindings WHERE scene_key=$1', [sceneKey]);
  }
}, 15000);

it('isolates four deletion kinds and preserves adopted media through history purge, subject deletion, project copy and archive', async () => {
  const p = await project(),
    s = await subject(p.id);
  const original = await f.asset();
  const history = await f.history(original);
  const selected = await candidate(s.id, original, 'library_selected');
  const upload = await candidate(s.id, await f.asset());
  const initial = await json<{ items: CandidateRow[] }>(await call(path(s.id) + '/candidates'));
  expect(initial.items).toMatchObject([
    { source: 'library_selected', generation: null },
    { source: 'project_upload', generation: null },
  ]);
  for (const item of initial.items)
    expect(new Date(item.createdAt).toISOString()).toBe(item.createdAt);
  await json(
    await call(
      `${path(s.id)}/primary`,
      { baseRevision: (await get(s.id)).revision, candidateId: selected.id },
      'PUT',
    ),
  );
  await json(
    await call('/api/v1/asset-history/deletions', {
      requestId: randomUUID(),
      historyIds: [history.historyId],
    }),
  );
  expect((await get(s.id)).primaryCandidateId).toBe(selected.id);
  await json(
    await call(
      `${path(s.id)}/candidates/${upload.id}`,
      { baseRevision: (await get(s.id)).revision },
      'DELETE',
    ),
  );
  expect(
    (await f.pool.query('SELECT id FROM mio_asset_history WHERE asset_id=$1', [upload.assetId]))
      .rows,
  ).toEqual([]);
  const clone = await json<SubjectRow>(
    await call(`${path(s.id)}/copies`, {
      requestId: randomUUID(),
      baseRevision: (await get(s.id)).revision,
      name: '阿青副本',
    }),
    201,
  );
  expect(clone.primaryCandidateId).not.toBe(selected.id);
  expect(clone).toMatchObject({ primaryCandidateId: expect.any(String), primaryAssetId: original });
  expect(await get(clone.id)).toMatchObject({
    primaryCandidateId: clone.primaryCandidateId,
    primaryAssetId: original,
  });
  const copied = await json<{ id: string; projectId: string }>(
    await call(`/api/v1/drama-projects/${p.id}/copies`, {
      requestId: randomUUID(),
      baseRevision: p.revision,
    }),
    202,
  );
  await vi.waitFor(
    async () =>
      expect(await json(await call(`/api/v1/drama-operations/${copied.id}`))).toMatchObject({
        state: 'succeeded',
      }),
    { timeout: 8000 },
  );
  expect(
    (
      await json<{ items: SubjectRow[] }>(
        await call(`/api/v1/drama-projects/${copied.projectId}/subjects`),
      )
    ).items,
  ).toHaveLength(2);
  const overview = await json<{
    subjects: { character: { finalized: number } };
    media: { subjects: { assetId: string }[] };
  }>(await call(`/api/v1/drama-projects/${copied.projectId}/overview`));
  expect(overview.subjects.character.finalized).toBe(2);
  expect(overview.media.subjects.map((item) => item.assetId)).toEqual([original, original]);
  const edit = await json<CandidateRow>(
    await call(`${path(s.id)}/candidate-edits`, {
      requestId: randomUUID(),
      baseRevision: (await get(s.id)).revision,
      candidateId: selected.id,
      mode: 'uploaded',
      assetId: await f.asset(),
    }),
    201,
  );
  await json(await call(path(s.id), { baseRevision: (await get(s.id)).revision }, 'DELETE'));
  expect(
    (
      await f.pool.query('SELECT source_deleted FROM mio_asset_history WHERE asset_id=$1', [
        edit.assetId,
      ])
    ).rows[0].source_deleted,
  ).toBe(true);
  expect(
    (
      await f.pool.query('SELECT id FROM mio_drama_subject_candidates WHERE subject_id=$1', [
        clone.id,
      ])
    ).rows,
  ).toHaveLength(1);
  await json(
    await call(`/api/v1/drama-projects/${copied.projectId}`, { baseRevision: 1 }, 'DELETE'),
  );
  expect(
    await json(
      await call('/api/v1/assets/resolve', {
        assetIds: [original],
        dramaProjectId: copied.projectId,
      }),
    ),
  ).toMatchObject({ assets: [{ available: true }] });
});

it('rejects new structured work without an explicit output budget and stops an already queued hidden model', async () => {
  const p = await project();
  const s = await subject(p.id);
  const unbudgeted = await f.chat(
    f.owner.userId,
    undefined,
    makeChatRouteFixture('structured-without-explicit-budget', 'openai', { contextWindow: 32768 }),
  );
  const admitted = (modelRef: string) =>
    call(`${path(s.id)}/extract-fields`, {
      requestId: randomUUID(),
      baseRevision: s.revision,
      modelRef,
    });
  const before = f.modelRequests.length;
  expect(await json(await admitted(unbudgeted.modelRef), 409)).toMatchObject({
    error: { code: 'MODEL_MAX_OUTPUT_TOKENS_REQUIRED' },
  });

  const chat = await f.chat();
  const worker = vi.spyOn(DramaTaskRunner.prototype, 'round').mockResolvedValue();
  let pending: Task;
  try {
    pending = await json<Task>(await admitted(chat.modelRef), 202);
    expect(pending.state).toBe('pending');
    await f.pool.query(
      'UPDATE mio_provider_catalog_models SET user_visible=false WHERE raw_model_id=$1',
      [chat.modelId],
    );
  } finally {
    worker.mockRestore();
  }
  expect(await task(p.id, pending.id)).toMatchObject({
    state: 'failed',
    errorCode: 'MODEL_HIDDEN',
    observations: [],
  });
  expect(f.modelRequests).toHaveLength(before);
});

it.each(['chunk', 'repair', 'cards'] as const)(
  'stops the next %s after the chat route is disabled while the first call is in flight',
  async (next) => {
    const p = await project();
    const first = await episode(p.id, 1, next === 'chunk' ? '阿青。'.repeat(5000) : undefined);
    const modelId = 'gpt-image-2';
    await f.imageModel(f.owner.userId, modelId);
    const chat = await f.chat(
      f.owner.userId,
      undefined,
      makeChatRouteFixture(modelId, 'openai', { contextWindow: 8192, maxOutputTokens: 2048 }),
    );
    const before = f.modelRequests.length;
    f.modelResponses.push(async (request) => {
      await f.pool.query(
        "UPDATE mio_provider_model_routes SET enabled=false WHERE raw_model_id=$1 AND operation='chat'",
        [modelId],
      );
      const text = next === 'repair' ? 'invalid-json' : JSON.stringify({ added: [addedSubject()] });
      return protocolResponse(request, text);
    });
    const settled = await extractEpisodes(p.id, [first.id], chat.modelRef);
    expect(settled).toMatchObject({
      state: 'failed',
      errorCode: 'MODEL_ROUTE_DISABLED',
      observations: [{ purpose: 'structured', finish: 'stop' }],
    });
    expect(settled.observations[0]).not.toHaveProperty('validationIssues');
    expect(f.modelRequests).toHaveLength(before + 1);
  },
);

it('keeps the frozen budget in the repair after the live chat route budget changes', async () => {
  const p = await project();
  const s = await subject(p.id);
  const chat = await f.chat();
  const before = f.modelRequests.length;
  f.modelResponses.push(async (request) => {
    await f.pool.query(
      "UPDATE mio_provider_model_routes SET capability_metadata=jsonb_set(capability_metadata,'{maxOutputTokens}','1024') WHERE raw_model_id=$1 AND operation='chat'",
      [chat.modelId],
    );
    return protocolResponse(request, '{}');
  });
  f.respond(JSON.stringify({ subjects: [extracted('阿青', 'character', [])] }));
  const queued = await json<Task>(
    await call(`${path(s.id)}/extract-fields`, {
      requestId: randomUUID(),
      baseRevision: s.revision,
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect(await task(p.id, queued.id)).toMatchObject({ state: 'succeeded' });
  expect(f.modelRequests.slice(before).map(({ body }) => [body.model, body.max_tokens])).toEqual([
    [chat.modelId, 2048],
    [chat.modelId, 2048],
  ]);
});

it('retains the known model outcome and both observations if only the annotation write fails', async () => {
  const p = await project();
  const s = await subject(p.id);
  const chat = await f.chat();
  await f.pool.query(
    `ALTER TABLE mio_drama_tasks ADD CONSTRAINT fixture_reject_validation_issues
     CHECK (project_id <> '${p.id}'::uuid OR NOT (observations @? '$[*].validationIssues')) NOT VALID`,
  );
  const log = vi.spyOn(process.stderr, 'write');
  try {
    const before = f.modelRequests.length;
    f.respond('invalid-first-attempt');
    f.respond('{"subjects":[]}');
    const accepted = await json<Task>(
      await call(`${path(s.id)}/extract-fields`, {
        requestId: randomUUID(),
        baseRevision: s.revision,
        modelRef: chat.modelRef,
      }),
      202,
    );
    const settled = await task(p.id, accepted.id);
    expect(settled).toMatchObject({
      state: 'failed',
      errorCode: 'MODEL_OUTPUT_INVALID',
      observations: [
        { purpose: 'structured', finish: 'stop' },
        { purpose: 'structured-repair', finish: 'stop' },
      ],
    });
    expect(settled.observations.every((entry) => !('validationIssues' in entry))).toBe(true);
    expect(f.modelRequests).toHaveLength(before + 2);
    const lines = log.mock.calls.map(([value]) => String(value));
    const diagnostic = lines.find(
      (value) => value.includes('MODEL_OUTPUT_INVALID') && value.includes(settled.id),
    );
    expect(JSON.parse(diagnostic!)).toMatchObject({
      action: 'subject_fields',
      validationIssues: {
        structured: [{ code: 'INVALID_JSON' }],
        'structured-repair': [{ code: 'SUBJECT_OUTPUT_INVALID' }],
      },
    });
    expect(
      lines.some((value) => value.includes('"event":"DRAMA_VALIDATION_ISSUES_UNAVAILABLE"')),
    ).toBe(true);
  } finally {
    log.mockRestore();
    await f.pool.query(
      'ALTER TABLE mio_drama_tasks DROP CONSTRAINT fixture_reject_validation_issues',
    );
  }
});

it('repairs subject fields only once and never resends an unknown structured request', async () => {
  const p = await project(),
    s = await subject(p.id);
  const chat = await f.chat();
  let before = f.modelRequests.length;
  f.respond('{"subjects":[]}');
  f.respond(JSON.stringify({ subjects: [extracted('阿青', 'character', [])] }));
  const repaired = await json<Task>(
    await call(`${path(s.id)}/extract-fields`, {
      requestId: randomUUID(),
      baseRevision: s.revision,
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect((await task(p.id, repaired.id)).state).toBe('succeeded');
  expect(f.modelRequests.length - before).toBe(2);
  before = f.modelRequests.length;
  f.respond('{"subjects":[]}');
  f.respond('{"subjects":[]}');
  const failed = await json<Task>(
    await call(`${path(s.id)}/extract-fields`, {
      requestId: randomUUID(),
      baseRevision: (await get(s.id)).revision,
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect(await task(p.id, failed.id)).toMatchObject({
    state: 'failed',
    errorCode: 'MODEL_OUTPUT_INVALID',
  });
  expect(f.modelRequests.length - before).toBe(2);
  before = f.modelRequests.length;
  f.modelResponses.push(() => {
    throw new Error('connection lost after dispatch');
  });
  const unknown = await json<Task>(
    await call(`${path(s.id)}/extract-fields`, {
      requestId: randomUUID(),
      baseRevision: (await get(s.id)).revision,
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect((await task(p.id, unknown.id)).state).toBe('unknown');
  expect(f.modelRequests.length - before).toBe(1);
  f.drama.wake();
  await vi.waitFor(async () =>
    expect(
      (await f.pool.query('SELECT state FROM mio_drama_tasks WHERE id=$1', [unknown.id])).rows[0]
        .state,
    ).toBe('unknown'),
  );
  expect(f.modelRequests.length - before).toBe(1);
  const blocked = vi.spyOn(DramaTaskRunner.prototype, 'round').mockResolvedValue();
  let interrupted: Task;
  try {
    interrupted = await json<Task>(
      await call(`${path(s.id)}/extract-fields`, {
        requestId: randomUUID(),
        baseRevision: (await get(s.id)).revision,
        modelRef: chat.modelRef,
      }),
      202,
    );
    await f.pool.query("UPDATE mio_drama_tasks SET state='running' WHERE id=$1", [interrupted.id]);
  } finally {
    blocked.mockRestore();
  }
  expect(await task(p.id, interrupted!.id)).toMatchObject({
    state: 'unknown',
    errorCode: 'EXECUTION_INTERRUPTED',
  });
  expect(f.modelRequests.length - before).toBe(1);
});

it.each(['single', 'batch'])(
  'appends two Ark candidates for a %s subject request',
  async (scope) => {
    const p = await project();
    const target = await subject(p.id);
    const modelRef = await f.imageModel(f.owner.userId, 'doubao-seedream-5.0-lite');
    const endpoint =
      scope === 'single'
        ? path(target.id) + '/generations'
        : '/api/v1/drama-projects/' + p.id + '/subject-generations';
    const input = {
      requestId: randomUUID(),
      baseRevision: scope === 'single' ? target.revision : p.revision,
      modelRef,
      parameters: { n: 2 },
    };
    const before = f.imageTransport.mock.calls.length;
    const accepted = await json<Task>(await call(endpoint, input), 202);
    expect(await task(p.id, accepted.id)).toMatchObject({
      state: 'succeeded',
      output: [{ subjectId: target.id, candidateIds: [expect.any(String), expect.any(String)] }],
    });
    expect(await json(await call(endpoint, input), 202)).toMatchObject({ id: accepted.id });
    expect(f.imageTransport).toHaveBeenCalledTimes(before + 2);
    const { items } = await json<{ items: CandidateRow[] }>(
      await call(path(target.id) + '/candidates'),
    );
    expect(items).toHaveLength(2);
    expect(new Set(items.map((item) => item.assetId)).size).toBe(2);
  },
);

it('checks subject and batch image routes before admitting new work, leaving reference failures to individual batch items', async () => {
  const p = await project();
  const good = await subject(p.id);
  const bad = await subject(p.id, { name: '带参考图的角色' });
  const assetIds = [await f.asset(), await f.asset()];
  await json(
    await call(
      path(bad.id) + '/references',
      {
        baseRevision: bad.revision,
        assetIds,
        primaryAssetId: assetIds[0],
      },
      'PUT',
    ),
  );
  const provider = vi.mocked(createProviderService).mock.results.at(-1)!.value as ReturnType<
    typeof createProviderService
  >;
  const single = path(good.id) + '/generations';
  const batch = '/api/v1/drama-projects/' + p.id + '/subject-generations';
  const ark = await f.imageModel(f.owner.userId, 'doubao-seedream-4.5');
  const snapshot = vi.spyOn(provider, 'snapshotImage');
  const before = f.imageTransport.mock.calls.length;
  try {
    for (const endpoint of [single, batch]) {
      const base = { baseRevision: endpoint === batch ? p.revision : good.revision, modelRef: ark };
      for (const parameters of [
        { quality: 'high' },
        { n: -1 },
        { n: 5 },
        { aspect_ratio: '1:1' },
      ]) {
        expect(
          await json(await call(endpoint, { ...base, requestId: randomUUID(), parameters }), 400),
        ).toMatchObject({ error: { code: 'IMAGE_INPUT_INVALID' } });
      }
    }
    const modelRef = await f.imageModel();
    const route = findFixtureRoute('gpt-image-2', 'image.generate');
    await provider.importRoutes([
      { ...route, paramSpec: { ...route.paramSpec, maxReferenceImages: 1 } },
    ]);
    expect(
      await json(
        await call(path(bad.id) + '/generations', {
          requestId: randomUUID(),
          baseRevision: (await get(bad.id)).revision,
          modelRef,
        }),
        409,
      ),
    ).toMatchObject({ error: { code: 'IMAGE_OPERATION_UNSUPPORTED' } });
    expect(snapshot).toHaveBeenCalledTimes(9);
    expect(f.imageTransport).toHaveBeenCalledTimes(before);
    expect(
      (await f.pool.query('SELECT id FROM mio_drama_tasks WHERE project_id=$1', [p.id])).rows,
    ).toEqual([]);

    const input = { requestId: randomUUID(), baseRevision: p.revision, modelRef };
    const admitted = await json<Task>(await call(batch, input), 202);
    const settled = await task(p.id, admitted.id);
    const errorMessage = '参考图片数量（2 张）超出当前模型上限（最多 1 张）';
    expect(settled).toMatchObject({
      state: 'failed',
      errorCode: 'SUBJECT_IMAGE_FAILED',
      errorMessage,
    });
    expect(settled.output).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subjectId: bad.id,
          errorMessage,
          status: 'failed',
          errorCode: 'IMAGE_OPERATION_UNSUPPORTED',
        }),
        expect.objectContaining({ subjectId: good.id, status: 'succeeded', errorMessage: null }),
      ]),
    );
    expect(f.imageTransport).toHaveBeenCalledTimes(before + 1);
    snapshot.mockClear();
    expect(await json(await call(batch, input), 202)).toMatchObject({ id: admitted.id });
    const empty = await json<Task>(
      await call(batch, {
        ...input,
        requestId: randomUUID(),
        subjectIds: [],
        parameters: { n: 0 },
      }),
      202,
    );
    expect((await task(p.id, empty.id)).state).toBe('succeeded');
    expect(snapshot).not.toHaveBeenCalled();
  } finally {
    snapshot.mockRestore();
  }
});

it('filters finalized subjects at batch admission and keeps other successes when one image admission fails', async () => {
  const p = await project();
  const finalized = await subject(p.id, { name: '已定稿' });
  const good = await subject(p.id, { name: '成功角色' });
  const bad = await subject(p.id, { kind: 'prop', name: '失败道具', displayPrompt: '铜戒' });
  const chosen = await candidate(finalized.id, await f.asset());
  await json(
    await call(
      `${path(finalized.id)}/primary`,
      { baseRevision: (await get(finalized.id)).revision, candidateId: chosen.id },
      'PUT',
    ),
  );
  const modelRef = await f.imageModel();
  const create = f.images.createBusinessImage.bind(f.images);
  const spy = vi
    .spyOn(f.images, 'createBusinessImage')
    .mockImplementation((actor, requestId, model, parameters, history) => {
      if (history.context.contextId === bad.id)
        return Promise.reject(new DramaError(400, 'IMAGE_INPUT_INVALID'));
      return create(actor, requestId, model, parameters, history);
    });
  try {
    const before = f.imageTransport.mock.calls.length;
    const input = {
      requestId: randomUUID(),
      baseRevision: p.revision,
      modelRef,
      onlyWithoutPrimary: true,
      parameters: {},
    };
    const admitted = await json<Task>(
      await call(`/api/v1/drama-projects/${p.id}/subject-generations`, input),
      202,
    );
    const settled = await task(p.id, admitted.id);
    expect(settled.state).toBe('failed');
    expect(settled.output).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subjectId: good.id,
          status: 'succeeded',
          candidateIds: [expect.any(String)],
        }),
        expect.objectContaining({
          subjectId: bad.id,
          status: 'failed',
          errorCode: 'IMAGE_INPUT_INVALID',
        }),
      ]),
    );
    expect((settled.output as SubjectImageResult[]).map((item) => item.subjectId)).not.toContain(
      finalized.id,
    );
    expect(f.imageTransport.mock.calls.length - before).toBe(1);
    expect((await get(good.id)).primaryCandidateId).toBeNull();
    expect(await json(await call(path(good.id) + '/candidates'))).toMatchObject({
      items: [{ generation: { modelRef, generationMode: good.generationMode, references: [] } }],
    });
    expect(
      await json(await call(`/api/v1/drama-projects/${p.id}/subject-generations`, input), 202),
    ).toMatchObject({ id: admitted.id });
    expect(
      (
        await call(`/api/v1/drama-projects/${p.id}/subject-generations`, {
          ...input,
          onlyWithoutPrimary: false,
        })
      ).status,
    ).toBe(409);
    const empty = await json<Task>(
      await call(`/api/v1/drama-projects/${p.id}/subject-generations`, {
        ...input,
        requestId: randomUUID(),
        subjectIds: [],
      }),
      202,
    );
    expect((await task(p.id, empty.id)).state).toBe('succeeded');
    expect(f.imageTransport.mock.calls.length - before).toBe(1);
  } finally {
    spy.mockRestore();
  }
});

it('observes original image jobs after interruption or recovery, never resubmits unknown dispatch, and never resurrects deleted candidates', async () => {
  const p = await project(),
    s = await subject(p.id);
  const modelRef = await f.imageModel();
  const paused = vi.spyOn(SubjectImageRunner.prototype, 'round').mockResolvedValue();
  let recovered: Task, unknown: Task;
  const before = f.imageTransport.mock.calls.length;
  try {
    recovered = await json<Task>(
      await call(`${path(s.id)}/generations`, {
        requestId: randomUUID(),
        baseRevision: s.revision,
        modelRef,
        parameters: {},
      }),
      202,
    );
    const frozen = (
      await f.pool.query<{ input: SubjectImageTaskRow['input'] }>(
        'SELECT input FROM mio_drama_tasks WHERE id=$1',
        [recovered.id],
      )
    ).rows[0]!.input[0]!;
    const job = await f.images.createBusinessImage(
      { userId: f.owner.userId },
      frozen.requestId,
      modelRef,
      frozen.parameters,
      frozen.history,
    );
    await vi.waitFor(
      async () =>
        expect((await f.images.getImage({ userId: f.owner.userId }, job.jobId)).status).toBe(
          'completed',
        ),
      { timeout: 6000 },
    );
    await f.pool.query("UPDATE mio_drama_tasks SET state='unknown',output=$2 WHERE id=$1", [
      recovered.id,
      JSON.stringify([
        {
          subjectId: s.id,
          jobId: job.jobId,
          status: 'unknown',
          candidateIds: [],
          errorCode: 'IMAGE_RESULT_UNKNOWN',
        },
      ]),
    ]);
    const other = await subject(p.id, { name: '未明出站' });
    unknown = await json<Task>(
      await call(`${path(other.id)}/generations`, {
        requestId: randomUUID(),
        baseRevision: other.revision,
        modelRef,
        parameters: {},
      }),
      202,
    );
    await f.pool.query("UPDATE mio_drama_tasks SET state='running',output=$2 WHERE id=$1", [
      unknown.id,
      JSON.stringify([
        {
          subjectId: other.id,
          jobId: null,
          status: 'processing',
          candidateIds: [],
          errorCode: null,
        },
      ]),
    ]);
  } finally {
    paused.mockRestore();
  }
  await vi.waitFor(
    async () =>
      expect(
        (await json<Task>(await call(`/api/v1/drama-projects/${p.id}/tasks/${recovered!.id}`)))
          .state,
      ).toBe('succeeded'),
    { timeout: 6000 },
  );
  expect((await task(p.id, unknown!.id)).state).toBe('unknown');
  expect(f.imageTransport.mock.calls.length - before).toBe(1);
  const candidates = await json<{ items: CandidateRow[] }>(await call(`${path(s.id)}/candidates`));
  expect(candidates.items).toHaveLength(1);
  await json(
    await call(
      `${path(s.id)}/candidates/${candidates.items[0]!.id}`,
      { baseRevision: (await get(s.id)).revision },
      'DELETE',
    ),
  );
  await f.reload();
  expect(
    (await json<{ items: CandidateRow[] }>(await call(`${path(s.id)}/candidates`))).items,
  ).toEqual([]);
  expect((await task(p.id, unknown!.id)).state).toBe('unknown');
  expect(f.imageTransport.mock.calls.length - before).toBe(1);
});

it('marks late image history sourceDeleted without reattaching a deleted subject', async () => {
  const p = await project(),
    s = await subject(p.id);
  const modelRef = await f.imageModel();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.imageTransport.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    const image = [...f.stored.values()][0];
    if (image === undefined) throw new Error('fixture image missing');
    return Response.json({ data: [{ b64_json: image.bytes.toString('base64') }] });
  });
  try {
    const admitted = await json<Task>(
      await call(`${path(s.id)}/generations`, {
        requestId: randomUUID(),
        baseRevision: s.revision,
        modelRef,
        parameters: {},
      }),
      202,
    );
    await entered.promise;
    await json(await call(path(s.id), { baseRevision: s.revision }, 'DELETE'));
    release.resolve();
    expect((await task(p.id, admitted.id)).state).toBe('conflicted');
    expect(
      (
        await f.pool.query(
          'SELECT source_deleted,display_prompt FROM mio_asset_history WHERE project_id=$1 AND context_id=$2',
          [p.id, s.id],
        )
      ).rows,
    ).toEqual([{ source_deleted: true, display_prompt: s.displayPrompt }]);
    expect(
      (
        await f.pool.query('SELECT id FROM mio_drama_subject_candidates WHERE subject_id=$1', [
          s.id,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (
        await f.pool.query('SELECT asset_id FROM mio_asset_holders WHERE holder_type=$1', [
          `drama_project:${p.id}`,
        ])
      ).rows,
    ).toEqual([]);
  } finally {
    release.resolve();
  }
});

it('compiles scene and prop layout variants without changing the display facts', () => {
  const base = {
    id: randomUUID(),
    ownerId: 'owner',
    projectId: randomUUID(),
    kind: 'scene' as const,
    name: '古城',
    description: '',
    attributes: {},
    displayPrompt: '青石街道',
    artStyle: '',
    constraint: '',
    generationMode: 'single' as const,
    voiceRef: null,
    materialId: null,
    revision: 1,
    primaryCandidateId: null,
  };
  expect(compileSubjectPrompt(base, '水彩', 'three_view', true)).toContain('无人空镜');
  expect(compileSubjectPrompt({ ...base, kind: 'prop' }, '水彩', 'single', false)).toContain(
    '纯白背景，孤立物体',
  );
  expect(base.displayPrompt).toBe('青石街道');
});
