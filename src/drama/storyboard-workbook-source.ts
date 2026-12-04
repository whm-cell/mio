import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { PoolClient } from 'pg';
import type { AssetLibraryService } from '../asset-library/service.ts';
import { DramaError } from './contracts.ts';
import { IMPORT_MAX_BYTES, parseStoryboardWorkbook } from './imports/index.ts';
import type { WorkbookShot } from './imports/index.ts';
import type { ShotRow } from './storyboard-contracts.ts';
import { freezeTaskShot } from './storyboard-spec-fields.ts';
import type {
  StoryboardTaskSnapshot,
  StoryboardTaskSubject,
  StoryboardWorkbookRow,
} from './storyboard-task-contracts.ts';

export type ReadStoryboardWorkbook = AssetLibraryService['readDramaImport'];
interface WorkbookSource {
  readonly assetId: string;
  readonly episodeId: string | null;
}

export async function findStoryboardWorkbook(
  client: PoolClient,
  ownerId: string,
  loaded: StoryboardTaskSnapshot,
): Promise<WorkbookSource> {
  const sourceId = loaded.current?.sourceId;
  if (sourceId === null || sourceId === undefined)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_WORKBOOK_REQUIRED');
  const {
    rows: [source],
  } = await client.query<WorkbookSource>(
    `SELECT asset_id AS "assetId",episode_id AS "episodeId"
     FROM mio_drama_script_sources WHERE owner_id=$1 AND project_id=$2 AND id=$3
     AND kind='xlsx_import' AND (episode_id=$4 OR episode_id IS NULL)`,
    [ownerId, loaded.project.id, sourceId, loaded.episode.id],
  );
  if (source === undefined)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_WORKBOOK_REQUIRED');
  return source;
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
  const names = subjects.map((subject) => ({
    ...subject,
    names: [
      subject.name,
      ...Object.entries(subject.attributes ?? {})
        .filter(([key]) => ['别名', 'alias', 'aliases'].includes(key.toLowerCase()))
        .flatMap(([, value]) => value.split(/[、，,；;|\n]/u)),
    ]
      .map(normalizedName)
      .filter(Boolean),
  }));
  const characters = new Map<string, string | null>();
  for (const { kind, id, names: aliases } of names) {
    if (kind !== 'character') continue;
    for (const alias of aliases) {
      const existing = characters.get(alias);
      characters.set(alias, existing === undefined || existing === id ? id : null);
    }
  }
  const rows: StoryboardWorkbookRow[] = matches.map(({ row, shot }) => {
    const dialogues = shot.dialogues.map((line) => {
      const subjectId = characters.get(normalizedName(line.speaker));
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
    for (const { id, kind, names: aliases } of names) {
      const field = row.subjects[referenceFields[kind]];
      const material = field === undefined ? text : normalizedName(field);
      if (aliases.some((alias) => material.includes(alias))) subjectIds.add(id);
    }
    return {
      sourceRow: row.sourceRow,
      sourceFields: row.sourceFields,
      shot: { ...freezeTaskShot(shot), dialogues, subjectIds: [...subjectIds] },
    };
  });
  return { rows, file, assetId: source.assetId };
}
