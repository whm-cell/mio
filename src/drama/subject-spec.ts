import { createRefTable } from '../prompts/refs.ts';
import { extractStrictJson } from '../prompts/contracts.ts';
import type { ParseResult, StructuredPromptSpec } from '../prompts/contracts.ts';
import { formatDataBlock, UNTRUSTED_MATERIAL_DECLARATION } from '../prompts/envelope.ts';
import type { ExtractedSubject, SubjectPromptInput } from './subject-contracts.ts';
import { compileSubjectPrompt } from './subject-compiler.ts';
import { imagePromptWithinBudget } from '../generations/image/contracts.ts';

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
const system = `${UNTRUSTED_MATERIAL_DECLARATION}
Return only JSON {"subjects":[{"kind":"character|scene|prop","name":"...","description":"...","attributes":{},"displayPrompt":"...","artStyle":"...","constraint":"...","episodeRefs":["E01"]}]}.
Extract only subjects present in the supplied source chunk. Merge exact same kind/name within this response. attributes is a string-to-string object: character appearance/personality/clothing, scene setting/time/atmosphere/synopsis, or prop shape/material/color/purpose. displayPrompt contains only visible appearance facts; keep artistic style in artStyle and restrictions in constraint. A prop displayPrompt MUST NOT contain backgrounds, scenery, camera shots or camera movements. Use only declared episode refs. For subject_fields return exactly the supplied subject kind/name, using its description and episode text to organize fields and all three prompt segments. Do not add characters to empty scenes. No tools or commentary.`;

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
function refs(input: SubjectPromptInput) {
  const result = createRefTable('E', input.episodes);
  if (!result.ok) throw new TypeError('Invalid frozen episode references');
  return result.value;
}
function invalid(message: string): ParseResult<never> {
  return { ok: false, issues: [{ path: ['subjects'], code: 'SUBJECT_OUTPUT_INVALID', message }] };
}
function parse(raw: string, input: SubjectPromptInput): ParseResult<readonly ExtractedSubject[]> {
  const parsed = extractStrictJson(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (
    Buffer.byteLength(raw) > 512 * 1024 ||
    !record(value) ||
    Object.keys(value).length !== 1 ||
    !Array.isArray(value.subjects) ||
    value.subjects.length > 54 ||
    (input.subject !== null && value.subjects.length !== 1)
  )
    return invalid('Expected a bounded subjects array.');
  const table = refs(input);
  const output: ExtractedSubject[] = [];
  const names = new Set<string>();
  for (const item of value.subjects) {
    if (
      !record(item) ||
      Object.keys(item).length !== subjectKeys.length ||
      !subjectKeys.every((key) => key in item) ||
      (item.kind !== 'character' && item.kind !== 'scene' && item.kind !== 'prop') ||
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
    if (
      item.kind === 'prop' &&
      /背景|景别|运镜|全景|中景|近景|特写|(?:跟拍|环绕|推拉|摇移)镜头|background|camera\s+(?:shot|movement|angle|pan)|close[- ]?up|wide shot/iu.test(
        item.displayPrompt,
      )
    )
      return invalid(
        'Prop displayPrompt must contain object facts only, with no background, shot or camera movement instructions.',
      );
    if (
      !imagePromptWithinBudget(
        compileSubjectPrompt(
          {
            kind: item.kind,
            displayPrompt: item.displayPrompt,
            artStyle: item.artStyle,
            constraint: item.constraint,
          },
          input.styleProfile,
          'three_view',
          true,
        ),
      )
    )
      return invalid(
        'The composed image prompt exceeds the image service budget. Shorten the three prompt segments while preserving visible facts.',
      );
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
    output.push({
      kind: item.kind,
      name,
      description: item.description,
      attributes: item.attributes as Readonly<Record<string, string>>,
      displayPrompt: item.displayPrompt,
      artStyle: item.artStyle,
      constraint: item.constraint,
      episodeIds,
    });
  }
  return { ok: true, value: output };
}

export function subjectSpec(
  action: 'subject_extract' | 'subject_fields',
): StructuredPromptSpec<SubjectPromptInput, readonly ExtractedSubject[]> {
  const buildInput = (input: SubjectPromptInput) => ({
    system,
    sharedContext:
      formatDataBlock('project', input.context) +
      '\n' +
      formatDataBlock('episode_refs', refs(input).dictionary),
    prompt:
      `Action: ${action}\n` +
      formatDataBlock('subject', JSON.stringify(input.subject)) +
      '\n' +
      formatDataBlock('script', input.text),
  });
  return {
    templateVersion: `drama.${action}@v1`,
    minOutputTokens: 512,
    buildInput,
    parseAndValidate: parse,
    repair(input, raw, issues) {
      return {
        prompt:
          buildInput(input).prompt +
          '\nRepair once, preserving source facts and declared refs.\n' +
          formatDataBlock('invalid_output', raw) +
          '\n' +
          formatDataBlock('validation_issues', JSON.stringify(issues)),
        parse: (text) => parse(text, input),
      };
    },
  };
}
