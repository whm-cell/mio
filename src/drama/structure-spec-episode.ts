import { extractStrictJson } from '../prompts/contracts.ts';
import type { ParseResult } from '../prompts/contracts.ts';
import { MAX_DRAMA_EPISODES } from './script-contracts.ts';
import type { StructureItem, StructureSubject } from './script-contracts.ts';
import { MAX_EPISODE_TEXT_BYTES, MAX_STRUCTURE_BYTES } from './structure-limits.ts';
import { exactFields, invalidStructure, modelText } from './structure-spec-fields.ts';
import type { FieldPath } from './structure-spec-fields.ts';

type EpisodeDetails = Omit<StructureItem, 'itemId' | 'title' | 'text'>;
export type EpisodeOutline = EpisodeDetails &
  Pick<StructureItem, 'title'> & { readonly episodeNumber: number };
export type EpisodeDraft = EpisodeDetails & Pick<StructureItem, 'title' | 'text'>;

type NameField = 'characters' | 'scenes' | 'props';
type SubjectNames = Readonly<Record<NameField, ReadonlySet<string>>>;
const detailsFields = ['keyPlotPoints', 'characters', 'scenes', 'props', 'cliffhanger'];

export function episodeSubjectNames(subjects: readonly StructureSubject[]): SubjectNames {
  const names = {
    characters: new Set<string>(),
    scenes: new Set<string>(),
    props: new Set<string>(),
  };
  for (const subject of subjects) {
    const field =
      subject.kind === 'character' ? 'characters' : subject.kind === 'scene' ? 'scenes' : 'props';
    names[field].add(subject.name);
  }
  return names;
}

function parseNames(
  raw: unknown,
  legal: ReadonlySet<string>,
  path: FieldPath,
): ParseResult<readonly string[]> {
  if (!Array.isArray(raw)) return invalidStructure(path, '请提供主体名称数组。', [...legal]);
  const names = new Set<string>();
  for (const name of raw) {
    if (typeof name !== 'string' || !legal.has(name) || names.has(name))
      return invalidStructure(path, '主体名称必须唯一且与本类型蓝图主体名称完全一致。', [...legal]);
    names.add(name);
  }
  return { ok: true, value: [...names] };
}

function lengthInRange(value: string, min: number, max: number): boolean {
  const length = Array.from(value).length;
  return length >= min && length <= max;
}

function parseDetails(
  raw: Record<string, unknown>,
  legal: SubjectNames,
  path: FieldPath,
): ParseResult<EpisodeDetails> {
  const { keyPlotPoints: points, cliffhanger } = raw;
  if (
    !Array.isArray(points) ||
    points.length !== 2 ||
    !points.every(
      (point): point is string => modelText(point, 40) && lengthInRange(point.trim(), 4, 10),
    ) ||
    points[0]!.trim() === points[1]!.trim()
  )
    return invalidStructure([...path, 'keyPlotPoints'], '剧情要点须为两条不同的 4～10 字短句。');
  if (
    !modelText(cliffhanger, 160) ||
    !lengthInRange(cliffhanger.trim(), 15, 40) ||
    !/[。.]$/u.test(cliffhanger.trim())
  )
    return invalidStructure(
      [...path, 'cliffhanger'],
      '集尾钩子须为 15～40 字的陈述句并以句号结尾。',
    );

  const characters = parseNames(raw.characters, legal.characters, [...path, 'characters']);
  if (!characters.ok) return characters;
  const scenes = parseNames(raw.scenes, legal.scenes, [...path, 'scenes']);
  if (!scenes.ok) return scenes;
  const props = parseNames(raw.props, legal.props, [...path, 'props']);
  if (!props.ok) return props;
  const keyPlotPoints = points.map((point) => point.trim());
  return {
    ok: true,
    value: {
      keyPlotPoints,
      characters: characters.value,
      scenes: scenes.value,
      props: props.value,
      cliffhanger: cliffhanger.trim(),
      summary: keyPlotPoints.join('、'),
    },
  };
}

function titleIsValid(value: unknown): value is string {
  return modelText(value, 400) && lengthInRange(value.trim(), 1, 100);
}

export function parseOutlines(
  raw: string,
  legal: SubjectNames,
  episodeCount: number | null,
): ParseResult<readonly EpisodeOutline[]> {
  if (Buffer.byteLength(raw) > MAX_STRUCTURE_BYTES)
    return invalidStructure([], '分集大纲超过结构大小上限。');
  const parsed = extractStrictJson(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (
    !exactFields(value, ['episodes']) ||
    !Array.isArray(value.episodes) ||
    value.episodes.length < 1 ||
    value.episodes.length > MAX_DRAMA_EPISODES ||
    (episodeCount !== null && value.episodes.length !== episodeCount)
  )
    return invalidStructure(
      ['episodes'],
      episodeCount === null
        ? `分集大纲应包含 1～${MAX_DRAMA_EPISODES} 个分集。`
        : `分集大纲应恰好包含 ${episodeCount} 个分集。`,
    );
  const episodes: EpisodeOutline[] = [];
  for (const [index, item] of value.episodes.entries()) {
    const path = ['episodes', index];
    if (
      !exactFields(item, ['episodeNumber', 'title', ...detailsFields]) ||
      item.episodeNumber !== index + 1
    )
      return invalidStructure(path, '大纲字段必须完整，集号从 1 开始连续递增。');
    if (!titleIsValid(item.title))
      return invalidStructure([...path, 'title'], '缺少有效的分集标题。');
    const details = parseDetails(item, legal, path);
    if (!details.ok) return details;
    episodes.push({ ...details.value, episodeNumber: index + 1, title: item.title.trim() });
  }
  return { ok: true, value: episodes };
}

export function parseEpisodeDraft(raw: string, legal: SubjectNames): ParseResult<EpisodeDraft> {
  if (Buffer.byteLength(raw) > MAX_STRUCTURE_BYTES)
    return invalidStructure([], '单集输出超过结构大小上限。');
  const parsed = extractStrictJson(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (!exactFields(value, ['title', ...detailsFields, 'text']))
    return invalidStructure([], '请仅提供完整的本集字段。');
  const title = value.title;
  if (!titleIsValid(title)) return invalidStructure(['title'], '缺少有效的分集标题。');
  if (!modelText(value.text, MAX_EPISODE_TEXT_BYTES) || value.text.trim().length === 0)
    return invalidStructure(['text'], '请提供非空且不超过 256 KiB 的完整本集正文。');
  const details = parseDetails(value, legal, []);
  return details.ok
    ? { ok: true, value: { ...details.value, title: title.trim(), text: value.text } }
    : details;
}
