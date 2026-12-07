import { createRefTable } from '../prompts/refs.ts';
import type { RefTable } from '../prompts/refs.ts';
import { extractStrictJson } from '../prompts/contracts.ts';
import { STRUCTURED_OUTPUT_BUDGET } from '../prompts/budget.ts';
import type {
  ParseResult,
  PromptInput,
  StructuredPromptSpec,
  ValidationIssue,
} from '../prompts/contracts.ts';
import { formatDataBlock } from '../prompts/envelope.ts';
import {
  sceneDescriptionSystem,
  subjectFieldsSystem,
  subjectDiscoverSystem,
  subjectCardsSystem,
  SEEDREAM5_LITE_CONSTRAINTS,
} from './prompts/subject-templates.ts';
import type {
  ExtractedSubject,
  FrozenSubjectCard,
  SubjectFactFields,
  SubjectKind,
  SubjectPromptInput,
} from './subject-contracts.ts';
import { compileSubjectPrompt } from './subject-compiler.ts';
import {
  IMAGE_MAX_PROMPT_CHARACTERS,
  imagePromptWithinBudget,
} from '../generations/image/contracts.ts';
import {
  foldSubjectText,
  isStorableSubjectName,
  subjectAppearance,
  namedDiscoveryTarget,
  subjectIdentityKey,
} from './subject-extraction.ts';
import type { prepareSubjectDiscovery } from './subject-extraction.ts';

const subjectKeys = [
  'kind',
  'name',
  'description',
  'attributes',
  'displayPrompt',
  'artStyle',
  'constraint',
  'episodeRefs',
];
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function text(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !value.includes('\u0000') &&
    Buffer.byteLength(value) <= max
  );
}
function extractedAttributes(
  kind: ExtractedSubject['kind'],
  attributes: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  if (kind !== 'scene') return attributes;
  const { scene_type, time_setting, ...fields } = attributes;
  return {
    ...fields,
    ...(scene_type !== undefined && fields.sceneType === undefined
      ? { sceneType: scene_type }
      : {}),
    ...(time_setting !== undefined && fields.timeSetting === undefined
      ? { timeSetting: time_setting }
      : {}),
  };
}
function refs(input: SubjectPromptInput) {
  const result = createRefTable('E', input.episodes);
  if (!result.ok) throw new TypeError('Invalid frozen episode references');
  return result.value;
}
function invalid(
  message: string,
  path: ValidationIssue['path'] = ['subjects'],
  code = 'SUBJECT_OUTPUT_INVALID',
): ParseResult<never> {
  return { ok: false, issues: [{ path, code, message }] };
}

type SubjectIssue = (
  path: ValidationIssue['path'],
  code: string,
  message: string,
  legalCandidates?: readonly string[],
) => void;
const MAX_SUBJECT_ISSUES = 20;
export const MAX_SUBJECTS = 54;
const MAX_SUBJECT_ATTRIBUTES = 32;

function removeExcessEntries(field: string, max: number, length: number): string {
  const first = `${field}[${max}]`;
  return length - max === 1
    ? `Remove the excess entry at ${first}.`
    : `Remove the excess entries from ${first} through ${field}[${length - 1}].`;
}

function unexpectedFieldMessage(key: string, label = 'field'): string {
  if (key.length <= 100) return `Remove the unexpected ${label} ${JSON.stringify(key)}.`;
  const preview = key.slice(0, 100).toWellFormed() + '…';
  return `Remove the unexpected ${label} ${JSON.stringify(preview)}. See the full key in the path.`;
}

function parseSubjectValues(
  item: Record<string, unknown>,
  input: SubjectPromptInput,
  table: RefTable<string>,
  report: SubjectIssue,
): ExtractedSubject | undefined {
  const { kind, name, description, attributes, displayPrompt, artStyle, constraint, episodeRefs } =
    item;
  const validKind = kind === 'character' || kind === 'scene' || kind === 'prop';
  if (Object.hasOwn(item, 'kind') && !validKind)
    report(['kind'], 'SUBJECT_KIND_INVALID', 'Use kind "character", "scene" or "prop".');
  const validName = isStorableSubjectName(name);
  if (Object.hasOwn(item, 'name') && !validName)
    report(['name'], 'SUBJECT_NAME_INVALID', 'Provide a nonempty name of up to 100 characters.');
  if (input.subject !== null) {
    if (validKind && kind !== input.subject.kind)
      report(['kind'], 'SUBJECT_IDENTITY_CHANGED', 'Keep the input subject kind.');
    if (validName && name !== input.subject.name)
      report(['name'], 'SUBJECT_IDENTITY_CHANGED', 'Keep the input subject name exactly as given.');
  }
  const checkText = (key: string, value: unknown, max: number): value is string => {
    if (text(value, max)) return true;
    if (Object.hasOwn(item, key))
      report([key], 'SUBJECT_FIELD_INVALID', `Provide a string of at most ${max} UTF-8 bytes.`);
    return false;
  };
  const descriptionOk = checkText('description', description, 12000);
  const displayOk = checkText('displayPrompt', displayPrompt, 12000);
  const styleOk = checkText('artStyle', artStyle, 4000);
  const constraintOk = checkText('constraint', constraint, 4000);
  const hasAttributes = record(attributes);
  const attributeNames = hasAttributes ? Object.keys(attributes) : [];
  const excessAttribute = attributeNames[MAX_SUBJECT_ATTRIBUTES];
  const attributesOk = hasAttributes && excessAttribute === undefined;
  if (hasAttributes) {
    if (excessAttribute !== undefined)
      report(
        ['attributes', excessAttribute],
        'SUBJECT_ATTRIBUTES_INVALID',
        `Keep at most ${MAX_SUBJECT_ATTRIBUTES} attributes. Remove excess keys beginning with this key (${attributeNames.length - MAX_SUBJECT_ATTRIBUTES} total).`,
      );
    for (const key of attributeNames.slice(0, MAX_SUBJECT_ATTRIBUTES)) {
      if (!text(key, 200) || !text(attributes[key], 4000))
        report(
          ['attributes', key],
          'SUBJECT_ATTRIBUTES_INVALID',
          'Use string keys up to 200 bytes and string values up to 4000 bytes.',
        );
    }
  } else if (Object.hasOwn(item, 'attributes'))
    report(['attributes'], 'SUBJECT_ATTRIBUTES_INVALID', 'Provide an object with string values.');

  const episodeIds: string[] = [];
  const minRefs = 0;
  const maxRefs = input.episodes.length;
  if (Array.isArray(episodeRefs)) {
    const invalidCount = episodeRefs.length < minRefs || episodeRefs.length > maxRefs;
    if (invalidCount)
      report(
        ['episodeRefs'],
        'SUBJECT_EPISODE_REFS_INVALID',
        `Provide ${minRefs} to ${maxRefs} declared episode codes.`,
      );
    // A prefix of maxRefs + MAX_SUBJECT_ISSUES entries must contain the full issue budget.
    const candidates = episodeRefs.slice(0, maxRefs + MAX_SUBJECT_ISSUES);
    const seen = new Set<string>();
    for (const [index, code] of candidates.entries()) {
      if (typeof code !== 'string') {
        report(
          ['episodeRefs', index],
          'SUBJECT_EPISODE_REF_INVALID',
          'Use a declared episode code.',
        );
        continue;
      }
      const resolved = table.resolve(code);
      if (!resolved.ok) {
        const { code, message, legalCandidates } = resolved.issues[0]!;
        report(['episodeRefs', index], code, message, legalCandidates);
      } else if (seen.has(resolved.value)) {
        report(['episodeRefs', index], 'SUBJECT_EPISODE_REF_DUPLICATE', 'List this episode once.');
      } else {
        seen.add(resolved.value);
        episodeIds.push(resolved.value);
      }
    }
  } else if (Object.hasOwn(item, 'episodeRefs'))
    report(
      ['episodeRefs'],
      'SUBJECT_EPISODE_REFS_INVALID',
      'Provide an array of declared episode codes.',
    );

  if (validKind && displayOk) {
    const displayIssues = displayPromptIssues(
      {
        kind,
        displayPrompt,
        artStyle: styleOk ? artStyle : undefined,
        constraint: constraintOk ? constraint : undefined,
      },
      input.styleProfile,
    );
    for (const issue of displayIssues) report(['displayPrompt'], issue.code, issue.message);
  }
  if (
    !validKind ||
    !validName ||
    !descriptionOk ||
    !displayOk ||
    !styleOk ||
    !constraintOk ||
    !attributesOk
  )
    return undefined;
  return {
    kind,
    name: name.trim(),
    description,
    attributes: extractedAttributes(kind, attributes as Record<string, string>),
    displayPrompt,
    artStyle,
    constraint,
    episodeIds,
  };
}

function parseSubjects(
  raw: string,
  input: SubjectPromptInput,
): ParseResult<readonly ExtractedSubject[]> {
  const parsed = extractStrictJson(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (Buffer.byteLength(raw) > 512 * 1024 || !record(value))
    return invalid('Provide a JSON object containing the subject array within the output limit.', [
      'subjects',
    ]);
  const field = 'subjects';
  const items = value[field];
  const issues: ValidationIssue[] = [];
  const maxItems = 1;
  if (!Array.isArray(items) || items.length > maxItems || items.length === 0) {
    const expected = 'Provide a subjects array containing exactly one item.';
    issues.push({
      path: [field],
      code: 'SUBJECT_OUTPUT_INVALID',
      message:
        Array.isArray(items) && items.length > maxItems
          ? `${expected} ${removeExcessEntries(field, maxItems, items.length)}`
          : expected,
    });
  }
  const unexpectedFields = Object.keys(value).filter((key) => key !== field);
  for (const key of unexpectedFields.slice(0, MAX_SUBJECT_ISSUES - issues.length)) {
    issues.push({
      path: [key],
      code: 'SUBJECT_FIELD_UNEXPECTED',
      message: unexpectedFieldMessage(key, 'top-level field'),
    });
  }

  if (!Array.isArray(items)) return { ok: false, issues };
  const table = refs(input);
  const output: ExtractedSubject[] = [];
  const names = new Set<string>();
  for (const [index, item] of items.slice(0, MAX_SUBJECTS).entries()) {
    if (issues.length >= MAX_SUBJECT_ISSUES) break;
    const start = issues.length;
    const name = record(item) && isStorableSubjectName(item.name) ? item.name.trim() : null;
    const prefix = `Subject ${index + 1}${name === null ? '' : ` (${JSON.stringify(name)})`}`;
    const report: SubjectIssue = (path, code, message, legalCandidates) => {
      if (issues.length < MAX_SUBJECT_ISSUES)
        issues.push({
          path: [field, index, ...path],
          code,
          message: `${prefix}: ${message}`,
          ...(legalCandidates === undefined ? {} : { legalCandidates }),
        });
    };
    if (!record(item)) {
      report([], 'SUBJECT_ITEM_INVALID', 'Provide a subject object.');
      continue;
    }
    for (const key of subjectKeys) {
      if (!Object.hasOwn(item, key))
        report([key], 'SUBJECT_FIELD_REQUIRED', `Add the required field "${key}".`);
    }
    for (const key of Object.keys(item)) {
      if (!subjectKeys.includes(key))
        report([key], 'SUBJECT_FIELD_UNEXPECTED', unexpectedFieldMessage(key));
    }

    const row = parseSubjectValues(item, input, table, report);
    const identity: Pick<ExtractedSubject, 'kind' | 'name'> | undefined =
      item.kind === 'character' || item.kind === 'scene' || item.kind === 'prop'
        ? name === null
          ? undefined
          : { kind: item.kind, name }
        : undefined;
    if (identity) {
      const key = JSON.stringify([identity.kind, identity.name]);
      if (names.has(key))
        report(['name'], 'SUBJECT_DUPLICATE', 'Combine this duplicate kind/name into one subject.');
      names.add(key);
    }
    if (row !== undefined && issues.length === start) output.push(row);
  }
  return issues.length ? { ok: false, issues } : { ok: true, value: output };
}

const fieldPropForbiddenTerms =
  /背景|景别|运镜|全景|中景|近景|特写|(?:跟拍|环绕|推拉|摇移)镜头|background|camera\s+(?:shot|movement|angle|pan)|close[- ]?up|wide shot/giu;

function displayPromptIssues(
  subject: Pick<ExtractedSubject, 'kind' | 'displayPrompt'> & {
    readonly artStyle: string | undefined;
    readonly constraint: string | undefined;
  },
  style: SubjectPromptInput['styleProfile'],
): readonly Pick<ValidationIssue, 'code' | 'message'>[] {
  const issues: Pick<ValidationIssue, 'code' | 'message'>[] = [];
  if (subject.kind === 'prop') {
    const terms = new Set<string>();
    for (const [match] of subject.displayPrompt.matchAll(fieldPropForbiddenTerms))
      terms.add(match.replace(/\s+/gu, ' ').toLowerCase());
    if (terms.size > 0) {
      const labels = Array.from(terms, (term) => JSON.stringify(term)).join(', ');
      issues.push({
        code: 'SUBJECT_PROP_PROMPT_FORBIDDEN_TERM',
        message: `Remove the forbidden ${terms.size === 1 ? 'term' : 'terms'} ${labels} and describe only the object's visible facts.`,
      });
    }
  }
  const { artStyle, constraint } = subject;
  if (
    artStyle !== undefined &&
    constraint !== undefined &&
    !imagePromptWithinBudget(
      compileSubjectPrompt({ ...subject, artStyle, constraint }, style, 'three_view', true),
    )
  )
    issues.push({
      code: 'SUBJECT_IMAGE_PROMPT_TOO_LARGE',
      message:
        'Shorten displayPrompt, artStyle or constraint to fit the image service budget while preserving visible facts.',
    });
  return issues;
}

function subjectStyleMaterial(style: SubjectPromptInput['styleProfile']): string {
  if (typeof style === 'string') return JSON.stringify({ coreDna: style });
  const { coreDna, characterCue, sceneCue, propCue } = style;
  return JSON.stringify({ coreDna, characterCue, sceneCue, propCue });
}

function sharedSubjectContext(input: SubjectPromptInput): string {
  return [
    formatDataBlock('project', input.context),
    formatDataBlock('episode_refs', refs(input).dictionary),
    formatDataBlock('visual_style', subjectStyleMaterial(input.styleProfile)),
  ].join('\n');
}

function calibratedSubjectSpec<TInput, TOutput>(
  templateVersion: string,
  buildInput: (input: TInput) => PromptInput,
  parse: (raw: string, input: TInput) => ParseResult<TOutput>,
): StructuredPromptSpec<TInput, TOutput> {
  return {
    templateVersion,
    temperature: 0.2,
    minOutputTokens: 512,
    maxOutputTokens: STRUCTURED_OUTPUT_BUDGET,
    buildInput,
    parseAndValidate: parse,
    repair(input, raw, issues) {
      return {
        temperature: 0.1,
        prompt: [
          buildInput(input).prompt,
          '请按本任务规则一次性修正校验错误，保留原剧本事实和已声明的引用，仅返回完整 JSON。',
          formatDataBlock('invalid_output', raw),
          formatDataBlock('validation_issues', JSON.stringify(issues)),
        ].join('\n'),
        parse: (text) => parse(text, input),
      };
    },
  };
}

export function subjectFieldsSpec(
  field?: 'description',
): StructuredPromptSpec<SubjectPromptInput, readonly ExtractedSubject[]> {
  if (field === 'description') return sceneDescriptionSpec;
  return calibratedSubjectSpec(
    'drama.subject_fields@v1',
    (input) => ({
      system: subjectFieldsSystem(input.subject!.kind),
      sharedContext: sharedSubjectContext(input),
      prompt: [
        'Action: subject_fields',
        formatDataBlock('subject', JSON.stringify(input.subject)),
        formatDataBlock('script', input.text),
      ].join('\n'),
    }),
    parseSubjects,
  );
}

const sceneDescriptionSpec = calibratedSubjectSpec<SubjectPromptInput, readonly ExtractedSubject[]>(
  'drama.subject_fields@v2',
  (input) => ({
    system: sceneDescriptionSystem,
    sharedContext: sharedSubjectContext(input),
    prompt: [
      formatDataBlock(
        'scene',
        JSON.stringify({
          name: input.subject!.name,
          description: input.subject!.description,
        }),
      ),
      formatDataBlock('script', input.text),
    ].join('\n'),
  }),
  (raw, input) => {
    const parsed = extractStrictJson(raw);
    if (!parsed.ok) return parsed;
    const value = parsed.value;
    if (
      !record(value) ||
      Object.keys(value).length !== 1 ||
      !text(value.description, 12000) ||
      Array.from(value.description).length > 3000
    )
      return invalid('Provide only the description grounded in this scene fragment.');
    const { kind, name, attributes, displayPrompt } = input.subject!;
    return {
      ok: true,
      value: [
        {
          kind,
          name,
          description: value.description.trim(),
          attributes,
          displayPrompt,
          artStyle: '',
          constraint: '',
          episodeIds: input.episodes.map(({ id }) => id),
        },
      ],
    };
  },
);

type ReportIssue = (path: ValidationIssue['path'], code: string, message: string) => void;

interface SubjectStageOutput<T> {
  readonly output: T;
  readonly issues: readonly ValidationIssue[];
}

function subjectStage<TInput, TOutput>(
  name: 'subject_discover' | 'subject_cards',
  maxOutputTokens: number,
  buildInput: (input: TInput) => PromptInput,
  parse: (root: Record<string, unknown>, input: TInput, report: ReportIssue) => TOutput,
): StructuredPromptSpec<TInput, SubjectStageOutput<TOutput>> {
  const optionalArrays = name === 'subject_discover';
  const keys = optionalArrays ? ['matched', 'added', 'aliases'] : ['items'];
  const parseAndValidate = (
    raw: string,
    input: TInput,
  ): ParseResult<SubjectStageOutput<TOutput>> => {
    const json = extractStrictJson(raw);
    if (!json.ok) return json;
    if (!record(json.value)) return invalid('Return a JSON object.', []);
    const root = json.value;
    const issues: ValidationIssue[] = [];
    const report: ReportIssue = (path, code, message) => {
      if (issues.length < MAX_SUBJECT_ISSUES) issues.push({ path, code, message });
    };
    for (const key of keys) {
      if (!(optionalArrays && root[key] === undefined) && !Array.isArray(root[key]))
        report([key], 'SUBJECT_OUTPUT_INVALID', 'Expected an array of subject entries.');
    }
    if (issues.length) return { ok: false, issues };
    const output = parse(root, input, report);
    return { ok: true, value: { output, issues } };
  };
  return {
    templateVersion: `drama.${name}@v1`,
    temperature: 0.2,
    minOutputTokens: 512,
    maxOutputTokens,
    buildInput,
    parseAndValidate,
    repair(input, raw, issues) {
      return {
        temperature: 0.1,
        prompt: [
          buildInput(input).prompt,
          '上一条结果未能完成解析。按本任务规则仅返回一个完整精简的 JSON 对象。',
          formatDataBlock('invalid_output', raw),
          formatDataBlock('validation_issues', JSON.stringify(issues)),
        ].join('\n'),
        parse: (text) => parseAndValidate(text, input),
      };
    },
  };
}

function stageRows(root: Record<string, unknown>, key: string): readonly unknown[] {
  return (root[key] ?? []) as readonly unknown[];
}

function sourceLabel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !value.includes('\u0000') &&
    foldSubjectText(value).length > 0
  );
}

function discoveryName(value: unknown): value is string {
  return isStorableSubjectName(value) && foldSubjectText(value).length > 0;
}

export interface SubjectDiscoveryInput {
  readonly text: string;
  readonly episodeId: string;
  readonly offset?: number;
  readonly discovery: ReturnType<typeof prepareSubjectDiscovery>;
  readonly earlierAdded?: ReadonlyMap<string, Pick<ExtractedSubject, 'kind' | 'name'>>;
}

export interface SubjectDiscoveryContribution {
  readonly subject: ExtractedSubject;
  readonly mention?: {
    readonly type: 'matched' | 'added' | 'existing';
    readonly spelling: string;
  };
}

function parseSubjectDiscovery(
  root: Record<string, unknown>,
  { episodeId, text, offset = 0, discovery, earlierAdded }: SubjectDiscoveryInput,
  report: ReportIssue,
): readonly SubjectDiscoveryContribution[] {
  const output: SubjectDiscoveryContribution[] = [];
  const { targets, names } = discovery;
  const end = offset + text.length;
  for (const [index, item] of stageRows(root, 'matched').entries()) {
    const row = record(item) ? item : undefined;
    const target = row && discoveryName(row.name) ? targets(row.name, row.kind) : undefined;
    if (!row || !target) {
      report(
        ['matched', index, 'name'],
        'SUBJECT_NAME_INVALID',
        'Use an unresolved name from the supplied lists. Specify the kind for a shared name.',
      );
      continue;
    }
    const { mention } = row;
    const quote = sourceLabel(mention)
      ? discovery.mentionQuote(target, mention, offset, end)
      : undefined;
    if (typeof mention !== 'string' || !quote) {
      report(
        ['matched', index, 'mention'],
        'SUBJECT_EVIDENCE_NAME_MISSING',
        'Use a complete mention in the episode.',
      );
      continue;
    }
    output.push({
      subject: subjectAppearance(target, episodeId, quote.quote),
      mention: { type: 'matched', spelling: quote.spelling },
    });
  }

  const targetsForAlias = new Map(names);
  for (const [key, subject] of earlierAdded ?? []) targetsForAlias.set(key, subject);
  for (const [index, item] of stageRows(root, 'added').entries()) {
    if (
      !record(item) ||
      !discoveryName(item.name) ||
      (item.kind !== 'character' && item.kind !== 'scene' && item.kind !== 'prop')
    ) {
      report(
        ['added', index],
        'SUBJECT_ITEM_INVALID',
        'Use a subject kind and a nonempty name of up to 100 characters.',
      );
      continue;
    }
    const { kind, name } = item;
    const target = discovery.addedTarget(kind, name.trim());
    const subject = target ?? { kind, name: name.trim() };
    const mention = item.mention === undefined ? name : item.mention;
    const quote =
      sourceLabel(mention) && target !== null
        ? discovery.mentionQuote({ kind, name: name.trim() }, mention, offset, end)
        : undefined;
    if (!quote) {
      report(
        ['added', index, 'mention'],
        'SUBJECT_EVIDENCE_NAME_MISSING',
        'Use an unambiguous complete mention in the episode.',
      );
      continue;
    }
    targetsForAlias.set(subjectIdentityKey(subject.kind, subject.name), subject);
    output.push({
      subject: subjectAppearance(subject, episodeId, quote.quote),
      mention: { type: target === undefined ? 'added' : 'existing', spelling: quote.spelling },
    });
  }

  const aliasTargets = namedDiscoveryTarget(targetsForAlias);
  for (const [index, item] of stageRows(root, 'aliases').entries()) {
    if (
      !record(item) ||
      !discoveryName(item.name) ||
      !discoveryName(item.alias) ||
      foldSubjectText(item.name) === foldSubjectText(item.alias) ||
      !sourceLabel(item.quote)
    ) {
      report(
        ['aliases', index],
        'SUBJECT_ALIAS_INVALID',
        'Provide a name, a distinct alias and a continuous quote.',
      );
      continue;
    }
    const target = aliasTargets(item.name, item.kind);
    if (!target) {
      report(
        ['aliases', index, 'name'],
        'SUBJECT_NAME_INVALID',
        'Use a supplied or verified subject name. Specify the kind for a shared name.',
      );
      continue;
    }
    const quote = discovery.aliasQuote(target, item.alias, item.quote);
    if (!quote) {
      report(
        ['aliases', index, 'quote'],
        'SUBJECT_ALIAS_EVIDENCE_MISSING',
        'Both names must occur together in a continuous source quote.',
      );
      continue;
    }
    if (!isStorableSubjectName(quote.spelling)) {
      report(
        ['aliases', index, 'alias'],
        'SUBJECT_ALIAS_INVALID',
        'The original alias does not fit the subject name limit.',
      );
      continue;
    }
    output.push({ subject: subjectAppearance(target, episodeId, quote.quote, [quote.spelling]) });
  }
  return output;
}

function groupedDiscoveryNames(subjects: readonly Pick<ExtractedSubject, 'kind' | 'name'>[]) {
  const byKind: Partial<Record<SubjectKind, string[]>> = {};
  for (const { kind, name } of subjects) (byKind[kind] ??= []).push(name);
  return JSON.stringify(byKind);
}

export const subjectDiscoverSpec = subjectStage<
  SubjectDiscoveryInput,
  readonly SubjectDiscoveryContribution[]
>(
  'subject_discover',
  STRUCTURED_OUTPUT_BUDGET,
  ({ text, discovery }) => ({
    system: subjectDiscoverSystem,
    prompt: [
      formatDataBlock('local_verified_names', groupedDiscoveryNames(discovery.matched)),
      formatDataBlock('episode_unresolved_names', groupedDiscoveryNames(discovery.listed)),
      formatDataBlock('other_project_names', groupedDiscoveryNames(discovery.known)),
      formatDataBlock('script', text),
    ].join('\n'),
  }),
  parseSubjectDiscovery,
);

export interface SubjectCardCandidate {
  readonly subject: Pick<FrozenSubjectCard, 'kind' | 'name'>;
  readonly existingDescription: string;
  readonly existingAttributes: FrozenSubjectCard['attributes'];
  readonly existingPrompt: string;
  readonly scriptExcerpts: string;
}
export interface SubjectCardsInput {
  readonly styleProfile: SubjectPromptInput['styleProfile'];
  readonly candidates: readonly SubjectCardCandidate[];
}

function cardRefs({ candidates }: SubjectCardsInput) {
  const table = createRefTable(
    'S',
    candidates.map(({ subject }, index) => ({
      id: index,
      label: `${index + 1}. ${subject.kind}: ${subject.name}`,
    })),
  );
  if (!table.ok) throw new TypeError('Invalid frozen subject card candidates');
  return table.value;
}

function clipText(value: string, length: number): string {
  return Array.from(value).slice(0, length).join('').trim();
}

function softText(value: unknown): string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\u0000')
    ? value.trim()
    : '';
}

function cardAttributes(
  kind: SubjectKind,
  raw: unknown,
  existing: Readonly<Record<string, string>>,
) {
  const fields = new Map<string, string>();
  for (const source of [record(raw) ? raw : {}, existing]) {
    const valid = Object.fromEntries(
      Object.entries(source).filter(
        (entry): entry is [string, string] =>
          softText(entry[0]).length > 0 &&
          typeof entry[1] === 'string' &&
          entry[1].isWellFormed() &&
          !entry[1].includes('\u0000'),
      ),
    );
    const normalized = extractedAttributes(kind, valid);
    const entries = Object.entries(normalized);
    if (kind === 'scene') {
      for (const key of ['timeSetting', 'sceneType'])
        if (normalized[key] !== undefined) entries.unshift([key, normalized[key]]);
    }
    for (const [key, value] of entries) {
      const clipped = clipText(key, 50);
      if (!fields.has(clipped)) fields.set(clipped, clipText(value, 1000));
      if (fields.size === MAX_SUBJECT_ATTRIBUTES) return Object.fromEntries(fields);
    }
  }
  return Object.fromEntries(fields);
}

export function completeSubjectCard(
  { subject, existingDescription, existingAttributes, existingPrompt }: SubjectCardCandidate,
  style: SubjectCardsInput['styleProfile'],
  item?: Readonly<Record<string, unknown>>,
): SubjectFactFields {
  const description = clipText(softText(item?.description) || existingDescription, 3000);
  let displayPrompt = clipText(softText(item?.displayPrompt) || existingPrompt, 3000);
  const artStyle = '';
  const constraint = SEEDREAM5_LITE_CONSTRAINTS[subject.kind];
  const compilerInput = { kind: subject.kind, displayPrompt, constraint, artStyle };
  if (!imagePromptWithinBudget(compileSubjectPrompt(compilerInput, style, 'three_view', true))) {
    const fixed = compileSubjectPrompt(
      { ...compilerInput, displayPrompt: '' },
      style,
      'three_view',
      true,
    );
    const available = Math.max(0, IMAGE_MAX_PROMPT_CHARACTERS - fixed.length - 1);
    displayPrompt = displayPrompt
      .slice(0, available)
      .replace(/[\uD800-\uDBFF]$/u, '')
      .trimEnd();
  }
  return {
    description,
    attributes: cardAttributes(subject.kind, item?.attributes, existingAttributes),
    displayPrompt,
    artStyle,
    constraint,
  };
}

function parseSubjectCards(
  root: Record<string, unknown>,
  input: SubjectCardsInput,
  report: ReportIssue,
): ReadonlyMap<number, SubjectFactFields> {
  const table = cardRefs(input);
  const output = new Map<number, SubjectFactFields>();
  for (const [index, item] of stageRows(root, 'items').entries()) {
    const ref = record(item) && typeof item.ref === 'string' ? table.resolve(item.ref) : undefined;
    if (!record(item) || ref?.ok !== true) {
      report(['items', index, 'ref'], 'UNKNOWN_REF_CODE', 'Use a declared subject reference.');
      continue;
    }
    if (output.has(ref.value)) {
      report(['items', index, 'ref'], 'SUBJECT_DUPLICATE', 'Return each subject reference once.');
      continue;
    }
    for (const field of ['description', 'displayPrompt'] as const) {
      const value = item[field];
      if (
        value !== undefined &&
        (typeof value !== 'string' || !value.isWellFormed() || value.includes('\u0000'))
      )
        report(['items', index, field], 'SUBJECT_FIELD_INVALID', 'Use a string for this field.');
    }
    if (
      item.attributes !== undefined &&
      (!record(item.attributes) ||
        Object.values(item.attributes).some((value) => typeof value !== 'string'))
    )
      report(
        ['items', index, 'attributes'],
        'SUBJECT_ATTRIBUTES_INVALID',
        'Use a string dictionary.',
      );
    output.set(
      ref.value,
      completeSubjectCard(input.candidates[ref.value]!, input.styleProfile, item),
    );
  }
  for (const [index] of input.candidates.entries()) {
    if (!output.has(index))
      report(
        ['items'],
        'SUBJECT_FIELD_REQUIRED',
        `No card was returned for ${table.encode(index)}.`,
      );
  }
  return output;
}

function cardStyleSummary(style: SubjectCardsInput['styleProfile']) {
  return JSON.stringify(
    typeof style === 'string'
      ? { coreDna: clipText(style, 600) }
      : {
          coreDna: clipText(style.coreDna, 400),
          characterCue: clipText(style.characterCue, 200),
          sceneCue: clipText(style.sceneCue, 200),
          propCue: clipText(style.propCue, 200),
        },
  );
}

export const subjectCardsSpec = subjectStage<
  SubjectCardsInput,
  ReadonlyMap<number, SubjectFactFields>
>(
  'subject_cards',
  STRUCTURED_OUTPUT_BUDGET,
  (input) => {
    const table = cardRefs(input);
    return {
      system: subjectCardsSystem,
      sharedContext: [
        formatDataBlock('visual_style', cardStyleSummary(input.styleProfile)),
        formatDataBlock('subject_refs', table.dictionary),
      ].join('\n'),
      prompt: formatDataBlock(
        'subjects',
        JSON.stringify(
          input.candidates.map((candidate, index) => ({
            ref: table.encode(index),
            kind: candidate.subject.kind,
            name: candidate.subject.name,
            existingDescription: candidate.existingDescription,
            existingAttributes: candidate.existingAttributes,
            scriptExcerpts: candidate.scriptExcerpts,
          })),
        ),
      ),
    };
  },
  parseSubjectCards,
);
