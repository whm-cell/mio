import { findFixtureRoute } from './onelink-routes-fixture.ts';
import type { ModelRouteInput } from '../../../src/providers/contracts.ts';

/** Image-2 族共享矩阵；发布时用 `pnpm providers:route --stdin` 导入此列表 */
export const GPT_IMAGE_2_FAMILY_MODEL_IDS = [
  'gpt-image-2',
  'gpt-image-2.5-flare',
  'gpt-image-2.5-sunburst',
] as const;

export function gptImage2FamilyRoutes(
  rawModelIds: readonly string[] = GPT_IMAGE_2_FAMILY_MODEL_IDS,
): ModelRouteInput[] {
  const base = findFixtureRoute('gpt-image-2', 'image.generate');
  return rawModelIds.map((rawModelId) => ({
    ...base,
    rawModelId,
    sourceKind: 'protocol-reference' as const,
    source: 'OneLink OpenAI GPT-Image 2 兼容接口指南',
    sourceVersion: '2026-12',
  }));
}
