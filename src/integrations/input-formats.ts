import { sha256Utf8 } from '@mio/foundation/hash';
import { MEDIA_FORMATS, IMAGE_INPUT_TYPES, MEDIA_TYPES } from '../assets/media-formats.ts';
import type { InputMediaFormats, MediaFormat } from '../assets/media-formats.ts';
import type {
  PlatformRouteRecord,
  ProviderOperation,
  VideoParameterSpec,
} from '../providers/contracts.ts';
import {
  SEEDANCE_ARK_V2_MODEL_IDS,
  SEEDANCE_ARK_V25_MODEL_ID,
} from '../generations/video/contracts.ts';
import { DETAIL_BYTES, MAX_CONCURRENCY, readModelDocument } from './onelink/model-specs.ts';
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
const ark = 'https://docs.volcengine.com/docs/ark/';
const kling = 'https://kling.ai/document-api/apiReference/model/';

/** Only trusted route attributes choose a fixed page. No user text enters the URL. */
function documentFor(row: PlatformRouteRecord) {
  switch (row.vendor) {
    case 'openai':
      if (row.driver === 'openai-chat')
        return 'https://developers.openai.com/api/docs/guides/images-vision?api-mode=chat';
      if (row.driver === 'openai-images')
        return 'https://developers.openai.com/api/reference/python/resources/images/methods/edit';
      break;
    case 'volcengine':
      if (row.driver === 'volcengine-ark-images') return ark + 'image-generation-tutorial?lang=zh';
      if (row.driver === 'openai-chat') return ark + 'image-understanding?lang=zh';
      if (
        row.driver === 'volcengine-ark-videos' &&
        (row.raw_model_id === 'doubao-seedance-1.5-pro' || isSeedance2(row.raw_model_id))
      )
        return ark + 'create-video-generation-task-api?lang=zh&redirect=1';
      break;
    case 'kling':
      if (row.driver === 'kling-images') {
        if (row.submit_path.endsWith('/omni-image')) return kling + 'OmniImage';
        if (row.submit_path.endsWith('/generations')) return kling + 'imageGeneration';
      }
      if (row.driver === 'kling-videos')
        return kling + (row.submit_path.endsWith('/omni-video') ? 'OmniVideo' : 'imageToVideo');
      break;
    case 'minimax':
      // No verified stable document for clone sample uploads.
      return;
  }
}
function isSeedance2(id: string) {
  return (
    SEEDANCE_ARK_V2_MODEL_IDS.some((model) => model === id) || id === SEEDANCE_ARK_V25_MODEL_ID
  );
}

function arkFields(text: string, row: PlatformRouteRecord): Fields {
  if (row.operation === 'chat') {
    const table = /(?:^|[\n|])[ \t*-]*图片格式说明[\s\S]{0,450}?Content Type([\s\S]{1,800})/i.exec(
      text,
    )?.[1];
    return { image: table?.match(/image\/[a-z0-9+-]+/gi)?.join(' ') ?? '' };
  }
  if (row.operation === 'image.generate') {
    return {
      image:
        /(?:^|[\n|])[ \t*-]*图片格式[\s:：|]+([a-z0-9、，, .\/]{1,150})/i.exec(text)?.[1] ?? '',
    };
  }
  const images = /传入单张图片要求[\s*]*格式[：:]\s*([^。\n]{1,200})/.exec(text)?.[1] ?? '';
  const [base, extra] = images.split('；');
  const more = isSeedance2(row.raw_model_id)
    ? /Seedance-2\.0[^；]{0,30}额外支持\s*(.+)/i.exec(extra ?? '')?.[1]
    : undefined;
  return {
    image: [base, more].join(' '),
    video: /(?:^|[\n|])[ \t*-]*视频格式[：:]\s*([^；。\n]{1,120})/.exec(text)?.[1] ?? '',
    audio: /传入单段音频要求[\s*]*格式[：:]\s*([^；。\n]{1,120})/.exec(text)?.[1] ?? '',
  };
}

function inputFields(raw: string, row: PlatformRouteRecord): Fields {
  // Scope matches to input labels, excluding script data, output settings and codec lists.
  const text = raw
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(?:p|li|tr|td|div)>/gi, '\n')
    .replace(/<[^<>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/[\u200B`]/g, '')
    .replace(/[ \t]+/g, ' ');
  switch (row.vendor) {
    case 'volcengine':
      return arkFields(text, row);
    case 'kling':
      return {
        image:
          /(?:^|[\n|])[ \t*-]*(?:Supported image formats|Image format(?: support)?):\s*([.a-z0-9, /]{1,140})/i.exec(
            text,
          )?.[1] ?? '',
        video:
          /(?:^|[\n|])[ \t*-]*(?:Supported video formats|Video format(?: support)?):\s*([.a-z0-9, /]{1,140})/i.exec(
            text,
          )?.[1] ?? '',
      };
    case 'openai':
      return {
        image:
          row.operation === 'chat'
            ? (/(?:^|[\n|])[ \t*-]*File types[\s|:]+([^\n|]{1,220})/i.exec(text)?.[1] ?? '')
            : (/each image should be a(?:n)?\s+([a-z0-9, .]{1,140}?)\s+file\b/i.exec(text)?.[1] ??
              ''),
      };
    default:
      throw new Error('UNMAPPED_INPUT_DOCUMENT');
  }
}

function parseDocument(raw: string, row: PlatformRouteRecord) {
  const fields = inputFields(raw, row);
  const limits = row.param_spec.parameters as VideoParameterSpec | undefined;
  const ignored = new Set<string>();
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
    for (const word of fields[kind]
      ?.toLowerCase()
      .match(/(?:(?:image|video|audio)\/)?[a-z][a-z0-9+-]*/g) ?? []) {
      if (['or', 'and', 'non-animated'].includes(word)) continue;
      const format = MEDIA_FORMATS.find(
        (item) => item.canonicalMime === word || item.extensions.some((ext) => ext === '.' + word),
      );
      if (format && supported.includes(format.canonicalMime)) detected.add(format.canonicalMime);
      else ignored.add(format?.canonicalMime ?? word);
    }
    formats[kind] = supported.filter((type) => detected.has(type));
    if (!formats[kind].length) return;
  }
  return {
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
    'text/html, text/markdown',
    DETAIL_BYTES,
    cancellation,
    transport,
  );
  if (doc.status === 'failed')
    return {
      ...target,
      status:
        doc.errorCode === 'UPSTREAM_RESPONSE_INVALID' ? 'parse_failed' : 'upstream_unreachable',
      reason: doc.errorCode,
    };
  const result = parseDocument(doc.text, row);
  if (!result) return { ...target, status: 'parse_failed', reason: 'INPUT_FORMATS_MISSING' };
  return {
    ...target,
    status: 'ok',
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
