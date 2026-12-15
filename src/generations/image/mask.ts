import sharp from 'sharp';

const MASK_EDITABLE_ALPHA_THRESHOLD = 128;
const MASK_FEATHER_RATIO = 0.006;
const MASK_FEATHER_MIN_RADIUS = 2;
const MASK_FEATHER_MAX_RADIUS = 12;
const MAX_IMAGE_PIXELS = 64_000_000;

export interface InpaintContext {
  readonly width: number;
  readonly height: number;
  readonly hasAlpha: boolean;
  readonly source: Buffer;
  readonly editable: Buffer;
}

export async function prepareInpaint(
  sourceBytes: Uint8Array,
  maskBytes: Uint8Array,
  prompt: string,
) {
  const { data: source, info } = await sharp(sourceBytes, { limitInputPixels: MAX_IMAGE_PIXELS })
    .autoOrient()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const hasAlpha = info.channels === 4;
  const editable = await sharp(maskBytes, { limitInputPixels: MAX_IMAGE_PIXELS })
    .ensureAlpha()
    .resize(width, height, { kernel: 'nearest', fit: 'fill' })
    .extractChannel('alpha')
    .raw()
    .toBuffer();
  for (let i = 0; i < editable.length; i++)
    editable[i] = editable[i]! < MASK_EDITABLE_ALPHA_THRESHOLD ? 255 : 0;
  if (!editable.includes(255)) return null;

  // Transparent white and opaque black agree for both alpha and luminance readers.
  const rgba = Buffer.allocUnsafe(editable.length * 4);
  for (let i = 0; i < editable.length; i++)
    rgba.writeUInt32BE(editable[i] ? 0xffffff00 : 0x000000ff, 4 * i);
  const maskPng = await sharp(rgba, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
  return {
    context: { width, height, hasAlpha, source, editable },
    maskPng,
    prompt: `${prompt}\n\n严格仅在蒙版透明区域内执行上述修改，使修改内容在尺寸、透视、光影与材质上和原图自然协调；蒙版外的所有区域（包括画面的其他人物、视角与背景）必须与原图保持完全一致，不得改动。`,
  };
}

// Erosion needs one zero to clear a pixel, dilation needs one 255 to set it.
// Slide across each row, then each column, counting only in-image samples.
function boxMask(
  input: Buffer,
  width: number,
  height: number,
  radius: number,
  operation: 'erode' | 'dilate',
) {
  const hit = operation === 'erode' ? 0 : 255;
  function pass(from: Buffer, length: number, stride: number, lines: number, step: number) {
    const to = Buffer.allocUnsafe(from.length);
    for (let line = 0; line < lines; line++) {
      const start = line * step;
      let hits = 0;
      for (let pos = -radius; pos < length; pos++) {
        const enter = pos + radius;
        const leave = pos - radius - 1;
        if (enter < length && from[start + enter * stride] === hit) hits++;
        if (leave >= 0 && from[start + leave * stride] === hit) hits--;
        if (pos >= 0) to[start + pos * stride] = hits ? hit : 255 - hit;
      }
    }
    return to;
  }
  const horizontal = pass(input, width, 1, height, width);
  return pass(horizontal, height, width, width, 1);
}

export async function inpaintWeights({ width, height, editable }: InpaintContext) {
  const radius = Math.max(
    MASK_FEATHER_MIN_RADIUS,
    Math.min(MASK_FEATHER_MAX_RADIUS, Math.round(Math.min(width, height) * MASK_FEATHER_RATIO)),
  );
  const weight = await sharp(editable, { raw: { width, height, channels: 1 } })
    .blur(radius)
    .greyscale()
    .raw()
    .toBuffer();
  const core = boxMask(editable, width, height, radius, 'erode');
  const supported = boxMask(core, width, height, radius, 'dilate');
  for (let i = 0; i < weight.length; i++) {
    if (!editable[i]) weight[i] = 0;
    // Editable pixels outside the dilated core include isolated thin strokes.
    else if (core[i] || !supported[i]) weight[i] = 255;
  }
  return weight;
}

export async function compositeInpaint(
  { width, height, hasAlpha, source }: InpaintContext,
  weight: Buffer,
  bytes: Buffer,
) {
  const image = sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS })
    .autoOrient()
    .toColourspace('srgb')
    .resize(width, height, { fit: 'fill', kernel: 'lanczos3' });
  const channels = hasAlpha ? 4 : 3;
  const edited = await (hasAlpha ? image.ensureAlpha() : image.removeAlpha()).raw().toBuffer();
  for (let i = 0; i < weight.length; i++) {
    const w = weight[i]!;
    if (w === 255) continue;
    for (let c = 0; c < channels; c++) {
      const offset = i * channels + c;
      const original = source[offset]!;
      edited[offset] =
        w === 0 ? original : Math.round((w * edited[offset]! + (255 - w) * original) / 255);
    }
  }
  return sharp(edited, { raw: { width, height, channels } }).png().toBuffer();
}
