/** OpenAI GPT-Image 2 系列档位 × 画幅 → 上游像素 size（与 admin openai-images 模板一致） */
export const GPT_IMAGE_2_ASPECT_RATIOS = [
  '1:1',
  '4:3',
  '3:4',
  '16:9',
  '9:16',
  '3:2',
  '2:3',
  '21:9',
] as const;

export const GPT_IMAGE_2_RESOLUTION_MAP = {
  '1K': {
    '1:1': '1024x1024',
    '4:3': '1152x864',
    '3:4': '864x1152',
    '16:9': '1280x720',
    '9:16': '720x1280',
    '3:2': '1248x832',
    '2:3': '832x1248',
    '21:9': '1568x672',
  },
  '2K': {
    '1:1': '2048x2048',
    '4:3': '2048x1536',
    '3:4': '1536x2048',
    '16:9': '2560x1440',
    '9:16': '1440x2560',
    '3:2': '2496x1664',
    '2:3': '1664x2496',
    '21:9': '3136x1344',
  },
  '3K': {
    '1:1': '2560x2560',
    '4:3': '3072x2304',
    '3:4': '2304x3072',
    '16:9': '3072x1728',
    '9:16': '1728x3072',
    '3:2': '3072x2048',
    '2:3': '2048x3072',
    '21:9': '3072x1312',
  },
  '4K': {
    '1:1': '2880x2880',
    '4:3': '3200x2400',
    '3:4': '2400x3200',
    '16:9': '3840x2160',
    '9:16': '2160x3840',
    '3:2': '3456x2304',
    '2:3': '2304x3456',
    '21:9': '3840x1648',
  },
} as const;

export const GPT_IMAGE_2_SIZE_TIERS = ['1K', '2K', '3K', '4K'] as const;

const MIN_PIXELS = 655_360;
const MAX_PIXELS = 8_294_400;
const MAX_EDGE = 3840;

/** 校验矩阵项是否符合 GPT-Image-2 上游分辨率约束（16 整除、长边、总像素、宽高比） */
export function assertGptImage2MatrixEntry(pixel: string): void {
  const match = /^(\d+)x(\d+)$/.exec(pixel);
  if (!match) throw new Error(`GPT_IMAGE_2_MATRIX_INVALID_FORMAT:${pixel}`);
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width % 16 !== 0 || height % 16 !== 0)
    throw new Error(`GPT_IMAGE_2_MATRIX_NOT_ALIGNED_16:${pixel}`);
  const longEdge = Math.max(width, height);
  if (longEdge > MAX_EDGE) throw new Error(`GPT_IMAGE_2_MATRIX_LONG_EDGE:${pixel}`);
  const ratio = width / height;
  if (ratio < 1 / 3 || ratio > 3) throw new Error(`GPT_IMAGE_2_MATRIX_ASPECT:${pixel}`);
  const pixels = width * height;
  if (pixels < MIN_PIXELS || pixels > MAX_PIXELS)
    throw new Error(`GPT_IMAGE_2_MATRIX_PIXEL_COUNT:${pixel}:${pixels}`);
}

export function assertGptImage2ResolutionMap(
  map: Readonly<Record<string, Readonly<Record<string, string>>>> = GPT_IMAGE_2_RESOLUTION_MAP,
): void {
  for (const tier of Object.keys(map)) {
    const ratios = map[tier]!;
    for (const ratio of Object.keys(ratios)) assertGptImage2MatrixEntry(ratios[ratio]!);
    for (const expected of GPT_IMAGE_2_ASPECT_RATIOS) {
      if (!Object.hasOwn(ratios, expected))
        throw new Error(`GPT_IMAGE_2_MATRIX_MISSING_RATIO:${tier}:${expected}`);
    }
  }
  for (const tier of GPT_IMAGE_2_SIZE_TIERS) {
    if (!Object.hasOwn(map, tier)) throw new Error(`GPT_IMAGE_2_MATRIX_MISSING_TIER:${tier}`);
  }
}
