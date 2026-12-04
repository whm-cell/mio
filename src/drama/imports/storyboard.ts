import { MAX_DRAMA_EPISODES } from '../script-contracts.ts';
import { importTooLarge, invalidImport } from './limits.ts';
import { STORYBOARD_SHOT_FIELDS } from './shot-fields.ts';
import type { ImportedEpisode, ImportedShot } from './shot-fields.ts';
import { readWorkbook } from './spreadsheet.ts';

const HEADERS = [
  '分镜号',
  '画面描述',
  '景别',
  '运镜',
  '拍摄角度',
  '构图',
  '光影',
  '环境音',
  '台词分配',
  '分镜时长',
];
// Each line becomes an object even when source cells reuse the same shared string.
const MAX_DIALOGUE_LINES = 100_000;

function rowError(sheet: number, row: number, message: string): never {
  return invalidImport(`第 ${sheet} 张工作表第 ${row} 行${message}`);
}

function parseChoice<T extends string>(
  choices: readonly T[],
  value: string,
  error: () => never,
): T {
  return choices.find((choice) => choice === value) ?? error();
}

function parseDialogues(
  value: string,
  remaining: number,
  error: () => never,
): ImportedShot['dialogues'] {
  const result: { speaker: string; text: string }[] = [];
  for (const [line] of value.matchAll(/[^\n]+/gu)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const groups = /^([^:：]+)[:：](.+)$/u.exec(trimmed);
    const speaker = groups?.[1]?.trim();
    const text = groups?.[2]?.trim();
    if (!speaker || !text) return error();
    if (result.length === remaining) importTooLarge('Excel 台词条目超过 100000 项');
    result.push({ speaker, text });
  }
  return result;
}

function parseShot(
  cells: ReadonlyMap<number, string | number>,
  sheet: number,
  row: number,
  remainingDialogues: number,
): ImportedShot {
  const cell = (column: number) => String(cells.get(column) ?? '');
  for (const [column, value] of cells) {
    const header = HEADERS[column - 1];
    if (!header) return rowError(sheet, row, '包含分镜模板以外的列');
    if (
      typeof value === 'string' &&
      (value === '请输入' || value.startsWith('请从括号中选择填入'))
    ) {
      return rowError(sheet, row, `的${header}仍是模板占位内容`);
    }
  }
  const shotNumber = Number(cell(1));
  if (!/^\d+$/u.test(cell(1)) || shotNumber < 1 || shotNumber > 2_147_483_647) {
    return rowError(sheet, row, '的分镜号必须是有效的正整数');
  }
  const description = cell(2);
  if (!description) return rowError(sheet, row, '缺少画面描述');
  const motion = cell(4) === '固定镜头' ? '固定机位' : cell(4);
  const duration = cells.get(10);
  const seconds =
    typeof duration === 'number'
      ? duration
      : Number(/^([1-9]\d*)[s秒]$/u.exec(duration ?? '')?.[1]);
  const fields = STORYBOARD_SHOT_FIELDS;
  if (
    !Number.isInteger(seconds) ||
    seconds < fields.minDurationSeconds ||
    seconds > fields.maxDurationSeconds
  ) {
    return rowError(sheet, row, '的分镜时长必须为 4～15 秒的整数');
  }
  return {
    shotNumber,
    description,
    framing: parseChoice(fields.framing, cell(3), () => rowError(sheet, row, '的景别无效')),
    cameraMotion: parseChoice(fields.cameraMotion, motion, () =>
      rowError(sheet, row, '的运镜无效'),
    ),
    angle: parseChoice(fields.angle, cell(5), () => rowError(sheet, row, '的拍摄角度无效')),
    composition: parseChoice(fields.composition, cell(6), () => rowError(sheet, row, '的构图无效')),
    lighting: cell(7),
    ambientSound: cell(8),
    dialogues: parseDialogues(cell(9), remainingDialogues, () =>
      rowError(sheet, row, '的台词分配必须逐行填写“角色：台词”'),
    ),
    durationSeconds: seconds,
  };
}

function sheetIdentity(
  name: string,
  position: number,
  fallback: number,
): { episodeNumber: number; title: string } {
  // Excel titles are limited to 31 characters. Allow the domain title and an explicit number.
  if (name.length > 256) return invalidImport(`第 ${position} 张工作表名称过长`);
  const match = /^\s*(?:0*([1-9]\d*)\s*[.、\-:：\s]\s*)?(.+?)\s*$/u.exec(name);
  const episodeNumber = match?.[1] ? Number(match[1]) : fallback;
  const title = match?.[2]?.trim();
  if (
    !title ||
    Array.from(title).length > 100 ||
    !Number.isSafeInteger(episodeNumber) ||
    episodeNumber > 100_000
  ) {
    return invalidImport(`第 ${position} 张工作表名称或集号无效`);
  }
  return { episodeNumber, title };
}

export function readStoryboardWorkbook(
  bytes: Buffer,
  scope: 'project' | 'episode',
): readonly ImportedEpisode[] {
  const episodes: ImportedEpisode[] = [];
  const episodeNumbers = new Set<number>();
  const maxSheets = scope === 'project' ? MAX_DRAMA_EPISODES : 1;
  let remainingDialogues = MAX_DIALOGUE_LINES;
  const sheetCountMessage =
    scope === 'project'
      ? `项目级导入须有 1 至 ${MAX_DRAMA_EPISODES} 张有效工作表`
      : '单集导入须有且仅有 1 张有效工作表';
  for (const sheet of readWorkbook(bytes)) {
    const [header, ...data] = sheet.rows;
    if (!header) continue;
    if (
      header.number !== 1 ||
      header.cells.size !== HEADERS.length ||
      !HEADERS.every((name, index) => header.cells.get(index + 1) === name)
    ) {
      return rowError(sheet.position, 1, '的表头与分镜模板不符');
    }
    if (!data.length) continue;
    if (episodes.length === maxSheets) return invalidImport(sheetCountMessage);
    const identity = sheetIdentity(sheet.name, sheet.position, episodes.length + 1);
    if (episodeNumbers.has(identity.episodeNumber)) return invalidImport('工作簿中的分集编号重复');
    episodeNumbers.add(identity.episodeNumber);
    const shotNumbers = new Set<number>();
    const shots = data.map((row) => {
      const shot = parseShot(row.cells, sheet.position, row.number, remainingDialogues);
      remainingDialogues -= shot.dialogues.length;
      if (shotNumbers.has(shot.shotNumber))
        return rowError(sheet.position, row.number, '的分镜号重复');
      shotNumbers.add(shot.shotNumber);
      return shot;
    });
    episodes.push({ ...identity, shots });
  }
  if (!episodes.length) return invalidImport(sheetCountMessage);
  return episodes;
}
