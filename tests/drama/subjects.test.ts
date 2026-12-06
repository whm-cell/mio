import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { dramaFixture } from './fixture.ts';
import type { ProjectRow, EpisodeRow, WorkspaceRow } from '../../src/drama/contracts.ts';
import type { CandidateRow, SubjectRow } from '../../src/drama/subject-contracts.ts';
import { subjectSpec } from '../../src/drama/subject-spec.ts';
import type { ModelObservation } from '../../src/providers/contracts.ts';
import { summarizeModelValidationIssues } from '@mio/foundation/logging';
import {
  combineSubjectContributions,
  completeReviewedSubjects,
  subjectMentionIndex,
} from '../../src/drama/subject-extraction.ts';
import { compileSubjectPrompt } from '../../src/drama/subject-compiler.ts';
import { SubjectImageRunner } from '../../src/drama/subject-image-runner.ts';
import { DramaTaskRunner } from '../../src/drama/task-runner.ts';
import type { SubjectImageResult, SubjectImageTaskRow } from '../../src/drama/subject-contracts.ts';
import { DramaError } from '../../src/drama/contracts.ts';
import {
  emptyCharacterAudit,
  episodeDraft,
  promptMessages,
  scriptBlueprint,
} from './script-plan-fixture.ts';
import { makeChatRouteFixture } from '../providers/fixtures/onelink-routes-fixture.ts';
import { protocolResponse } from '../onelink/fixture.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
beforeAll(async () => {
  f = await dramaFixture({ images: true, materials: true });
}, 45000);
afterAll(async () => {
  await f?.close();
});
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
function proved<T extends Pick<ReturnType<typeof extracted>, 'kind' | 'name'>>(
  row: T,
  quote: string,
  aliases: string[] = [],
) {
  return { ...row, evidence: [quote], aliases };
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
const expandedCharacterTwo =
  '脸颊有日晒痕迹，灰发束起，额角和手背纹理清晰。褪色蓝灰棉衣带有细密缝线和旧磨痕。'.repeat(7);
const exactThreshold = '刮痕'.repeat(30);

function emptyAudits(count: number) {
  for (let index = 0; index < count; index++) f.respond('{"missingCharacters":[]}');
}

it('audits after merge, enriches every short subject together, and preserves appearance relations and private fields', async () => {
  const p = await project();
  const episodes = await Promise.all(
    [1, 2, 3].map((n) =>
      episode(
        p.id,
        n,
        n === 2 ? '阿青请船夫递来铜戒。船夫袖口缝有一圈红线。' : '阿青在古城调查一枚铜戒。',
      ),
    ),
  );
  const chat = await f.chat();
  const beforeExtraction = f.modelRequests.length;
  const prop = {
    ...extracted('铜戒', 'prop'),
    attributes: { importance: '关键线索' },
    displayPrompt: exactThreshold,
  };
  for (const item of episodes) {
    const evidence = item.text.split('。')[0]! + '。';
    f.respond(
      JSON.stringify({ subjects: [proved(extracted(), evidence), proved(prop, evidence)] }),
    );
  }
  emptyAudits(1);
  f.respond(
    JSON.stringify({
      missingCharacters: [
        { ...proved(extracted(), '阿青请船夫递来铜戒。'), attributes: { appearance: '不得覆盖' } },
        {
          ...proved(extracted('船夫'), '船夫袖口缝有一圈红线。'),
          attributes: { 服饰: '蓝灰棉衣' },
          displayPrompt: '灰发，短衫' + '， '.repeat(31),
        },
      ],
    }),
  );
  emptyAudits(1);
  f.respond(
    JSON.stringify({
      items: [
        { ref: 'S01', displayPrompt: expandedCharacter },
        { ref: 'S99', displayPrompt: expandedCharacterTwo },
      ],
    }),
  );
  f.respond(
    JSON.stringify({
      items: [
        { ref: 'S01', displayPrompt: expandedCharacter },
        { ref: 'S02', displayPrompt: expandedCharacterTwo },
      ],
    }),
  );
  const body = {
    requestId: randomUUID(),
    sourceRevision: 1,
    episodeIds: episodes.map((e) => e.id),
    modelRef: chat.modelRef,
  };
  const admitted = await json<Task>(
    await call(`/api/v1/drama-projects/${p.id}/script/extract-subjects`, body),
    202,
  );
  const settled = await task(p.id, admitted.id);
  expect(settled.state).toBe('succeeded');
  const captured = f.modelRequests.slice(beforeExtraction);
  expect(captured.map(({ body }) => body.temperature)).toEqual([
    0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.1,
  ]);
  expect(settled.observations.map(({ purpose }) => purpose)).toEqual([
    ...Array(7).fill('structured'),
    'structured-repair',
  ]);
  expect(promptMessages(captured[3]!.body).at(-1)).toContain('["阿青"]');
  expect(promptMessages(captured[5]!.body).at(-1)).toContain('["阿青","船夫"]');
  const enrich = promptMessages(captured[6]!.body).at(-1)!;
  expect(enrich).toContain('"name":"船夫"');
  expect(enrich).toContain('船夫袖口缝有一圈红线');
  expect(enrich).toContain('"scriptExcerpt"');
  expect(enrich).toContain('"name":"阿青"');
  expect(enrich).not.toContain('"name":"铜戒"');
  expect(
    await json(await call(`/api/v1/drama-projects/${p.id}/script/extract-subjects`, body), 202),
  ).toMatchObject({ id: admitted.id });
  const list = await json<{ items: SubjectRow[] }>(
    await call(
      `/api/v1/drama-projects/${p.id}/subjects?kind=character&episodeId=${episodes[1]!.id}`,
    ),
  );
  expect(list.items.map(({ name }) => name).sort()).toEqual(['船夫', '阿青']);
  const s = list.items.find(({ name }) => name === '阿青')!;
  const added = list.items.find(({ name }) => name === '船夫')!;
  expect(s).toMatchObject({ attributes: { appearance: '黑发' }, displayPrompt: expandedCharacter });
  expect(added).toMatchObject({
    attributes: { 服饰: '蓝灰棉衣' },
    displayPrompt: expandedCharacterTwo,
  });
  expect(await json(await call(path(added.id)))).toMatchObject({ episodeIds: [episodes[1]!.id] });
  const props = await json<{ items: SubjectRow[] }>(
    await call(`/api/v1/drama-projects/${p.id}/subjects?kind=prop`),
  );
  expect(props.items).toMatchObject([
    { name: '铜戒', attributes: { importance: '关键线索' }, displayPrompt: exactThreshold },
  ]);
  const detail = await json<SubjectRow & { episodeIds: string[] }>(await call(path(s.id)));
  expect(detail.episodeIds.sort()).toEqual(episodes.map((e) => e.id).sort());
  expect(detail).not.toHaveProperty('artStyle');
  expect(detail).not.toHaveProperty('constraint');
  expect(JSON.stringify(await task(p.id, admitted.id))).not.toContain('PRIVATE_');
  expect(
    (
      await f.pool.query('SELECT status FROM mio_drama_episodes WHERE project_id=$1', [p.id])
    ).rows.map((e) => e.status),
  ).toEqual(['extracted', 'extracted', 'extracted']);
  const before = f.modelRequests.length;
  f.respond(
    JSON.stringify({
      subjects: [{ ...extracted(), attributes: { appearance: '银发', personality: '沉稳' } }],
    }),
  );
  const fields = await json<Task>(
    await call(`${path(s.id)}/extract-fields`, {
      requestId: randomUUID(),
      baseRevision: s.revision,
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect((await task(p.id, fields.id)).state).toBe('succeeded');
  expect((await get(s.id)).attributes).toMatchObject({ appearance: '银发' });
  expect(f.modelRequests.length).toBe(before + 1);
  expect(f.modelRequests[before]!.body.temperature).toBe(0.2);
  expect(promptMessages(f.modelRequests[before]!.body)[0]).toContain('影视角色设定整理助手');
  expect(
    (await f.pool.query('SELECT count(*) FROM mio_asset_history WHERE project_id=$1', [p.id]))
      .rows[0].count,
  ).toBe('0');
});

it.each(['known', 'unknown'] as const)(
  'preserves the subject task boundary after a %s supplemental failure',
  async (mode) => {
    const p = await project();
    const e = await episode(p.id, 1);
    const chat = await f.chat();
    f.respond(JSON.stringify({ subjects: [proved(extracted(), '阿青在古城调查一枚铜戒。')] }));
    f.respond(
      mode === 'known' ? '{}' : '{"missingCharacters":[]}',
      mode === 'unknown' ? 'incomplete' : undefined,
    );
    if (mode === 'known') {
      f.respond('{}');
      f.respond('{"items":[]}');
      f.respond('{"items":[]}');
    }
    const before = f.modelRequests.length;
    const endpoint = `/api/v1/drama-projects/${p.id}/script/extract-subjects`;
    const input = {
      requestId: randomUUID(),
      sourceRevision: 1,
      episodeIds: [e.id],
      modelRef: chat.modelRef,
    };
    const admitted = await json<Task>(await call(endpoint, input), 202);
    const settled = await task(p.id, admitted.id);
    expect(settled.state).toBe(mode === 'known' ? 'succeeded' : 'unknown');
    expect(settled.observations).toHaveLength(mode === 'known' ? 5 : 2);
    const list = await json<{ items: SubjectRow[] }>(
      await call(`/api/v1/drama-projects/${p.id}/subjects`),
    );
    if (mode === 'known')
      expect(list.items).toMatchObject([{ name: '阿青', displayPrompt: '黑发，蓝色长衫' }]);
    else expect(list.items).toEqual([]);
    expect(await json(await call(endpoint, input), 202)).toMatchObject({ id: admitted.id });
    expect(f.modelRequests.length - before).toBe(mode === 'known' ? 5 : 2);
  },
);

it('enriches distinct exact names even when reference labels normalize their spacing', async () => {
  const p = await project();
  const firstName = '型号 A  01';
  const secondName = '型号 A 01';
  const existing = await subject(p.id, { kind: 'prop', name: firstName, displayPrompt: '' });
  const e = await episode(p.id, 1, `柜台有 ${firstName} 与 ${secondName}，二者需要分别备查。`);
  const chat = await f.chat();
  const prompt = '圆铜外壳边缘留有细窄磨痕，底面有浅淡的编号刻线。'.repeat(8);
  f.respond(
    JSON.stringify({
      subjects: [
        { ...proved(extracted(firstName, 'prop'), firstName), displayPrompt: '👨‍👩‍👧‍👦'.repeat(20) },
        proved(extracted(secondName, 'prop'), secondName),
      ],
    }),
  );
  emptyAudits(1);
  f.respond(
    JSON.stringify({
      items: [
        { ref: 'S01', displayPrompt: prompt },
        { ref: 'S02', displayPrompt: '背面' + prompt },
      ],
    }),
  );
  const before = f.modelRequests.length;
  const admitted = await json<Task>(
    await call(`/api/v1/drama-projects/${p.id}/script/extract-subjects`, {
      requestId: randomUUID(),
      sourceRevision: 1,
      episodeIds: [e.id],
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect(await task(p.id, admitted.id)).toMatchObject({
    state: 'succeeded',
    output: [
      { name: firstName, displayPrompt: prompt },
      { name: secondName, displayPrompt: '背面' + prompt },
    ],
  });
  const enrichment = promptMessages(f.modelRequests[before + 2]!.body).at(-1)!;
  expect(enrichment).toContain('"ref":"S01","kind":"prop","name":"型号 A  01"');
  expect(enrichment).toContain('"ref":"S02","kind":"prop","name":"型号 A 01"');
  expect(f.modelRequests.length - before).toBe(3);
  expect(await get(existing.id)).toMatchObject({ name: firstName, displayPrompt: prompt });
});

it('stops auditing and keeps the original merged output when the next role exceeds 54', async () => {
  const p = await project();
  const names = Array.from({ length: 54 }, (_, index) => `角色${index + 1}`);
  const first = await episode(
    p.id,
    1,
    names.map((name) => `${name}登船。`).join('') + '船夫走到码头。',
  );
  const second = await episode(p.id, 2, '第二段陈述。');
  const chat = await f.chat();
  const initial = names.map((name) => proved(extracted(name), `${name}登船。`));
  f.respond(JSON.stringify({ subjects: initial }));
  f.respond('{"subjects":[]}');
  f.respond(JSON.stringify({ missingCharacters: [proved(extracted('船夫'), '船夫走到码头。')] }));
  const before = f.modelRequests.length;
  const admitted = await json<Task>(
    await call(`/api/v1/drama-projects/${p.id}/script/extract-subjects`, {
      requestId: randomUUID(),
      sourceRevision: 1,
      episodeIds: [first.id, second.id],
      modelRef: chat.modelRef,
    }),
    202,
  );
  const settled = await task(p.id, admitted.id);
  expect(settled).toMatchObject({ state: 'failed', errorCode: 'SUBJECT_OUTPUT_TOO_LARGE' });
  expect((settled.output as SubjectRow[]).map(({ name }) => name)).toEqual(
    initial.map(({ name }) => name),
  );
  expect(settled.observations).toHaveLength(3);
  expect(f.modelRequests.length - before).toBe(3);
  expect(await json(await call(`/api/v1/drama-projects/${p.id}/subjects`))).toEqual({ items: [] });
});

it('folds whitespace only for missed literal quotes and preserves complete names and punctuation', () => {
  const source = '白守一  拿起外套。\r\n邻居叫他老白。张三丰说等候。';
  const spec = subjectSpec('subject_extract', undefined, true);
  const input = {
    text: source,
    context: '',
    styleProfile: '水墨',
    episodes: [{ id: randomUUID(), label: '第一集' }],
    subject: null,
    roster: { known: [], reviewed: [], listed: [{ kind: 'character' as const, name: '张三丰' }] },
  };
  const parse = (name: string, quote: string, aliases: string[] = [], text = source) =>
    spec.parseAndValidate(JSON.stringify({ subjects: [proved(extracted(name), quote, aliases)] }), {
      ...input,
      text,
    });
  expect(parse('白守一', '白守一 拿起外套。\n邻居叫他老白。', ['老白']).ok).toBe(true);
  expect(parse('白守一', '白守一 拿起外套。 邻居叫他老白。', ['老白']).ok).toBe(true);
  for (const [name, quote, aliases, code] of [
    ['白守一', '白守一 拿起外套!\n邻居叫他老白。', [], 'SUBJECT_EVIDENCE_NOT_CONTIGUOUS'],
    ['白守一', '白守一拿起外套。', [], 'SUBJECT_EVIDENCE_NOT_CONTIGUOUS'],
    ['白守一', '白守一 拿起外套。', ['老白'], 'SUBJECT_ALIAS_EVIDENCE_MISSING'],
    ['三丰', '三丰说等候。', [], 'SUBJECT_EVIDENCE_NAME_MISSING'],
  ] as const) {
    expect(parse(name, quote, [...aliases])).toMatchObject({ ok: false, issues: [{ code }] });
  }
  expect(parse('型号 A  01', '型号 A 01 已登场。', [], '型号 A  01  已登场。').ok).toBe(true);
  expect(parse('型号 A 01', '型号 A 01 已登场。', [], '型号 A  01  已登场。')).toMatchObject({
    ok: false,
    issues: [{ code: 'SUBJECT_EVIDENCE_NAME_MISSING' }],
  });
  expect(parse('三丰', '三丰说 等候。', [], '张三丰说  等候。')).toMatchObject({
    ok: false,
    issues: [{ code: 'SUBJECT_EVIDENCE_NAME_MISSING' }],
  });
  expect(parse('三丰', '三丰说 等候。', [], '张三丰说 等候。三丰说  等候。')).toMatchObject({
    ok: false,
    issues: [{ code: 'SUBJECT_EVIDENCE_NAME_MISSING' }],
  });
});

it('reports count errors together with invalid entries in subject collections', () => {
  const source = '铜戒也叫圆环。';
  const input = {
    text: source,
    context: '',
    styleProfile: '水墨',
    episodes: [{ id: randomUUID(), label: '第一集' }],
    subject: null,
    roster: { known: [], reviewed: [], listed: [] },
  };
  const spec = subjectSpec('subject_extract', undefined, true);
  const row = proved(extracted('铜戒', 'prop'), source);
  const parse = (fields: Record<string, unknown>) =>
    spec.parseAndValidate(JSON.stringify({ subjects: [{ ...row, ...fields }] }), input);
  const malformed = parse({
    attributes: {
      material: false,
      ...Object.fromEntries(
        Array.from({ length: 32 }, (_, index) => ['field' + index, index === 30 ? false : '铜']),
      ),
    },
    episodeRefs: ['E99', false],
    evidence: ['并非连续的引文。', false, source, source, source],
    aliases: [false, '没有证据的别名', ...Array<string>(7).fill('圆环')],
  });
  expect(malformed.ok).toBe(false);
  if (malformed.ok) throw new Error('expected collection validation to fail');
  expect(malformed.issues.map(({ path, code }) => [path.slice(2), code])).toEqual([
    [['attributes', 'field31'], 'SUBJECT_ATTRIBUTES_INVALID'],
    [['attributes', 'material'], 'SUBJECT_ATTRIBUTES_INVALID'],
    [['attributes', 'field30'], 'SUBJECT_ATTRIBUTES_INVALID'],
    [['episodeRefs'], 'SUBJECT_EPISODE_REFS_INVALID'],
    [['episodeRefs', 0], 'UNKNOWN_REF_CODE'],
    [['episodeRefs', 1], 'SUBJECT_EPISODE_REF_INVALID'],
    [['evidence'], 'SUBJECT_EVIDENCE_INVALID'],
    [['evidence', 0], 'SUBJECT_EVIDENCE_NOT_CONTIGUOUS'],
    [['evidence', 1], 'SUBJECT_EVIDENCE_INVALID'],
    [['aliases'], 'SUBJECT_ALIASES_INVALID'],
    [['aliases', 0], 'SUBJECT_ALIAS_INVALID'],
    [['aliases', 1], 'SUBJECT_ALIAS_EVIDENCE_MISSING'],
  ]);
  expect(malformed.issues[0]?.message).toContain('Remove excess keys beginning with this key');
  expect(malformed.issues[6]?.message).toContain('Remove the excess entry at evidence[4]');
  expect(malformed.issues[9]?.message).toContain('Remove the excess entry at aliases[8]');
  expect(parse({ attributes: [], episodeRefs: '', evidence: {}, aliases: true })).toMatchObject({
    ok: false,
    issues: ['attributes', 'episodeRefs', 'evidence', 'aliases'].map((field) => ({
      path: ['subjects', 0, field],
      message: expect.stringContaining('Subject 1 ("铜戒")'),
    })),
  });
  const episodes = Array.from({ length: 22 }, (_, index) => ({
    id: randomUUID(),
    label: '分集 ' + (index + 1),
  }));
  const episodeRefs = Array.from(
    { length: 21 },
    (_, index) => 'E' + String(index + 1).padStart(2, '0'),
  );
  expect(
    spec.parseAndValidate(
      JSON.stringify({
        subjects: [{ ...row, episodeRefs: [...episodeRefs, 'E99'] }],
      }),
      { ...input, episodes },
    ),
  ).toMatchObject({
    ok: false,
    issues: [{ path: ['subjects', 0, 'episodeRefs', 21], code: 'UNKNOWN_REF_CODE' }],
  });
  expect(
    spec.parseAndValidate(
      JSON.stringify({
        subjects: [{ ...row, episodeRefs: [...episodeRefs, 'BROKEN', 'E22'] }],
      }),
      { ...input, episodes },
    ),
  ).toMatchObject({
    ok: false,
    issues: [
      { path: ['subjects', 0, 'episodeRefs'], code: 'SUBJECT_EPISODE_REFS_INVALID' },
      { path: ['subjects', 0, 'episodeRefs', 21], code: 'UNKNOWN_REF_CODE' },
    ],
  });
});

it('reports invalid subject rows alongside the root count and limits diagnostics to 20', () => {
  const input = {
    text: '',
    context: '',
    styleProfile: '水墨',
    episodes: [{ id: randomUUID(), label: '第一集' }],
    subject: null,
  };
  const spec = subjectSpec('subject_extract');
  const subjects = Array.from({ length: 54 }, (_, index) => extracted('主体 ' + (index + 1)));
  expect(
    spec.parseAndValidate(
      JSON.stringify({
        subjects: [...subjects.slice(0, 53), { ...subjects[53], displayPrompt: 1 }, null, null],
      }),
      input,
    ),
  ).toMatchObject({
    ok: false,
    issues: [
      {
        path: ['subjects'],
        code: 'SUBJECT_OUTPUT_INVALID',
        message: expect.stringContaining(
          'Remove the excess entries from subjects[54] through subjects[55]',
        ),
      },
      { path: ['subjects', 53, 'displayPrompt'], code: 'SUBJECT_FIELD_INVALID' },
    ],
  });
  const capped = spec.parseAndValidate(JSON.stringify({ subjects: Array(55).fill(null) }), input);
  expect(capped).toMatchObject({ ok: false });
  if (capped.ok) throw new Error('expected invalid subject rows');
  expect(capped.issues).toHaveLength(20);
  expect(capped.issues.at(-1)?.path).toEqual(['subjects', 18]);

  const target = {
    id: randomUUID(),
    kind: 'character' as const,
    name: '阿青',
    description: '',
    displayPrompt: '',
    attributes: {},
  };
  const fields = subjectSpec('subject_fields');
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
    subject: null,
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
  const spec = subjectSpec('subject_extract');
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
  const spec = subjectSpec('subject_extract');
  const input = {
    text: '',
    context: '',
    styleProfile: 's'.repeat(16_384),
    episodes: [{ id: randomUUID(), label: '第一集' }],
    subject: null,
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
  'reports multi-subject fields to repair and persists and logs only redacted round diagnostics for %s',
  async (driver) => {
    const p = await project();
    const scriptSecret = 'SENSITIVE_SCRIPT_MATERIAL';
    const keySecret = 'SENSITIVE_EXTRA_KEY';
    const valueSecret = 'SENSITIVE_MODEL_VALUE';
    const names = Array.from({ length: 10 }, (_, index) => '机密道具名' + (index + 1));
    const lines = names.map((name) => `${name}上沾有泥土。`);
    const text = scriptSecret + lines.join('\n');
    const ep = await episode(p.id, 1, text);
    const route = makeChatRouteFixture('diagnostics-' + driver, 'openai', {
      driver,
      contextWindow: 32768,
      maxOutputTokens: 2048,
    });
    const chat = await f.chat(f.owner.userId, undefined, route);
    const rows = names.map((name, index) => ({
      ...proved(extracted(name, 'prop'), lines[index]!),
      displayPrompt: '运镜 ' + valueSecret,
    }));
    const initial = JSON.stringify({
      subjects: [
        { ...rows[0], [keySecret]: valueSecret, description: 1 },
        { ...rows[1], evidence: ['不存在的完整引文。', lines[0]] },
        { ...rows[2], aliases: ['未经证实的别名'] },
        ...rows.slice(3),
      ],
    });
    const repaired = JSON.stringify({
      subjects: [{ ...rows[0], displayPrompt: '铜器', episodeRefs: ['E99'] }],
    });
    const parsed = subjectSpec('subject_extract', undefined, true).parseAndValidate(initial, {
      text,
      context: '',
      styleProfile: '水墨',
      episodes: [{ id: ep.id, label: '第一集' }],
      subject: null,
      roster: { known: [], reviewed: [], listed: [] },
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error('expected model output to fail validation');
    for (const [index, name] of names.entries()) {
      expect(parsed.issues).toContainEqual({
        path: ['subjects', index, 'displayPrompt'],
        code: 'SUBJECT_PROP_PROMPT_FORBIDDEN_TERM',
        message: expect.stringContaining(
          `Subject ${index + 1} ("${name}"): Remove the forbidden term "运镜"`,
        ),
      });
    }
    expect(parsed.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: ['subjects', 0, keySecret],
          code: 'SUBJECT_FIELD_UNEXPECTED',
          message: expect.stringContaining(JSON.stringify(keySecret)),
        }),
        expect.objectContaining({
          path: ['subjects', 0, 'description'],
          code: 'SUBJECT_FIELD_INVALID',
        }),
        expect.objectContaining({
          path: ['subjects', 1, 'evidence', 0],
          code: 'SUBJECT_EVIDENCE_NOT_CONTIGUOUS',
        }),
        expect.objectContaining({
          path: ['subjects', 1, 'evidence', 1],
          code: 'SUBJECT_EVIDENCE_NAME_MISSING',
        }),
        expect.objectContaining({
          path: ['subjects', 2, 'aliases', 0],
          code: 'SUBJECT_ALIAS_EVIDENCE_MISSING',
        }),
      ]),
    );

    const log = vi.spyOn(process.stderr, 'write');
    try {
      const before = f.modelRequests.length;
      f.respond(initial);
      f.respond(repaired);
      const settled = await extractEpisodes(p.id, [ep.id], chat.modelRef);
      expect(settled).toMatchObject({ state: 'failed', errorCode: 'MODEL_OUTPUT_INVALID' });
      expect(f.modelRequests).toHaveLength(before + 2);
      const repairMessages = promptMessages(f.modelRequests[before + 1]!.body);
      expect(repairMessages.join('\n')).toContain(names.at(-1));
      const bounds = { status: 200, finish: 'stop', usage: { inputTokens: 5, outputTokens: 4 } };
      expect(settled.observations).toMatchObject([
        { ...bounds, purpose: 'structured' },
        {
          ...bounds,
          purpose: 'structured-repair',
          validationIssues: [
            {
              path: ['subjects', 0, 'episodeRefs', 0],
              code: 'UNKNOWN_REF_CODE',
              message: 'Unknown reference code.',
            },
          ],
        },
      ]);
      const [first, second] = settled.observations;
      expect(first!.validationIssues).toHaveLength(10);
      expect(first!.validationIssues![0]).toEqual({
        path: ['subjects', 0, '*'],
        code: 'SUBJECT_FIELD_UNEXPECTED',
        message: 'Unexpected subject field.',
      });
      const { rows: stored } = await f.pool.query<{ observations: readonly ModelObservation[] }>(
        'SELECT observations FROM mio_drama_tasks WHERE id=$1',
        [settled.id],
      );
      expect(stored[0]!.observations).toEqual(settled.observations);
      const line = log.mock.calls
        .map(([value]) => String(value))
        .find((value) => value.includes('MODEL_OUTPUT_INVALID') && value.includes(settled.id));
      expect(JSON.parse(line!)).toMatchObject({
        component: 'drama',
        event: 'MODEL_OUTPUT_INVALID',
        taskId: settled.id,
        action: 'subject_extract',
        stage: '0',
        validationIssues: {
          structured: first!.validationIssues,
          'structured-repair': second!.validationIssues,
        },
      });
      const publicData = line + JSON.stringify(stored);
      for (const secret of [
        scriptSecret,
        keySecret,
        valueSecret,
        ...names,
        'E99',
        '运镜',
        'legalCandidates',
      ])
        expect(publicData).not.toContain(secret);
    } finally {
      log.mockRestore();
    }
  },
);

it('rejects invalid prop/model outputs once, deterministic chunks before dispatch, and conflicted or unknown work never overwrites or resends', async () => {
  const spec = subjectSpec('subject_extract');
  const input = {
    text: '',
    context: '',
    styleProfile: '水墨',
    episodes: [{ id: randomUUID(), label: '第一集' }],
    subject: null,
  };
  const grounded = subjectSpec('subject_extract', undefined, true);
  const source = '白守一披上外套，街坊在门口唤他老白。';
  const evidence = {
    ...input,
    text: source,
    roster: { known: [], reviewed: [], listed: [] },
  };
  for (const [quote, accepted] of [
    [source, true],
    ['白守一披上外套', false],
  ] as const) {
    const raw = JSON.stringify({ subjects: [proved(extracted('白守一'), quote, ['老白'])] });
    expect(grounded.parseAndValidate(raw, evidence).ok).toBe(accepted);
  }
  expect(
    spec.parseAndValidate(
      JSON.stringify({
        subjects: [{ ...extracted('戒指', 'prop'), displayPrompt: '特写，森林背景中的铜戒' }],
      }),
      input,
    ).ok,
  ).toBe(false);
  expect(
    spec.parseAndValidate(
      JSON.stringify({ subjects: [{ ...extracted(), episodeRefs: ['E99'] }] }),
      input,
    ).ok,
  ).toBe(false);
  expect(
    spec.parseAndValidate(
      JSON.stringify({
        subjects: [
          {
            ...extracted('camera', 'prop'),
            displayPrompt: 'Vintage black film camera with a silver lens and brown leather strap.',
          },
        ],
      }),
      input,
    ).ok,
  ).toBe(true);
  expect(
    spec.parseAndValidate(
      JSON.stringify({
        subjects: [{ ...extracted('镜头', 'prop'), displayPrompt: '银色金属镜头，黑色橡胶对焦环' }],
      }),
      input,
    ).ok,
  ).toBe(true);
  expect(
    spec.parseAndValidate(
      JSON.stringify({
        subjects: [
          {
            ...extracted(),
            displayPrompt: 'a'.repeat(12000),
            artStyle: 'b'.repeat(4000),
            constraint: 'c'.repeat(4000),
          },
        ],
      }),
      { ...input, styleProfile: 's'.repeat(16384) },
    ).ok,
  ).toBe(false);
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
      f.respond(
        JSON.stringify({
          subjects: [{ ...proved(extracted(), '阿青。'), displayPrompt: expandedCharacter }],
        }),
      );
    emptyAudits(frozen.chunks.length);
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
  'admits subject extraction and audit with task budgets in a %i-token window',
  async (contextWindow, maxOutputTokens) => {
    const p = await project();
    const e = await episode(p.id, 1);
    const route = makeChatRouteFixture('subject-budget-' + contextWindow, 'deepseek', {
      contextWindow,
      maxOutputTokens,
    });
    const { modelRef } = await f.chat(f.owner.userId, undefined, route);
    const before = f.modelRequests.length;
    f.respond(
      JSON.stringify({
        subjects: [{ ...proved(extracted(), e.text), displayPrompt: expandedCharacter }],
      }),
    );
    emptyAudits(1);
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
  const debut = '守门人白守一穿青色短褂来到旧剧场，邻里唤他老白。';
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
  const portrait = (label: string, attributes: Record<string, string>) => ({
    ...extracted(label),
    displayPrompt: expandedCharacter,
    attributes,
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
    for (const { text } of chunks) {
      const subjects = [];
      if (text.includes(debut))
        subjects.push(
          proved(portrait(name, { role: '守门人', appearance: '青色短褂' }), debut, [alias]),
        );
      if (text.includes(later))
        subjects.push(proved(portrait(name, { accessory: '随身铜印' }), later));
      if (text.includes(disguise)) {
        f.respond(JSON.stringify({ subjects: [proved(portrait(name, {}), debut)] }));
        subjects.push(
          proved(portrait(alias, { appearance: '白色戏服', costumeNote: '变装' }), disguise),
        );
      }
      if (text.includes(newcomer))
        subjects.push(proved(portrait('阿荧', { role: '夜哨' }), newcomer));
      f.respond(JSON.stringify({ subjects }));
    }
    emptyAudits(chunks.length);
    f.respond(
      JSON.stringify({
        items: [
          {
            ref: 'S01',
            displayPrompt:
              '旧剧场内部留有竖直木柱和长条观众席，暗红帷幕后是褪色的灰墙和干燥的木质舞台。'.repeat(
                6,
              ),
          },
        ],
      }),
    );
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
          { episodeId: first!.id, quotes: [debut, later] },
          { episodeId: second!.id, quotes: [disguise] },
        ],
      },
    ]),
  });
  expect(
    settled.observations.filter(({ purpose }) => purpose === 'structured-repair'),
  ).toHaveLength(1);
  const modelInput = promptMessages(f.modelRequests[before]!.body).join('\n');
  expect(modelInput).toContain('reviewed_subjects');
  expect(modelInput).toContain('episode_appearances');
  expect(modelInput).toContain('"name":"旧剧场"');
  expect(modelInput).toContain('"name":"缺席者"');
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
          expect.objectContaining({ evidence: [later], attributes: { accessory: '随身铜印' } }),
        ]),
      },
      {
        episodeId: second!.id,
        episodeRevision: second!.revision,
        facts: [
          expect.objectContaining({
            evidence: [disguise],
            attributes: expect.objectContaining({ appearance: '白色戏服' }),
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
  f.respond(
    JSON.stringify({
      subjects: [
        proved(
          portrait(alias, {
            role: '守门人',
            appearance: '白色戏服',
            accessory: '铜印',
            costumeNote: '舞台换装',
            timing: '出场',
          }),
          disguise,
        ),
      ],
    }),
  );
  emptyAudits(1);
  const retry = await json<Task>(await begin([second!.id]), 202);
  expect((await task(p.id, retry.id)).state).toBe('succeeded');
  const after = await json(await call(path(white.id)));
  expect(after).toMatchObject({
    id: white.id,
    name: '白队',
    description: '人工确认的小传',
    displayPrompt: '',
    revision: patch.revision + 1,
    attributes: { role: '守门人', appearance: '手改黑袍', costumeNote: '舞台换装', timing: '出场' },
    episodeIds: expect.arrayContaining([first!.id, second!.id]),
    appearances: expect.arrayContaining([
      {
        episodeId: first!.id,
        episodeRevision: first!.revision + 1,
        facts: expect.arrayContaining([expect.objectContaining({ evidence: [later] })]),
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
  const candidate = (name: string, quote: string) =>
    proved(
      {
        ...extracted(name),
        description: quote,
        displayPrompt: expandedCharacter,
      },
      quote,
    );
  f.respond(JSON.stringify({ subjects: [candidate('A-1', quotes[0]!)] }));
  f.respond(JSON.stringify({ subjects: [candidate('A1', quotes[1]!)] }));
  f.respond(JSON.stringify({ subjects: [candidate('小陈', quotes[2]!)] }));
  f.respond('{"subjects":[]}');
  f.respond(JSON.stringify({ subjects: [candidate('张三', '张三')] }));
  f.respond(JSON.stringify({ subjects: [candidate('张三丰', quotes[3]!)] }));
  f.respond(JSON.stringify({ subjects: [candidate('陈军', quotes[4]!)] }));
  emptyAudits(episodes.length);
  const settled = await extractEpisodes(
    p.id,
    episodes.map(({ id }) => id),
    modelRef,
  );
  expect(settled.state).toBe('succeeded');
  expect(
    settled.observations.filter(({ purpose }) => purpose === 'structured-repair'),
  ).toHaveLength(2);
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

  const reviewed = {
    kind: 'character' as const,
    name: '张三',
    displayRole: '配角',
    description: '',
  };
  const source = {
    text: quotes[3]!,
    context: '',
    styleProfile: '',
    subject: null,
    episodes: [{ id: episodes[3]!.id, label: '第四集' }],
    roster: {
      reviewed: [reviewed],
      known: [{ kind: 'character' as const, name: '张三丰', aliases: [] }],
      listed: [reviewed],
    },
  };
  expect(subjectMentionIndex(source.text, '张三', ['张三丰'])).toBe(-1);
  expect(subjectMentionIndex('灯照着张三眺望远方。', '张三', [])).toBe(3);
  const latin = 'Anna 遇见 Ann2 和 Ann。';
  expect(subjectMentionIndex(latin, 'Ann', [])).toBe(latin.lastIndexOf('Ann'));
  expect(subjectMentionIndex('A12 与 312 并列', '12', [])).toBe(-1);
  expect(completeReviewedSubjects([], source)).toEqual([]);
  expect(completeReviewedSubjects([], { ...source, text: '张三走进大门。' })).toMatchObject([
    { name: '张三', episodeIds: [episodes[3]!.id] },
  ]);
});

it('uses complete manually listed names for omissions and model evidence', () => {
  const names = ['张三', '张三丰'];
  const source = {
    text: '张三丰走进山门。',
    context: '',
    styleProfile: '',
    subject: null,
    episodes: [{ id: randomUUID(), label: '第一集' }],
    roster: {
      known: [],
      reviewed: [],
      listed: names.map((name) => ({ kind: 'character' as const, name })),
    },
  };
  const spec = subjectSpec('subject_extract', undefined, true);
  expect.soft(completeReviewedSubjects([], source).map(({ name }) => name)).toEqual(['张三丰']);
  expect(
    names.map(
      (name) =>
        spec.parseAndValidate(
          JSON.stringify({ subjects: [proved(extracted(name), source.text)] }),
          source,
        ).ok,
    ),
  ).toEqual([false, true]);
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
  const blue = '靛蓝布衣袖口缝着细密针脚，腰间系一条柔软的旧棉绳。'.repeat(8);
  for (const [quote, displayPrompt, attributes] of [
    [first.text, armor, { appearance: '盔甲', emblem: '徽章', comment: '模型备注' }],
    [second.text, blue, { appearance: '蓝衣' }],
  ] as const) {
    f.respond(
      JSON.stringify({ subjects: [proved({ ...extracted(), displayPrompt, attributes }, quote)] }),
    );
  }
  emptyAudits(2);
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
    f.respond('{"subjects":[]}');
    emptyAudits(1);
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
    displayPrompt: blue,
    episodeIds: [second.id],
    appearances: [
      { episodeId: second.id, facts: [{ evidence: [second.text], displayPrompt: blue }] },
    ],
  });
  expect(retained).toHaveProperty('attributes', { appearance: '蓝衣', comment: '手工备注' });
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

it.each(['蓝短褂', ''] as const)(
  'enriches only the episode fact supplying the selected prompt with the first fact %j',
  async (initialPrompt) => {
    const p = await project();
    const alias = '老白';
    const name = '白守一';
    const held = await subject(p.id, { name: alias, description: '', displayPrompt: '' });
    await json(await call(path(held.id), { baseRevision: held.revision, name }, 'PATCH'));
    const [first, second] = await Promise.all([
      episode(p.id, 1, '老白穿蓝色短褂。'),
      episode(p.id, 2, '白守一穿白色礼服。'),
    ]);
    const { modelRef } = await f.chat();
    const expectedEpisode = initialPrompt ? first : second;
    const untouchedEpisode = initialPrompt ? second : first;
    const expanded = (
      initialPrompt
        ? '靛蓝色短褂采用粗棉布裁制，短袖袖边含浅色走线，衣襟扣着暗蓝铜扣。'
        : '白色礼服采用织纹细腻的白布裁制，领口一圈银线，袖口两枚白色纽扣。'
    ).repeat(6);
    f.respond(
      JSON.stringify({
        subjects: [
          proved(
            {
              ...extracted(name),
              description: first.text,
              attributes: { appearance: '蓝色短褂' },
              displayPrompt: initialPrompt,
            },
            first.text,
          ),
        ],
      }),
    );
    f.respond(
      JSON.stringify({
        subjects: [
          proved(
            {
              ...extracted(name),
              description: second.text,
              attributes: { appearance: '白色礼服' },
              displayPrompt: '白色礼服',
            },
            second.text,
          ),
        ],
      }),
    );
    emptyAudits(2);
    f.respond(JSON.stringify({ items: [{ ref: 'S01', displayPrompt: expanded }] }));
    const settled = await extractEpisodes(p.id, [first.id, second.id], modelRef);
    expect(settled.state).toBe('succeeded');
    const enrich = promptMessages(f.modelRequests.at(-1)!.body).at(-1)!;
    expect(enrich).toContain(`"scriptExcerpt":"${expectedEpisode.text}"`);
    expect(enrich).not.toContain(untouchedEpisode.text);
    expect(await json(await call(path(held.id)))).toMatchObject({
      displayPrompt: expanded,
      appearances: expect.arrayContaining([
        {
          episodeId: expectedEpisode.id,
          episodeRevision: expectedEpisode.revision,
          facts: [
            expect.objectContaining({
              evidence: [expectedEpisode.text],
              displayPrompt: expanded,
            }),
          ],
        },
        {
          episodeId: untouchedEpisode.id,
          episodeRevision: untouchedEpisode.revision,
          facts: [
            expect.objectContaining({
              evidence: [untouchedEpisode.text],
              displayPrompt: initialPrompt ? '白色礼服' : '',
            }),
          ],
        },
      ]),
    });
  },
);

it('keeps references out of candidates, enforces owners/revisions, and never promotes another candidate after primary removal', async () => {
  const p = await project(),
    s = await subject(p.id);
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
  await json(
    await call(
      `${path(s.id)}/references`,
      { baseRevision: current.revision, assetIds: [ref], primaryAssetId: ref },
      'PUT',
    ),
  );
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
  expect((await get(s.id)).primaryCandidateId).toBeNull();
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
  const p = await project(`custom:${style.id}`),
    s = await subject(p.id, { generationMode: 'three_view' });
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
  expect(request.prompt).toContain('右侧等宽等高的正面、左侧和背面全身辅视图横向排列');
  expect(request.prompt).toContain('纯白背景');
  expect(request.prompt).toContain(s.displayPrompt);
  const candidates = await json<{ items: CandidateRow[] }>(await call(`${path(s.id)}/candidates`));
  expect(candidates.items).toHaveLength(1);
  expect(candidates.items[0]).toMatchObject({
    displayPrompt: s.displayPrompt,
    source: 'generated',
  });
  const history = await json<{ items: { id: string; displayPrompt: string | null }[] }>(
    await call(`${path(s.id)}/generation-history`),
  );
  expect(history.items).toHaveLength(1);
  expect(history.items[0]!.displayPrompt).toBe(s.displayPrompt);
  for (const publicValue of [candidates, history, await task(p.id, started.id)])
    expect(JSON.stringify(publicValue)).not.toContain('PRIVATE_');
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
      instruction: '把长衫改成绿色',
      parameters: {},
    }),
    202,
  );
  expect((await task(p.id, modelEdit.id)).state).toBe('succeeded');
  expect(
    (await json<{ items: CandidateRow[] }>(await call(`${path(s.id)}/candidates`))).items,
  ).toHaveLength(3);
  const editedHistory = await json<{ items: { displayPrompt: string | null }[] }>(
    await call(`${path(s.id)}/generation-history`),
  );
  expect(editedHistory.items.map((item) => item.displayPrompt)).toEqual([
    null,
    null,
    s.displayPrompt,
  ]);
});

it('isolates four deletion kinds and preserves adopted media through history purge, subject deletion, project copy and archive', async () => {
  const p = await project(),
    s = await subject(p.id);
  const original = await f.asset();
  const history = await f.history(original);
  const selected = await candidate(s.id, original, 'library_selected');
  const upload = await candidate(s.id, await f.asset());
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

it.each(['chunk', 'repair', 'audit'] as const)(
  'stops the next %s after the chat route is disabled while the first call is in flight',
  async (next) => {
    const p = await project();
    const first = await episode(p.id, 1);
    const episodes = next === 'chunk' ? [first, await episode(p.id, 2)] : [first];
    const modelId = 'gpt-image-2';
    await f.imageModel(f.owner.userId, modelId);
    const chat = await f.chat(
      f.owner.userId,
      undefined,
      makeChatRouteFixture(modelId, 'openai', { contextWindow: 32768, maxOutputTokens: 2048 }),
    );
    const before = f.modelRequests.length;
    f.modelResponses.push(async (request) => {
      await f.pool.query(
        "UPDATE mio_provider_model_routes SET enabled=false WHERE raw_model_id=$1 AND operation='chat'",
        [modelId],
      );
      const text =
        next === 'repair'
          ? 'invalid-json'
          : JSON.stringify({
              subjects: [proved(extracted(), first.text)],
            });
      return protocolResponse(request, text);
    });
    const settled = await extractEpisodes(
      p.id,
      episodes.map(({ id }) => id),
      chat.modelRef,
    );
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
