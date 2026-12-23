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
export interface DocumentRoute extends FormatTarget {
  vendor: string;
  driver: string;
  submitPath: string;
  mediaKinds: readonly Kind[];
}

type VideoReferences = Pick<VideoParameterSpec, 'maxImages' | 'maxVideos' | 'maxAudios'>;
export const VIDEO_REFERENCE_KEYS = [
  ['image', 'maxImages'],
  ['video', 'maxVideos'],
  ['audio', 'maxAudios'],
] as const;

function videoKinds(limits: VideoReferences): Kind[] {
  return VIDEO_REFERENCE_KEYS.filter(([, key]) => limits[key] > 0).map(([kind]) => kind);
}

export function savedDocumentRoute(row: PlatformRouteRecord): DocumentRoute {
  const mediaKinds: Kind[] = [];
  switch (row.operation) {
    case 'chat':
      if (row.capability_metadata.inputModalities?.includes('image')) mediaKinds.push('image');
      break;
    case 'image.generate':
      if ((row.param_spec.allowedInputImageTypes as string[]).length) mediaKinds.push('image');
      break;
    case 'video.generate': {
      const parameters = row.param_spec.parameters as VideoParameterSpec | undefined;
      if (parameters) mediaKinds.push(...videoKinds(parameters));
      break;
    }
    case 'audio.clone':
      mediaKinds.push('audio');
  }
  return {
    rawModelId: row.raw_model_id,
    operation: row.operation,
    vendor: row.vendor,
    driver: row.driver,
    submitPath: row.submit_path,
    mediaKinds,
  };
}

/** Numeric route limits a document states, kept separate from the MIME declaration. */
export interface OfficialLimits {
  readonly maxReferenceImages?: number;
  readonly videoReferences?: VideoReferences;
}
export type DocumentSuggestion =
  | {
      status: 'ok';
      formats: InputMediaFormats;
      limits: OfficialLimits;
      ignoredUpstreamFormats: string[];
      warnings: string[];
      sourceUrl: string;
      sourceVersion: string;
    }
  | {
      status: 'unsupported_vendor' | 'upstream_unreachable' | 'parse_failed';
      reason: string;
      limits?: OfficialLimits;
    };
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
/** Mio's declared ceiling for image references and video reference media. */
const MAX_REFERENCE_MEDIA = 16;
const officialOrigins: Record<string, readonly string[]> = {
  volcengine: ['https://docs.volcengine.com', 'https://www.volcengine.com'],
  kling: ['https://kling.ai', 'https://klingai.com'],
  openai: ['https://developers.openai.com', 'https://platform.openai.com'],
};

/** Only route protocols select a document. No user text enters the URL. */
function documentFor(row: DocumentRoute) {
  switch (row.vendor) {
    case 'openai':
      if (row.operation === 'chat' && row.driver === 'openai-chat')
        return 'https://developers.openai.com/api/docs/guides/images-vision?api-mode=chat';
      if (row.operation === 'image.generate' && row.driver === 'openai-images')
        return 'https://developers.openai.com/api/reference/python/resources/images/methods/edit';
      break;
    case 'volcengine': {
      const ark = 'https://docs.volcengine.com/docs/zh/ark/';
      if (row.operation === 'image.generate' && row.driver === 'volcengine-ark-images')
        return ark + 'image-generation-tutorial.md';
      if (row.operation === 'chat' && row.driver === 'openai-chat')
        return ark + 'image-understanding.md';
      if (row.operation === 'video.generate' && row.driver === 'volcengine-ark-videos')
        return ark + 'create-video-generation-task-api.md';
      break;
    }
    case 'kling': {
      const kling = 'https://kling.ai/document-api/api/';
      if (row.operation === 'image.generate' && row.driver === 'kling-images') {
        if (row.submitPath.endsWith('/omni-image'))
          return kling + 'image/3-0-omni/image-omni/create-image-generation.md';
        if (row.submitPath.endsWith('/generations'))
          return kling + 'image/3-0-omni/image-generation/create-image-generation.md';
      }
      if (
        row.operation === 'video.generate' &&
        row.driver === 'kling-videos' &&
        row.submitPath !== KLING_AVATAR_PATH
      )
        return (
          kling +
          (row.submitPath.endsWith('/omni-video')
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
function arkImageFormats(text: string, model: ArkSeries | undefined) {
  const field =
    /传入单张图片要求[\s>•-]*格式[：:]\s*([^。\n|]{1,300}(?:[。\s>•-]+(?:Seedance|v)\s*[-\d][^。\n|]{0,160})?)/i.exec(
      text,
    )?.[1] ?? '';
  const threshold = /(?:Seedance[\s-]*v?|v)(\d+)[.-](\d+)[^。\n；;]{0,48}支持/i.exec(field);
  if (!threshold) return field;
  const eligible =
    model &&
    (model.major > Number(threshold[1]) ||
      (model.major === Number(threshold[1]) && model.minor >= Number(threshold[2])));
  return eligible ? field : field.slice(0, threshold.index);
}

function arkFields(text: string, row: DocumentRoute, series: ArkSeries | undefined): Fields {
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
    image: arkImageFormats(text, series),
    video: /(?:^|[\n|])[ \t>-]*视频格式[：:]\s*([^；。\n]{1,160})/.exec(text)?.[1] ?? '',
    audio: /传入单段音频要求[\s>-]*格式[：:]\s*([^；。\n]{1,160})/.exec(text)?.[1] ?? '',
  };
}

// Scope matches to input labels, excluding script data, output settings and codec lists.
function normalizeDocumentText(raw: string) {
  return raw
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(?:p|li|tr|td|div)>/gi, '\n')
    .replace(/<[^<>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/[\u200B`*]/g, '')
    .replace(/\\-/g, '-')
    .replace(/[ \t]+/g, ' ');
}

function inputFields(text: string, row: DocumentRoute, series: ArkSeries | undefined): Fields {
  switch (row.vendor) {
    case 'volcengine':
      return arkFields(text, row, series);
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
            : (/each must be an?\s+([^|\n.]{1,200}?)\s+file\b/i.exec(text)?.[1] ??
              /each image should be an?\s+([^|\n]{1,200}?)\s+file\b/i.exec(text)?.[1] ??
              ''),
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

function openAIImageLimits(text: string): OfficialLimits {
  // The image edit reference states the accepted reference count in one sentence.
  const declared = /up to\s+(\d{1,2})\s+input images/i.exec(text)?.[1];
  if (declared === undefined) return {};
  const max = Number(declared);
  return max >= 1 && max <= MAX_REFERENCE_MEDIA ? { maxReferenceImages: max } : {};
}

interface ArkSeries {
  readonly major: number;
  readonly minor: number;
  readonly variant: string | undefined;
}

function arkSeries(value: string): ArkSeries | undefined {
  // A date suffix, a "new" badge or a line break ends the variant.
  const match =
    /Seedance[\p{Zs}\t-]*v?(\d+)[.-](\d+)((?:[\p{Zs}\t-]+(?!new\b)[a-z][a-z0-9]*)*)/iu.exec(value);
  if (!match) return;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    variant: match[3]!
      .toLowerCase()
      .match(/[a-z0-9]+/g)
      ?.join('-'),
  };
}

const ARK_REFERENCE_RANGE = String.raw`(?:\d{1,3}\s*[\u2013\u2014\-~\u301c]\s*)?`;
const ARK_REFERENCE_TRIPLE = new RegExp(
  String.raw`参考图片\s*[（(]?\s*${ARK_REFERENCE_RANGE}(\d{1,3})\s*张[\s\S]{0,40}?参考视频\s*[（(]?\s*${ARK_REFERENCE_RANGE}(\d{1,3})\s*个[\s\S]{0,40}?参考音频\s*[（(]?\s*${ARK_REFERENCE_RANGE}(\d{1,3})\s*[段个]`,
);
/** Bind each triple to its own heading, including headings on a shared table row. */
function arkVideoLimits(text: string, wanted: ArkSeries): VideoReferences | undefined {
  let seriesDefault: VideoReferences | undefined;
  for (const section of text.split(/(?=Seedance)/i)) {
    const series = arkSeries(section);
    if (!series || series.major !== wanted.major || series.minor !== wanted.minor) continue;
    if (series.variant && series.variant !== wanted.variant) continue;
    const match = ARK_REFERENCE_TRIPLE.exec(section);
    if (!match) continue;
    const maxImages = Number(match[1]),
      maxVideos = Number(match[2]),
      maxAudios = Number(match[3]);
    if (maxImages + maxVideos + maxAudios === 0) continue;
    const limits = { maxImages, maxVideos, maxAudios };
    if (series.variant === wanted.variant) return limits;
    seriesDefault = limits;
  }
  return seriesDefault;
}

interface AutofillOptions {
  // Undefined means unknown. An explicit text-only declaration confirms no media.
  readonly confirmedKinds: readonly Kind[] | undefined;
}

function parseDocument(
  raw: string,
  row: DocumentRoute,
  series: ArkSeries | undefined,
  autofill?: AutofillOptions,
) {
  const text = normalizeDocumentText(raw);
  const fields = inputFields(text, row, series);
  let limits: OfficialLimits = {};
  let kinds = row.mediaKinds;
  if (autofill) {
    if (row.driver === 'openai-images' && kinds.includes('image')) limits = openAIImageLimits(text);
    const refs = series && arkVideoLimits(text, series);
    if (refs) {
      // Keep the document's original counts until the caller reports any actual vetoes.
      limits = { videoReferences: refs };
      const { confirmedKinds } = autofill;
      if (confirmedKinds) {
        const enabled = VIDEO_REFERENCE_KEYS.filter(
          ([kind, key]) => confirmedKinds.includes(kind) && refs[key] > 0,
        );
        if (enabled.every(([, key]) => refs[key] <= MAX_REFERENCE_MEDIA))
          kinds = enabled.map(([kind]) => kind);
      }
    }
  }
  const ignored = new Set<string>();
  const missing: Kind[] = [];
  const formats: Record<Kind, string[]> = { image: [], video: [], audio: [] };
  for (const kind of kinds) {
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
  return {
    formats,
    missingKinds: missing,
    limits,
    ignoredUpstreamFormats: [...ignored],
    warnings: ignored.size ? ['UPSTREAM_FORMATS_FILTERED'] : [],
  };
}

export async function readDocumentSuggestion(
  row: DocumentRoute | undefined,
  cancellation: AbortSignal,
  transport: ModelTransport,
  autofill?: AutofillOptions,
): Promise<DocumentSuggestion> {
  if (!row) return { status: 'unsupported_vendor', reason: 'ROUTE_NOT_FOUND' };
  const sourceUrl = documentFor(row);
  if (!sourceUrl) return { status: 'unsupported_vendor', reason: 'DOCUMENT_NOT_SUPPORTED' };
  const confirmedKinds = autofill?.confirmedKinds;
  const effectiveKinds = confirmedKinds
    ? row.mediaKinds.filter((kind) => confirmedKinds.includes(kind))
    : row.mediaKinds;
  const series = row.driver === 'volcengine-ark-videos' ? arkSeries(row.rawModelId) : undefined;
  const canOpenArkInputs = series && confirmedKinds?.length;
  if (!effectiveKinds.length && !canOpenArkInputs)
    return { status: 'unsupported_vendor', reason: 'NO_MEDIA_INPUT' };

  const doc = await readModelDocument(
    sourceUrl,
    'text/markdown, text/html',
    DOCUMENT_BYTES,
    cancellation,
    (url, options) => fetchPage(url, officialOrigins[row.vendor]!, options, transport),
  );
  if (doc.status === 'failed')
    return {
      status:
        doc.errorCode === 'UPSTREAM_RESPONSE_INVALID' ? 'parse_failed' : 'upstream_unreachable',
      reason: doc.errorCode,
    };
  const { missingKinds, ...parsed } = parseDocument(
    doc.text,
    { ...row, mediaKinds: effectiveKinds },
    series,
    autofill,
  );
  if (!effectiveKinds.length && !parsed.limits.videoReferences)
    return { status: 'parse_failed', reason: 'REFERENCE_LIMITS_MISSING' };
  if (missingKinds.length)
    return {
      status: 'parse_failed',
      reason: 'INPUT_FORMATS_MISSING: ' + missingKinds.join(', '),
      ...(Object.keys(parsed.limits).length ? { limits: parsed.limits } : {}),
    };
  return {
    status: 'ok',
    ...parsed,
    sourceUrl,
    sourceVersion: 'sha256-' + sha256Utf8(doc.text),
  };
}

async function fetchTarget(
  target: FormatTarget,
  row: PlatformRouteRecord | undefined,
  cancellation: AbortSignal,
  transport: ModelTransport,
): Promise<FormatResult> {
  const suggestion = await readDocumentSuggestion(
    row && savedDocumentRoute(row),
    cancellation,
    transport,
  );
  if (suggestion.status !== 'ok')
    return { ...target, status: suggestion.status, reason: suggestion.reason };
  return {
    ...target,
    status: 'ok',
    suggestedFormats: suggestion.formats,
    source: row!.vendor,
    sourceVersion: suggestion.sourceVersion,
    sourceUrl: suggestion.sourceUrl,
    ignoredUpstreamFormats: suggestion.ignoredUpstreamFormats,
    warnings: suggestion.warnings,
  };
}

export function fetchInputFormats(
  targets: readonly FormatTarget[],
  rows: readonly PlatformRouteRecord[],
  cancellation: AbortSignal,
  transport: ModelTransport = fetch,
) {
  return mapDocumentTargets(targets, rows, (target, row) =>
    fetchTarget(target, row, cancellation, transport),
  );
}

export async function mapDocumentTargets<T extends FormatTarget, R>(
  targets: readonly T[],
  rows: readonly PlatformRouteRecord[],
  read: (target: T, row: PlatformRouteRecord | undefined) => Promise<R>,
) {
  const byKey = new Map(rows.map((row) => [row.raw_model_id + '\0' + row.operation, row]));
  const items: R[] = [];
  let next = 0;
  async function worker() {
    while (next < targets.length) {
      const index = next++;
      const target = targets[index]!;
      items[index] = await read(target, byKey.get(target.rawModelId + '\0' + target.operation));
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, targets.length) }, worker));
  return items;
}
