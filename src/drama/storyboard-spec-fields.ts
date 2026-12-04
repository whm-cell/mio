import type { ParseResult } from '../prompts/contracts.ts';
import { createRefTable } from '../prompts/refs.ts';
import type { RefTable } from '../prompts/refs.ts';
import { STORYBOARD_SHOT_FIELDS } from './imports/shot-fields.ts';
import { SHOT_SPEECH_MAX_SPEED, SHOT_SPEECH_MIN_SPEED } from './storyboard-contracts.ts';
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
const genericDescription =
  /一个人|某人|(?:人物|角色|主角)出现|(?:气氛|氛围)紧张|看[向着](?:远方|前方)|站在(?:那里|原地)|正在发生|电影感|有氛围/gu;
const genericLighting = /电影感|有光影|光影感|昏暗|温暖|明亮|柔和|氛围感|有氛围/gu;
type Path = readonly (string | number)[];

export const shotFieldInstructions =
  `可编辑字段：${[...FIELD_NAMES].join(', ')}。\n` +
  `封闭选项：${JSON.stringify(CHOICES)}。每项只选一个值；durationSeconds 是 ${minDurationSeconds} 至 ${maxDurationSeconds} 的整数秒。\n` +
  'soundEffects 为具体动作声的有序字符串数组，其他导演卡描述字段为字符串。' +
  'dialogues 是有序数组 {speaker, text, subjectRef?, emotion?, speed?}；subjectRef 只使用角色代号或 null。' +
  `有明确表演要求时填写 emotion 和 ${SHOT_SPEECH_MIN_SPEED} 至 ${SHOT_SPEECH_MAX_SPEED} 的数字 speed，其余省略。\n` +
  '用对应代号 @[R01] 引用给定角色、场景或道具。';

export function invalidShot(
  path: Path,
  message: string,
  code = 'STORYBOARD_OUTPUT_INVALID',
  legalCandidates?: readonly string[],
): ParseResult<never> {
  return {
    ok: false,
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
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\u0000');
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

/** Restore the closed subject codes while scanning each prose field once. */
export function parseText(value: unknown, refs: RefTable<string>, path: Path): ParseResult<string> {
  if (!validModelString(value)) return invalidShot(path, 'Expected a valid string.');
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
  return { ok: true, value: parts.join('') };
}

function parseDialogue(
  raw: unknown,
  refs: RefTable<string>,
  characters: ReadonlySet<string>,
  path: Path,
): ParseResult<ShotDialogue> {
  if (!modelRecord(raw) || Object.keys(raw).some((key) => !DIALOGUE_FIELDS.has(key)))
    return invalidShot(path, 'Expected speaker, text and optional subjectRef, emotion and speed.');
  const speaker = parseText(raw.speaker, refs, [...path, 'speaker']);
  if (!speaker.ok) return speaker;
  const text = parseText(raw.text, refs, [...path, 'text']);
  if (!text.ok) return text;
  if (!speaker.value.trim() || !text.value.trim())
    return invalidShot(path, 'Speaker and dialogue must be nonempty.');
  const { speed, subjectRef } = raw;
  let emotion: string | undefined;
  if (raw.emotion !== undefined) {
    const parsed = parseText(raw.emotion, refs, [...path, 'emotion']);
    if (!parsed.ok) return parsed;
    if (Array.from(parsed.value).length > 100)
      return invalidShot([...path, 'emotion'], 'Expected a string of up to 100 characters.');
    emotion = parsed.value;
  }
  if (
    speed !== undefined &&
    (typeof speed !== 'number' ||
      !Number.isFinite(speed) ||
      speed < SHOT_SPEECH_MIN_SPEED ||
      speed > SHOT_SPEECH_MAX_SPEED)
  )
    return invalidShot([...path, 'speed'], 'Expected a speech speed between 0.5 and 2.');
  let subjectId: string | undefined;
  if (subjectRef !== undefined && subjectRef !== null) {
    if (typeof subjectRef !== 'string')
      return invalidShot([...path, 'subjectRef'], 'Expected a declared character code.');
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

function parseDialogues(
  value: unknown,
  refs: RefTable<string>,
  characters: ReadonlySet<string>,
  path: Path,
): ParseResult<StoryboardTaskContent['dialogues']> {
  if (!Array.isArray(value)) return invalidShot(path, 'Expected a dialogue array.');
  const dialogues: StoryboardTaskContent['dialogues'][number][] = [];
  for (const [index, raw] of value.entries()) {
    const parsed = parseDialogue(raw, refs, characters, [...path, index]);
    if (!parsed.ok) return parsed;
    dialogues.push(parsed.value);
  }
  return { ok: true, value: dialogues };
}

function parseSoundEffects(
  value: unknown,
  refs: RefTable<string>,
  path: Path,
): ParseResult<readonly string[]> {
  if (!Array.isArray(value)) return invalidShot(path, 'Expected an array of sound effects.');
  const effects: string[] = [];
  for (const [index, effect] of value.entries()) {
    const parsed = parseText(effect, refs, [...path, index]);
    if (!parsed.ok) return parsed;
    if (!parsed.value.trim()) return invalidShot([...path, index], 'Expected a specific sound.');
    effects.push(parsed.value);
  }
  return { ok: true, value: effects };
}

function hasTextDetail(field: keyof StoryboardTaskContent, text: string): boolean {
  // Reference codes represent identities and must not count as descriptive text.
  const prose = text.replace(STORED_MENTION, '');
  if (field === 'description' || field === 'lighting') {
    const detail = prose.replace(
      field === 'description' ? genericDescription : genericLighting,
      '',
    );
    return (
      (detail.match(/[\p{Letter}\p{Number}]/gu)?.length ?? 0) >= (field === 'description' ? 36 : 30)
    );
  }
  if (field === 'imagePrompt' || field === 'videoPrompt')
    return Array.from(prose.replace(/\s/gu, '')).length >= 50;
  return true;
}

export function parseShotContent(
  raw: unknown,
  refs: RefTable<string>,
  characters: ReadonlySet<string>,
  path: Path,
  complete: boolean,
  allowEmptyText = false,
): ParseResult<Readonly<Partial<StoryboardTaskContent>>> {
  if (!modelRecord(raw)) return invalidShot(path, 'Expected shot fields.');
  const entries = Object.entries(raw);
  if (!entries.length || (complete && entries.length !== FIELD_NAMES.size)) {
    return invalidShot(
      path,
      complete
        ? 'Expected every editable shot field.'
        : 'Expected at least one editable shot field.',
    );
  }
  const content: Partial<StoryboardTaskContent> = {};
  for (const [field, value] of entries) {
    const fieldPath = [...path, field];
    if (!isShotField(field)) return invalidShot(fieldPath, 'Unknown editable shot field.');
    if (field === 'dialogues') {
      const result = parseDialogues(value, refs, characters, fieldPath);
      if (!result.ok) return result;
      Object.assign(content, { dialogues: result.value });
    } else if (field === 'soundEffects') {
      const result = parseSoundEffects(value, refs, fieldPath);
      if (!result.ok) return result;
      Object.assign(content, { soundEffects: result.value });
    } else if (field === 'durationSeconds') {
      if (
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < minDurationSeconds ||
        value > maxDurationSeconds
      ) {
        return invalidShot(fieldPath, 'Expected integer duration of 4 through 15 seconds.');
      }
      Object.assign(content, { durationSeconds: value });
    } else if (
      field === 'framing' ||
      field === 'cameraMotion' ||
      field === 'angle' ||
      field === 'composition'
    ) {
      if (!CHOICES[field].some((candidate) => candidate === value)) {
        return invalidShot(
          fieldPath,
          'Expected a declared value.',
          'STORYBOARD_OUTPUT_INVALID',
          CHOICES[field],
        );
      }
      Object.assign(content, { [field]: value });
    } else {
      const result = parseText(value, refs, fieldPath);
      if (!result.ok) return result;
      if (!(allowEmptyText && result.value === '') && !hasTextDetail(field, result.value))
        return invalidShot(
          fieldPath,
          'Provide specific visual details or a complete generation prompt of the required length.',
        );
      if (complete && field === 'shotGoal' && !result.value.trim())
        return invalidShot(fieldPath, 'Describe what this shot advances.');
      Object.assign(content, { [field]: result.value });
    }
  }
  return { ok: true, value: content };
}
