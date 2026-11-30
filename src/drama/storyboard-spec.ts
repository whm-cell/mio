import { extractStrictJson } from '../prompts/contracts.ts';
import type { ParseResult, PromptInput, StructuredPromptSpec } from '../prompts/contracts.ts';
import { formatDataBlock, UNTRUSTED_MATERIAL_DECLARATION } from '../prompts/envelope.ts';
import { createRefTable } from '../prompts/refs.ts';
import {
  encodeShotText,
  exactModelFields,
  invalidShot,
  isShotField,
  modelRecord,
  parseShotContent,
  promptShot,
  shotFieldInstructions,
  shotSubjectMentions,
  subjectTable,
  validModelString,
} from './storyboard-spec-fields.ts';
import { STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST } from './storyboard-task-contracts.ts';
import type {
  StoryboardAnalysisResult,
  StoryboardGeneratePromptInput,
  StoryboardPromptContext,
  StoryboardReworkPromptInput,
  StoryboardReworkResult,
  StoryboardTaskChange,
  StoryboardTaskContent,
  StoryboardTaskNewShot,
} from './storyboard-task-contracts.ts';

const GENERATION_SCHEMA = 'mio.drama.storyboard.v1';
const REWORK_SCHEMA = 'mio.drama.storyboard.rework.v1';
const BASE_SYSTEM = `${UNTRUSTED_MATERIAL_DECLARATION}\nUse the narrative direction in the user_instruction material as a creative constraint. Follow the system schema, scoped references and supplied facts. Use no tools or commentary.`;
type GenerationContent = Omit<StoryboardTaskNewShot, 'shotNumber'>;

function sharedContext(input: StoryboardPromptContext, dictionary: string): string {
  return (
    formatDataBlock('project', input.context) + '\n' + formatDataBlock('subject_refs', dictionary)
  );
}

function characterIds(input: StoryboardPromptContext): ReadonlySet<string> {
  return new Set(
    input.subjects.filter((subject) => subject.kind === 'character').map((subject) => subject.id),
  );
}

function readModelJson(raw: string): ParseResult<unknown> {
  if (Buffer.byteLength(raw) > 1024 * 1024)
    return invalidShot([], 'Output exceeds the structured response limit.');
  return extractStrictJson(raw);
}

function subjectIds(
  content: StoryboardTaskContent,
  mentions = shotSubjectMentions(content),
): readonly string[] {
  return [
    ...new Set([
      ...mentions,
      ...content.dialogues.flatMap(({ subjectId }) => (subjectId === undefined ? [] : [subjectId])),
    ]),
  ];
}

function withRepair<TInput, TOutput>(
  spec: Omit<StructuredPromptSpec<TInput, TOutput>, 'repair'>,
): StructuredPromptSpec<TInput, TOutput> {
  return {
    ...spec,
    repair(input, raw, issues) {
      return {
        prompt:
          spec.buildInput(input).prompt +
          '\nRepair the invalid JSON, retaining the declared subjects and targets.\n' +
          formatDataBlock('invalid_output', raw) +
          '\n' +
          formatDataBlock('validation_issues', JSON.stringify(issues)),
        parse: (text) => spec.parseAndValidate(text, input),
      };
    },
  };
}

export const storyboardGenerateSpec = withRepair<
  StoryboardGeneratePromptInput,
  readonly GenerationContent[]
>({
  templateVersion: 'drama.storyboard_generate@v1',
  minOutputTokens: 512,
  buildInput(input): PromptInput {
    const refs = subjectTable(input.subjects);
    return {
      system: `${BASE_SYSTEM}\nCreate a sequence of shots for the supplied chronological episode material. Return only JSON {schema:"${GENERATION_SCHEMA}", shots:[...]} with one or more ordered shots. Every shot supplies exactly the editable fields below. This work may be one scene of a longer episode. Keep the instruction and produce only shots for the supplied material.\n${shotFieldInstructions}`,
      sharedContext: sharedContext(input, refs.dictionary),
      prompt:
        formatDataBlock('user_instruction', encodeShotText(input.instruction, refs)) +
        '\n' +
        formatDataBlock('episode_text', encodeShotText(input.text, refs)),
    };
  },
  parseAndValidate(raw, input) {
    const json = readModelJson(raw);
    if (!json.ok) return json;
    const value = json.value;
    if (
      !exactModelFields(value, ['schema', 'shots']) ||
      value.schema !== GENERATION_SCHEMA ||
      !Array.isArray(value.shots) ||
      !value.shots.length
    ) {
      return invalidShot([], 'Expected a storyboard with ordered shots.');
    }
    const refs = subjectTable(input.subjects);
    const characters = characterIds(input);
    const shots: GenerationContent[] = [];
    for (const [index, shot] of value.shots.entries()) {
      const parsed = parseShotContent(shot, refs, characters, ['shots', index], true);
      if (!parsed.ok) return parsed;
      // Complete mode requires exactly the whitelist and parses every supplied field.
      const content = parsed.value as StoryboardTaskContent;
      shots.push({ ...content, subjectIds: subjectIds(content) });
    }
    return { ok: true, value: shots };
  },
});

function shotTable(input: StoryboardReworkPromptInput) {
  const result = createRefTable(
    'S',
    input.shots.map((shot) => ({ id: shot.id, label: `Shot ${shot.shotNumber}` })),
  );
  if (!result.ok) throw new TypeError('Invalid frozen storyboard shots');
  return result.value;
}

function reworkInput(input: StoryboardReworkPromptInput): PromptInput {
  const refs = subjectTable(input.subjects);
  const shots = shotTable(input);
  const mode =
    input.mode === 'analyze'
      ? 'For analyze, return targets [{ref, fields}], needsClarification (boolean), clarification (a question if true, otherwise null). Each fields array lists the applicable editable field names.'
      : 'For execute, return changes [{ref, changes}], where each changes object contains the editable fields that should change. Every existing subject mention must still appear somewhere in that same shot after applying changes.';
  return {
    system: `${BASE_SYSTEM}\nReturn JSON with schema "${REWORK_SCHEMA}" and the requested mode. ${mode} Use only the supplied S codes and keep each target unique.\n${shotFieldInstructions}`,
    sharedContext:
      sharedContext(input, refs.dictionary) + '\n' + formatDataBlock('shot_refs', shots.dictionary),
    prompt:
      (input.partial
        ? 'This is part of the selected shot sequence. Use empty targets or changes if the instruction applies to a different part.\n'
        : '') +
      formatDataBlock('user_instruction', encodeShotText(input.instruction, refs)) +
      '\n' +
      formatDataBlock(
        'shots',
        JSON.stringify(input.shots.map((shot) => promptShot(shot, refs, shots.encode(shot.id)!))),
      ),
  };
}

function parseRework(
  raw: string,
  input: StoryboardReworkPromptInput,
): ParseResult<StoryboardReworkResult> {
  const json = readModelJson(raw);
  if (!json.ok) return json;
  const value = json.value;
  if (!modelRecord(value) || value.schema !== REWORK_SCHEMA || value.mode !== input.mode) {
    return invalidShot([], 'Expected a storyboard rework response for the requested mode.');
  }
  const analyze = input.mode === 'analyze';
  const collection = analyze ? 'targets' : 'changes';
  const list = value[collection];
  if (
    !exactModelFields(
      value,
      analyze
        ? ['schema', 'mode', 'targets', 'needsClarification', 'clarification']
        : ['schema', 'mode', 'changes'],
    ) ||
    !Array.isArray(list)
  ) {
    return invalidShot([], 'Expected the result fields for the requested mode.');
  }
  if (analyze) {
    if (
      typeof value.needsClarification !== 'boolean' ||
      (value.needsClarification
        ? !validModelString(value.clarification) || !value.clarification.trim()
        : value.clarification !== null)
    ) {
      return invalidShot(
        ['clarification'],
        'Provide a question if clarification is required, or null otherwise.',
      );
    }
  }
  if (
    list.length > input.shots.length ||
    (!list.length && !input.partial && value.needsClarification !== true)
  ) {
    return invalidShot([collection], 'Expected a result for one or more supplied shots.');
  }

  const refs = subjectTable(input.subjects);
  const characters = characterIds(input);
  const shots = shotTable(input);
  const byId = new Map(input.shots.map((shot) => [shot.id, shot]));
  const seen = new Set<string>();
  const targets: StoryboardAnalysisResult['targets'][number][] = [];
  const changes: StoryboardTaskChange[] = [];
  for (const [index, item] of list.entries()) {
    const path = [collection, index];
    if (
      !exactModelFields(item, ['ref', analyze ? 'fields' : 'changes']) ||
      typeof item.ref !== 'string'
    ) {
      return invalidShot(path, 'Expected a shot reference and the result fields.');
    }
    const resolved = shots.resolve(item.ref);
    if (!resolved.ok)
      return {
        ok: false,
        issues: resolved.issues.map((issue) => ({ ...issue, path: [...path, 'ref'] })),
      };
    const shot = byId.get(resolved.value)!;
    if (seen.has(shot.id)) return invalidShot([...path, 'ref'], 'Each shot can appear only once.');
    seen.add(shot.id);
    if (analyze) {
      const fields = item.fields;
      if (
        !Array.isArray(fields) ||
        !fields.length ||
        !fields.every((field: unknown) => typeof field === 'string' && isShotField(field)) ||
        new Set(fields).size !== fields.length
      ) {
        return invalidShot([...path, 'fields'], 'Expected distinct editable fields.');
      }
      targets.push({ shotId: shot.id, shotNumber: shot.shotNumber, fields });
      continue;
    }
    const parsed = parseShotContent(item.changes, refs, characters, [...path, 'changes'], false);
    if (!parsed.ok) return parsed;
    const updated = { ...shot, ...parsed.value };
    const mentions = shotSubjectMentions(updated);
    const missing = [...shotSubjectMentions(shot)].filter((id) => !mentions.has(id));
    if (missing.length) {
      return invalidShot(
        [...path, 'changes'],
        'Keep every existing subject mention in the resulting shot.',
        STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST,
        missing.map((id) => refs.encode(id) ?? '[unavailable subject]'),
      );
    }
    const ids = [...new Set([...shot.subjectIds, ...subjectIds(updated, mentions)])];
    changes.push({ shotId: shot.id, changes: { ...parsed.value, subjectIds: ids } });
  }
  return analyze
    ? {
        ok: true,
        value: {
          mode: 'analyze',
          targets,
          needsClarification: value.needsClarification === true,
          clarification: typeof value.clarification === 'string' ? value.clarification : null,
        },
      }
    : { ok: true, value: { mode: 'execute', changes } };
}

export const storyboardReworkSpec = withRepair<StoryboardReworkPromptInput, StoryboardReworkResult>(
  {
    templateVersion: 'drama.storyboard_rework@v1',
    minOutputTokens: 256,
    buildInput: reworkInput,
    parseAndValidate: parseRework,
  },
);
