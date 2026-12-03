import type { GenerationMode, SubjectKind, SubjectRow } from './subject-contracts.ts';
import { formatDataBlock } from '../prompts/envelope.ts';
import type { VisualStyleSpec } from './visual-style-catalog.ts';

const singleLayouts = {
  character:
    'One complete single character image, full body on pure white, no sheet or extra panels.',
  scene: 'One coherent empty environment image. No people, no characters, no crowds or panels.',
  prop: 'One isolated complete object on pure white. No environment or characters.',
};
const legacyLayouts = {
  character:
    'Horizontal four-panel character sheet: left facial close-up; right three panels are full-body front, side and back views. Pure white background throughout. Same character, clothing and proportions in every panel.',
  scene:
    'Horizontal four-panel environment sheet of the same location from four coherent viewpoints. Empty establishing scenes only: no people, no characters, no crowds.',
  prop: 'Horizontal four-panel object sheet: isolated object with detail, front, side and back views on pure white. No environment, supporting scenery or characters.',
};
const objectLayout =
  'One isolated complete object on pure white, single front view with clear margins. No cropping, additional objects, hands, people, environment or panels.';
const layouts: Readonly<Record<SubjectKind, Readonly<Record<GenerationMode, string>>>> = {
  character: {
    single: singleLayouts.character,
    three_view:
      'Horizontal four-panel character sheet. The left main close-up or medium close-up occupies 45–50% of the width. Place three equal-width, equal-height panels to its right in one row, aligned top and bottom, with thin dividers. The supporting views are front full-body, left side full-body, and back full-body, all from head to toe. Every panel shows the same character, facial features, hair, clothing, accessories, materials, colors and proportions. Pure white throughout, no environment, extra characters, extra props, labels or text.',
  },
  scene: {
    single:
      'One coherent environment image. Empty establishing scenes only: no people, characters, silhouettes or panels.',
    three_view:
      'Horizontal four-panel environment sheet: one large main scene on the left, three secondary viewpoints in equal-width, equal-height panels stacked on the right. Same location, spatial layout, furnishings, lighting and atmosphere in all panels. Empty establishing scenes only: no people, characters, silhouettes or crowds.',
  },
  prop: { single: objectLayout, three_view: objectLayout },
};

const universalGuards =
  'No watermarks, captions, labels, logos or UI. No unintended duplicates, inconsistent features, extra limbs, cropped required views or unrelated objects.';
const legacyGuards = {
  character: '',
  scene: ' No humans, faces, silhouettes or crowds.',
  prop: ' No background scenery, hands or people.',
};
const typeGuards = {
  character:
    '规避面部扭曲、五官错乱、畸形手指、肢体变形、体型漂移、服饰和配件变形、武器造型错乱、服饰颜色漂移、多余饰品、动态姿势、运动模糊、AI伪影和低细节。',
  scene:
    '规避人物、人形剪影和人群、空间布局错乱、门窗或陈设位置漂移、家具漂浮、物体穿模、畸形结构、比例失调、材质色彩漂移、AI伪影和低细节。',
  prop: '规避背景、场景、手、人物、额外物体、裁切、道具结构崩坏、部件错乱、变形扭曲、穿模、材质错乱、色彩漂移、AI伪影和低细节。',
};

/** Six ordered, private layers. Callers persist only the separate displayPrompt as public metadata. */
export function compileSubjectPrompt(
  subject: Pick<SubjectRow, 'kind' | 'displayPrompt' | 'artStyle' | 'constraint'>,
  styleProfile: string | VisualStyleSpec,
  mode: GenerationMode,
  hasReferences: boolean,
  legacy = false,
): string {
  const { kind } = subject;
  const spec = typeof styleProfile === 'string' ? undefined : styleProfile;
  const dna = typeof styleProfile === 'string' ? styleProfile : styleProfile.coreDna;
  const style = legacy
    ? dna + '\n' + subject.artStyle
    : [dna, spec?.[`${kind}Cue`], subject.artStyle].filter(Boolean).join('\n');
  const layout = legacy
    ? (mode === 'three_view' ? legacyLayouts : singleLayouts)[kind]
    : layouts[kind][mode];
  const styleNegative = kind === 'scene' ? spec?.sceneNegativePrompt : spec?.negativePrompt;
  const guards = legacy
    ? universalGuards + legacyGuards[kind]
    : [
        universalGuards,
        typeGuards[kind],
        ...(styleNegative ? [formatDataBlock('style_negative_prompt', styleNegative)] : []),
      ].join('\n');
  return [
    '1. STYLE DNA\n' + formatDataBlock('style_profile', style),
    '2. VISIBLE FACTS\n' + formatDataBlock('display_prompt', subject.displayPrompt),
    '3. SUBJECT CONSTRAINTS\n' + formatDataBlock('constraint', subject.constraint),
    '4. REFERENCE CONSISTENCY\n' +
      (hasReferences
        ? 'Preserve the identity, face, silhouette, materials, colors and defining details of supplied reference images; apply the requested layout without changing identity.'
        : 'Use the supplied visible facts as the identity specification.'),
    '5. LAYOUT\n' + layout,
    '6. NEGATIVE GUARDS\n' + guards,
  ].join('\n\n');
}
