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

const designFields = Object.keys(emptyScriptDesign) as (keyof ScriptDesign)[];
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

function parseDesign(raw: unknown): ParseResult<ScriptDesign> {
  if (!exactFields(raw, designFields))
    return invalidStructure(['scriptDesign'], '必须提供四项独立的剧本设计。');
  const design = { ...emptyScriptDesign };
  for (const field of designFields) {
    const value = raw[field];
    if (!modelText(value, MAX_SCRIPT_DESIGN_BYTES) || value.trim().length === 0)
      return invalidStructure(['scriptDesign', field], '剧本设计须为非空且不超过 16 KiB 的文本。');
    design[field] = value;
  }
  return { ok: true, value: design };
}

export const subjectFields = ['kind', 'name', 'displayRole', 'description'] as const;

export function subjectKey(kind: StructureSubject['kind'], name: string) {
  return kind + ':' + name.replace(/\s+/gu, '').toLowerCase();
}

function hasSourceEvidence(source: readonly string[], name: string, evidence: unknown): boolean {
  return (
    modelText(evidence, 900) &&
    evidence.includes(name.trim()) &&
    source.some((text) => text.includes(evidence))
  );
}

export function parseSubjectFields(
  subject: Record<string, unknown>,
  report: (field: string, code: string, message: string) => void,
  auditSource?: readonly string[],
): StructureSubject | undefined {
  const kind = auditSource !== undefined ? 'character' : subject.kind;
  const { name, displayRole, description } = subject;
  const validKind = kind === 'character' || kind === 'scene' || kind === 'prop';
  if (!validKind) report('kind', 'SUBJECT_KIND_INVALID', '类型必须为 character、scene 或 prop。');
  const validName = modelText(name, MAX_STRUCTURE_SUBJECT_NAME_BYTES) && name.trim().length > 0;
  if (!validName)
    report('name', 'SUBJECT_NAME_INVALID', '主体名称须为非空且不超过 300 UTF-8 字节的文本。');
  else {
    if (auditSource !== undefined && !hasSourceEvidence(auditSource, name, subject.evidence))
      report(
        'evidence',
        'SUBJECT_EVIDENCE_INVALID',
        '请引用含该主体名称的当前片段连续原文，逐字保留证据。',
      );
    if (kind === 'scene' && isSceneLabel(name))
      report('name', 'SUBJECT_NAME_INVALID', '场景必须是实际地点，不能是镜头语言或叙事标记。');
  }
  const validRole = modelText(displayRole, 400);
  if (!validRole)
    report('displayRole', 'SUBJECT_FIELD_INVALID', '角色定位须为不超过 400 UTF-8 字节的文本。');
  const validDescription =
    modelText(description, MAX_STRUCTURE_SUBJECT_DESCRIPTION_BYTES) &&
    description.trim().length > 0;
  if (!validDescription)
    report('description', 'SUBJECT_FIELD_INVALID', '主体描述须为非空且不超过 16 KiB 的文本。');
  if (validKind && validName && validRole && validDescription)
    return {
      kind,
      name: name.trim(),
      displayRole: kind === 'character' ? displayRole.trim() : '',
      description,
    };
  return undefined;
}

function parseSubjects(
  raw: unknown,
  ...audit: [] | [source: readonly string[], list: 'missingCharacters']
): ParseResult<readonly StructureSubject[]> {
  const [auditSource, list = 'subjects'] = audit;
  if (!Array.isArray(raw)) return invalidStructure([list], '必须提供主体数组。');
  const subjects = new Map<string, StructureSubject>();
  const issues: ValidationIssue[] = [];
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
    const parsed = parseSubjectFields(subject, report, auditSource);
    if (!parsed || issues.length > priorIssues) continue;
    const key = subjectKey(parsed.kind, parsed.name);
    if (!subjects.has(key)) subjects.set(key, parsed);
  }
  return issues.length ? { ok: false, issues } : { ok: true, value: [...subjects.values()] };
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
    !modelText(parsed.value.facts, MAX_SCRIPT_DESIGN_BYTES) ||
    parsed.value.facts.trim().length === 0
  )
    return invalidStructure(['facts'], '片段事实须为非空且不超过 16 KiB 的文本。');
  const subjects = parseSubjects(parsed.value.subjects);
  return subjects.ok
    ? { ok: true, value: { facts: parsed.value.facts, subjects: subjects.value } }
    : subjects;
}
