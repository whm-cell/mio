import { extractStrictJson } from '../prompts/contracts.ts';
import { LONG_STRUCTURED_OUTPUT_BUDGET, STRUCTURED_OUTPUT_BUDGET } from '../prompts/budget.ts';
import type {
  ParseResult,
  PromptInput,
  StructuredPromptSpec,
  ValidationIssue,
} from '../prompts/contracts.ts';
import { formatDataBlock } from '../prompts/envelope.ts';
import {
  storyboardGenerationSystem,
  storyboardRegeneratePriorityPrefix,
  storyboardReworkSystem,
} from './prompts/storyboard-templates.ts';
import { createRefTable } from '../prompts/refs.ts';
import {
  encodeShotText,
  exactModelFields,
  generationShotInstructions,
  invalidShot,
  isShotField,
  MAX_STORYBOARD_ISSUES,
  modelRecord,
  parseShotContent,
  promptShot,
  reworkShotInstructions,
  shotSubjectMentions,
  subjectTable,
  validModelString,
} from './storyboard-spec-fields.ts';
import {
  readStoryboardRequirements,
  shotRequirementIssue,
  storyboardTotalsIssue,
} from './storyboard-spec-requirements.ts';
import type { StoryboardRequirements } from './storyboard-spec-requirements.ts';
import {
  STORYBOARD_REWORK_FIELD_SCOPE_VIOLATION,
  STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST,
} from './storyboard-task-contracts.ts';
import type {
  StoryboardAnalysisResult,
  StoryboardGeneratePromptInput,
  StoryboardPromptContext,
  StoryboardReworkPromptInput,
  StoryboardReworkResult,
  StoryboardTaskChange,
  StoryboardTaskContent,
  StoryboardTaskNewShot,
  StoryboardTaskShot,
  StoryboardTotals,
} from './storyboard-task-contracts.ts';

const GENERATION_SCHEMA = 'mio.drama.storyboard.v1';
const REWORK_SCHEMA = 'mio.drama.storyboard.rework.v1';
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
          '\n对照 validation_issues 中每条诊断的 path、code 和 message，逐条修正 invalid_output。' +
          '检查全部镜头，补齐缺键、删除多余键、纠正类型和字段值错误，满足镜头参数要求。' +
          '保留原有剧情、主体引用和剧本对白，仅返回修正后的完整 JSON。\n' +
          formatDataBlock('invalid_output', raw) +
          '\n' +
          formatDataBlock('validation_issues', JSON.stringify(issues)),
        parse: (text) => spec.parseAndValidate(text, input),
        temperature: 0.1,
      };
    },
  };
}

export function storyboardGenerateSpec(
  requirements?: StoryboardRequirements,
): StructuredPromptSpec<StoryboardGeneratePromptInput, readonly GenerationContent[]> {
  const system = storyboardGenerationSystem(GENERATION_SCHEMA, generationShotInstructions);
  return withRepair({
    templateVersion: 'drama.storyboard_generate@v1',
    minOutputTokens: 512,
    maxOutputTokens: LONG_STRUCTURED_OUTPUT_BUDGET,
    temperature: 0.3,
    buildInput(input) {
      const refs = subjectTable(input.subjects);
      const total = (requirements ?? readStoryboardRequirements(input.instruction)).total;
      const useTarget =
        input.episodeTargetDurationSeconds !== undefined &&
        total.min === undefined &&
        total.max === undefined;
      return {
        system,
        sharedContext: sharedContext(input, refs.dictionary),
        prompt:
          (input.partial ? '当前只提供整集的一段，镜数与总时长要求由完整结果统一验收。\n' : '') +
          storyboardRegeneratePriorityPrefix(encodeShotText(input.instruction, refs)) +
          '\n' +
          (useTarget
            ? `剧本发布时采用的整集时长规划参考为 ${input.episodeTargetDurationSeconds} 秒。优先遵循本轮明确的镜数和时长指令。` +
              (input.partial ? '本段只编排自己覆盖的剧情，不能把整集目标当成本段目标。' : '') +
              '\n'
            : '') +
          (input.existingShots === undefined
            ? ''
            : '这是整集重做。按旧镜号逐镜参照既有画面与参数，禁止复制 existing_storyboard_parameters 中的 shotNumber。优先落实本轮要求。区分整集镜数或总时长、各镜默认参数、指定镜号的覆盖；指定镜号的参数不套给其他镜头。分块时仅编排本段剧本。\n' +
              formatDataBlock(
                'existing_storyboard_parameters',
                encodeShotText(JSON.stringify(input.existingShots), refs),
              ) +
              '\n') +
          formatDataBlock('episode_text', encodeShotText(input.text, refs)) +
          '\n每镜严格按系统模板的 15 键 JSON 骨架输出，禁止 shotNumber，ambientSound 须为字符串。',
      };
    },
    parseAndValidate: (raw, input) =>
      parseGeneration(raw, input, requirements ?? readStoryboardRequirements(input.instruction)),
  });
}

function parseGeneration(
  raw: string,
  input: StoryboardGeneratePromptInput,
  requirements: StoryboardRequirements,
): ParseResult<readonly GenerationContent[]> {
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
  // A local assignment can override a global field once the merged shot number is known.
  const shotRequirements = input.partial
    ? {
        ...requirements,
        assignments: requirements.assignments.filter(
          ({ field, shotNumber }) =>
            shotNumber === undefined &&
            !requirements.assignments.some(
              (assignment) => assignment.field === field && assignment.shotNumber !== undefined,
            ),
        ),
      }
    : requirements;
  const shots: GenerationContent[] = [];
  const issues: ValidationIssue[] = [];
  for (const [index, shot] of value.shots.entries()) {
    if (issues.length >= MAX_STORYBOARD_ISSUES) break;
    const parsed = parseShotContent(shot, refs, characters, ['shots', index], true);
    if (!parsed.ok) {
      issues.push(...parsed.issues.slice(0, MAX_STORYBOARD_ISSUES - issues.length));
      continue;
    }
    // Complete mode requires exactly the whitelist and parses every supplied field.
    const content = parsed.value as StoryboardTaskContent;
    const issue = shotRequirementIssue(
      content,
      shotRequirements,
      ['shots', index],
      input.partial ? undefined : index + 1,
    );
    if (issue !== undefined) issues.push(issue);
    if (!issues.length) shots.push({ ...content, subjectIds: subjectIds(content) });
  }
  if (issues.length) return { ok: false, issues };
  const issue = input.partial ? undefined : generationTotalsIssue(requirements, shots);
  if (issue !== undefined) return { ok: false, issues: [issue] };
  return { ok: true, value: shots };
}

export function generationTotalsIssue(
  requirements: StoryboardRequirements,
  shots: readonly GenerationContent[],
) {
  return storyboardTotalsIssue(requirements, {
    count: shots.length,
    durationSeconds: shots.reduce((total, shot) => total + shot.durationSeconds, 0),
  });
}

export function reworkTotalsIssue(
  requirements: StoryboardRequirements,
  shots: readonly StoryboardTaskShot[],
  changes: readonly StoryboardTaskChange[],
  outside?: StoryboardTotals,
) {
  const durations = new Map(
    changes.map(({ shotId, changes }) => [shotId, changes.durationSeconds]),
  );
  return storyboardTotalsIssue(requirements, {
    count: shots.length + (outside?.count ?? 0),
    durationSeconds: shots.reduce(
      (total, shot) => total + (durations.get(shot.id) ?? shot.durationSeconds),
      outside?.durationSeconds ?? 0,
    ),
  });
}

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
  return {
    system:
      storyboardReworkSystem(REWORK_SCHEMA, reworkShotInstructions, input.mode) +
      (input.allowedFields === undefined
        ? ''
        : '\n每镜的 allowedChanges 是已确认的字段，仅可写入或清空其中的字段，保留其余字段原文。'),
    sharedContext:
      sharedContext(input, refs.dictionary) + '\n' + formatDataBlock('shot_refs', shots.dictionary),
    prompt:
      (input.partial
        ? '这是已选镜头的一个分块。本块无相关镜头时返回空列表，镜数及总时长由完整结果统一验收。\n'
        : '') +
      (input.outsideSelection === undefined || input.mode === 'analyze'
        ? ''
        : `未选镜头共 ${input.outsideSelection.count} 镜、${input.outsideSelection.durationSeconds} 秒，原样计入整集镜数和总时长。\n`) +
      storyboardRegeneratePriorityPrefix(encodeShotText(input.instruction, refs)) +
      '\n' +
      formatDataBlock(
        'shots',
        JSON.stringify(
          input.shots.map((shot) => ({
            ...promptShot(shot, refs, shots.encode(shot.id)!),
            ...(input.allowedFields === undefined
              ? {}
              : { allowedChanges: input.allowedFields[shot.id] }),
          })),
        ),
      ),
  };
}

function parseRework(
  raw: string,
  input: StoryboardReworkPromptInput,
  requirements: StoryboardRequirements,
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
        issues: resolved.issues.map((issue) => ({
          ...issue,
          path: [...path, 'ref'],
          ...(input.allowedFields === undefined
            ? {}
            : { code: STORYBOARD_REWORK_FIELD_SCOPE_VIOLATION }),
        })),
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
    if (input.allowedFields !== undefined && modelRecord(item.changes)) {
      const allowed = input.allowedFields[shot.id] ?? [];
      const outside = Object.keys(item.changes).find(
        (field) => !isShotField(field) || !allowed.includes(field),
      );
      if (outside !== undefined)
        return invalidShot(
          [...path, 'changes', outside],
          'Change only the fields approved for this shot.',
          STORYBOARD_REWORK_FIELD_SCOPE_VIOLATION,
          allowed,
        );
    }
    const parsed = parseShotContent(
      item.changes,
      refs,
      characters,
      [...path, 'changes'],
      false,
      input.allowedFields !== undefined,
    );
    if (!parsed.ok) return parsed;
    const dialogues = parsed.value.dialogues?.map((line, index) => {
      const previous = shot.dialogues[index];
      return previous?.voiceRef !== undefined &&
        previous.speaker === line.speaker &&
        (line.subjectId === undefined || previous.subjectId === line.subjectId)
        ? { ...line, voiceRef: previous.voiceRef }
        : line;
    });
    const updated = { ...shot, ...parsed.value };
    const issue = shotRequirementIssue(
      updated,
      requirements,
      [...path, 'changes'],
      shot.shotNumber,
    );
    if (issue !== undefined) return { ok: false, issues: [issue] };
    const mentions = shotSubjectMentions(updated);
    const previousMentions = shotSubjectMentions(shot);
    const missing = [...previousMentions].filter((id) => !mentions.has(id));
    if (missing.length) {
      return invalidShot(
        [...path, 'changes'],
        'Keep every existing subject mention in the resulting shot.',
        STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST,
        missing.map((id) => refs.encode(id) ?? '[unavailable subject]'),
      );
    }
    const references = subjectIds(updated, mentions);
    const known = new Set(
      input.allowedFields === undefined
        ? shot.subjectIds
        : [...shot.subjectIds, ...subjectIds(shot, previousMentions)],
    );
    const added = references.filter((id) => !known.has(id));
    changes.push({
      shotId: shot.id,
      changes: {
        ...parsed.value,
        ...(input.allowedFields === undefined || added.length
          ? { subjectIds: [...shot.subjectIds, ...added] }
          : {}),
        ...(dialogues === undefined ? {} : { dialogues }),
      },
    });
  }
  if (analyze)
    return {
      ok: true,
      value: {
        mode: 'analyze',
        targets,
        needsClarification: value.needsClarification === true,
        clarification: typeof value.clarification === 'string' ? value.clarification : null,
      },
    };
  for (const [index, shot] of input.shots.entries()) {
    if (seen.has(shot.id)) continue;
    const issue = shotRequirementIssue(shot, requirements, ['shots', index], shot.shotNumber);
    if (issue !== undefined) return { ok: false, issues: [issue] };
  }
  const issue = input.partial
    ? undefined
    : reworkTotalsIssue(requirements, input.shots, changes, input.outsideSelection);
  return issue === undefined
    ? { ok: true, value: { mode: 'execute', changes } }
    : { ok: false, issues: [issue] };
}

export function storyboardReworkSpec(
  requirements?: StoryboardRequirements,
): StructuredPromptSpec<StoryboardReworkPromptInput, StoryboardReworkResult> {
  return withRepair({
    templateVersion: 'drama.storyboard_rework@v1',
    minOutputTokens: 256,
    maxOutputTokens: STRUCTURED_OUTPUT_BUDGET,
    temperature: 0.2,
    buildInput: reworkInput,
    parseAndValidate: (raw, input) =>
      parseRework(raw, input, requirements ?? readStoryboardRequirements(input.instruction)),
  });
}
