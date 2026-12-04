import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AssetLibraryService } from '../asset-library/service.ts';
import { DramaError } from './contracts.ts';
import { IMPORT_MAX_BYTES, parseStoryboardWorkbook } from './imports/index.ts';
import type { WorkbookShot } from './imports/index.ts';
import type { ShotRow } from './storyboard-contracts.ts';
import { freezeTaskShot, subjectNames } from './storyboard-spec-fields.ts';
import { subjectNameBoundary } from './subject-extraction.ts';
import type {
  StoryboardTaskSnapshot,
  StoryboardTaskSubject,
  StoryboardWorkbookRow,
} from './storyboard-task-contracts.ts';

export type ReadStoryboardWorkbook = AssetLibraryService['readDramaImport'];
export interface WorkbookSource {
  readonly assetId: string;
  readonly episodeId: string | null;
}

function legacyMatch(shot: ShotRow | undefined, row: WorkbookShot): shot is ShotRow {
  return (
    shot !== undefined &&
    shot.description === row.description &&
    shot.framing === row.framing &&
    shot.cameraMotion === row.cameraMotion &&
    shot.angle === row.angle &&
    shot.composition === row.composition &&
    shot.durationSeconds === row.durationSeconds &&
    shot.lighting === row.lighting &&
    shot.ambientSound === row.ambientSound &&
    shot.dialogues.length === row.dialogues.length &&
    shot.dialogues.every(
      ({ speaker, text }, i) =>
        speaker === row.dialogues[i]!.speaker && text === row.dialogues[i]!.text,
    )
  );
}

function sameSheet(left: WorkbookShot['sourceRow'], right: WorkbookShot['sourceRow']) {
  return (
    left.sheetNumber === right.sheetNumber &&
    left.sheetName === right.sheetName &&
    left.headerRow === right.headerRow
  );
}

function workbookRowConflict(): never {
  throw new DramaError(
    HTTP_STATUS.CONFLICT,
    'STORYBOARD_WORKBOOK_ROW_CONFLICT',
    '当前镜头与工作簿原行无法逐一匹配，请恢复导入版本或重新导入原表',
  );
}

function matchWorkbookRows(
  sheets: readonly { readonly shots: readonly WorkbookShot[] }[],
  shots: readonly ShotRow[],
) {
  if (shots.length === 0) return workbookRowConflict();
  const anchored = shots.filter((shot) => shot.sourceRow != null);
  if (anchored.length > 0) {
    const sheet = sheets.find(({ shots: rows }) =>
      sameSheet(anchored[0]!.sourceRow!, rows[0]!.sourceRow),
    );
    if (!sheet || sheet.shots.length !== anchored.length) return workbookRowConflict();
    const byRow = new Map(anchored.map((shot) => [shot.sourceRow!.rowNumber, shot]));
    return sheet.shots.map((row) => {
      const shot = byRow.get(row.sourceRow.rowNumber);
      if (shot === undefined || !sameSheet(shot.sourceRow!, row.sourceRow))
        return workbookRowConflict();
      return { row, shot };
    });
  }
  const byNumber = new Map(shots.map((shot) => [shot.shotNumber, shot]));
  const candidates = sheets.filter(
    ({ shots: rows }) =>
      rows.length <= shots.length &&
      rows.every((row) => legacyMatch(byNumber.get(row.shotNumber), row)),
  );
  if (candidates.length !== 1) return workbookRowConflict();
  return candidates[0]!.shots.map((row) => ({ row, shot: byNumber.get(row.shotNumber)! }));
}

function normalizedName(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim();
}

const referenceFields = { character: '人物', scene: '场景', prop: '道具' } as const;
type SubjectKind = StoryboardTaskSubject['kind'];
type NameIndex = Map<string, string | null>;

function rememberName(index: NameIndex, name: string, id: string) {
  const existing = index.get(name);
  index.set(name, existing === undefined || existing === id ? id : null);
}

function workbookSubjectNames(subjects: readonly StoryboardTaskSubject[]) {
  const byKind = new Map<SubjectKind, { canonical: NameIndex; aliases: NameIndex }>();
  const words = new Set<string>();
  for (const [kind, typed] of Map.groupBy(subjects, ({ kind }) => kind)) {
    const indexes = { canonical: new Map(), aliases: new Map() };
    byKind.set(kind, indexes);
    for (const subject of typed) {
      const [name, ...aliases] = subjectNames(subject);
      if (name !== undefined) rememberName(indexes.canonical, name, subject.id);
      for (const alias of aliases) rememberName(indexes.aliases, alias, subject.id);
    }
    for (const name of indexes.canonical.keys()) words.add(name);
    for (const alias of indexes.aliases.keys()) words.add(alias);
  }
  const alternatives = [...words]
    .sort((left, right) => right.length - left.length)
    .map((name) => {
      const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const left = /^[a-z0-9_]/u.test(name) ? '(?<![a-z0-9_])' : '';
      const right = /[a-z0-9_]$/u.test(name) ? '(?![a-z0-9_])' : '';
      return `${left}${literal}${right}`;
    });
  return {
    find(kind: SubjectKind, name: string) {
      const indexes = byKind.get(kind);
      const canonical = indexes?.canonical.get(name);
      return canonical === undefined ? indexes?.aliases.get(name) : canonical;
    },
    mentions: alternatives.length ? new RegExp(alternatives.join('|'), 'gu') : null,
  };
}

export async function readStoryboardWorkbookRows(
  read: ReadStoryboardWorkbook,
  ownerId: string,
  loaded: StoryboardTaskSnapshot,
  source: WorkbookSource,
  subjects: readonly StoryboardTaskSubject[],
) {
  const file = await read(
    ownerId,
    loaded.project.id,
    source.assetId,
    'xlsx_import',
    IMPORT_MAX_BYTES,
  );
  const sheets = parseStoryboardWorkbook(
    file.bytes,
    source.episodeId === null ? 'project' : 'episode',
  );
  const matches = matchWorkbookRows(sheets, loaded.current!.shots);
  const known = new Set(subjects.map(({ id }) => id));
  const names = workbookSubjectNames(subjects);
  const referenceKinds = Object.keys(referenceFields) as SubjectKind[];
  const rows: StoryboardWorkbookRow[] = matches.map(({ row, shot }) => {
    const dialogues = shot.dialogues.map((line) => {
      const subjectId = names.find('character', normalizedName(line.speaker));
      return line.subjectId !== undefined || line.speaker === '旁白' || !subjectId
        ? line
        : { ...line, subjectId };
    });
    const text = normalizedName(
      [shot.description, ...dialogues.map(({ text }) => text)].join('\n'),
    );
    const subjectIds = new Set(shot.subjectIds.filter((id) => known.has(id)));
    for (const { subjectId } of dialogues)
      if (subjectId !== undefined && known.has(subjectId)) subjectIds.add(subjectId);
    const inferredKinds = referenceKinds.filter((kind) => {
      const field = row.subjects[referenceFields[kind]];
      if (field === undefined) return true;
      for (const value of normalizedName(field).split(/[、,;|/\n]/u)) {
        const id = names.find(kind, value.trim());
        if (id) subjectIds.add(id);
      }
      return false;
    });
    if (names.mentions !== null) {
      for (const match of text.matchAll(names.mentions)) {
        const name = match[0];
        const start = match.index;
        const ids = inferredKinds
          .filter(
            (kind) => kind !== 'character' || subjectNameBoundary(text, start, start + name.length),
          )
          .map((kind) => names.find(kind, name))
          .filter(Boolean);
        if (ids.length === 1 && ids[0]) subjectIds.add(ids[0]);
      }
    }
    return {
      sourceRow: row.sourceRow,
      sourceFields: row.sourceFields,
      shot: { ...freezeTaskShot(shot), dialogues, subjectIds: [...subjectIds] },
    };
  });
  return { rows, file, assetId: source.assetId };
}
