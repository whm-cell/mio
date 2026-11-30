import type { ParseResult } from '../prompts/contracts.ts';
import { createRefTable } from '../prompts/refs.ts';
import type { RefTable } from '../prompts/refs.ts';
import { STORYBOARD_SHOT_FIELDS } from './imports/shot-fields.ts';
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
]);
type Path = readonly (string | number)[];

export const shotFieldInstructions =
  `Editable fields: ${[...FIELD_NAMES].join(', ')}. ` +
  `Closed choices: ${JSON.stringify(CHOICES)}. durationSeconds is an integer from ${minDurationSeconds} to ${maxDurationSeconds}. ` +
  'description is nonempty. lighting, ambientSound, imagePrompt and videoPrompt are strings. ' +
  'dialogues is an ordered array of {speaker, text, subjectRef?}; subjectRef, when present, is a declared character code or null. ' +
  'Mention supplied characters, scenes and props by writing @[R01] with their declared code in the relevant text.';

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
    })),
  );
  if (!result.ok) throw new TypeError('Invalid frozen storyboard subjects');
  return result.value;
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
  for (const dialogue of shot.dialogues) {
    add(dialogue.speaker);
    add(dialogue.text);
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
    dialogues: shot.dialogues.map(({ speaker, text, subjectId }) => ({
      speaker: encodeShotText(speaker, refs),
      text: encodeShotText(text, refs),
      ...(subjectId === undefined ? {} : { subjectRef: refs.encode(subjectId) }),
    })),
  };
}

/** Restore the closed subject codes while scanning each prose field once. */
function parseText(value: unknown, refs: RefTable<string>, path: Path): ParseResult<string> {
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

function parseDialogues(
  value: unknown,
  refs: RefTable<string>,
  characters: ReadonlySet<string>,
  path: Path,
): ParseResult<StoryboardTaskContent['dialogues']> {
  if (!Array.isArray(value)) return invalidShot(path, 'Expected a dialogue array.');
  const dialogues: StoryboardTaskContent['dialogues'][number][] = [];
  for (const [index, raw] of value.entries()) {
    const itemPath = [...path, index];
    if (
      !exactModelFields(raw, ['speaker', 'text']) &&
      !exactModelFields(raw, ['speaker', 'text', 'subjectRef'])
    ) {
      return invalidShot(itemPath, 'Expected speaker, text and optional subjectRef.');
    }
    const speaker = parseText(raw.speaker, refs, [...itemPath, 'speaker']);
    if (!speaker.ok) return speaker;
    const text = parseText(raw.text, refs, [...itemPath, 'text']);
    if (!text.ok) return text;
    if (!speaker.value.trim() || !text.value.trim())
      return invalidShot(itemPath, 'Speaker and dialogue must be nonempty.');
    if (raw.subjectRef === undefined || raw.subjectRef === null) {
      dialogues.push({ speaker: speaker.value, text: text.value });
      continue;
    }
    if (typeof raw.subjectRef !== 'string')
      return invalidShot([...itemPath, 'subjectRef'], 'Expected a declared character code.');
    const resolved = refs.resolve(raw.subjectRef);
    if (!resolved.ok || !characters.has(resolved.value))
      return invalidShot([...itemPath, 'subjectRef'], 'Expected a declared character code.');
    dialogues.push({ speaker: speaker.value, text: text.value, subjectId: resolved.value });
  }
  return { ok: true, value: dialogues };
}

export function parseShotContent(
  raw: unknown,
  refs: RefTable<string>,
  characters: ReadonlySet<string>,
  path: Path,
  complete: boolean,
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
      if (field === 'description' && !result.value.trim())
        return invalidShot(fieldPath, 'Description must be nonempty.');
      Object.assign(content, { [field]: result.value });
    }
  }
  return { ok: true, value: content };
}
