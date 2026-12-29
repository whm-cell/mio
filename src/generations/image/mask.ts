import sharp from 'sharp';
import type { PromptInlineImage } from '../../prompts/contracts.ts';
import type { ImageAssetRef, ImageGeometry } from './contracts.ts';

const MASK_EDITABLE_ALPHA_THRESHOLD = 128;
const PREVIEW_DILATION_RATIO = 0.006;
const PREVIEW_DILATION_MIN_RADIUS = 2;
const PREVIEW_DILATION_MAX_RADIUS = 12;
const PREVIEW_MAX_EDGE = 896;
const PREVIEW_OUTLINE_RADIUS = 2;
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

function maskRadius(width: number, height: number) {
  return Math.max(
    PREVIEW_DILATION_MIN_RADIUS,
    Math.min(
      PREVIEW_DILATION_MAX_RADIUS,
      Math.round(Math.min(width, height) * PREVIEW_DILATION_RATIO),
    ),
  );
}

export async function maskedEditPreviews(
  sourceBytes: Uint8Array,
  maskBytes: Uint8Array,
): Promise<readonly PromptInlineImage[] | null> {
  // Only the decoded preview buffer is marked. The uploaded source remains the edit input.
  const source = await sharp(sourceBytes, { limitInputPixels: MAX_IMAGE_PIXELS })
    .autoOrient()
    .toColourspace('srgb')
    .flatten({ background: '#ffffff' })
    .raw()
    .toBuffer({ resolveWithObject: true })
    .catch(() => null);
  if (!source) return null;
  const { width, height } = source.info;
  const selection = await sharp(maskBytes, { limitInputPixels: MAX_IMAGE_PIXELS })
    .autoOrient()
    .resize(width, height, { kernel: 'nearest', fit: 'fill' })
    .extractChannel('alpha')
    .raw()
    .toBuffer()
    .catch(() => null);
  if (!selection) return null;
  for (let i = 0; i < selection.length; i++)
    selection[i] = selection[i]! < MASK_EDITABLE_ALPHA_THRESHOLD ? 255 : 0;
  if (!selection.includes(255)) return null;
  const editable = boxMask(selection, width, height, maskRadius(width, height), 'dilate');
  const inner = boxMask(editable, width, height, PREVIEW_OUTLINE_RADIUS, 'erode');
  const preview = source.data;
  const encode = async (): Promise<PromptInlineImage> => {
    const { data, info } = await sharp(preview, { raw: { width, height, channels: 3 } })
      .resize({
        width: PREVIEW_MAX_EDGE,
        height: PREVIEW_MAX_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
      .toBuffer({ resolveWithObject: true });
    return { data, mediaType: 'image/jpeg', width: info.width, height: info.height };
  };
  const original = await encode();
  for (let i = 0; i < editable.length; i++) {
    if (!editable[i]) continue;
    const j = i * 3;
    preview[j] = inner[i] ? Math.round(preview[j]! * 0.62 + 255 * 0.38) : 255;
    preview[j + 1] = inner[i] ? Math.round(preview[j + 1]! * 0.62) : 190;
    preview[j + 2] = inner[i] ? Math.round(preview[j + 2]! * 0.62) : 0;
  }
  return [original, await encode()];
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
