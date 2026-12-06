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
  characterCoverageAuditSystem,
  evidencedCoverageAuditSystem,
  evidencedExtractionSystem,
  sceneDescriptionSystem,
  subjectExtractionSystem,
  subjectFieldsSystem,
  subjectPromptEnrichSystem,
} from './prompts/subject-templates.ts';
import type { ExtractedSubject, SubjectPromptInput } from './subject-contracts.ts';
import { compileSubjectPrompt } from './subject-compiler.ts';
import { imagePromptWithinBudget } from '../generations/image/contracts.ts';
import { proofNames, subjectMentionIndex, subjectNameKey } from './subject-extraction.ts';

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
const MAX_SUBJECTS = 54;
const MAX_SUBJECT_ATTRIBUTES = 32;
const MAX_SUBJECT_QUOTES = 4;
const MAX_SUBJECT_ALIASES = 8;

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

function subjectName(value: unknown): value is string {
  return text(value, 400) && value.trim().length > 0 && Array.from(value).length <= 100;
}

function parseSubjectValues(
  item: Record<string, unknown>,
  input: SubjectPromptInput,
  characterOnly: boolean,
  table: RefTable<string>,
  report: SubjectIssue,
): ExtractedSubject | undefined {
  const { kind, name, description, attributes, displayPrompt, artStyle, constraint, episodeRefs } =
    item;
  const validKind = kind === 'character' || kind === 'scene' || kind === 'prop';
  if (Object.hasOwn(item, 'kind') && (!validKind || (characterOnly && kind !== 'character')))
    report(
      ['kind'],
      'SUBJECT_KIND_INVALID',
      characterOnly ? 'Use kind "character".' : 'Use kind "character", "scene" or "prop".',
    );
  const validName = subjectName(name);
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
  const minRefs = input.subject === null ? 1 : 0;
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
  field: 'subjects' | 'missingCharacters' = 'subjects',
): ParseResult<readonly ExtractedSubject[]> {
  const parsed = extractStrictJson(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (Buffer.byteLength(raw) > 512 * 1024 || !record(value))
    return invalid('Provide a JSON object containing the subject array within the output limit.', [
      field,
    ]);
  const items = value[field];
  const issues: ValidationIssue[] = [];
  const maxItems = input.subject === null ? MAX_SUBJECTS : 1;
  if (
    !Array.isArray(items) ||
    items.length > maxItems ||
    (input.subject !== null && items.length === 0)
  ) {
    const expected =
      input.subject === null
        ? `Provide a ${field} array of at most ${maxItems} items.`
        : `Provide a ${field} array containing exactly one item.`;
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
  const requiresEvidence = input.subject === null && input.roster !== undefined;
  const expectedKeys = requiresEvidence ? [...subjectKeys, 'evidence', 'aliases'] : subjectKeys;
  const output: ExtractedSubject[] = [];
  const names = new Set<string>();
  let foldedScript: ReturnType<typeof foldSourceWithOffsets> | undefined;
  const normalizedSource = () => (foldedScript ??= foldSourceWithOffsets(input.text));
  for (const [index, item] of items.slice(0, MAX_SUBJECTS).entries()) {
    if (issues.length >= MAX_SUBJECT_ISSUES) break;
    const start = issues.length;
    const name = record(item) && subjectName(item.name) ? item.name.trim() : null;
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
    for (const key of expectedKeys) {
      if (!Object.hasOwn(item, key))
        report([key], 'SUBJECT_FIELD_REQUIRED', `Add the required field "${key}".`);
    }
    for (const key of Object.keys(item)) {
      if (!expectedKeys.includes(key))
        report([key], 'SUBJECT_FIELD_UNEXPECTED', unexpectedFieldMessage(key));
    }

    const row = parseSubjectValues(item, input, field === 'missingCharacters', table, report);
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
    const proof = requiresEvidence
      ? extractionProof(item, identity, input, normalizedSource, report)
      : undefined;
    if (row === undefined || issues.length !== start) continue;
    if (proof === undefined) output.push(row);
    else {
      const { description, attributes, displayPrompt, artStyle, constraint } = row;
      output.push({
        ...row,
        aliases: proof.aliases,
        appearances: [
          {
            episodeId: row.episodeIds[0]!,
            facts: [
              {
                description,
                attributes,
                displayPrompt,
                artStyle,
                constraint,
                evidence: proof.evidence,
              },
            ],
          },
        ],
      });
    }
  }
  return issues.length ? { ok: false, issues } : { ok: true, value: output };
}

function normalizeQuoteWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ');
}

// Map collapsed whitespace boundaries back to the original script for the existing name check.
function foldSourceWithOffsets(source: string) {
  const boundaries: { end: number; removed: number }[] = [];
  let removed = 0;
  const text = source.replace(/\s+/gu, (run: string, offset: number) => {
    if (run.length > 1) {
      const end = offset - removed + 1;
      removed += run.length - 1;
      boundaries.push({ end, removed });
    }
    return ' ';
  });
  return {
    text,
    originalOffset(offset: number) {
      let start = 0;
      let end = boundaries.length;
      while (start < end) {
        const middle = Math.floor((start + end) / 2);
        if (boundaries[middle]!.end <= offset) start = middle + 1;
        else end = middle;
      }
      return offset + (boundaries[start - 1]?.removed ?? 0);
    },
  };
}

function quoteNamesSubject(
  source: string,
  quote: string,
  names: readonly (readonly string[])[],
  completeNames: readonly string[],
  normalizedSource: () => ReturnType<typeof foldSourceWithOffsets>,
): 'missing-quote' | 'missing-name' | 'matched' {
  let start = source.indexOf(quote);
  const folded = start === -1 ? normalizedSource() : undefined;
  const searchable = folded?.text ?? source;
  if (folded !== undefined) {
    quote = normalizeQuoteWhitespace(quote);
    start = searchable.indexOf(quote);
    if (start === -1) return 'missing-quote';
  }
  for (; start >= 0; start = searchable.indexOf(quote, start + 1)) {
    const from = folded?.originalOffset(start) ?? start;
    const to = folded?.originalOffset(start + quote.length) ?? start + quote.length;
    if (
      names.some((labels) =>
        labels.every((name) => subjectMentionIndex(source, name, completeNames, from, to) >= 0),
      )
    )
      return 'matched';
  }
  return 'missing-name';
}

function extractionProof(
  item: Readonly<Record<string, unknown>>,
  subject: Pick<ExtractedSubject, 'kind' | 'name'> | undefined,
  input: SubjectPromptInput,
  normalizedSource: () => ReturnType<typeof foldSourceWithOffsets>,
  report: SubjectIssue,
) {
  const { evidence: quotes, aliases: spellings } = item;
  const roster = input.roster!;
  const { kind, name } = subject ?? {};
  const names = subject
    ? proofNames(input, subject.kind, subject.name).map((label) => [label])
    : [[]];
  const completeNames =
    name === undefined
      ? []
      : [
          name,
          ...roster.known
            .filter((entry) => entry.kind === kind)
            .flatMap(({ name, aliases }) => [name, ...aliases]),
          ...roster.reviewed.filter((entry) => entry.kind === kind).map(({ name }) => name),
          ...roster.listed.filter((entry) => entry.kind === kind).map(({ name }) => name),
        ];
  const evidence: string[] = [];
  if (Array.isArray(quotes)) {
    if (quotes.length < 1 || quotes.length > MAX_SUBJECT_QUOTES)
      report(
        ['evidence'],
        'SUBJECT_EVIDENCE_INVALID',
        quotes.length === 0
          ? 'Provide at least one quote from this episode.'
          : `Keep at most ${MAX_SUBJECT_QUOTES} quotes. ${removeExcessEntries('evidence', MAX_SUBJECT_QUOTES, quotes.length)}`,
      );
    for (const [index, quote] of quotes.slice(0, MAX_SUBJECT_QUOTES).entries()) {
      const path = ['evidence', index];
      if (!text(quote, 960) || !quote.trim() || Array.from(quote).length > 240) {
        report(path, 'SUBJECT_EVIDENCE_INVALID', 'Use a nonempty quote of up to 240 characters.');
        continue;
      }
      const outcome = quoteNamesSubject(input.text, quote, names, completeNames, normalizedSource);
      if (outcome === 'missing-quote')
        report(
          path,
          'SUBJECT_EVIDENCE_NOT_CONTIGUOUS',
          'Quote a continuous passage from this episode fragment, keeping the original wording and punctuation.',
        );
      else if (outcome === 'missing-name')
        report(
          path,
          'SUBJECT_EVIDENCE_NAME_MISSING',
          'Use a quote that contains the complete subject name or an unambiguous known alias.',
        );
      else if (!evidence.includes(quote)) evidence.push(quote);
    }
  } else if (Object.hasOwn(item, 'evidence'))
    report(
      ['evidence'],
      'SUBJECT_EVIDENCE_INVALID',
      'Provide an array of quotes from this episode.',
    );

  const aliases: string[] = [];
  if (Array.isArray(spellings)) {
    if (spellings.length > MAX_SUBJECT_ALIASES)
      report(
        ['aliases'],
        'SUBJECT_ALIASES_INVALID',
        `Keep at most ${MAX_SUBJECT_ALIASES} alternate names. ${removeExcessEntries('aliases', MAX_SUBJECT_ALIASES, spellings.length)}`,
      );
    for (const [index, alias] of spellings.slice(0, MAX_SUBJECT_ALIASES).entries()) {
      const path = ['aliases', index];
      if (
        !subjectName(alias) ||
        (name !== undefined && subjectNameKey(alias.trim()) === subjectNameKey(name))
      ) {
        report(
          path,
          'SUBJECT_ALIAS_INVALID',
          'Use a nonempty alternate name of up to 100 characters, distinct from the subject name.',
        );
        continue;
      }
      const spelling = alias.trim();
      if (
        name !== undefined &&
        !evidence.some(
          (quote) =>
            quoteNamesSubject(
              input.text,
              quote,
              [[name, spelling]],
              [...completeNames, spelling],
              normalizedSource,
            ) === 'matched',
        )
      )
        report(
          path,
          'SUBJECT_ALIAS_EVIDENCE_MISSING',
          'Provide evidence that names this subject and the alternate spelling together in one quote.',
        );
      else aliases.push(spelling);
    }
  } else if (Object.hasOwn(item, 'aliases'))
    report(['aliases'], 'SUBJECT_ALIASES_INVALID', 'Provide an array of alternate names.');
  return { aliases, evidence };
}

const propForbiddenTerms =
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
    for (const [match] of subject.displayPrompt.matchAll(propForbiddenTerms))
      terms.add(normalizeQuoteWhitespace(match).toLowerCase());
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
    ...(input.roster === undefined
      ? []
      : [
          formatDataBlock('reviewed_subjects', JSON.stringify(input.roster.reviewed)),
          formatDataBlock('known_subjects', JSON.stringify(input.roster.known)),
          formatDataBlock('episode_appearances', JSON.stringify(input.roster.listed)),
        ]),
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

export function subjectSpec(
  action: 'subject_extract' | 'subject_fields',
  field?: 'description',
  grounded = false,
): StructuredPromptSpec<SubjectPromptInput, readonly ExtractedSubject[]> {
  if (field === 'description') return sceneDescriptionSpec;
  return calibratedSubjectSpec(
    `drama.${action}@v${grounded ? 2 : 1}`,
    (input) => ({
      system:
        action === 'subject_extract'
          ? grounded
            ? evidencedExtractionSystem
            : subjectExtractionSystem
          : subjectFieldsSystem(input.subject!.kind),
      sharedContext: sharedSubjectContext(input),
      prompt: [
        `Action: ${action}`,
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

interface CoverageInput {
  readonly source: SubjectPromptInput;
  readonly characterNames: readonly string[];
}

export const characterCoverageAuditSpec = calibratedSubjectSpec<
  CoverageInput,
  readonly ExtractedSubject[]
>(
  'drama.subject_character_audit@v1',
  ({ source, characterNames }) => ({
    system:
      source.roster === undefined ? characterCoverageAuditSystem : evidencedCoverageAuditSystem,
    sharedContext: sharedSubjectContext(source),
    prompt: [
      formatDataBlock('extracted_characters', JSON.stringify(characterNames)),
      formatDataBlock('script', source.text),
    ].join('\n'),
  }),
  (raw, input) => parseSubjects(raw, input.source, 'missingCharacters'),
);

interface PromptCandidate {
  readonly index: number;
  readonly subject: ExtractedSubject;
  readonly scriptExcerpt: string;
}
interface EnrichmentInput {
  readonly project: Pick<SubjectPromptInput, 'context' | 'styleProfile'>;
  readonly candidates: readonly PromptCandidate[];
}

function candidateRefs(input: EnrichmentInput) {
  const table = createRefTable(
    'S',
    input.candidates.map(({ index, subject }) => ({
      id: index,
      label: `${index + 1}. ${subject.kind}: ${subject.name}`,
    })),
  );
  if (!table.ok) throw new TypeError('Invalid frozen subject prompt candidates');
  return table.value;
}

export function effectiveSubjectPromptLength(value: string): number {
  return Array.from(value.replace(/[^\p{L}\p{N}]/gu, '')).length;
}

function parseEnrichedPrompts(
  raw: string,
  input: EnrichmentInput,
): ParseResult<ReadonlyMap<number, string>> {
  const parsed = extractStrictJson(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (
    !record(value) ||
    Object.keys(value).length !== 1 ||
    !Array.isArray(value.items) ||
    value.items.length !== input.candidates.length
  )
    return invalid('Provide exactly one enriched prompt per declared subject.');
  const table = candidateRefs(input);
  const candidates = new Map(input.candidates.map(({ index, subject }) => [index, subject]));
  const output = new Map<number, string>();
  for (const [position, item] of value.items.entries()) {
    if (
      !record(item) ||
      Object.keys(item).length !== 2 ||
      typeof item.ref !== 'string' ||
      !text(item.displayPrompt, 2400)
    )
      return invalid('An enriched subject requires a reference and a displayPrompt.');
    const reference = table.resolve(item.ref);
    if (!reference.ok) return reference;
    const index = reference.value;
    const displayPrompt = item.displayPrompt.trim();
    const length = effectiveSubjectPromptLength(displayPrompt);
    if (output.has(index) || length < 150 || Array.from(displayPrompt).length > 600)
      return invalid('Each declared subject must receive one 150–600 character prompt.');
    const subject = candidates.get(index)!;
    const issues = displayPromptIssues({ ...subject, displayPrompt }, input.project.styleProfile);
    if (issues.length > 0)
      return {
        ok: false,
        issues: issues.map(({ code, message }) => ({
          path: ['items', position, 'displayPrompt'],
          code,
          message: `Subject ${index + 1} (${JSON.stringify(subject.name)}): ${message}`,
        })),
      };
    output.set(index, displayPrompt);
  }
  return { ok: true, value: output };
}

export const subjectPromptEnrichSpec = calibratedSubjectSpec<
  EnrichmentInput,
  ReadonlyMap<number, string>
>(
  'drama.subject_prompt_enrich@v1',
  (input) => {
    const table = candidateRefs(input);
    return {
      system: subjectPromptEnrichSystem,
      sharedContext: [
        formatDataBlock('project', input.project.context),
        formatDataBlock('visual_style', subjectStyleMaterial(input.project.styleProfile)),
        formatDataBlock('subject_refs', table.dictionary),
      ].join('\n'),
      prompt: formatDataBlock(
        'subjects',
        JSON.stringify(
          input.candidates.map(({ index, subject, scriptExcerpt }) => ({
            ref: table.encode(index),
            kind: subject.kind,
            name: subject.name,
            description: subject.description,
            attributes: subject.attributes,
            displayPrompt: subject.displayPrompt,
            scriptExcerpt,
          })),
        ),
      ),
    };
  },
  parseEnrichedPrompts,
);
