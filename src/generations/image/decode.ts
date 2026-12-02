import sharp from 'sharp';

const MAX_IMAGE_PIXELS = 64_000_000;

/** Read container metadata one image at a time for the entire generation service. */
export function createImageDecoder() {
  let tail: Promise<unknown> = Promise.resolve();
  return (bytes: Buffer, format: string): Promise<{ width: number; height: number }> => {
    const action = tail.then(async () => {
      let metadata;
      try {
        metadata = await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
      } catch {
        throw new Error('IMAGE_OUTPUT_INVALID');
      }
      const { width, height } = metadata;
      if (
        metadata.format !== format ||
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width <= 0 ||
        height <= 0 ||
        width * height > MAX_IMAGE_PIXELS
      )
        throw new Error('IMAGE_OUTPUT_INVALID');
      return { width, height };
    });
    tail = action.catch(() => {});
    return action;
  };
}
