import sharp from 'sharp';
import type { ImageAssetRef, ImageGeometry } from './contracts.ts';

const MASK_EDITABLE_ALPHA_THRESHOLD = 128;
const MASK_FEATHER_RATIO = 0.006;
const MASK_FEATHER_MIN_RADIUS = 2;
const MASK_FEATHER_MAX_RADIUS = 12;
const MAX_IMAGE_PIXELS = 64_000_000;

/** Workbench edits check the immutable objects before a paid job is accepted. */
export async function diagnoseWorkbenchEdit(
  original: Uint8Array,
  contentType: ImageAssetRef['contentType'],
  change: { geometry: ImageGeometry } | { mask: Uint8Array },
): Promise<string | null> {
  const source = await sharp(original, { limitInputPixels: MAX_IMAGE_PIXELS })
    .metadata()
    .catch(() => null);
  if (!source || 'image/' + source.format !== contentType) return '原图格式或尺寸无效，请重新上传';
  const { width, height } = source.autoOrient;
  if ('geometry' in change) {
    const { left, right, top, bottom } = change.geometry;
    return (width + left + right) * (height + top + bottom) > 3 * width * height
      ? '扩图后总面积不能超过原图的 3 倍'
      : null;
  }
  const mask = sharp(change.mask, { limitInputPixels: MAX_IMAGE_PIXELS });
  const metadata = await mask.metadata().catch(() => null);
  if (metadata?.format !== 'png') return '编辑蒙版必须为有效的 PNG 图片';
  if (metadata.autoOrient.width !== width || metadata.autoOrient.height !== height)
    return '蒙版与原图尺寸不符，请重新绘制蒙版';
  if (metadata.hasAlpha) {
    const alpha = await mask
      .extractChannel('alpha')
      .raw()
      .toBuffer()
      .catch(() => null);
    if (!alpha) return '编辑蒙版损坏，请重新绘制蒙版';
    for (let i = 0; i < alpha.length; i++)
      if (alpha[i]! < MASK_EDITABLE_ALPHA_THRESHOLD) return null;
  }
  return '请在蒙版上选择编辑区域';
}

export interface InpaintContext {
  readonly width: number;
  readonly height: number;
  readonly hasAlpha: boolean;
  readonly isErase: boolean;
  readonly source: Buffer;
  readonly editable: Buffer;
}

function maskRadius(width: number, height: number) {
  return Math.max(
    MASK_FEATHER_MIN_RADIUS,
    Math.min(MASK_FEATHER_MAX_RADIUS, Math.round(Math.min(width, height) * MASK_FEATHER_RATIO)),
  );
}

export async function prepareInpaint(
  sourceBytes: Uint8Array,
  maskBytes: Uint8Array,
  prompt: string,
  fullSizeMask = false,
  maskMode: 'inpaint' | 'erase' = 'inpaint',
) {
  const { data: source, info } = await sharp(sourceBytes, { limitInputPixels: MAX_IMAGE_PIXELS })
    .autoOrient()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const hasAlpha = info.channels === 4;
  const mask = sharp(maskBytes, { limitInputPixels: MAX_IMAGE_PIXELS }).ensureAlpha();
  if (fullSizeMask) mask.autoOrient();
  else mask.resize(width, height, { kernel: 'nearest', fit: 'fill' });
  const selection = await mask.extractChannel('alpha').raw().toBuffer();
  for (let i = 0; i < selection.length; i++)
    selection[i] = selection[i]! < MASK_EDITABLE_ALPHA_THRESHOLD ? 255 : 0;
  if (!selection.includes(255)) return null;
  const isErase = maskMode === 'erase';
  const editable = isErase
    ? boxMask(selection, width, height, maskRadius(width, height), 'dilate')
    : selection;

  // Transparent white and opaque black agree for both alpha and luminance readers.
  const rgba = Buffer.allocUnsafe(editable.length * 4);
  for (let i = 0; i < editable.length; i++)
    rgba.writeUInt32BE(editable[i] ? 0xffffff00 : 0x000000ff, 4 * i);
  const maskPng = await sharp(rgba, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
  return {
    context: { width, height, hasAlpha, isErase, source, editable },
    maskPng,
    prompt: isErase
      ? prompt
      : `${prompt}\n\n严格仅在蒙版透明区域内执行上述修改，使修改内容在尺寸、透视、光影与材质上和原图自然协调；蒙版外的所有区域（包括画面的其他人物、视角与背景）必须与原图保持完全一致，不得改动。`,
  };
}

// Erosion needs one zero to clear a pixel, dilation needs one 255 to set it.
// Slide across each row, then each column, counting only in-image samples.
export function boxMask(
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
  const radius = maskRadius(width, height);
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

// The gateway can return an intermediate layer with a transparent copy of the
// mask. Compare the two regions in display coordinates, allowing resized edges.
function echoesMask(edited: Buffer, editable: Buffer, exact: boolean) {
  let intersection = 0;
  let union = 0;
  for (let i = 0; i < editable.length; i++) {
    const alpha = edited[i * 4 + 3]!;
    // A normal RGBA repaint can legitimately contain translucent pixels.
    if (exact && alpha !== (editable[i] ? 0 : 255)) return false;
    const transparent = alpha < MASK_EDITABLE_ALPHA_THRESHOLD;
    if (transparent && editable[i]) intersection++;
    if (transparent || editable[i]) union++;
  }
  return intersection >= union * 0.9;
}

export async function compositeInpaint(
  { width, height, hasAlpha, source, editable, isErase }: InpaintContext,
  weight: Buffer,
  bytes: Buffer,
) {
  const image = sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS })
    .autoOrient()
    .toColourspace('srgb')
    .resize(width, height, { fit: 'fill', kernel: 'lanczos3' });
  const channels = hasAlpha ? 4 : 3;
  if (hasAlpha) image.ensureAlpha();
  const { data: edited, info } = await image.raw().toBuffer({ resolveWithObject: true });
  if (info.channels === 4 && echoesMask(edited, editable, hasAlpha && !isErase)) return;
  for (let i = 0; i < weight.length; i++) {
    const w = weight[i]!;
    if (w === 255) continue;
    for (let c = 0; c < channels; c++) {
      const offset = i * info.channels + c;
      const original = source[i * channels + c]!;
      edited[offset] =
        w === 0 ? original : Math.round((w * edited[offset]! + (255 - w) * original) / 255);
    }
  }
  const result = sharp(edited, { raw: { width, height, channels: info.channels } });
  if (!hasAlpha) result.removeAlpha();
  return result.png().toBuffer();
}
