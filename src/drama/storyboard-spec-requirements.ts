import type { ValidationIssue } from '../prompts/contracts.ts';
import { STORYBOARD_SHOT_FIELDS } from './imports/shot-fields.ts';
import type { StoryboardTaskContent, StoryboardTotals } from './storyboard-task-contracts.ts';

export const STORYBOARD_REQUIREMENTS_UNMET = 'STORYBOARD_REQUIREMENTS_UNMET';

interface Bounds {
  min?: number;
  max?: number;
}

const shotParameters = {
  景别: 'framing',
  运镜: 'cameraMotion',
  拍摄角度: 'angle',
  构图: 'composition',
} as const;
type Parameter = (typeof shotParameters)[keyof typeof shotParameters];
type CameraFields = Pick<StoryboardTaskContent, Parameter | 'durationSeconds'>;
type Requirement = {
  readonly field: Parameter | 'durationSeconds';
  readonly value: string | number;
  readonly shotNumber?: number;
};

const assign = '(?:[：:=]+|改成|改为|调整为|设置为|设为|使用|采用|用|为)';
const range = '[-－—–~～至到]';
const minimum = '至少|不少于|不低于|最少|不得少于';
const maximum = '不超过|最多|至多|不多于|不能超过|不得超过';
const qualifier = '(?:(?:我们|我|你|咱们)(?:想|要|希望|需|期待)?\\s*)?';
const durationValue = `(?:(${minimum}|${maximum})\\s*|(?:(?:能|能够)?(?:控制|保持|限定|设置|设定|调整|要求|希望|做到|压缩到)(?:在|为)?|定在|设为|为|在|是|大约|约|大概|[：:=])?\\s*)(\\d+)(?:\\s*${range}\\s*(\\d+))?\\s*(?:秒钟?|s(?!\\w))`;
const eachDuration = new RegExp(
  `(?:每(?:个|条|一)?(?:分镜|镜头)|每镜|单(?:个)?(?:分镜|镜头)|单镜|(?<!总)(?<!第\\s*\\d+\\s*(?:个\\s*)?)(?:分镜|镜头)时长)(?:的?时长)?\\s*${qualifier}${durationValue}`,
  'giu',
);
const fullDuration = new RegExp(
  `(?:总(?:分镜|镜头)?时长|整体时长|总长度|本集时长|该集时长)\\s*${qualifier}${durationValue}`,
  'giu',
);
const minWords = new RegExp(`^(?:${minimum})$`, 'u');
const countControl = '(?:控制(?:在|为)?|保持(?:在|为)?|限定(?:在|为)?|为|是|[：:=])';
const countUnit = '(?:个|条)?(?:分镜|镜头|镜)';
const shotCount = new RegExp(
  `(?:(${minimum}|${maximum})\\s*(?:生成|需要)?\\s*(\\d+)\\s*${countUnit}|(?:共|一共|总共|拆成|拆为|分成|分为|生成|需要|(?:分镜|镜头)\\s*${countControl})\\s*(\\d+)\\s*${countUnit}|(?:分镜|镜头)(?:数量|个数|数)\\s*${countControl}?\\s*(${minimum}|${maximum})?\\s*(\\d+)(?:\\s*${countUnit})?)`,
  'gu',
);
const parameterAssignment = new RegExp(
  `(景别|运镜|拍摄角度|构图|(?<!总分镜)(?<!总镜头)(?<!总)(?<!集)(?<!体)时长)\\s*${assign}\\s*([^\\s；;，,。:：、！？]+)`,
  'giu',
);
const scopedAssignment = new RegExp(
  `第\\s*(\\d+)\\s*(?:个)?(?:分镜|镜头|镜)|(?:所有|全部|每(?:个|条|一)?|单(?:个)?)\\s*(?:分镜|镜头|镜)|每镜|单镜|全体|统一|[。！？；;\\n]|(?:${parameterAssignment.source})`,
  'giu',
);
const aliases: Readonly<Record<Parameter, Readonly<Record<string, string>>>> = {
  framing: {
    特写: '特写',
    近景: '近景',
    中景: '中景',
    全景: '全景',
    远景: '全景',
    大远景: '全景',
    空镜: '全景',
  },
  cameraMotion: {
    固定: '固定机位',
    跟拍: '跟拍镜头',
    跟随: '跟拍镜头',
    跟镜: '跟拍镜头',
    环绕: '环绕镜头',
    旋转: '环绕镜头',
    缓推: '缓推镜头',
    推进: '缓推镜头',
    推镜: '缓推镜头',
    推: '缓推镜头',
    缓拉: '缓拉镜头',
    拉远: '缓拉镜头',
    拉镜: '缓拉镜头',
    拉: '缓拉镜头',
    左摇: '左摇镜头',
    右摇: '右摇镜头',
    左移: '左移镜头',
    右移: '右移镜头',
    上升: '上升镜头',
    升镜: '上升镜头',
    升起: '上升镜头',
    下降: '下降镜头',
    降镜: '下降镜头',
    下落: '下降镜头',
    摇: '左摇镜头',
    移: '左移镜头',
    升: '上升镜头',
    降: '下降镜头',
  },
  angle: {
    平视: '平视拍摄',
    平拍: '平视拍摄',
    水平: '平视拍摄',
    仰视: '仰视拍摄',
    仰拍: '仰视拍摄',
    低机位: '仰视拍摄',
    仰角: '仰视拍摄',
    俯视: '俯视拍摄',
    俯拍: '俯视拍摄',
    高机位: '俯视拍摄',
    俯角: '俯视拍摄',
    鸟瞰: '俯视拍摄',
    左侧45: '左侧45度拍摄',
    左45: '左侧45度拍摄',
    右侧45: '右侧45度拍摄',
    右45: '右侧45度拍摄',
    正面: '正面视角拍摄',
    背面: '背面视角拍摄',
    背视: '背面视角拍摄',
    背后: '背面视角拍摄',
    侧面: '侧面视角拍摄',
    侧视: '侧面视角拍摄',
    侧拍: '侧面视角拍摄',
    侧: '侧面视角拍摄',
    过肩: '过肩镜头拍摄',
    主观: '主观镜头拍摄',
    第一视角: '主观镜头拍摄',
    pov: '主观镜头拍摄',
  },
  composition: {
    三分线: '三分法构图',
    三分法: '三分法构图',
    井字: '三分法构图',
    九宫格: '三分法构图',
    三分: '三分法构图',
    中心: '中心构图',
    居中: '中心构图',
    前景: '前景构图',
    对角: '对角线构图',
    对称: '对称构图',
    框架: '框架构图',
    框式: '框架构图',
    画框: '框架构图',
    三角: '三角形构图',
    留白: '留白构图',
    引导线: '引导线构图',
    线条引导: '引导线构图',
  },
};

function addBound(bounds: Bounds, value: number, modifier?: string, rangeEnd?: number) {
  if (modifier === undefined) {
    bounds.min = Math.max(bounds.min ?? -Infinity, value);
    bounds.max = Math.min(bounds.max ?? Infinity, rangeEnd ?? value);
  } else if (minWords.test(modifier)) bounds.min = Math.max(bounds.min ?? -Infinity, value);
  else bounds.max = Math.min(bounds.max ?? Infinity, value);
}

function durationBounds(text: string, pattern: RegExp): Bounds {
  const bounds: Bounds = {};
  for (const [, modifier, start, end] of text.matchAll(pattern))
    addBound(bounds, Number(start), modifier, end === undefined ? undefined : Number(end));
  return bounds;
}

function parameterValue(field: Parameter, raw: string): string {
  const single = raw
    .replace(/[（(〔\[].*?[）)〕\]]/gu, '')
    .split(/至|到|→|->|[-－—–~～]/u)
    .at(-1)!
    .split(/[+、/与和及]/u)[0]!
    .toLowerCase();
  const options: readonly string[] = STORYBOARD_SHOT_FIELDS[field];
  if (options.includes(single)) return single;
  return Object.entries(aliases[field]).find(([key]) => single.includes(key))?.[1] ?? raw;
}

export function readStoryboardRequirements(instruction: string) {
  const length = durationBounds(instruction, eachDuration);
  const total = durationBounds(instruction, fullDuration);
  const count: Bounds = {};
  for (const [, inequality, bounded, exact, fieldInequality, assigned] of instruction.matchAll(
    shotCount,
  )) {
    addBound(count, Number(bounded ?? exact ?? assigned), inequality ?? fieldInequality);
  }
  const assignments = new Map<string, Requirement>();
  let numbered: string | undefined;
  for (const [, target, label, value] of instruction.matchAll(scopedAssignment)) {
    if (label === undefined || value === undefined) {
      numbered = target;
      continue;
    }
    const scope = numbered === undefined ? {} : { shotNumber: Number(numbered) };
    const raw = value.replace(/^[“‘"']+|[”’"']+$/gu, '');
    if (label === '时长') {
      const seconds = /^(\d+)(?:秒钟?|s)?$/iu.exec(raw)?.[1];
      if (seconds !== undefined)
        assignments.set(`${numbered}/durationSeconds`, {
          field: 'durationSeconds',
          value: Number(seconds),
          ...scope,
        });
      // Xs、自动等占位沿用分镜模型的 4–15 秒整数边界。
      continue;
    }
    const field = shotParameters[label as keyof typeof shotParameters];
    assignments.set(`${numbered}/${field}`, { field, value: parameterValue(field, raw), ...scope });
  }
  return { length, total, count, assignments: [...assignments.values()] };
}

export type StoryboardRequirements = ReturnType<typeof readStoryboardRequirements>;

function outside(value: number, bounds: Bounds): boolean {
  return (
    (bounds.min !== undefined && value < bounds.min) ||
    (bounds.max !== undefined && value > bounds.max)
  );
}

function boundsLabel({ min, max }: Bounds): string {
  if (min === max) return String(min);
  if (min === undefined) return `至多 ${max}`;
  return max === undefined ? `至少 ${min}` : `${min}–${max}`;
}

export function shotRequirementIssue(
  shot: CameraFields,
  requirements: StoryboardRequirements,
  path: readonly (string | number)[],
  shotNumber?: number,
): ValidationIssue | undefined {
  const local =
    shotNumber === undefined
      ? []
      : requirements.assignments.filter(({ shotNumber: target }) => target === shotNumber);
  const pinned =
    local.find(({ field, value }) => shot[field] !== value) ??
    requirements.assignments.find(
      ({ field, value, shotNumber: target }) =>
        target === undefined &&
        !local.some((item) => item.field === field) &&
        shot[field] !== value,
    );
  if (pinned !== undefined)
    return {
      code: STORYBOARD_REQUIREMENTS_UNMET,
      path: [...path, pinned.field],
      message: `此镜 ${pinned.field} 必须为 ${pinned.value}。`,
    };
  if (outside(shot.durationSeconds, requirements.length))
    return {
      code: STORYBOARD_REQUIREMENTS_UNMET,
      path: [...path, 'durationSeconds'],
      message: `单镜时长要求 ${boundsLabel(requirements.length)} 秒。`,
    };
  return undefined;
}

export function storyboardTotalsIssue(
  requirements: StoryboardRequirements,
  { count, durationSeconds }: StoryboardTotals,
): ValidationIssue | undefined {
  if (outside(count, requirements.count))
    return {
      code: STORYBOARD_REQUIREMENTS_UNMET,
      path: ['shots'],
      message: `合并后整集 ${count} 镜，要求 ${boundsLabel(requirements.count)} 镜。`,
    };
  if (outside(durationSeconds, requirements.total))
    return {
      code: STORYBOARD_REQUIREMENTS_UNMET,
      path: ['shots'],
      message: `合并后整集共 ${durationSeconds} 秒，要求 ${boundsLabel(requirements.total)} 秒。`,
    };
  return undefined;
}
