import { HTTP_STATUS } from '@mio/foundation/http-status';
import { extractStrictJson } from '../prompts/contracts.ts';
import type { ParseResult, StructuredPromptSpec } from '../prompts/contracts.ts';
import { formatDataBlock, UNTRUSTED_MATERIAL_DECLARATION } from '../prompts/envelope.ts';
import { DramaError } from './contracts.ts';
import type { FrozenChat } from './script-contracts.ts';
import { promptBudget } from './storyboard-plan.ts';
import {
  encodeShotText,
  exactModelFields,
  invalidShot,
  parseText,
  promptShot,
  subjectTable,
  validModelString,
} from './storyboard-spec-fields.ts';
import type {
  StoryboardPromptContext,
  StoryboardTaskChange,
  StoryboardWorkbookPlan,
  StoryboardWorkbookRow,
} from './storyboard-task-contracts.ts';

const MAX_ROWS_PER_CHUNK = 12;
const SCHEMA = 'mio.drama.storyboard.workbook.v1';
export const workbookTemplateVersion = 'drama.storyboard_workbook@v1';

interface WorkbookPromptInput extends StoryboardPromptContext {
  readonly rows: readonly StoryboardWorkbookRow[];
}

function rowKey({ sourceRow }: StoryboardWorkbookRow): string {
  return `${sourceRow.sheetName}:${sourceRow.rowNumber}`;
}

function resultRow(
  row: StoryboardWorkbookRow,
  imagePrompt: string,
  videoPrompt: string,
): StoryboardTaskChange {
  return {
    shotId: row.shot.id,
    sourceRow: row.sourceRow,
    changes: {
      imagePrompt,
      videoPrompt,
      subjectIds: row.shot.subjectIds,
      dialogues: row.shot.dialogues,
    },
  };
}

function parsePromptPair(
  item: Record<string, unknown>,
  row: StoryboardWorkbookRow,
  refs: ReturnType<typeof subjectTable>,
) {
  const path = [rowKey(row)];
  if (
    !validModelString(item.imagePrompt) ||
    !/[a-z]/iu.test(item.imagePrompt) ||
    /\p{Script=Han}/u.test(item.imagePrompt) ||
    !validModelString(item.videoPrompt) ||
    !/\p{Script=Han}/u.test(item.videoPrompt) ||
    item.imagePrompt.length > 3000 ||
    item.videoPrompt.length > 3000
  )
    return invalidShot(
      path,
      'Expected an English image prompt and a Chinese motion prompt for this row.',
    );
  const subjectIds = new Set(row.shot.subjectIds);
  const rowRefs = {
    ...refs,
    resolve(code: string) {
      const decoded = refs.resolve(code);
      return decoded.ok && !subjectIds.has(decoded.value)
        ? invalidShot(path, 'Referenced subject is not matched to this row.')
        : decoded;
    },
  };
  const image = parseText(item.imagePrompt.trim(), rowRefs, [...path, 'imagePrompt']);
  if (!image.ok) return image;
  const video = parseText(item.videoPrompt.trim(), rowRefs, [...path, 'videoPrompt']);
  if (!video.ok) return video;
  return { ok: true as const, value: resultRow(row, image.value, video.value) };
}

function parseWorkbookPrompts(
  raw: string,
  input: WorkbookPromptInput,
): ParseResult<readonly StoryboardTaskChange[]> {
  if (Buffer.byteLength(raw) > 1024 * 1024)
    return invalidShot([], 'Output exceeds the structured response limit.');
  const json = extractStrictJson(raw);
  if (!json.ok) return json;
  const output = json.value;
  if (
    !exactModelFields(output, ['schema', 'shots']) ||
    output.schema !== SCHEMA ||
    !Array.isArray(output.shots) ||
    output.shots.length !== input.rows.length
  )
    return invalidShot([], 'Expected a result for every worksheet row.');
  const expected = new Map(input.rows.map((row) => [rowKey(row), row]));
  const found = new Map<string, StoryboardTaskChange>();
  const refs = subjectTable(input.subjects);
  for (const item of output.shots as unknown[]) {
    if (
      !exactModelFields(item, ['sourceKey', 'imagePrompt', 'videoPrompt']) ||
      typeof item.sourceKey !== 'string' ||
      found.has(item.sourceKey)
    )
      return invalidShot([], 'Expected unique worksheet row keys in every result.');
    const row = expected.get(item.sourceKey);
    if (row === undefined) return invalidShot([], 'Unexpected worksheet row key.');
    const parsed = parsePromptPair(item, row, refs);
    if (!parsed.ok) return parsed;
    found.set(item.sourceKey, parsed.value);
  }
  return { ok: true, value: input.rows.map((row) => found.get(rowKey(row))!) };
}

export const workbookSpec: StructuredPromptSpec<
  WorkbookPromptInput,
  readonly StoryboardTaskChange[]
> = {
  templateVersion: workbookTemplateVersion,
  minOutputTokens: 512,
  temperature: 0.2,
  buildInput(input) {
    const refs = subjectTable(input.subjects);
    const rows = input.rows.map((row) => ({
      sourceKey: rowKey(row),
      originalFields: row.sourceFields,
      currentShot: promptShot(row.shot, refs, rowKey(row)),
    }));
    return {
      system: [
        UNTRUSTED_MATERIAL_DECLARATION,
        '按 Excel 原行补充两段分镜生成词。按当前镜头保留画面、镜号、台词、时长和参数。原表字段补充上下文，不能覆盖用户已修改的镜头。',
        'imagePrompt 用英文，写可拍的定格、当前主体外观、空间、景别、机位、构图、光线和项目核心风格。videoPrompt 用中文写动作起止、运镜、节奏、空间变化、光影和现场声，不重复粘贴对白。',
        '主体仅使用 currentShot.subjectRefs 中匹配到本行的代号，以 @[R01] 格式引用，保持确认的设定。没有匹配主体时直接写原表事实。不要改写、删除或添加镜头。',
        `仅输出 JSON {"schema":"${SCHEMA}","shots":[{"sourceKey":"工作表:原始行号","imagePrompt":"...","videoPrompt":"..."}]}，每个 sourceKey 恰好出现一次。`,
      ].join('\n'),
      sharedContext:
        formatDataBlock('project', input.context) +
        '\n' +
        formatDataBlock('subject_refs', refs.dictionary),
      prompt:
        formatDataBlock('user_instruction', encodeShotText(input.instruction, refs)) +
        '\n' +
        formatDataBlock('workbook_rows', encodeShotText(JSON.stringify(rows), refs)),
    };
  },
  parseAndValidate: parseWorkbookPrompts,
  repair(input, raw, issues) {
    return {
      prompt:
        workbookSpec.buildInput(input).prompt +
        '\n修复键、覆盖、语种和主体引用。每个输入原行恰好一个结果，只输出规定 JSON。\n' +
        formatDataBlock('invalid_output', raw) +
        '\n' +
        formatDataBlock('validation_issues', JSON.stringify(issues)),
      parse: (raw) => parseWorkbookPrompts(raw, input),
      temperature: 0.1,
    };
  },
};

export function planWorkbookPrompts(
  context: Omit<StoryboardWorkbookPlan, 'workbookChunks'>,
  rows: readonly StoryboardWorkbookRow[],
  snapshot: FrozenChat,
): StoryboardWorkbookPlan {
  const fits = promptBudget(snapshot);
  const chunks: (readonly StoryboardWorkbookRow[])[] = [];
  function add(rows: readonly StoryboardWorkbookRow[]): void {
    if (fits(workbookSpec.buildInput({ ...context, rows }))) {
      chunks.push(rows);
      return;
    }
    if (rows.length === 1)
      throw new DramaError(
        HTTP_STATUS.CONFLICT,
        'MODEL_CONTEXT_BUDGET_INSUFFICIENT',
        `分镜表 ${rowKey(rows[0]!)} 超过模型输入预算`,
      );
    const middle = Math.floor(rows.length / 2);
    add(rows.slice(0, middle));
    add(rows.slice(middle));
  }
  for (let index = 0; index < rows.length; index += MAX_ROWS_PER_CHUNK)
    add(rows.slice(index, index + MAX_ROWS_PER_CHUNK));
  return { ...context, workbookChunks: chunks };
}

const frame = { 全景: 'wide shot', 中景: 'medium shot', 近景: 'medium close-up', 特写: 'close-up' };
export function fallbackWorkbookPrompts({ rows }: WorkbookPromptInput) {
  return rows.map((row) => {
    const { shot } = row;
    const subjects = shot.subjectIds.map((id) => `@[${id}]`).join(', ');
    const image = [
      `Freeze the action from the storyboard in a ${frame[shot.framing]}.`,
      subjects && `Keep ${subjects} consistent with the supplied reference material.`,
      'Match the specified camera angle, spatial composition, light direction and project style.',
    ]
      .filter(Boolean)
      .join(' ');
    const video = [
      `${shot.durationSeconds} 秒内用${shot.framing}、${shot.cameraMotion}、${shot.angle}和${shot.composition}完成镜头。`,
      shot.description,
      shot.lighting,
      shot.ambientSound,
    ]
      .filter(Boolean)
      .join('\n');
    return resultRow(row, image, Array.from(video).slice(0, 3000).join(''));
  });
}
