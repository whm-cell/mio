import { extractStrictJson } from '../prompts/contracts.ts';
import type { ParseResult, ValidationIssue } from '../prompts/contracts.ts';
import { emptyScriptDesign } from './script-contracts.ts';
import type { ScriptBlueprint, ScriptDesign, StructureSubject } from './script-contracts.ts';
import {
  MAX_SCRIPT_DESIGN_BYTES,
  MAX_STRUCTURE_BYTES,
  MAX_STRUCTURE_SUBJECT_NAME_BYTES,
  MAX_STRUCTURE_SUBJECT_DESCRIPTION_BYTES,
} from './structure-limits.ts';
import {
  exactFields,
  invalidStructure,
  modelText,
  structureIssues,
} from './structure-spec-fields.ts';

const designLengths = {
  storySynopsis: [24, 220],
  storyBackground: [20, 180],
  worldSetting: [18, 180],
  coreConflict: [18, 180],
} as const satisfies Record<keyof ScriptDesign, readonly [number, number]>;
const designFields = Object.keys(designLengths) as (keyof ScriptDesign)[];
const placeholder =
  /^(?:待补充|待完善|未提及|未说明|未提供|暂无信息|无相关信息|无法判断|无法确定|不详|未知)/u;
const boilerplate =
  /相关正文事实|剧本中明确出场|剧本中明确出现|从剧本正文可见|文本出现的时间或时代线索包括|开场状态和背景信息依据剧本|后续应以人物行动/u;
const cameraTerm =
  /^(?:大?特写(?:镜头)?|极(?:近)?特写|[中近全远]景(?:镜头)?|全景拉远|大远景|(?:运动|固定|跟随|过肩|主观|环绕|慢)镜头|运镜|跟[拍镜]|[航俯仰平侧]拍|固定机位|空镜(?:头)?|[推拉摇移]镜(?:头)?|推近|拉远|微距(?:镜头)?|升格|快速剪辑|蒙太奇|淡入|淡出|转场)$/u;
const heading =
  /^(?:(?:镜头|shot)[#编号]*[\d一二两三四五六七八九十]*|(?:定格)?第?[\d一二两三四五六七八九十]+[集场幕](?:终|结束)?|剧情要点|出场主体|集尾钩子|完整剧本|故事梗概|故事背景|世界观设定|核心冲突)$/iu;

function isSceneLabel(name: string): boolean {
  const compact = name.replace(/[\s\p{Ps}\p{Pe}·：:*#，。.—-]/gu, '');
  if (heading.test(compact)) return true;
  return compact
    .replace(/^(?:镜头|shot)[\d一二两三四五六七八九十]*/iu, '')
    .split(/[/／、,+＋与和|｜]/u)
    .every((part) => cameraTerm.test(part));
}

function useful(value: string): boolean {
  const compact = value.replace(/\s+/gu, '');
  return compact.length > 0 && !placeholder.test(compact) && !boilerplate.test(compact);
}

function semanticText(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}\p{M}_]/gu, '');
}

/** Detect near rewrites with bounded edit distance on already length-limited design fields. */
function designRepeats(left: string, right: string): boolean {
  const a = Array.from(left);
  const b = Array.from(right);
  const longest = Math.max(a.length, b.length);
  const shortest = Math.min(a.length, b.length);
  if (shortest / longest >= 0.85 && (left.includes(right) || right.includes(left))) return true;
  const distanceLimit = Math.floor(longest * 0.08);
  if (longest - shortest > distanceLimit) return false;

  const distances = b.map((_, index) => index + 1);
  for (const [i, point] of a.entries()) {
    let diagonal = i;
    let before = i + 1;
    for (const [j, compare] of b.entries()) {
      const above = distances[j]!;
      before = Math.min(above + 1, before + 1, diagonal + Number(point !== compare));
      distances[j] = before;
      diagonal = above;
    }
  }
  return distances.at(-1)! <= distanceLimit;
}

function parseDesign(raw: unknown): ParseResult<ScriptDesign> {
  if (!exactFields(raw, designFields))
    return invalidStructure(['scriptDesign'], '必须提供四项独立的剧本设计。');
  const design = { ...emptyScriptDesign };
  const prior = new Map<keyof ScriptDesign, string>();
  for (const field of designFields) {
    const value = raw[field];
    const path = ['scriptDesign', field];
    if (!modelText(value, MAX_SCRIPT_DESIGN_BYTES) || !useful(value))
      return invalidStructure(path, '请写具体的剧本事实，不使用占位词或说明套话。');
    const semantic = semanticText(value);
    const length = Array.from(semantic).length;
    const [min, max] = designLengths[field];
    if (length < min || length > max)
      return invalidStructure(path, `请在 ${min}～${max} 个有效文字内表达完整要点。`);
    for (const [other, existing] of prior)
      if (designRepeats(semantic, existing))
        return invalidStructure(path, `不得复制或近似改写 ${other}。`);
    prior.set(field, semantic);
    design[field] = value;
  }
  return { ok: true, value: design };
}

export const subjectFields = ['kind', 'name', 'displayRole', 'description'] as const;

function hasSourceEvidence(source: readonly string[], name: string, evidence: unknown): boolean {
  return (
    modelText(evidence, 900) &&
    evidence.includes(name.trim()) &&
    source.some((text) => text.includes(evidence))
  );
}

export function parseSubjectFields(
  subject: Record<string, unknown>,
  seen: Set<string>,
  report: (field: string, code: string, message: string) => void,
  auditSource?: readonly string[],
): StructureSubject | undefined {
  const kind = auditSource !== undefined ? 'character' : subject.kind;
  const { name, displayRole, description } = subject;
  const validKind = kind === 'character' || kind === 'scene' || kind === 'prop';
  if (!validKind) report('kind', 'SUBJECT_KIND_INVALID', '类型必须为 character、scene 或 prop。');
  const validName =
    modelText(name, MAX_STRUCTURE_SUBJECT_NAME_BYTES) &&
    useful(name) &&
    !/^(?:[#*]|\d+[.、]|(?:角色|场景|道具)\s*[:：])/u.test(name.trim());
  if (!validName) report('name', 'SUBJECT_NAME_INVALID', '请使用干净的主体名称。');
  else {
    if (auditSource !== undefined && !hasSourceEvidence(auditSource, name, subject.evidence))
      report(
        'evidence',
        'SUBJECT_EVIDENCE_INVALID',
        '请引用含该主体名称的当前片段连续原文，逐字保留证据。',
      );
    if (kind === 'scene' && isSceneLabel(name))
      report('name', 'SUBJECT_NAME_INVALID', '场景必须是实际地点，不能是镜头语言或叙事标记。');
    if (validKind) {
      const key = kind + ':' + name.trim();
      if (seen.has(key)) report('name', 'SUBJECT_DUPLICATE', '同类型同名主体必须合并。');
      seen.add(key);
    }
  }
  const validRole =
    modelText(displayRole, 400) &&
    (displayRole === '' || ((!validKind || kind === 'character') && useful(displayRole)));
  if (!validRole)
    report('displayRole', 'SUBJECT_FIELD_INVALID', '角色定位须为有效文本，非角色使用空字符串。');
  const validDescription =
    modelText(description, MAX_STRUCTURE_SUBJECT_DESCRIPTION_BYTES) && useful(description);
  if (!validDescription)
    report('description', 'SUBJECT_FIELD_INVALID', '请提供具体事实，不使用占位或解释性套话。');
  if (validKind && validName && validRole && validDescription)
    return { kind, name: name.trim(), displayRole, description };
  return undefined;
}

function parseSubjects(
  raw: unknown,
  ...audit: [] | [source: readonly string[], list: 'missingCharacters']
): ParseResult<readonly StructureSubject[]> {
  const [auditSource, list = 'subjects'] = audit;
  if (!Array.isArray(raw)) return invalidStructure([list], '必须提供主体数组。');
  const subjects: StructureSubject[] = [];
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  const fields =
    list === 'missingCharacters'
      ? ['name', 'displayRole', 'description', 'evidence']
      : subjectFields;
  for (const [index, subject] of raw.entries()) {
    const validation = structureIssues(issues, [list, index], `第 ${index + 1} 个主体`);
    if (validation.full) break;
    const priorIssues = issues.length;
    if (!validation.checkFields(subject, fields) || issues.length > priorIssues) continue;
    const report = (field: string, code: string, message: string) => {
      if (!validation.full) issues.push({ path: [list, index, field], code, message });
    };
    const parsed = parseSubjectFields(subject, seen, report, auditSource);
    if (parsed) subjects.push(parsed);
  }
  return issues.length ? { ok: false, issues } : { ok: true, value: subjects };
}

export function parseBlueprint(
  raw: string,
  verifiedSubjects?: readonly StructureSubject[],
): ParseResult<ScriptBlueprint> {
  if (Buffer.byteLength(raw) > MAX_STRUCTURE_BYTES)
    return invalidStructure([], '输出超过结构大小上限。');
  const parsed = extractStrictJson(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  const fields = verifiedSubjects === undefined ? ['scriptDesign', 'subjects'] : ['scriptDesign'];
  if (!exactFields(value, fields)) return invalidStructure([], `请仅提供 ${fields.join(' 和 ')}。`);
  const design = parseDesign(value.scriptDesign);
  if (!design.ok) return design;
  if (verifiedSubjects !== undefined)
    return { ok: true, value: { scriptDesign: design.value, subjects: verifiedSubjects } };
  const subjects = parseSubjects(value.subjects);
  if (!subjects.ok) return subjects;
  return { ok: true, value: { scriptDesign: design.value, subjects: subjects.value } };
}

export function parseBlueprintCharacterAudit(
  raw: string,
  script: string,
): ParseResult<readonly StructureSubject[]> {
  const parsed = extractStrictJson(raw);
  if (!parsed.ok) return parsed;
  if (!exactFields(parsed.value, ['missingCharacters']))
    return invalidStructure(['missingCharacters'], '请提供新增角色数组，未发现遗漏时返回空数组。');
  return parseSubjects(parsed.value.missingCharacters, [script], 'missingCharacters');
}

export function parseScriptPartFacts(raw: string): ParseResult<{
  readonly facts: string;
  readonly subjects: readonly StructureSubject[];
}> {
  const parsed = extractStrictJson(raw);
  if (!parsed.ok) return parsed;
  if (
    !exactFields(parsed.value, ['facts', 'subjects']) ||
    !modelText(parsed.value.facts, 1800) ||
    !useful(parsed.value.facts)
  )
    return invalidStructure(['facts'], '请给出用于全剧分集的关键事实，最多 1800 UTF-8 字节。');
  const subjects = parseSubjects(parsed.value.subjects);
  return subjects.ok
    ? { ok: true, value: { facts: parsed.value.facts, subjects: subjects.value } }
    : subjects;
}
