import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { OfficialPreview } from '../audio/voices/contracts.ts';
import { VoiceError } from '../audio/voices/contracts.ts';
import { AdminError, adminErrorFromProvider } from './contracts.ts';

const attributes = ['language', 'accent', 'gender', 'age', 'style', 'description'] as const;
export const voiceFields = ['name', ...attributes, 'tags'] as const;
const maxPreviewBytes = 5 * 1024 * 1024;
export const previewBodyLimit = Math.ceil(maxPreviewBytes / 3) * 4 + 1024;

type VoiceMetadata = Record<(typeof attributes)[number], string | null> & {
  name: string;
  tags: string[];
};
export type VoiceInput = VoiceMetadata & { upstreamId: string };
export type VoicePatch = Partial<VoiceMetadata> & { published?: boolean };
export type PreparePreview = (mp3: Buffer) => Promise<OfficialPreview>;

export interface VoiceLibraryItem extends VoiceMetadata {
  id: string;
  upstreamId: string;
  published: boolean;
  hasPreview: boolean;
  hasSample: boolean;
  updatedAt: string;
}

export interface VoiceFilterOptions {
  languages: string[];
  accents: string[];
  genders: string[];
  ages: string[];
  styles: string[];
  tags: string[];
}

export function buildVoiceFilterOptions(items: readonly VoiceLibraryItem[]): VoiceFilterOptions {
  const collect = (values: Iterable<string | null>): string[] =>
    [
      ...new Set(
        [...values]
          .filter((value): value is string => Boolean(value?.trim()))
          .map((value) => value.trim()),
      ),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    languages: collect(items.map((item) => item.language)),
    accents: collect(items.map((item) => item.accent)),
    genders: collect(items.map((item) => item.gender)),
    ages: collect(items.map((item) => item.age)),
    styles: collect(items.map((item) => item.style)),
    tags: collect(items.flatMap((item) => item.tags)),
  };
}

function invalid(publicMessage: string): never {
  throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID', undefined, {
    publicMessage,
  });
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('需要 JSON 对象');
  if (Object.keys(value).some((key) => !keys.includes(key))) invalid('含不支持的字段');
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, max: number) {
  if (typeof value !== 'string' || !value.isWellFormed() || /[\p{Cc}]/u.test(value))
    invalid(field + ' 必须是无控制字符的文本');
  const trimmed = value.trim();
  if (!trimmed || Array.from(trimmed).length > max)
    invalid(field + ' 长度须为 1 至 ' + max + ' 个字符');
  return trimmed;
}

function metadata(input: Record<string, unknown>) {
  const patch: Partial<VoiceMetadata> = {};
  if (input.name !== undefined) patch.name = text(input.name, 'name', 100);
  for (const key of attributes) {
    const value = input[key];
    if (value !== undefined)
      patch[key] = value === null ? null : text(value, key, key === 'description' ? 2000 : 100);
  }
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.length > 50) invalid('tags 最多允许 50 个标签');
    patch.tags = input.tags.map((tag: unknown) => text(tag, 'tag', 100));
  }
  return patch;
}

export function parseVoice(value: unknown): VoiceInput {
  const input = record(value, ['upstreamId', ...voiceFields]);
  const upstreamId = text(input.upstreamId, 'upstreamId', 256);
  if (Buffer.byteLength(upstreamId) > 256) invalid('upstreamId 最多允许 256 字节');
  const fields = metadata(input);
  if (!fields.name) invalid('缺少 name');
  return {
    upstreamId,
    name: fields.name,
    language: fields.language ?? null,
    accent: fields.accent ?? null,
    gender: fields.gender ?? null,
    age: fields.age ?? null,
    style: fields.style ?? null,
    description: fields.description ?? null,
    tags: fields.tags ?? [],
  };
}

export function publication(value: unknown) {
  if (typeof value !== 'boolean') invalid('published 必须为布尔值');
  return value;
}

export function voiceIds(value: unknown) {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some((id) => typeof id !== 'string' || !isUuidV4(id))
  )
    invalid('请选择有效的音色');
  return [...new Set<string>(value)];
}

export async function importVoices(
  items: unknown,
  insert: (voices: VoiceInput[]) => Promise<Map<string, string>>,
) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 1000)
    invalid('每批需包含 1 至 1000 条音色');
  const valid = new Map<string, VoiceInput>();
  const rows = items.map((value: unknown, index) => {
    try {
      const voice = parseVoice(value);
      if (valid.has(voice.upstreamId))
        return { index, status: 'duplicate', reason: '本批已包含相同上游 ID' };
      valid.set(voice.upstreamId, voice);
      return { index, upstreamId: voice.upstreamId };
    } catch (error) {
      if (!(error instanceof AdminError) || error.code !== 'ADMIN_INPUT_INVALID') throw error;
      return { index, status: 'failed', reason: error.publicMessage };
    }
  });
  const created = valid.size ? await insert([...valid.values()]) : new Map<string, string>();
  return {
    items: rows.map((row) => {
      if (!row.upstreamId) return row;
      return created.has(row.upstreamId)
        ? { index: row.index, status: 'created' }
        : { index: row.index, status: 'duplicate', reason: '此上游 ID 已存在' };
    }),
  };
}

export function parseVoicePatch(input: Record<string, unknown>) {
  record(input, [...voiceFields, 'published']);
  if (!Object.keys(input).length) invalid('至少提交一项修改');
  const patch: VoicePatch = metadata(input);
  if (input.published !== undefined) patch.published = publication(input.published);
  return patch;
}

export async function prepareVoicePreview(
  { mp3Base64 }: Record<string, unknown>,
  prepare: PreparePreview | undefined,
) {
  if (typeof mp3Base64 !== 'string' || !mp3Base64) invalid('需要 Base64 编码的 MP3');
  const mp3 = Buffer.from(mp3Base64, 'base64');
  if (mp3.length > maxPreviewBytes)
    throw new AdminError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'BODY_TOO_LARGE');
  if (mp3.toString('base64') !== mp3Base64) invalid('需要纯 Base64 编码的 MP3');
  if (!prepare) throw new AdminError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ADMIN_UNAVAILABLE');
  try {
    return await prepare(mp3);
  } catch (error) {
    if (error instanceof VoiceError) throw adminErrorFromProvider(error);
    throw error;
  }
}
