import { createRefTable } from '../prompts/refs.ts';
import { extractStrictJson } from '../prompts/contracts.ts';
import type { ParseResult, StructuredPromptSpec } from '../prompts/contracts.ts';
import { formatDataBlock, UNTRUSTED_MATERIAL_DECLARATION } from '../prompts/envelope.ts';
import type { ScriptStructure, StructurePromptInput, TaskAction } from './script-contracts.ts';

const schema = 'mio.drama.structure.v1';
const system = `${UNTRUSTED_MATERIAL_DECLARATION}\nReturn only JSON with exactly these keys: schema ("${schema}"), worldbuilding (string), scriptDesign (string), subjects (array of {kind: "character"|"scene"|"prop", name: string, description: string}), items (ordered array of {ref, title, summary, text}). Use each declared episode ref exactly once in its declared order. Never invent references. Preserve source facts and follow the requested episode count and duration. Input may be one chronological scene chunk: return its contribution only, leaving text empty for episodes absent in this chunk. No tools, reasoning or commentary.`;

function refs(input: StructurePromptInput) {
  const result = createRefTable('E', input.slots);
  if (!result.ok) throw new TypeError('Invalid frozen episode references');
  return result.value;
}
function record(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === allowed.length &&
    allowed.every((key) => key in value)
  );
}
function string(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !value.includes('\u0000') &&
    Buffer.byteLength(value) <= max
  );
}
function invalid(path: readonly (string | number)[], message: string): ParseResult<never> {
  return { ok: false, issues: [{ path, code: 'STRUCTURE_INVALID', message }] };
}

/** Model text is parsed once here, including closed references and all domain fields. */
function parse(raw: string, input: StructurePromptInput): ParseResult<ScriptStructure> {
  const parsed = extractStrictJson(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (
    Buffer.byteLength(raw) > 1024 * 1024 ||
    !record(value, ['schema', 'worldbuilding', 'scriptDesign', 'subjects', 'items']) ||
    value.schema !== schema ||
    !string(value.worldbuilding, 65536) ||
    !string(value.scriptDesign, 65536) ||
    !Array.isArray(value.subjects) ||
    value.subjects.length > 54 ||
    !Array.isArray(value.items) ||
    value.items.length !== input.slots.length
  )
    return invalid([], 'Expected mio.drama.structure.v1 with the declared episode count.');
  const subjects: ScriptStructure['subjects'][number][] = [];
  for (const [index, subject] of value.subjects.entries()) {
    if (
      !record(subject, ['kind', 'name', 'description']) ||
      (subject.kind !== 'character' && subject.kind !== 'scene' && subject.kind !== 'prop') ||
      !string(subject.name, 300) ||
      subject.name.trim().length === 0 ||
      !string(subject.description, 16384)
    )
      return invalid(['subjects', index], 'Invalid subject kind, name or description.');
    subjects.push({ kind: subject.kind, name: subject.name, description: subject.description });
  }
  const table = refs(input);
  const items: ScriptStructure['items'][number][] = [];
  for (const [index, item] of value.items.entries()) {
    if (
      !record(item, ['ref', 'title', 'summary', 'text']) ||
      typeof item.ref !== 'string' ||
      !string(item.title, 400) ||
      Array.from(item.title).length > 100 ||
      item.title.trim().length === 0 ||
      !string(item.summary, 12000) ||
      Array.from(item.summary).length > 3000 ||
      !string(item.text, 256 * 1024)
    )
      return invalid(['items', index], 'Invalid episode fields.');
    const resolved = table.resolve(item.ref);
    if (!resolved.ok) return resolved;
    if (resolved.value !== input.slots[index]!.id)
      return invalid(
        ['items', index, 'ref'],
        'Episode references must match the declared order exactly.',
      );
    items.push({
      itemId: resolved.value,
      title: item.title,
      summary: item.summary,
      text: item.text,
    });
  }
  return {
    ok: true,
    value: {
      schema,
      worldbuilding: value.worldbuilding,
      scriptDesign: value.scriptDesign,
      subjects,
      items,
    },
  };
}

/** The three D2 specifications share one schema and the runtime's single repair budget. */
export function structureSpec(
  action: TaskAction,
): StructuredPromptSpec<StructurePromptInput, ScriptStructure> {
  const buildInput = (input: StructurePromptInput) => ({
    system,
    sharedContext:
      formatDataBlock('project', input.context) +
      '\n' +
      formatDataBlock('episode_refs', refs(input).dictionary),
    prompt:
      `Action: ${action}; episodeCount: ${input.episodeCount}; episodeDurationSeconds: ${JSON.stringify(input.episodeDurationSeconds)}\n` +
      formatDataBlock('instruction', input.instruction) +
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
          '\nRepair the invalid JSON once, keeping all source facts and declared refs.\n' +
          formatDataBlock('invalid_output', raw) +
          '\n' +
          formatDataBlock('validation_issues', JSON.stringify(issues)),
        parse: (text) => parse(text, input),
      };
    },
  };
}
