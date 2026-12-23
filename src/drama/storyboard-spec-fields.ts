import type { ParseResult, ValidationIssue } from '../prompts/contracts.ts';
import { createRefTable } from '../prompts/refs.ts';
import type { RefTable } from '../prompts/refs.ts';
import { modelText } from './structure-spec-fields.ts';
import { STORYBOARD_SHOT_FIELDS } from './imports/shot-fields.ts';
import {
  publicDialogues,
  SHOT_SPEECH_MAX_SPEED,
  SHOT_SPEECH_MIN_SPEED,
} from './storyboard-contracts.ts';
import type { ShotDialogue } from './storyboard-contracts.ts';
import type {
  StoryboardTaskContent,
  StoryboardTaskShot,
  StoryboardTaskSubject,
} from './storyboard-task-contracts.ts';

const TEXT_FIELDS = [
  'description',
  'lighting',
  'ambientSound',
  'imagePrompt',
  'videoPrompt',
  'shotGoal',
  'emotionalTone',
  'bgmMood',
] as const;
const CHOICES = {
  framing: STORYBOARD_SHOT_FIELDS.framing,
  cameraMotion: STORYBOARD_SHOT_FIELDS.cameraMotion,
  angle: STORYBOARD_SHOT_FIELDS.angle,
  composition: STORYBOARD_SHOT_FIELDS.composition,
};
const { minDurationSeconds, maxDurationSeconds } = STORYBOARD_SHOT_FIELDS;
const STORED_MENTION = /@\[([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\]/giu;
const FIELD_NAMES = new Set<string>([
  ...TEXT_FIELDS,
  ...Object.keys(CHOICES),
  'durationSeconds',
  'dialogues',
  'soundEffects',
]);
const DIALOGUE_FIELDS = new Set(['speaker', 'text', 'subjectRef', 'emotion', 'speed']);
export const MAX_STORYBOARD_ISSUES = 20;
const MAX_TEXT_BYTES = 256 * 1024;
const MIN_PROMPT_CHARACTERS = 15;
type Path = readonly (string | number)[];

const fieldRules =
  `封闭选项：${JSON.stringify(CHOICES)}。每项只选一个值；durationSeconds 是 ${minDurationSeconds} 至 ${maxDurationSeconds} 的整数秒。\n` +
  'dialogues 是有序数组 {speaker, text, subjectRef?, emotion?, speed?}；subjectRef 只使用角色代号或 null。' +
  `有明确表演要求时填写 emotion 和 ${SHOT_SPEECH_MIN_SPEED} 至 ${SHOT_SPEECH_MAX_SPEED} 的数字 speed，其余省略。\n` +
  '用对应代号 @[R01] 引用给定角色、场景或道具。';

const shotSkeleton = Object.fromEntries(
  [...FIELD_NAMES].map((key) => [
    key,
    key === 'durationSeconds' ? 0 : key === 'dialogues' || key === 'soundEffects' ? [] : '',
  ]),
);
export const generationShotInstructions =
  `${fieldRules}\nimagePrompt 和 videoPrompt 去掉主体引用与空白后各至少 ${MIN_PROMPT_CHARACTERS} 个字符。\n` +
  '单镜 JSON 骨架（占位值只表示类型，须填入实际内容、封闭选项和有效秒数）\n' +
  JSON.stringify(shotSkeleton);
export const reworkShotInstructions =
  `可编辑字段：${[...FIELD_NAMES].join(', ')}。\n` +
  'soundEffects 为具体动作声的有序字符串数组，其他导演卡描述字段为字符串。\n' +
  fieldRules;

export function invalidShot(
  path: Path,
  message: string,
  code = 'STORYBOARD_OUTPUT_INVALID',
  legalCandidates?: readonly string[],
) {
  return {
    ok: false as const,
    issues: [{ path, code, message, ...(legalCandidates && { legalCandidates }) }],
  };
}

export function modelRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function exactModelFields(
  value: unknown,
  fields: readonly string[],
): value is Record<string, unknown> {
  return (
    modelRecord(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  );
}

export function isShotField(field: string): field is keyof StoryboardTaskContent {
  return FIELD_NAMES.has(field);
}

export function validModelString(value: unknown): value is string {
  return modelText(value, MAX_TEXT_BYTES);
}

export function subjectTable(subjects: readonly StoryboardTaskSubject[]) {
  const result = createRefTable(
    'R',
    subjects.map((subject, index) => ({
      id: subject.id,
      label: `${subject.name} (${subject.kind} ${index + 1})`,
      category: subject.kind,
      ...(subject.description === undefined
        ? {}
        : {
            summary: JSON.stringify({
              description: subject.description,
              attributes: subject.attributes,
              displayPrompt: subject.displayPrompt,
              constraint: subject.constraint,
              aliases: subject.aliases,
            }),
          }),
    })),
  );
  if (!result.ok) throw new TypeError('Invalid frozen storyboard subjects');
  return result.value;
}

export function subjectNames(subject: StoryboardTaskSubject) {
  return [
    subject.name,
    ...(subject.aliases ?? []),
    ...Object.entries(subject.attributes ?? {})
      .filter(([key]) => ['别名', 'alias', 'aliases'].includes(key.toLowerCase()))
      .flatMap(([, value]) => value.split(/[、，,；;|\n]/u)),
  ]
    .map((name) => name.normalize('NFKC').toLowerCase().trim())
    .filter(Boolean);
}

export function encodeShotText(text: string, refs: RefTable<string>): string {
  return text.replace(STORED_MENTION, (_mention, id: string) => {
    const code = refs.encode(id.toLowerCase());
    return code === undefined ? '[unavailable subject]' : `@[${code}]`;
  });
}

export function shotSubjectMentions(shot: StoryboardTaskContent): ReadonlySet<string> {
  const result = new Set<string>();
  function add(text: string): void {
    for (const mention of text.matchAll(STORED_MENTION)) result.add(mention[1]!.toLowerCase());
  }
  for (const field of TEXT_FIELDS) add(shot[field]);
  for (const effect of shot.soundEffects) add(effect);
  for (const dialogue of shot.dialogues) {
    add(dialogue.speaker);
    add(dialogue.text);
    if (dialogue.emotion !== undefined) add(dialogue.emotion);
  }
  return result;
}

export function freezeTaskShot(shot: StoryboardTaskShot): StoryboardTaskShot {
  const content = Object.fromEntries(
    [...FIELD_NAMES].map((field) => [field, shot[field as keyof StoryboardTaskContent]]),
  );
  return {
    ...content,
    dialogues: publicDialogues(shot.dialogues),
    id: shot.id,
    shotNumber: shot.shotNumber,
    subjectIds: shot.subjectIds,
  } as StoryboardTaskShot;
}

export function promptShot(shot: StoryboardTaskShot, refs: RefTable<string>, shotRef: string) {
  const fields = Object.fromEntries(
    [...FIELD_NAMES].map((key) => {
      const value = shot[key as keyof StoryboardTaskContent];
      return [key, typeof value === 'string' ? encodeShotText(value, refs) : value];
    }),
  );
  return {
    ...fields,
    ref: shotRef,
    shotNumber: shot.shotNumber,
    subjectRefs: shot.subjectIds.map(refs.encode).filter((code) => code !== undefined),
    soundEffects: shot.soundEffects.map((effect) => encodeShotText(effect, refs)),
    dialogues: shot.dialogues.map(({ speaker, text, subjectId, emotion, speed }) => ({
      ...(speed === undefined ? {} : { speed }),
      speaker: encodeShotText(speaker, refs),
      text: encodeShotText(text, refs),
      ...(emotion === undefined ? {} : { emotion: encodeShotText(emotion, refs) }),
      ...(subjectId === undefined ? {} : { subjectRef: refs.encode(subjectId) }),
    })),
  };
}

function invalidType(path: Path, expected: string, value: unknown) {
  const received = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  return invalidShot(
    path,
    `expected ${expected}, received ${received}`,
    'STORYBOARD_FIELD_TYPE_INVALID',
  );
}

/** Restore the closed subject codes while scanning each prose field once. */
export function parseText(value: unknown, refs: RefTable<string>, path: Path): ParseResult<string> {
  if (!validModelString(value))
    return typeof value === 'string'
      ? invalidShot(path, 'Expected valid text within 256 KiB.')
      : invalidType(path, 'string', value);
  const parts: string[] = [];
  let cursor = 0;
  let start = value.indexOf('@[');
  while (start !== -1) {
    const end = value.indexOf(']', start + 2);
    if (end < 0) return invalidShot(path, 'Subject mentions must use @[code].');
    const result = refs.resolve(value.slice(start + 2, end));
    if (!result.ok) {
      return { ok: false, issues: result.issues.map((issue) => ({ ...issue, path })) };
    }
    parts.push(value.slice(cursor, start), `@[${result.value}]`);
    cursor = end + 1;
    start = value.indexOf('@[', cursor);
  }
  if (cursor === 0) return { ok: true, value };
  parts.push(value.slice(cursor));
  const restored = parts.join('');
  if (Buffer.byteLength(restored) > MAX_TEXT_BYTES)
    return invalidShot(path, 'Text including restored subject references must fit within 256 KiB.');
  return { ok: true, value: restored };
}

function unexpectedField(path: Path): ParseResult<never> {
  return invalidShot(path, '请删除标记的多余字段。', 'STORYBOARD_FIELD_UNEXPECTED');
}

function parseDialogue(
  raw: unknown,
  refs: RefTable<string>,
  characters: ReadonlySet<string>,
  path: Path,
): ParseResult<ShotDialogue> {
  if (!modelRecord(raw)) return invalidType(path, 'object', raw);
  for (const key of Object.keys(raw))
    if (!DIALOGUE_FIELDS.has(key)) return unexpectedField([...path, key]);
  if (!Object.hasOwn(raw, 'speaker') || !Object.hasOwn(raw, 'text'))
    return invalidShot(path, 'Expected speaker and text for each dialogue.');
  const speaker = parseText(raw.speaker, refs, [...path, 'speaker']);
  if (!speaker.ok) return speaker;
  const text = parseText(raw.text, refs, [...path, 'text']);
  if (!text.ok) return text;
  if (!speaker.value.trim() || !text.value.trim())
    return invalidShot(path, 'Speaker and dialogue must be nonempty.');
  const { subjectRef } = raw;
  const issues: ValidationIssue[] = [];
  let emotion: string | undefined;
  if (raw.emotion !== undefined) {
    const parsed = parseText(raw.emotion, refs, [...path, 'emotion']);
    if (!parsed.ok) issues.push(...parsed.issues);
    else if (Array.from(parsed.value).length > 100)
      issues.push(
        ...invalidShot([...path, 'emotion'], 'Expected a string of up to 100 characters.').issues,
      );
    else emotion = parsed.value;
  }
  let speed: number | undefined;
  if (raw.speed !== undefined) {
    const speedPath = [...path, 'speed'];
    if (typeof raw.speed !== 'number')
      issues.push(...invalidType(speedPath, 'number', raw.speed).issues);
    else if (
      !Number.isFinite(raw.speed) ||
      raw.speed < SHOT_SPEECH_MIN_SPEED ||
      raw.speed > SHOT_SPEECH_MAX_SPEED
    )
      issues.push(...invalidShot(speedPath, 'Expected a speech speed between 0.5 and 2.').issues);
    else speed = raw.speed;
  }
  if (issues.length) return { ok: false, issues };
  let subjectId: string | undefined;
  if (subjectRef !== undefined && subjectRef !== null) {
    if (typeof subjectRef !== 'string')
      return invalidType([...path, 'subjectRef'], 'string or null', subjectRef);
    const resolved = refs.resolve(subjectRef);
    if (!resolved.ok || !characters.has(resolved.value))
      return invalidShot([...path, 'subjectRef'], 'Expected a declared character code.');
    subjectId = resolved.value;
  }
  return {
    ok: true,
    value: {
      speaker: speaker.value,
      text: text.value,
      ...(subjectId === undefined ? {} : { subjectId }),
      ...(emotion === undefined ? {} : { emotion }),
      ...(speed === undefined ? {} : { speed }),
    },
  };
}

function parseShotList<T>(
  value: unknown,
  path: Path,
  parseItem: (item: unknown, itemPath: Path) => ParseResult<T>,
): ParseResult<readonly T[]> {
  if (!Array.isArray(value)) return invalidType(path, 'array', value);
  const items: T[] = [];
  const issues: ValidationIssue[] = [];
  for (const [index, item] of value.entries()) {
    if (issues.length >= MAX_STORYBOARD_ISSUES) break;
    const parsed = parseItem(item, [...path, index]);
    if (parsed.ok) items.push(parsed.value);
    else issues.push(...parsed.issues.slice(0, MAX_STORYBOARD_ISSUES - issues.length));
  }
  return issues.length ? { ok: false, issues } : { ok: true, value: items };
}

function parseShotField(
  field: keyof StoryboardTaskContent,
  value: unknown,
  refs: RefTable<string>,
  characters: ReadonlySet<string>,
  path: Path,
  complete: boolean,
  allowEmptyText: boolean,
): ParseResult<StoryboardTaskContent[keyof StoryboardTaskContent]> {
  if (field === 'dialogues')
    return parseShotList(value, path, (item, itemPath) =>
      parseDialogue(item, refs, characters, itemPath),
    );
  if (field === 'soundEffects')
    return parseShotList(value, path, (item, itemPath) => {
      const effect = parseText(item, refs, itemPath);
      if (effect.ok && !effect.value.trim())
        return invalidShot(itemPath, 'Expected a specific sound.');
      return effect;
    });
  if (field === 'durationSeconds') {
    if (typeof value !== 'number') return invalidType(path, 'number', value);
    if (!Number.isInteger(value) || value < minDurationSeconds || value > maxDurationSeconds)
      return invalidShot(path, 'Expected integer duration of 4 through 15 seconds.');
    return { ok: true, value };
  }
  if (
    field === 'framing' ||
    field === 'cameraMotion' ||
    field === 'angle' ||
    field === 'composition'
  ) {
    if (typeof value !== 'string') return invalidType(path, 'string', value);
    if (!CHOICES[field].some((candidate) => candidate === value))
      return invalidShot(
        path,
        'Expected a declared value.',
        'STORYBOARD_OUTPUT_INVALID',
        CHOICES[field],
      );
    return { ok: true, value };
  }
  const text = parseText(value, refs, path);
  if (!text.ok || (allowEmptyText && text.value === '')) return text;
  if (complete && field === 'shotGoal' && !text.value.trim())
    return invalidShot(path, 'Describe what this shot advances.');
  if (field === 'description' || field === 'lighting') {
    if (!/[\p{Letter}\p{Number}]/u.test(text.value.replace(STORED_MENTION, '')))
      return invalidShot(path, '去掉主体引用后请至少写一个文字或数字。');
  } else if (field === 'imagePrompt' || field === 'videoPrompt') {
    const prose = text.value.replace(STORED_MENTION, '').replace(/\s/gu, '');
    if (Array.from(prose).length < MIN_PROMPT_CHARACTERS)
      return invalidShot(path, `去掉主体引用和空白后请至少写 ${MIN_PROMPT_CHARACTERS} 个字符。`);
  }
  return text;
}

export function parseShotContent(
  raw: unknown,
  refs: RefTable<string>,
  characters: ReadonlySet<string>,
  path: Path,
  complete: boolean,
  allowEmptyText = false,
): ParseResult<Readonly<Partial<StoryboardTaskContent>>> {
  if (!modelRecord(raw)) return invalidType(path, 'object', raw);
  const entries = Object.entries(raw);
  if (!complete && !entries.length)
    return invalidShot(path, 'Expected at least one editable shot field.');
  const issues: ValidationIssue[] = [];
  if (complete) {
    for (const key of FIELD_NAMES) {
      if (Object.hasOwn(raw, key)) continue;
      const hint =
        key === 'dialogues' || key === 'soundEffects'
          ? '无内容时填 []'
          : key === 'ambientSound' || key === 'bgmMood' || key === 'emotionalTone'
            ? '无内容时填 ""'
            : '请按单镜骨架填写有效值';
      issues.push({
        path: [...path, key],
        code: 'STORYBOARD_FIELD_REQUIRED',
        message: `缺少 ${key}，${hint}。`,
      });
    }
  }
  const content: Partial<StoryboardTaskContent> = {};
  for (const [field, value] of entries) {
    if (issues.length >= MAX_STORYBOARD_ISSUES) break;
    const fieldPath = [...path, field];
    const parsed = isShotField(field)
      ? parseShotField(field, value, refs, characters, fieldPath, complete, allowEmptyText)
      : unexpectedField(fieldPath);
    if (!parsed.ok) issues.push(...parsed.issues.slice(0, MAX_STORYBOARD_ISSUES - issues.length));
    else Object.assign(content, { [field]: parsed.value });
  }
  return issues.length ? { ok: false, issues } : { ok: true, value: content };
}
