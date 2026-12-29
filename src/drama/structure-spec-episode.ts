import { extractStrictJson } from '../prompts/contracts.ts';
import type { ParseResult, ValidationIssue } from '../prompts/contracts.ts';
import { MAX_DRAMA_EPISODES, MAX_SCRIPT_BATCH_EPISODES } from './script-contracts.ts';
import { plainEpisodeTitle } from './script-dialogue-turn.ts';
import { parseSubjectFields, subjectFields } from './structure-spec-blueprint.ts';
import type { StructureItem, StructureSubject } from './script-contracts.ts';
import { MAX_EPISODE_TEXT_BYTES, MAX_STRUCTURE_BYTES } from './structure-limits.ts';
import { invalidStructure, modelText, structureIssues } from './structure-spec-fields.ts';

type EpisodeDetails = Omit<StructureItem, 'itemId' | 'title' | 'text'>;
export type EpisodeOutline = EpisodeDetails &
  Pick<StructureItem, 'title'> & { readonly episodeNumber: number };
export type EpisodeDraft = EpisodeDetails & Pick<StructureItem, 'title' | 'text'>;
type LongEpisodeOutline = { readonly outline: EpisodeOutline; readonly endPart: number };

type NameField = 'characters' | 'scenes' | 'props';
type SubjectNames = Readonly<Record<NameField, ReadonlySet<string>>>;
type EpisodeValidation = ReturnType<typeof structureIssues>;
const detailsFields = ['keyPlotPoints', 'characters', 'scenes', 'props', 'cliffhanger'];
const outlineFields = ['episodeNumber', 'title', ...detailsFields];
const batchEpisodeFields = ['episodeNumber', 'title', 'keyPlotPoints', 'cliffhanger'];
const batchSubjectFields = [...subjectFields, 'episodeNumbers'];
const longOutlineFields = [...outlineFields, 'endPart'];
const draftFields = ['title', ...detailsFields, 'text'];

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
  field: NameField,
  validation: EpisodeValidation,
): readonly string[] | undefined {
  if (raw === undefined || validation.full) return undefined;
  if (!Array.isArray(raw)) {
    validation.report(
      [field],
      'STRUCTURE_SUBJECT_LIST_INVALID',
      `的 ${field} 必须是本类型蓝图主体的名称数组。`,
      [...legal],
    );
    return undefined;
  }

  const names = new Set<string>();
  let valid = true;
  let candidates: readonly string[] | undefined;
  for (const [index, name] of raw.entries()) {
    if (validation.full) return undefined;
    if (typeof name !== 'string' || !legal.has(name)) {
      validation.report(
        [field, index],
        'STRUCTURE_SUBJECT_UNKNOWN',
        `的 ${field} 第 ${index + 1} 项不匹配本类型的蓝图主体，请从候选名称中选择或删除该项。`,
        (candidates ??= [...legal]),
      );
      valid = false;
    }
    if (typeof name !== 'string') continue;
    if (names.has(name)) {
      validation.report(
        [field, index],
        'STRUCTURE_SUBJECT_DUPLICATE',
        `的 ${field} 第 ${index + 1} 项重复，请只保留一次。`,
        (candidates ??= [...legal]),
      );
      valid = false;
    }
    names.add(name);
  }
  return valid ? [...names] : undefined;
}

function parsePlotPoints(
  raw: unknown,
  validation: EpisodeValidation,
): readonly string[] | undefined {
  if (raw === undefined || validation.full) return undefined;
  const code = 'STRUCTURE_PLOT_POINTS_INVALID';
  if (!Array.isArray(raw)) {
    validation.report(['keyPlotPoints'], code, '的 keyPlotPoints 必须是剧情要点数组。');
    return undefined;
  }
  let valid = raw.length >= 1 && raw.length <= 3;
  if (!valid)
    validation.report(
      ['keyPlotPoints'],
      code,
      `的 keyPlotPoints 有 ${raw.length} 条，请提供 1～3 条。`,
    );

  const points = new Set<string>();
  for (const [index, rawPoint] of raw.entries()) {
    if (validation.full) return undefined;
    const field = `的 keyPlotPoints 第 ${index + 1} 条`;
    if (!modelText(rawPoint, 120)) {
      validation.report(
        ['keyPlotPoints', index],
        code,
        field + '须为有效文本，原始值最多 120 UTF-8 字节，去除首尾空白后请写 2～30 字。',
      );
      valid = false;
      continue;
    }
    const point = rawPoint.trim();
    const length = Array.from(point).length;
    if (length < 2 || length > 30) {
      validation.report(['keyPlotPoints', index], code, field + `为 ${length} 字，请写 2～30 字。`);
      valid = false;
    } else if (valid) {
      points.add(point);
    }
  }
  return valid ? [...points] : undefined;
}

function parseCliffhanger(raw: unknown, validation: EpisodeValidation): string | undefined {
  if (raw === undefined) return undefined;
  const code = 'STRUCTURE_CLIFFHANGER_INVALID';
  const path = ['cliffhanger'];
  if (!modelText(raw, 320)) {
    validation.report(
      path,
      code,
      '的 cliffhanger 须为有效文本，原始值最多 320 UTF-8 字节，去除首尾空白后请写 1～80 字。',
    );
    return undefined;
  }
  const cliffhanger = raw.trim();
  const length = Array.from(cliffhanger).length;
  if (length === 0)
    validation.report(path, code, '的 cliffhanger 为空，请写明本集结尾的悬念或收束。');
  else if (length > 80)
    validation.report(path, code, `的 cliffhanger 为 ${length} 字，请缩短到 80 字以内。`);
  else return cliffhanger;
  return undefined;
}

function parseDetails(
  raw: Record<string, unknown>,
  legal: SubjectNames,
  validation: EpisodeValidation,
): EpisodeDetails | undefined {
  const keyPlotPoints = parsePlotPoints(raw.keyPlotPoints, validation);
  const characters = parseNames(raw.characters, legal.characters, 'characters', validation);
  const scenes = parseNames(raw.scenes, legal.scenes, 'scenes', validation);
  const props = parseNames(raw.props, legal.props, 'props', validation);
  const cliffhanger = parseCliffhanger(raw.cliffhanger, validation);
  if (
    keyPlotPoints === undefined ||
    characters === undefined ||
    scenes === undefined ||
    props === undefined ||
    cliffhanger === undefined
  )
    return undefined;
  return {
    keyPlotPoints,
    characters,
    scenes,
    props,
    cliffhanger,
    summary: keyPlotPoints.join('、'),
  };
}

function parseTitle(raw: unknown, validation: EpisodeValidation): string | undefined {
  if (modelText(raw, 400)) {
    const title = raw.trim();
    if (title.length > 0 && Array.from(title).length <= 100) return title;
  }
  if (raw !== undefined)
    validation.report(
      ['title'],
      'STRUCTURE_TITLE_INVALID',
      '的 title 须为 1～100 字的有效标题，原始值最多 400 UTF-8 字节。',
    );
  return undefined;
}

function parseEpisodeJson(raw: string, label: string): ParseResult<unknown> {
  if (Buffer.byteLength(raw) > MAX_STRUCTURE_BYTES)
    return invalidStructure([], label + '超过结构大小上限。');
  return extractStrictJson(raw);
}

function parseEpisodeList(
  raw: unknown,
  episodeCount: number | null,
  partCount: number | undefined,
  validation: EpisodeValidation,
): { list: readonly unknown[]; countIsValid: boolean } | undefined {
  if (raw === undefined) return undefined;
  const code = 'STRUCTURE_EPISODES_INVALID';
  const path = ['episodes'];
  if (!Array.isArray(raw)) {
    validation.report(path, code, '的 episodes 必须是分集数组。');
    return undefined;
  }

  let countIssue: string | undefined;
  if (partCount !== undefined && raw.length > partCount) {
    const correction =
      episodeCount === null
        ? `请将集数减少至 ${Math.min(partCount, MAX_SCRIPT_BATCH_EPISODES)} 集以内`
        : `请按指定的 ${episodeCount} 集重新分集`;
    countIssue = `的 episodes 有 ${raw.length} 集，原稿只有 ${partCount} 个片段。${correction}，每集至少使用一个片段。`;
  } else if (
    partCount !== undefined &&
    episodeCount === null &&
    raw.length > MAX_SCRIPT_BATCH_EPISODES
  ) {
    countIssue = `的本批大纲最多 ${MAX_SCRIPT_BATCH_EPISODES} 集。`;
  } else if (raw.length < 1 || raw.length > MAX_DRAMA_EPISODES) {
    countIssue = `的 episodes 有 ${raw.length} 集，请提供 1～${MAX_DRAMA_EPISODES} 集。`;
  } else if (episodeCount !== null && raw.length !== episodeCount) {
    countIssue = `的 episodes 有 ${raw.length} 集，须恰好提供 ${episodeCount} 集。`;
  }

  if (countIssue !== undefined) validation.report(path, code, countIssue);
  return { list: raw, countIsValid: countIssue === undefined };
}

function parseOutlineTitle(
  item: Record<string, unknown>,
  episodeNumber: number,
  validation: EpisodeValidation,
) {
  if (item.episodeNumber !== undefined && item.episodeNumber !== episodeNumber)
    validation.report(
      ['episodeNumber'],
      'STRUCTURE_EPISODE_NUMBER_INVALID',
      `的 episodeNumber 须为 ${episodeNumber}，请按输入顺序连续编号。`,
    );
  return parseTitle(item.title, validation);
}

export interface EpisodeBatchInput {
  readonly project: string;
  readonly firstEpisodeNumber: number;
  readonly episodes: readonly Pick<StructureItem, 'title' | 'text'>[];
}

interface EpisodeBatchSubject {
  readonly subject: StructureSubject;
  readonly episodeNumbers: readonly number[];
}

export interface EpisodeBatch {
  readonly subjects: readonly EpisodeBatchSubject[];
  readonly episodes: readonly Omit<EpisodeDraft, NameField>[];
}

function parseBatchSubjects(
  raw: readonly unknown[],
  input: EpisodeBatchInput,
  issues: ValidationIssue[],
): EpisodeBatchSubject[] {
  const subjects: EpisodeBatchSubject[] = [];
  const seen = new Set<string>();
  const first = input.firstEpisodeNumber;
  const last = first + input.episodes.length - 1;
  for (const [index, item] of raw.entries()) {
    const path = ['subjects', index];
    const validation = structureIssues(issues, path, `第 ${index + 1} 个主体`);
    if (validation.full) break;
    const priorIssues = issues.length;
    if (!validation.checkFields(item, batchSubjectFields) || issues.length > priorIssues) continue;
    const report = (field: string, code: string, message: string) => {
      if (!validation.full) issues.push({ path: [...path, field], code, message });
    };
    const subject = parseSubjectFields(item, seen, report);
    const numbers = item.episodeNumbers;
    if (!Array.isArray(numbers) || numbers.length === 0) {
      report('episodeNumbers', 'SUBJECT_EPISODE_REFS_INVALID', '请提供非空的本批出场集号数组。');
      continue;
    }
    const unique = new Set<number>();
    for (const [pos, number] of numbers.entries()) {
      if (validation.full) break;
      if (!Number.isSafeInteger(number) || number < first || number > last)
        issues.push({
          path: [...path, 'episodeNumbers', pos],
          code: 'SUBJECT_EPISODE_REF_INVALID',
          message: `出场集号须为本批第 ${first} 至 ${last} 集之间的整数。`,
        });
      else unique.add(number);
    }
    if (subject && issues.length === priorIssues)
      subjects.push({ subject, episodeNumbers: [...unique].sort((a, b) => a - b) });
  }
  return subjects;
}

export function parseEpisodeBatch(
  raw: string,
  input: EpisodeBatchInput,
): ParseResult<EpisodeBatch> {
  const parsed = parseEpisodeJson(raw, '分集大纲和主体');
  if (!parsed.ok) return parsed;
  const issues: ValidationIssue[] = [];
  const root = structureIssues(issues, [], '本批');
  const value = parsed.value;
  if (!root.checkFields(value, ['episodes', 'subjects'])) return { ok: false, issues };
  if (!Array.isArray(value.subjects)) return invalidStructure(['subjects'], '必须提供主体数组。');
  const subjects = parseBatchSubjects(value.subjects, input, issues);
  const list = parseEpisodeList(value.episodes, input.episodes.length, undefined, root);
  if (!list?.countIsValid) return { ok: false, issues };
  const episodes: Omit<EpisodeDraft, NameField>[] = [];
  for (const [index, item] of list.list.entries()) {
    if (root.full) break;
    const number = input.firstEpisodeNumber + index;
    const validation = structureIssues(issues, ['episodes', index], `第 ${number} 集`);
    if (!validation.checkFields(item, batchEpisodeFields)) continue;
    const title = parseOutlineTitle(item, number, validation);
    const keyPlotPoints = parsePlotPoints(item.keyPlotPoints, validation);
    const cliffhanger = parseCliffhanger(item.cliffhanger, validation);
    if (title === undefined || !keyPlotPoints || cliffhanger === undefined) continue;
    const source = input.episodes[index]!;
    const plainTitle = source.title === '' ? plainEpisodeTitle(title) : source.title;
    if (!plainTitle) {
      validation.report(['title'], 'STRUCTURE_TITLE_INVALID', '请提供去掉集号后的纯标题。');
      continue;
    }
    episodes.push({
      title: plainTitle,
      text: source.text,
      keyPlotPoints,
      cliffhanger,
      summary: keyPlotPoints.join('、'),
    });
  }
  return issues.length ? { ok: false, issues } : { ok: true, value: { subjects, episodes } };
}

function parseEndPart(
  raw: unknown,
  precedingEnd: number,
  partCount: number,
  laterEpisodes: number | undefined,
  finalEpisode: boolean,
  validation: EpisodeValidation,
): number | undefined {
  if (raw === undefined) return undefined;
  const code = 'STRUCTURE_END_PART_INVALID';
  const path = ['endPart'];
  if (finalEpisode) {
    if (raw === partCount && Number.isInteger(raw)) return raw;
    validation.report(
      path,
      code,
      `是最后一集，请将 endPart 设为原稿最后一个片段的整数编号 ${partCount}。`,
    );
    return undefined;
  }

  const lower = laterEpisodes === undefined ? 1 : precedingEnd + 1;
  const upper = partCount - (laterEpisodes ?? 0);
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > partCount) {
    validation.report(path, code, `的 endPart 须为 ${lower}～${upper} 的整数。`);
    return undefined;
  }
  if (laterEpisodes === undefined) {
    if (raw <= precedingEnd)
      validation.report(
        path,
        code,
        `的 endPart 为 ${raw}，未大于前一集的 ${precedingEnd}。请删减或合并冲突分集，或调整保留分集的 endPart，使编号严格递增。`,
      );
    return raw;
  }
  if (raw > upper)
    validation.report(
      path,
      code,
      `的 endPart 为 ${raw}，须改为 ${lower}～${upper} 的整数，给后续 ${laterEpisodes} 集各留至少一个片段。`,
    );
  else if (raw < lower)
    validation.report(
      path,
      code,
      `的 endPart 为 ${raw}，须改为 ${lower}～${upper} 的整数，使编号递增且每集至少使用一个片段。`,
    );
  else return raw;
  return undefined;
}

export function parseOutlines(
  raw: string,
  legal: SubjectNames,
  episodeCount: number | null,
): ParseResult<readonly EpisodeOutline[]>;
export function parseOutlines(
  raw: string,
  legal: SubjectNames,
  episodeCount: number | null,
  partBytes: readonly number[],
): ParseResult<readonly LongEpisodeOutline[]>;
export function parseOutlines(
  raw: string,
  legal: SubjectNames,
  episodeCount: number | null,
  partBytes?: readonly number[],
): ParseResult<readonly (EpisodeOutline | LongEpisodeOutline)[]> {
  const partCount = partBytes?.length;
  const label = partCount === undefined ? '分集大纲' : '长稿分集大纲';
  const parsed = parseEpisodeJson(raw, label);
  if (!parsed.ok) return parsed;

  const issues: ValidationIssue[] = [];
  const root = structureIssues(issues, [], label);
  if (!root.checkFields(parsed.value, ['episodes'])) return { ok: false, issues };
  const parsedEpisodes = parseEpisodeList(parsed.value.episodes, episodeCount, partCount, root);
  if (parsedEpisodes === undefined) return { ok: false, issues };

  const { list, countIsValid } = parsedEpisodes;
  const keepEpisodes = countIsValid || (episodeCount !== null && list.length < episodeCount);
  const fields = partCount === undefined ? outlineFields : longOutlineFields;
  const episodes: (EpisodeOutline | LongEpisodeOutline)[] = [];
  let previousEndPart = 0;
  for (const [index, item] of list.entries()) {
    if (root.full) break;
    const precedingEnd = previousEndPart;
    // Keep one part for an invalid boundary when the episode can stay in the list.
    previousEndPart = keepEpisodes ? precedingEnd + 1 : 0;
    const episodeNumber = index + 1;
    const validation = structureIssues(issues, ['episodes', index], `第 ${episodeNumber} 集`);
    if (!validation.checkFields(item, fields, legal)) continue;
    const title = parseOutlineTitle(item, episodeNumber, validation);
    const endPart =
      partCount === undefined
        ? undefined
        : parseEndPart(
            item.endPart,
            precedingEnd,
            partCount,
            keepEpisodes ? list.length - episodeNumber : undefined,
            countIsValid && episodeNumber === list.length,
            validation,
          );
    if (endPart !== undefined && partBytes !== undefined) {
      previousEndPart = endPart;
      let bytes = 0;
      for (let part = precedingEnd; part < endPart; part++) bytes += partBytes[part]!;
      if (bytes > MAX_EPISODE_TEXT_BYTES)
        validation.report(
          ['endPart'],
          'STRUCTURE_END_PART_INVALID',
          `的片段 ${precedingEnd + 1}～${endPart} 共 ${bytes} 字节。请调整分集边界，使每集不超过 ${MAX_EPISODE_TEXT_BYTES} 字节。`,
        );
    }
    const details = parseDetails(item, legal, validation);
    if (issues.length > 0 || title === undefined || details === undefined) continue;
    const outline = { ...details, episodeNumber, title };
    episodes.push(endPart === undefined ? outline : { outline, endPart });
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, value: episodes };
}

export function parseEpisodeDraft(
  raw: string,
  legal: SubjectNames,
  episodeNumber?: number,
): ParseResult<EpisodeDraft> {
  const label = episodeNumber === undefined ? '本集' : `第 ${episodeNumber} 集`;
  const parsed = parseEpisodeJson(raw, label);
  if (!parsed.ok) return parsed;

  const issues: ValidationIssue[] = [];
  const validation = structureIssues(issues, [], label);
  const value = parsed.value;
  if (!validation.checkFields(value, draftFields, legal)) return { ok: false, issues };
  const title = parseTitle(value.title, validation);
  const text = value.text;
  const validText = modelText(text, MAX_EPISODE_TEXT_BYTES) && text.trim().length > 0;
  if (text !== undefined && !validText)
    validation.report(
      ['text'],
      'STRUCTURE_TEXT_INVALID',
      '的 text 须为非空且不超过 256 KiB 的完整正文。',
    );
  const details = parseDetails(value, legal, validation);
  return issues.length === 0 && title !== undefined && validText && details !== undefined
    ? { ok: true, value: { ...details, title, text } }
    : { ok: false, issues };
}
