import { describe, expect, it } from 'vitest';
import {
  GPT_IMAGE_2_RESOLUTION_MAP,
  GPT_IMAGE_2_SIZE_TIERS,
  assertGptImage2ResolutionMap,
  resolveImageWireSize,
} from '../../src/generations/image/contracts.ts';
import { deriveImageParameterView } from '../../src/providers/onelink/router.ts';
import { findFixtureImageRouteConfig } from '../providers/fixtures/onelink-routes-fixture.ts';
import { gptImage2FamilyRoutes } from '../providers/fixtures/gpt-image-2-family-routes.ts';
import { validateModelRouteEntry } from '../../src/providers/onelink/router.ts';

describe('GPT_IMAGE_2_RESOLUTION_MAP', () => {
  it('satisfies upstream pixel constraints for every tier and ratio', () => {
    expect(() => assertGptImage2ResolutionMap()).not.toThrow();
  });

  it('maps 3K 16:9 to wire pixels for the aligned gpt-image-2 fixture route', () => {
    const route = findFixtureImageRouteConfig('gpt-image-2');
    expect(resolveImageWireSize(route, { size: '3K', aspect_ratio: '16:9' })).toEqual({
      size: GPT_IMAGE_2_RESOLUTION_MAP['3K']['16:9'],
      sendAspectRatio: false,
    });
  });

  it('builds publishable family routes that share the matrix paramSpec', () => {
    for (const route of gptImage2FamilyRoutes()) {
      expect(validateModelRouteEntry(route).paramSpec.resolutionSizeMap).toEqual(
        GPT_IMAGE_2_RESOLUTION_MAP,
      );
    }
  });

  it('exposes resolution tiers and aspect ratios in the catalog parameter view', () => {
    const route = findFixtureImageRouteConfig('gpt-image-2');
    expect(deriveImageParameterView(route)).toMatchObject({
      allowedSizes: [...GPT_IMAGE_2_SIZE_TIERS],
      allowedAspectRatios: expect.arrayContaining(['16:9', '9:16']),
      defaultSize: '2K',
    });
  });
});
