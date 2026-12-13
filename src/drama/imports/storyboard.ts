import { MAX_DRAMA_EPISODES } from '../script-contracts.ts';
import { importTooLarge, invalidImport } from './limits.ts';
import { STORYBOARD_SHOT_FIELDS } from './shot-fields.ts';
import type {
  ImportedEpisode,
  ImportedShot,
  WorkbookRowLocation,
  WorkbookShot,
} from './shot-fields.ts';
import { readWorkbook } from './spreadsheet.ts';

const HEADERS = {
  分镜号: [
    '镜号',
    '镜头号',
    '序号',
    '编号',
    '分镜编号',
    '镜次',
    'shot',
    'shotno',
    'shotnumber',
    'shotid',
  ],
  画面描述: [
    '画面',
    '画面内容',
    '镜头描述',
    '分镜描述',
    '内容描述',
    '画面描写',
    '镜头内容',
    '镜头画面',
    '视觉描述',
    '视觉内容',
    '动作描述',
    '剧情描述',
    '脚本内容',
    '分镜内容',
    '分镜画面',
    '内容',
    '文案',
    '提示词',
    '绘图提示词',
    'description',
    'visualdescription',
    'visual',
    'shotdescription',
    'shotcontent',
    'content',
    'action',
    'prompt',
  ],
  景别: ['镜头景别', '景别类型', 'shotsize', 'framing'],
  运镜: ['镜头运动', '机位运动', '运镜方式', '运动镜头', 'cameramovement'],
  拍摄角度: ['角度', '拍摄视角', '机位角度', '镜头角度', '视角', 'cameraangle'],
  构图: ['构图方式', 'composition'],
  光影: ['灯光', '光线', 'lighting', 'light'],
  环境音: ['环境声', '环境声音', '音效', 'sound', 'ambience', 'ambientsound'],
  台词分配: [
    '台词',
    '对白',
    '人物台词',
    '对白旁白',
    '台词旁白',
    '旁白',
    '解说',
    '画外音',
    '字幕',
    '配音',
    'dialogue',
    'voiceover',
  ],
  分镜时长: [
    '分镜时长秒',
    '时长',
    '镜头时长',
    '镜头时长秒',
    '分镜长度',
    '持续时长',
    '秒数',
    'duration',
    'durationseconds',
  ],
  人物: ['角色', '出场人物', '出场角色', 'characters', 'character'],
  场景: ['地点', '场景名称', 'scene', 'location'],
  道具: ['关键道具', '道具名称', 'props', 'prop'],
} as const;
type Header = keyof typeof HEADERS;
const headerAliases = new Map<string, Header>(
  (Object.keys(HEADERS) as Header[]).flatMap((name) =>
    [name, ...HEADERS[name]].map((alias) => [alias, name] as const),
  ),
);
const SUBJECT_HEADERS = ['人物', '场景', '道具'] as const;
const AMBIGUOUS_NARRATIVE_HEADERS = new Set(['内容', '文案', 'content', 'prompt']);
const FALLBACK_NARRATIVE_HEADER =
  /画面|视觉|描述|内容|动作|剧情|文案|提示|脚本|场景|description|visual|content|action|prompt|script|scene/u;
const HEADER_SCAN_LIMIT = 60;
// Each line becomes an object even when source cells reuse the same shared string.
const MAX_DIALOGUE_LINES = 100_000;

function normalizeHeader(value: string | number) {
  return String(value)
    .toLowerCase()
    .replace(/[\s\-_/：:()（）\[\]【】·、,.，。]+/gu, '');
}

function findHeader(
  rows: readonly { number: number; cells: ReadonlyMap<number, string | number> }[],
) {
  let best: { index: number; score: number; columns: ReadonlyMap<Header, number> } | undefined;
  for (const [index, row] of rows.entries()) {
    if (row.number > HEADER_SCAN_LIMIT) break;
    const columns = new Map<Header, number>();
    let fallback: number | undefined;
    for (const [column, value] of row.cells) {
      const key = normalizeHeader(value);
      const name = headerAliases.get(key);
      if (name !== undefined && !columns.has(name)) columns.set(name, column);
      if (name === undefined && fallback === undefined && FALLBACK_NARRATIVE_HEADER.test(key))
        fallback = column;
    }
    const recognized = columns.size;
    if (!columns.has('画面描述') && fallback !== undefined && recognized > 0)
      columns.set('画面描述', fallback);
    const picture = columns.get('画面描述');
    if (
      picture === undefined ||
      (columns.size === 1 &&
        AMBIGUOUS_NARRATIVE_HEADERS.has(normalizeHeader(row.cells.get(picture)!)))
    )
      continue;
    // Prefer direct aliases, then the more complete header. Keep the earlier row on a tie.
    const score =
      recognized * ((Object.keys(HEADERS).length + 1) * 31) +
      columns.size * 31 +
      Math.min(row.cells.size, 30);
    if (best === undefined || best.score < score) best = { index, score, columns };
  }
  return best;
}

function isPlaceholderText(value: string) {
  return value === '请输入' || value.startsWith('请从括号中选择填入');
}

function isTemplateCell(header: Header, value: string | number) {
  if (header === '分镜号') return value === 1 || value === '1';
  if (typeof value !== 'string') return false;
  if (header === '分镜时长') return /^[35]s$/iu.test(value);
  if (header === '台词分配') return value.includes('角色A：内容');
  return isPlaceholderText(value);
}

function isTemplateRow(
  cells: ReadonlyMap<number, string | number>,
  columns: ReadonlyMap<Header, number>,
) {
  let matched = 0;
  let hasPlaceholder = false;
  for (const [header, column] of columns) {
    const value = cells.get(column);
    if (value === undefined) continue;
    if (!isTemplateCell(header, value)) return false;
    // Only the shot number and duration can match without explicit placeholder text.
    if (header !== '分镜号' && header !== '分镜时长') hasPlaceholder = true;
    matched++;
  }
  // The reader omits blank cells. Any unmatched cell belongs to an extra column.
  return hasPlaceholder && matched === cells.size;
}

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
    const groups = /^([^:：]*)[:：](.*)$/u.exec(trimmed);
    const speaker = groups === null ? '旁白' : groups[1]?.trim();
    const text = groups === null ? trimmed : groups[2]?.trim();
    if (!speaker || !text) return error();
    if (result.length === remaining) importTooLarge('Excel 台词条目超过 100000 项');
    result.push({ speaker, text });
  }
  return result;
}

function parseShot(
  cells: ReadonlyMap<number, string | number>,
  headers: ReadonlyMap<number, string | number>,
  columns: ReadonlyMap<Header, number>,
  sourceRow: WorkbookRowLocation,
  defaultShotNumber: number,
  remainingDialogues: number,
): WorkbookShot {
  const { sheetNumber: sheet, rowNumber: row } = sourceRow;
  const raw = (header: Header) => cells.get(columns.get(header) ?? 0);
  const cell = (header: Header) => String(raw(header) ?? '');
  for (const [header, column] of columns) {
    const value = cells.get(column);
    if (typeof value === 'string' && isPlaceholderText(value)) {
      return rowError(sheet, row, `的${header}仍是模板占位内容`);
    }
  }
  const number = cell('分镜号');
  const shotNumber = number ? Number(number) : defaultShotNumber;
  if (number && (!/^\d+$/u.test(number) || shotNumber < 1 || shotNumber > 2_147_483_647)) {
    return rowError(sheet, row, '的分镜号必须是有效的正整数');
  }
  const description = cell('画面描述');
  if (!description) return rowError(sheet, row, '缺少画面描述');
  const motion = cell('运镜') === '固定镜头' ? '固定机位' : cell('运镜');
  const duration = raw('分镜时长');
  const seconds =
    duration === undefined
      ? 5
      : typeof duration === 'number'
        ? duration
        : Number(/^([1-9]\d*)(?:\s*[s秒])?$/iu.exec(duration)?.[1]);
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
    framing: parseChoice(fields.framing, cell('景别') || '中景', () =>
      rowError(sheet, row, '的景别无效'),
    ),
    cameraMotion: parseChoice(fields.cameraMotion, motion || '固定机位', () =>
      rowError(sheet, row, '的运镜无效'),
    ),
    angle: parseChoice(fields.angle, cell('拍摄角度') || '平视拍摄', () =>
      rowError(sheet, row, '的拍摄角度无效'),
    ),
    composition: parseChoice(fields.composition, cell('构图') || '中心构图', () =>
      rowError(sheet, row, '的构图无效'),
    ),
    lighting: cell('光影'),
    ambientSound: cell('环境音'),
    dialogues: parseDialogues(cell('台词分配'), remainingDialogues, () =>
      rowError(sheet, row, '的台词分配有空白说话人或正文'),
    ),
    durationSeconds: seconds,
    sourceRow,
    sourceFields: Array.from(cells, ([column, value]) => ({
      column,
      header: String(headers.get(column) ?? ''),
      value,
    })),
    subjects: Object.fromEntries(
      SUBJECT_HEADERS.map((name) => [name, cell(name)]).filter(([, value]) => value),
    ),
  };
}

function sheetIdentity(
  name: string,
  position: number,
  fallback: number,
): { episodeNumber: number; title: string } {
  // Excel titles are limited to 31 characters. Allow the domain title and an explicit number.
  if (name.length > 256) return invalidImport(`第 ${position} 张工作表名称过长`);
  const match = /^(\d+)\s*[.。．、:：_\-—·]*\s*(.*)$/u.exec(name.trim());
  const episodeNumber = match ? Number(match[1]) : fallback;
  const label = (match ? match[2]! : name).trim();
  const title = label === '单集名称' ? '未命名' : label || '未命名';
  if (
    Array.from(title).length > 100 ||
    !Number.isSafeInteger(episodeNumber) ||
    episodeNumber < 1 ||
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
    const headerMatch = findHeader(sheet.rows);
    if (headerMatch === undefined) continue;
    const { index, columns } = headerMatch;
    const header = sheet.rows[index]!;
    const data = sheet.rows.filter((row, i) => i > index && !isTemplateRow(row.cells, columns));
    if (!data.length) continue;
    if (episodes.length === maxSheets) return invalidImport(sheetCountMessage);
    const identity = sheetIdentity(sheet.name, sheet.position, episodes.length + 1);
    if (episodeNumbers.has(identity.episodeNumber)) return invalidImport('工作簿中的分集编号重复');
    episodeNumbers.add(identity.episodeNumber);
    const shotNumbers = new Set<number>();
    const numberedColumn = columns.get('分镜号') ?? 0;
    const reserved = new Set(data.map(({ cells }) => Number(cells.get(numberedColumn))));
    let nextNumber = 1;
    const shots = data.map((row) => {
      const numbered = row.cells.has(numberedColumn);
      if (!numbered) while (reserved.has(nextNumber)) nextNumber++;
      const sourceRow = {
        sheetNumber: sheet.position,
        sheetName: sheet.name,
        headerRow: header.number,
        rowNumber: row.number,
      };
      const shot = parseShot(
        row.cells,
        header.cells,
        columns,
        sourceRow,
        numbered ? 0 : nextNumber++,
        remainingDialogues,
      );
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
