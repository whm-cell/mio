import { createRefTable } from '../prompts/refs.ts';
import { extractStrictJson } from '../prompts/contracts.ts';
import { STRUCTURED_OUTPUT_BUDGET } from '../prompts/budget.ts';
import type { ParseResult, PromptInput, StructuredPromptSpec } from '../prompts/contracts.ts';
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
function invalid(message: string): ParseResult<never> {
  return { ok: false, issues: [{ path: ['subjects'], code: 'SUBJECT_OUTPUT_INVALID', message }] };
}
function parseSubjects(
  raw: string,
  input: SubjectPromptInput,
  field: 'subjects' | 'missingCharacters' = 'subjects',
): ParseResult<readonly ExtractedSubject[]> {
  const parsed = extractStrictJson(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (
    Buffer.byteLength(raw) > 512 * 1024 ||
    !record(value) ||
    Object.keys(value).length !== 1 ||
    !Array.isArray(value[field]) ||
    value[field].length > 54 ||
    (input.subject !== null && value[field].length !== 1)
  )
    return invalid('Expected a bounded subjects array.');
  const table = refs(input);
  const requiresEvidence = input.subject === null && input.roster !== undefined;
  const output: ExtractedSubject[] = [];
  const names = new Set<string>();
  for (const item of value[field]) {
    if (
      !record(item) ||
      Object.keys(item).length !== subjectKeys.length + (requiresEvidence ? 2 : 0) ||
      !subjectKeys.every((key) => key in item) ||
      (item.kind !== 'character' && item.kind !== 'scene' && item.kind !== 'prop') ||
      (field === 'missingCharacters' && item.kind !== 'character') ||
      !text(item.name, 400) ||
      Array.from(item.name).length > 100 ||
      item.name.trim().length === 0 ||
      !text(item.description, 12000) ||
      !text(item.displayPrompt, 12000) ||
      !text(item.artStyle, 4000) ||
      !text(item.constraint, 4000) ||
      !record(item.attributes) ||
      Object.keys(item.attributes).length > 32 ||
      !Object.entries(item.attributes).every(
        ([key, value]) => text(key, 200) && text(value, 4000),
      ) ||
      !Array.isArray(item.episodeRefs) ||
      item.episodeRefs.length > input.episodes.length ||
      (input.subject === null && item.episodeRefs.length === 0)
    )
      return invalid('Invalid subject or prompt fields.');
    if (
      input.subject !== null &&
      (item.kind !== input.subject.kind || item.name !== input.subject.name)
    )
      return invalid('Field extraction must preserve the subject kind/name.');
    const displayIssue = displayPromptIssue(
      {
        kind: item.kind,
        displayPrompt: item.displayPrompt,
        artStyle: item.artStyle,
        constraint: item.constraint,
      },
      input.styleProfile,
    );
    if (displayIssue !== null) return invalid(displayIssue);
    const name = item.name.trim();
    const key = JSON.stringify([item.kind, name]);
    if (names.has(key)) return invalid('Duplicate subject kind/name.');
    names.add(key);
    const episodeIds: string[] = [];
    for (const code of item.episodeRefs) {
      if (typeof code !== 'string') return invalid('Episode ref must be a declared code.');
      const resolved = table.resolve(code);
      if (!resolved.ok) return resolved;
      if (episodeIds.includes(resolved.value)) return invalid('Duplicate episode ref.');
      episodeIds.push(resolved.value);
    }
    const row = {
      kind: item.kind,
      name,
      description: item.description,
      attributes: extractedAttributes(
        item.kind,
        item.attributes as Readonly<Record<string, string>>,
      ),
      displayPrompt: item.displayPrompt,
      artStyle: item.artStyle,
      constraint: item.constraint,
      episodeIds,
    } satisfies ExtractedSubject;
    if (!requiresEvidence) {
      output.push(row);
      continue;
    }
    const proof = extractionProof(item, row, input);
    if (!proof.ok) return proof;
    output.push({ ...row, ...proof.value });
  }
  return { ok: true, value: output };
}

function quoteNamesSubject(
  source: string,
  quote: string,
  names: readonly string[],
  completeNames: readonly string[],
): boolean {
  for (let start = source.indexOf(quote); start >= 0; start = source.indexOf(quote, start + 1)) {
    if (
      names.every(
        (name) =>
          subjectMentionIndex(source, name, completeNames, start, start + quote.length) >= 0,
      )
    )
      return true;
  }
  return false;
}

function extractionProof(
  item: Readonly<Record<string, unknown>>,
  row: ExtractedSubject,
  input: SubjectPromptInput,
): ParseResult<Pick<ExtractedSubject, 'aliases' | 'appearances'>> {
  const labels = proofNames(input, row.kind, row.name);
  const completeNames = [
    row.name,
    ...input
      .roster!.known.filter(({ kind }) => kind === row.kind)
      .flatMap(({ name, aliases }) => [name, ...aliases]),
    ...input.roster!.reviewed.filter(({ kind }) => kind === row.kind).map(({ name }) => name),
    ...input.roster!.listed.filter(({ kind }) => kind === row.kind).map(({ name }) => name),
  ];
  if (
    !Array.isArray(item.evidence) ||
    item.evidence.length < 1 ||
    item.evidence.length > 4 ||
    !item.evidence.every(
      (quote) =>
        text(quote, 960) &&
        quote.trim() &&
        Array.from(quote).length <= 240 &&
        labels.some((label) => quoteNamesSubject(input.text, quote, [label], completeNames)),
    )
  )
    return invalid('Evidence must quote this episode fragment verbatim and name the subject.');
  const evidence = [...new Set(item.evidence as string[])];
  if (
    !Array.isArray(item.aliases) ||
    item.aliases.length > 8 ||
    !item.aliases.every(
      (alias) =>
        text(alias, 400) &&
        alias.trim() &&
        Array.from(alias).length <= 100 &&
        subjectNameKey(alias.trim()) !== subjectNameKey(row.name) &&
        evidence.some((quote) =>
          quoteNamesSubject(
            input.text,
            quote,
            [row.name, alias.trim()],
            [...completeNames, alias.trim()],
          ),
        ),
    )
  )
    return invalid('Alias evidence must name the same subject and both spellings.');
  const { description, attributes, displayPrompt, artStyle, constraint } = row;
  return {
    ok: true,
    value: {
      aliases: item.aliases.map((alias: string) => alias.trim()),
      appearances: [
        {
          episodeId: row.episodeIds[0]!,
          facts: [{ description, attributes, displayPrompt, artStyle, constraint, evidence }],
        },
      ],
    },
  };
}

function displayPromptIssue(
  subject: Pick<ExtractedSubject, 'kind' | 'displayPrompt' | 'artStyle' | 'constraint'>,
  style: SubjectPromptInput['styleProfile'],
): string | null {
  if (
    subject.kind === 'prop' &&
    /背景|景别|运镜|全景|中景|近景|特写|(?:跟拍|环绕|推拉|摇移)镜头|background|camera\s+(?:shot|movement|angle|pan)|close[- ]?up|wide shot/iu.test(
      subject.displayPrompt,
    )
  )
    return 'Prop displayPrompt must contain object facts only, with no background, shot or camera movement instructions.';
  if (!imagePromptWithinBudget(compileSubjectPrompt(subject, style, 'three_view', true)))
    return 'The composed image prompt exceeds the image service budget. Shorten the three prompt segments while preserving visible facts.';
  return null;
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
  for (const item of value.items) {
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
    const issue = displayPromptIssue({ ...subject, displayPrompt }, input.project.styleProfile);
    if (issue !== null) return invalid(issue);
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
