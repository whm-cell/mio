import type { AudioAdmission, AudioParameters } from '../audio/contracts.ts';
import type { OfficialPreview, CatalogVoice } from '../audio/voices/contracts.ts';
import type { PreparePreview } from './voice-library.ts';
import { downloadAudio, submitAudio } from '../integrations/onelink/audio.ts';
import { fetchMiniMaxSystemVoices } from '../integrations/outbound/audio.ts';
import { withPublicHttps } from '../integrations/outbound/http.ts';

export type VoiceSyncScope = 'catalog' | 'previews' | 'all';
export type VoiceSyncPhase = 'catalog' | 'previews' | 'done';

export interface VoiceSyncProgress {
  phase: VoiceSyncPhase;
  processed: number;
  total: number | null;
}

export interface VoiceSyncError {
  upstreamId: string;
  stage: 'catalog' | 'preview';
  code: string;
  message: string;
}

export interface VoiceSyncSummary {
  catalogFetched: number;
  created: number;
  enriched: number;
  previewsBackfilled: number;
  samplesBackfilled: number;
  skipped: number;
  failed: number;
  errors: VoiceSyncError[];
}

export interface VoiceSyncCatalogResult {
  created: number;
  enriched: number;
  skipped: number;
}

export interface VoiceSyncCatalogPort {
  apply(voices: readonly CatalogVoice[], signal: AbortSignal): Promise<VoiceSyncCatalogResult>;
}

export interface VoiceSyncPreviewTarget {
  id: string;
  upstreamId: string;
  hasPreview?: boolean;
}

export interface VoiceSyncPreviewResult {
  hasSample: boolean;
  skipped?: boolean;
}

export interface VoiceSyncPreviewPort {
  listTargets(
    input: { voiceIds?: readonly string[]; maxVoices: number },
    signal: AbortSignal,
  ): Promise<VoiceSyncPreviewTarget[]>;
  save(
    target: VoiceSyncPreviewTarget,
    preview: OfficialPreview,
    signal: AbortSignal,
  ): Promise<VoiceSyncPreviewResult>;
  cleanupUnbound?(
    target: VoiceSyncPreviewTarget,
    preview: OfficialPreview,
    signal: AbortSignal,
  ): Promise<void>;
}

export interface VoiceSyncLeasePort {
  renew(signal: AbortSignal): Promise<void>;
}

export interface VoiceSyncRunOptions {
  scope: VoiceSyncScope;
  apiKey: string;
  signal: AbortSignal;
  transport?: typeof fetch;
  origin?: string;
  previewText?: string;
  voiceIds?: readonly string[];
  maxVoices?: number;
  catalog?: VoiceSyncCatalogPort;
  previews?: VoiceSyncPreviewPort;
  lease?: VoiceSyncLeasePort;
  admission?: AudioAdmission;
  parameters?: AudioParameters;
  preparePreview?: PreparePreview;
  onProgress?: (progress: VoiceSyncProgress) => Promise<void> | void;
}

const DEFAULT_PREVIEW_TEXT = '你好，这是一段官方音色试听示例，希望你喜欢这个声音。';
const MAX_ERRORS = 50;
const PREVIEW_CONCURRENCY = 2;

function emptySummary(): VoiceSyncSummary {
  return {
    catalogFetched: 0,
    created: 0,
    enriched: 0,
    previewsBackfilled: 0,
    samplesBackfilled: 0,
    skipped: 0,
    failed: 0,
    errors: [],
  };
}

function errorMessage(error: unknown): { code: string; message: string } {
  const safeMessages: Record<string, string> = {
    AUDIO_OUTPUT_UNAVAILABLE: '试听音频下载失败',
    AUDIO_RESPONSE_INVALID: '上游试听响应无效',
    AUDIO_RESPONSE_TOO_LARGE: '上游试听响应过大',
    AUDIO_SUBMIT_UNKNOWN: '上游试听请求失败',
    AUDIO_UPSTREAM_REJECTED: '上游拒绝试听请求',
    VOICE_RESPONSE_INVALID: '上游音色目录响应无效',
    VOICE_RESPONSE_TOO_LARGE: '上游音色目录响应过大',
    VOICE_UPSTREAM_REJECTED: '上游拒绝音色目录请求',
    VOICE_UPSTREAM_UNAVAILABLE: '音色目录暂不可用',
  };
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && safeMessages[code])
      return { code, message: safeMessages[code] };
  }
  return { code: 'VOICE_SYNC_FAILED', message: '音色回填失败' };
}

async function materializePreview(
  admission: AudioAdmission,
  apiKey: string,
  upstreamVoiceId: string,
  text: string,
  parameters: AudioParameters,
  preparePreview: PreparePreview,
  signal: AbortSignal,
  transport: typeof fetch,
): Promise<OfficialPreview> {
  // submitAudio intentionally appears exactly once in this path. Unknown results must
  // remain failures because retrying the gateway request could charge twice.
  const result = await submitAudio(
    admission,
    apiKey,
    { text, parameters, upstreamVoiceId },
    signal,
    transport,
  );
  let bytes = result.bytes;
  if (!bytes && result.url) {
    bytes = await downloadAudio(result.url, signal, (url, downloadSignal, consume) =>
      withPublicHttps(url, downloadSignal, consume, { fetch: transport as never }),
    );
  }
  if (!bytes || bytes.byteLength === 0)
    throw Object.assign(new Error('AUDIO_OUTPUT_UNAVAILABLE'), {
      code: 'AUDIO_OUTPUT_UNAVAILABLE',
    });
  return preparePreview(Buffer.from(bytes));
}

export async function runVoiceLibrarySync(options: VoiceSyncRunOptions): Promise<VoiceSyncSummary> {
  const summary = emptySummary();
  const transport = options.transport ?? fetch;
  const previewText = options.previewText ?? DEFAULT_PREVIEW_TEXT;
  const maxVoices = options.maxVoices ?? 20;
  const report = async (progress: VoiceSyncProgress) => {
    await options.onProgress?.(progress);
    await options.lease?.renew(options.signal);
  };

  if (options.scope === 'catalog' || options.scope === 'all') {
    if (!options.catalog) throw new Error('VOICE_SYNC_CATALOG_UNAVAILABLE');
    await report({ phase: 'catalog', processed: 0, total: null });
    const catalog = await fetchMiniMaxSystemVoices(
      options.apiKey,
      options.signal,
      transport,
      options.origin,
      async () => {
        options.signal.throwIfAborted();
        await options.lease?.renew(options.signal);
      },
    );
    summary.catalogFetched = catalog.length;
    await options.lease?.renew(options.signal);
    const applied = await options.catalog.apply(catalog, options.signal);
    summary.created = applied.created;
    summary.enriched = applied.enriched;
    summary.skipped += applied.skipped;
  }

  if (options.scope === 'previews' || options.scope === 'all') {
    if (!options.previews || !options.admission || !options.parameters || !options.preparePreview)
      throw new Error('VOICE_SYNC_PREVIEW_UNAVAILABLE');
    const targetInput =
      options.voiceIds === undefined ? { maxVoices } : { voiceIds: options.voiceIds, maxVoices };
    const targets = await options.previews.listTargets(targetInput, options.signal);
    await report({ phase: 'previews', processed: 0, total: targets.length });
    let next = 0;
    let processed = 0;
    let submitted = 0;
    const worker = async () => {
      while (true) {
        const index = next++;
        const target = targets[index];
        if (!target) return;
        options.signal.throwIfAborted();
        if (target.hasPreview) {
          summary.skipped += 1;
          processed += 1;
          await report({ phase: 'previews', processed, total: targets.length });
          continue;
        }
        if (submitted >= maxVoices) {
          summary.skipped += 1;
          processed += 1;
          await report({ phase: 'previews', processed, total: targets.length });
          continue;
        }
        submitted += 1;
        let preview: OfficialPreview | undefined;
        const cleanup = async () => {
          if (!preview || !options.previews?.cleanupUnbound) return;
          try {
            await options.previews.cleanupUnbound(target, preview, AbortSignal.timeout(10_000));
          } catch {
            // Cleanup is best effort. Preserve the original sync failure and avoid
            // reporting a committed write as failed because object deletion failed.
          }
        };
        try {
          await options.lease?.renew(options.signal);
          preview = await materializePreview(
            options.admission!,
            options.apiKey,
            target.upstreamId,
            previewText,
            options.parameters!,
            options.preparePreview!,
            options.signal,
            transport,
          );
          await options.lease?.renew(options.signal);
          const result = await options.previews!.save(target, preview, options.signal);
          if (result.skipped) {
            await cleanup();
            summary.skipped += 1;
          } else {
            preview = undefined;
            summary.previewsBackfilled += 1;
            if (result.hasSample) summary.samplesBackfilled += 1;
          }
        } catch (error) {
          await cleanup();
          if (options.signal.aborted) throw error;
          summary.failed += 1;
          if (summary.errors.length < MAX_ERRORS) {
            const detail = errorMessage(error);
            summary.errors.push({
              upstreamId: target.upstreamId,
              stage: 'preview',
              code: detail.code,
              message: detail.message,
            });
          }
        } finally {
          processed += 1;
          if (!options.signal.aborted)
            await report({
              phase: 'previews',
              processed,
              total: targets.length,
            });
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(PREVIEW_CONCURRENCY, targets.length) }, () => worker()),
    );
  }
  await report({ phase: 'done', processed: 1, total: 1 });
  return summary;
}

export { DEFAULT_PREVIEW_TEXT, materializePreview };
