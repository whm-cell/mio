import type { GenerationMode, SubjectRow } from './subject-contracts.ts';
import { formatDataBlock } from '../prompts/envelope.ts';

/** Six ordered, private layers. Callers persist only the separate displayPrompt as public metadata. */
export function compileSubjectPrompt(
  subject: Pick<SubjectRow, 'kind' | 'displayPrompt' | 'artStyle' | 'constraint'>,
  styleProfile: string,
  mode: GenerationMode,
  hasReferences: boolean,
): string {
  const layout =
    mode === 'three_view'
      ? subject.kind === 'character'
        ? 'Horizontal four-panel character sheet: left facial close-up; right three panels are full-body front, side and back views. Pure white background throughout. Same character, clothing and proportions in every panel.'
        : subject.kind === 'scene'
          ? 'Horizontal four-panel environment sheet of the same location from four coherent viewpoints. Empty establishing scenes only: no people, no characters, no crowds.'
          : 'Horizontal four-panel object sheet: isolated object with detail, front, side and back views on pure white. No environment, supporting scenery or characters.'
      : subject.kind === 'character'
        ? 'One complete single character image, full body on pure white, no sheet or extra panels.'
        : subject.kind === 'scene'
          ? 'One coherent empty environment image. No people, no characters, no crowds or panels.'
          : 'One isolated complete object on pure white. No environment or characters.';
  return [
    '1. STYLE DNA\n' + formatDataBlock('style_profile', styleProfile + '\n' + subject.artStyle),
    '2. VISIBLE FACTS\n' + formatDataBlock('display_prompt', subject.displayPrompt),
    '3. SUBJECT CONSTRAINTS\n' + formatDataBlock('constraint', subject.constraint),
    '4. REFERENCE CONSISTENCY\n' +
      (hasReferences
        ? 'Preserve the identity, face, silhouette, materials, colors and defining details of supplied reference images; apply the requested layout without changing identity.'
        : 'Use the supplied visible facts as the identity specification.'),
    '5. LAYOUT\n' + layout,
    '6. NEGATIVE GUARDS\nNo watermarks, captions, labels, logos or UI. No unintended duplicates, inconsistent features, extra limbs, cropped required views or unrelated objects.' +
      (subject.kind === 'scene'
        ? ' No humans, faces, silhouettes or crowds.'
        : subject.kind === 'prop'
          ? ' No background scenery, hands or people.'
          : ''),
  ].join('\n\n');
}
