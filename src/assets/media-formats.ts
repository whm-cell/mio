/** Platform-wide data formats. File extensions include the leading dot. */
export const MEDIA_FORMATS = [
  {
    canonicalMime: 'image/jpeg',
    extensions: ['.jpg', '.jpeg'],
    mediaType: 'image',
    previewMode: 'thumbnail',
  },
  {
    canonicalMime: 'image/png',
    extensions: ['.png'],
    mediaType: 'image',
    previewMode: 'thumbnail',
  },
  {
    canonicalMime: 'image/webp',
    extensions: ['.webp'],
    mediaType: 'image',
    previewMode: 'thumbnail',
  },
  {
    canonicalMime: 'image/gif',
    extensions: ['.gif'],
    mediaType: 'image',
    previewMode: 'thumbnail',
  },
  {
    canonicalMime: 'image/tiff',
    extensions: ['.tif', '.tiff'],
    mediaType: 'image',
    previewMode: 'thumbnail',
  },
  {
    canonicalMime: 'image/bmp',
    extensions: ['.bmp'],
    mediaType: 'image',
    previewMode: 'direct-image',
  },
  {
    canonicalMime: 'image/heic',
    extensions: ['.heic'],
    mediaType: 'image',
    previewMode: 'placeholder',
  },
  {
    canonicalMime: 'image/heif',
    extensions: ['.heif'],
    mediaType: 'image',
    previewMode: 'placeholder',
  },
  {
    canonicalMime: 'video/mp4',
    extensions: ['.mp4'],
    mediaType: 'video',
    previewMode: 'video-derivative',
  },
  {
    canonicalMime: 'video/quicktime',
    extensions: ['.mov'],
    mediaType: 'video',
    previewMode: 'video-derivative',
  },
  {
    canonicalMime: 'video/webm',
    extensions: ['.webm'],
    mediaType: 'video',
    previewMode: 'video-derivative',
  },
  {
    canonicalMime: 'video/x-matroska',
    extensions: ['.mkv'],
    mediaType: 'video',
    previewMode: 'video-derivative',
  },
  {
    canonicalMime: 'video/x-msvideo',
    extensions: ['.avi'],
    mediaType: 'video',
    previewMode: 'video-derivative',
  },
  {
    canonicalMime: 'audio/mpeg',
    extensions: ['.mp3'],
    mediaType: 'audio',
    previewMode: 'audio-inline',
  },
  {
    canonicalMime: 'audio/wav',
    extensions: ['.wav'],
    mediaType: 'audio',
    previewMode: 'audio-inline',
  },
  {
    canonicalMime: 'audio/mp4',
    extensions: ['.m4a'],
    mediaType: 'audio',
    previewMode: 'audio-inline',
  },
  {
    canonicalMime: 'audio/flac',
    extensions: ['.flac'],
    mediaType: 'audio',
    previewMode: 'audio-inline',
  },
  {
    canonicalMime: 'audio/aac',
    extensions: ['.aac'],
    mediaType: 'audio',
    previewMode: 'audio-inline',
  },
  {
    canonicalMime: 'audio/ogg',
    extensions: ['.ogg'],
    mediaType: 'audio',
    previewMode: 'audio-inline',
  },
] as const;
export type MediaFormat = (typeof MEDIA_FORMATS)[number];
export type InputMediaFormats = Readonly<Record<MediaFormat['mediaType'], readonly string[]>>;

/** Preserve pre-registry asset reads. Never apply these spellings to a new declaration or upload. */
export function canonicalStoredMime(value: string) {
  const mime = value.toLowerCase();
  switch (mime) {
    case 'audio/mp3':
      return 'audio/mpeg';
    case 'audio/x-wav':
      return 'audio/wav';
    case 'audio/m4a':
    case 'audio/x-m4a':
      return 'audio/mp4';
    default:
      return mime;
  }
}
export function mediaFormat(contentType: string) {
  return MEDIA_FORMATS.find((item) => item.canonicalMime === contentType);
}
function typesOf(kind: MediaFormat['mediaType']) {
  return MEDIA_FORMATS.filter((item) => item.mediaType === kind).map((item) => item.canonicalMime);
}
export const MEDIA_TYPES: InputMediaFormats = {
  image: typesOf('image'),
  video: typesOf('video'),
  audio: typesOf('audio'),
};
export const IMAGE_INPUT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const satisfies readonly MediaFormat['canonicalMime'][];
const videoInputs = [
  'video/mp4',
  'video/quicktime',
] as const satisfies readonly MediaFormat['canonicalMime'][];
const audioInputs = [
  'audio/mpeg',
  'audio/wav',
] as const satisfies readonly MediaFormat['canonicalMime'][];
export const SAMPLE_INPUT_TYPES = [
  ...audioInputs,
  'audio/mp4',
] as const satisfies readonly MediaFormat['canonicalMime'][];

export const BASE_UPLOAD_TYPES: ReadonlySet<string> = new Set([
  ...IMAGE_INPUT_TYPES,
  ...videoInputs,
  ...audioInputs,
]);

/** For explicit migration and template seeds only. Live routes must declare each list. */
export function legacyVideoInputs(spec: {
  maxImages: number;
  maxVideos: number;
  maxAudios: number;
}): InputMediaFormats {
  return {
    image: spec.maxImages > 0 ? IMAGE_INPUT_TYPES : [],
    video: spec.maxVideos > 0 ? videoInputs : [],
    audio: spec.maxAudios > 0 ? audioInputs : [],
  };
}
export function isFormatList(
  value: unknown,
  allowed: readonly string[],
  enabled: boolean,
): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 === enabled &&
    value.length <= allowed.length &&
    value.every((item) => allowed.includes(item)) &&
    new Set(value).size === value.length
  );
}
