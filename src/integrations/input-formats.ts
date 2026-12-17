import { KLING_AVATAR_PATH } from '../generations/video/driver-capabilities.ts';
import { sha256Utf8 } from '@mio/foundation/hash';
import { MEDIA_FORMATS, IMAGE_INPUT_TYPES, MEDIA_TYPES } from '../assets/media-formats.ts';
import type { InputMediaFormats, MediaFormat } from '../assets/media-formats.ts';
import type {
  PlatformRouteRecord,
  ProviderOperation,
  VideoParameterSpec,
} from '../providers/contracts.ts';
import { MAX_CONCURRENCY, readModelDocument } from './onelink/model-specs.ts';
import type { ModelTransport } from './onelink/models.ts';

export type FormatTarget = { rawModelId: string; operation: ProviderOperation };
type FormatResult = FormatTarget &
  (
    | {
        status: 'ok';
        suggestedFormats: InputMediaFormats;
        source: string;
        sourceVersion: string;
        sourceUrl: string;
        ignoredUpstreamFormats: string[];
        warnings: string[];
      }
    | { status: 'unsupported_vendor' | 'upstream_unreachable' | 'parse_failed'; reason: string }
  );
type Kind = MediaFormat['mediaType'];
type Fields = Partial<Record<Kind, string>>;
const DOCUMENT_BYTES = 2 * 1024 * 1024;
const officialOrigins: Record<string, readonly string[]> = {
  volcengine: ['https://docs.volcengine.com', 'https://www.volcengine.com'],
  kling: ['https://kling.ai', 'https://klingai.com'],
  openai: ['https://developers.openai.com', 'https://platform.openai.com'],
};

/** Only route protocols select a document. No user text enters the URL. */
function documentFor(row: PlatformRouteRecord) {
  switch (row.vendor) {
    case 'openai':
      if (row.driver === 'openai-chat')
        return 'https://developers.openai.com/api/docs/guides/images-vision?api-mode=chat';
      if (row.driver === 'openai-images')
        return 'https://developers.openai.com/api/reference/python/resources/images/methods/edit';
      break;
    case 'volcengine': {
      const ark = 'https://docs.volcengine.com/docs/zh/ark/';
      if (row.driver === 'volcengine-ark-images') return ark + 'image-generation-tutorial.md';
      if (row.driver === 'openai-chat') return ark + 'image-understanding.md';
      if (row.driver === 'volcengine-ark-videos')
        return ark + 'create-video-generation-task-api.md';
      break;
    }
    case 'kling': {
      const kling = 'https://kling.ai/document-api/api/';
      if (row.driver === 'kling-images') {
        if (row.submit_path.endsWith('/omni-image'))
          return kling + 'image/3-0-omni/image-omni/create-image-generation.md';
        if (row.submit_path.endsWith('/generations'))
          return kling + 'image/3-0-omni/image-generation/create-image-generation.md';
      }
      if (row.driver === 'kling-videos' && row.submit_path !== KLING_AVATAR_PATH)
        return (
          kling +
          (row.submit_path.endsWith('/omni-video')
            ? 'video/3-0-omni/video-omni/create-omni-video.md'
            : 'video/3-0-omni/image-to-video/create-image-to-video.md')
        );
      break;
    }
    case 'minimax':
      // No verified stable document for clone sample uploads.
      return;
  }
}

// One deadline covers all hops and the body. OneLink JSON continues to reject redirects.
async function fetchPage(
  url: string,
  origins: readonly string[],
  options: RequestInit,
  transport: ModelTransport,
) {
  for (let hops = 0; ; hops++) {
    options.signal?.throwIfAborted();
    const response = await transport(url, { ...options, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status) || hops === 3) return response;
    const location = response.headers.get('location');
    const next = location && URL.parse(location, url);
    if (
      !next ||
      next.protocol !== 'https:' ||
      next.username ||
      next.password ||
      !origins.includes(next.origin)
    )
      return response;
    void response.body?.cancel().catch(() => {});
    url = next.href;
  }
}

/** Keep the base list for all models. Compare versioned extensions with the threshold in the document. */
function arkImageFormats(text: string, id: string) {
  const field =
    /传入单张图片要求[\s>•-]*格式[：:]\s*([^。\n|]{1,300}(?:[。\s>•-]+(?:Seedance|v)\s*[-\d][^。\n|]{0,160})?)/i.exec(
      text,
    )?.[1] ?? '';
  const model = /seedance[- ]v?(\d+)[.-](\d+)/i.exec(id);
  const threshold = /(?:Seedance[\s-]*|v)(\d+)[.-](\d+)[^。\n；;]{0,48}支持/i.exec(field);
  if (!threshold) return field;
  const eligible =
    model &&
    (Number(model[1]) > Number(threshold[1]) ||
      (Number(model[1]) === Number(threshold[1]) && Number(model[2]) >= Number(threshold[2])));
  return eligible ? field : field.slice(0, threshold.index);
}

function arkFields(text: string, row: PlatformRouteRecord): Fields {
  if (row.operation === 'chat') {
    const table = /(?:^|[\n|])[ \t#-]*图片格式说明[\s\S]{0,450}?Content Type([\s\S]{1,1100})/i.exec(
      text,
    )?.[1];
    return { image: table?.match(/image\/[\w.+-]+/gi)?.join(' ') ?? '' };
  }
  if (row.operation === 'image.generate') {
    return { image: /(?:^|[\n|])[ \t-]*图片格式[\s:：|]+([^\n|。]{1,200})/i.exec(text)?.[1] ?? '' };
  }
  return {
    image: arkImageFormats(text, row.raw_model_id),
    video: /(?:^|[\n|])[ \t>-]*视频格式[：:]\s*([^；。\n]{1,160})/.exec(text)?.[1] ?? '',
    audio: /传入单段音频要求[\s>-]*格式[：:]\s*([^；。\n]{1,160})/.exec(text)?.[1] ?? '',
  };
}

function inputFields(raw: string, row: PlatformRouteRecord): Fields {
  // Scope matches to input labels, excluding script data, output settings and codec lists.
  const text = raw
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(?:p|li|tr|td|div)>/gi, '\n')
    .replace(/<[^<>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/[\u200B`*]/g, '')
    .replace(/\\-/g, '-')
    .replace(/[ \t]+/g, ' ');
  switch (row.vendor) {
    case 'volcengine':
      return arkFields(text, row);
    case 'kling': {
      const fields: Fields = {};
      const labels =
        /(?:^|[\n|])[ \t>-]*(?:contents\[\]\.type\.[^:|\n]{1,96}:\s*)?(?:supported )?(image|video) formats?(?: support)?:\s*([^|\n]{1,240})/gi;
      for (const match of text.matchAll(labels)) {
        const kind = match[1]!.toLowerCase() as 'image' | 'video';
        fields[kind] = (fields[kind] ?? '') + ' ' + match[2]!;
      }
      return fields;
    }
    case 'openai':
      return {
        image:
          row.operation === 'chat'
            ? (/(?:^|[\n|])[ \t-]*File types[\s|:]+([^\n|]{1,320})/i.exec(text)?.[1] ?? '')
            : (/each image should be an?\s+([^|\n]{1,200}?)\s+file\b/i.exec(text)?.[1] ?? ''),
      };
    default:
      throw new Error('UNMAPPED_INPUT_DOCUMENT');
  }
}

const extensionTypes = new Map<string, string>(
  MEDIA_FORMATS.flatMap(({ canonicalMime, extensions }) =>
    extensions.map((ext) => [ext.slice(1), canonicalMime] as const),
  ),
);
const otherFormats = new Set([
  'svg',
  'avif',
  'ico',
  'pdf',
  'wmv',
  'flv',
  'ts',
  '3gp',
  'wma',
  'opus',
  'amr',
  'pcm',
  'aiff',
  'm4v',
  'mpeg',
  'mpg',
  'apng',
  'aif',
  'midi',
]);
const formatTokens = /\b(?:image|video|audio)\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\b|\b[a-z0-9]+\b/g;

function parseDocument(raw: string, row: PlatformRouteRecord) {
  const fields = inputFields(raw, row);
  const limits = row.param_spec.parameters as VideoParameterSpec | undefined;
  const ignored = new Set<string>();
  const missing: Kind[] = [];
  const formats: Record<Kind, string[]> = { image: [], video: [], audio: [] };
  for (const kind of ['image', 'video', 'audio'] as const) {
    const max =
      kind === 'image'
        ? limits?.maxImages
        : kind === 'video'
          ? limits?.maxVideos
          : limits?.maxAudios;
    const needed = row.operation === 'video.generate' ? !!max : kind === 'image';
    if (!needed) continue;
    const supported: readonly string[] =
      row.operation === 'video.generate' ? MEDIA_TYPES[kind] : IMAGE_INPUT_TYPES;
    const detected = new Set<string>();
    for (const token of fields[kind]?.toLowerCase().match(formatTokens) ?? []) {
      const mime = token.includes('/') ? token : extensionTypes.get(token);
      if (mime && supported.includes(mime)) detected.add(mime);
      else if (mime || otherFormats.has(token)) ignored.add(mime ?? token);
    }
    formats[kind] = supported.filter((type) => detected.has(type));
    if (!formats[kind].length) missing.push(kind);
  }
  if (missing.length)
    return {
      status: 'parse_failed' as const,
      reason: 'INPUT_FORMATS_MISSING: ' + missing.join(', '),
    };
  return {
    status: 'ok' as const,
    suggestedFormats: formats,
    ignoredUpstreamFormats: [...ignored],
    warnings: ignored.size ? ['UPSTREAM_FORMATS_FILTERED'] : [],
  };
}

async function fetchTarget(
  target: FormatTarget,
  row: PlatformRouteRecord | undefined,
  cancellation: AbortSignal,
  transport: ModelTransport,
): Promise<FormatResult> {
  const sourceUrl = row && documentFor(row);
  if (!row || !sourceUrl)
    return {
      ...target,
      status: 'unsupported_vendor',
      reason: row ? 'DOCUMENT_NOT_SUPPORTED' : 'ROUTE_NOT_FOUND',
    };
  const limits = row.param_spec.parameters as VideoParameterSpec | undefined;
  if (
    (row.operation === 'chat' && !row.capability_metadata.inputModalities?.includes('image')) ||
    (row.operation === 'image.generate' &&
      !(row.param_spec.allowedInputImageTypes as string[]).length) ||
    (row.operation === 'video.generate' &&
      !limits?.maxImages &&
      !limits?.maxVideos &&
      !limits?.maxAudios)
  )
    return { ...target, status: 'unsupported_vendor', reason: 'NO_MEDIA_INPUT' };
  const doc = await readModelDocument(
    sourceUrl,
    'text/markdown, text/html',
    DOCUMENT_BYTES,
    cancellation,
    (url, options) => fetchPage(url, officialOrigins[row.vendor]!, options, transport),
  );
  if (doc.status === 'failed')
    return {
      ...target,
      status:
        doc.errorCode === 'UPSTREAM_RESPONSE_INVALID' ? 'parse_failed' : 'upstream_unreachable',
      reason: doc.errorCode,
    };
  const result = parseDocument(doc.text, row);
  if (result.status === 'parse_failed') return { ...target, ...result };
  return {
    ...target,
    ...result,
    source: row.vendor,
    sourceVersion: 'sha256-' + sha256Utf8(doc.text),
    sourceUrl,
  };
}

export async function fetchInputFormats(
  targets: readonly FormatTarget[],
  rows: readonly PlatformRouteRecord[],
  cancellation: AbortSignal,
  transport: ModelTransport = fetch,
) {
  const byKey = new Map(rows.map((row) => [row.raw_model_id + '\0' + row.operation, row]));
  const items: FormatResult[] = [];
  let next = 0;
  async function worker() {
    while (next < targets.length) {
      const index = next++;
      const target = targets[index]!;
      items[index] = await fetchTarget(
        target,
        byKey.get(target.rawModelId + '\0' + target.operation),
        cancellation,
        transport,
      );
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, targets.length) }, worker));
  return items;
}
