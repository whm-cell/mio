import type { GenerationMode, SubjectKind, SubjectRow } from './subject-contracts.ts';
import { SEEDREAM5_LITE_CONSTRAINTS } from './prompts/subject-templates.ts';
import type { VisualStyleSpec } from './visual-style-catalog.ts';

const objectLayout =
  '单个道具、单张画面、主视图，道具完整入画并保留合理留白，无裁切。纯白背景，孤立物体，无手、无人、无其他物体、无环境、无文字、无标签、无水印、无拼版。';
const layouts: Readonly<Record<SubjectKind, Readonly<Record<GenerationMode, string>>>> = {
  character: {
    single:
      '单主体完整入画，保持角色主体的外观、材质、色彩和比例一致。纯白背景，无环境、无文字、无标签、无水印。',
    three_view:
      '参考拼版：左侧主视图占画幅约45%至50%，右侧等宽等高的正面、左侧和背面完整辅视图横向排列。四格顶部底部对齐，带细分隔线，三张辅视图完整入画不裁切。四格保持同一角色主体的外观、轮廓、材质、配色、细节和比例一致。纯白背景，无环境、无文字、无标签、无水印。',
  },
  scene: {
    single:
      '单场景设定图，空间连贯一致的建立镜头。无人空镜，无其他角色和人形剪影，聚焦建筑、陈设、光影与氛围。无标签、无文字、无水印。',
    three_view:
      '场景设定拼版：左侧一张主场景大图，右侧等宽等高的三张不同机位辅视图纵向排列。四格保持同一地点、空间结构、陈设、光照、氛围及美术方向。无人空镜，无角色和人形剪影，无标签、无文字、无水印。',
  },
  prop: { single: objectLayout, three_view: objectLayout },
};

const referencePreserve = {
  character: '保留参考图中主体的外观、轮廓、形态、材质和配色特征，仅优化光影和画质。',
  scene: '遵循参考图的空间格局、门窗和家具陈设位置，保持同一布局结构，按项目风格渲染光影和材质。',
  prop: '遵循参考图道具的外形、结构、部件、材质和磨损细节，保留本体，只优化光影和画质。',
} satisfies Record<SubjectKind, string>;

const typeGuards = {
  character: '结构错乱、形态崩坏、比例失调、色彩漂移、多余无关物件、生成伪影',
  scene:
    '人物、人形剪影和人群、空间布局错乱、门窗或陈设位置漂移、家具漂浮、物体穿模、畸形结构、比例失调、材质崩坏和色彩漂移、动态、生成伪影、细节模糊',
  prop: '背景、场景、手、人物、额外物体、裁切、道具结构崩坏、部件错乱、变形扭曲、穿模、材质错乱、色彩漂移、动态、生成伪影、细节模糊',
} satisfies Record<SubjectKind, string>;

function compact(text: string): string {
  return text.trim().replace(/\s+/gu, ' ');
}

export function styleSections(style: readonly string[], visible: string): readonly string[] {
  const features = new Set<string>();
  const facts = compact(visible).toLowerCase();
  return style.map(compact).filter((segment) => {
    const feature = /^.{1,16}/u.exec(segment)?.[0]?.toLowerCase();
    if (!feature || features.has(feature) || facts.includes(feature)) return false;
    features.add(feature);
    return true;
  });
}

/** Compile the private provider prompt while leaving the separate displayPrompt available to users. */
export function compileSubjectPrompt(
  subject: Pick<SubjectRow, 'kind' | 'displayPrompt' | 'artStyle' | 'constraint'>,
  styleProfile: string | VisualStyleSpec,
  mode: GenerationMode,
  hasReferences: boolean,
): string {
  const { kind } = subject;
  const spec = typeof styleProfile === 'string' ? undefined : styleProfile;
  const facts = compact(subject.displayPrompt);
  const style = styleSections(
    typeof styleProfile === 'string'
      ? [compact(styleProfile) || subject.artStyle]
      : kind === 'character'
        ? [styleProfile.coreDna]
        : [styleProfile.coreDna, styleProfile[`${kind}Cue`]],
    facts,
  );
  const lock = compact(subject.constraint);
  const constraint = lock.length === 0 ? SEEDREAM5_LITE_CONSTRAINTS[kind] : lock;
  const styleNegative = kind === 'scene' ? spec?.sceneNegativePrompt : spec?.negativePrompt;
  const guards = new Set([
    typeGuards[kind],
    '水印、字幕、标签、标识、界面、重复或不相关对象',
    ...(styleNegative ? [compact(styleNegative)] : []),
  ]);

  return [
    ...style,
    facts,
    facts.includes(constraint.replace(/。+$/u, '')) ? '' : constraint,
    hasReferences ? referencePreserve[kind] : '',
    layouts[kind][mode],
    `负向规避：${[...guards].join('，')}`,
  ]
    .map((part) => part.replace(/。+$/u, ''))
    .filter((part) => part.length > 0)
    .join('。');
}
