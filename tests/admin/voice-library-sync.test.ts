import { expect, it, vi } from 'vitest';
import { fetchMiniMaxSystemVoices } from '../../src/integrations/outbound/audio.ts';
import { runVoiceLibrarySync } from '../../src/admin/voice-library-sync.ts';

const jsonResponse = (value: unknown) =>
  new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

it('fetches only system voices with bounded cursor pagination and falls back to upstream id', async () => {
  const calls: RequestInit[] = [];
  const beforePage = vi.fn(async () => {});
  const transport = vi.fn(async (_url: string | URL | Request, init: RequestInit = {}) => {
    calls.push(init);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    return jsonResponse(
      body.cursor
        ? {
            base_resp: { status_code: 0 },
            system: [{ voice_id: 'system-2', voice_name: '', description: 'second' }],
            has_more: false,
          }
        : {
            base_resp: { status_code: 0 },
            system_voice: [
              { voice_id: 'system-1', voice_name: null, description: ['first\tline\nnext\r'] },
            ],
            has_more: true,
            next_cursor: 'cursor-1',
          },
    );
  });

  const voices = await fetchMiniMaxSystemVoices(
    'safe-key',
    new AbortController().signal,
    transport,
    undefined,
    beforePage,
  );
  expect(voices.map((voice) => voice.name)).toEqual(['system-1', 'system-2']);
  expect(voices[0]!.descriptions).toEqual(['first\tline\nnext']);
  expect(calls).toHaveLength(2);
  expect(beforePage).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(calls[0]!.body))).toEqual({ voice_type: 'system', page_size: 200 });
  expect(JSON.parse(String(calls[1]!.body))).toEqual({
    voice_type: 'system',
    page_size: 200,
    cursor: 'cursor-1',
  });
});

it('rejects a repeated pagination cursor without retrying the upstream page', async () => {
  const transport = vi.fn(async () =>
    jsonResponse({
      base_resp: { status_code: 0 },
      system_voice: [],
      has_more: true,
      next_cursor: 'same-cursor',
    }),
  );
  await expect(
    fetchMiniMaxSystemVoices('safe-key', new AbortController().signal, transport),
  ).rejects.toMatchObject({ code: 'VOICE_RESPONSE_INVALID' });
  expect(transport).toHaveBeenCalledTimes(2);
});

it('does not expose upstream error text in preview summary errors', async () => {
  const lease = { renew: vi.fn(async () => {}) };
  const summary = await runVoiceLibrarySync({
    scope: 'previews',
    apiKey: 'sensitive-api-key',
    signal: new AbortController().signal,
    lease,
    admission: {} as never,
    parameters: {} as never,
    preparePreview: vi.fn(),
    previews: {
      listTargets: async () => [{ id: 'id-1', upstreamId: 'upstream-1' }],
      save: async () => ({ hasSample: true }),
    },
    transport: vi.fn(async () => {
      throw Object.assign(new Error('sensitive-api-key leaked by upstream'), {
        code: 'UNSAFE_UNKNOWN_CODE',
      });
    }),
  });
  expect(summary.failed).toBe(1);
  expect(summary.errors[0]).toEqual({
    upstreamId: 'upstream-1',
    stage: 'preview',
    code: 'VOICE_SYNC_FAILED',
    message: '音色回填失败',
  });
  expect(JSON.stringify(summary)).not.toContain('sensitive-api-key');
});

it('keeps AUDIO_OUTPUT_UNAVAILABLE as a coded safe preview error', async () => {
  const summary = await runVoiceLibrarySync({
    scope: 'previews',
    apiKey: 'safe-key',
    signal: new AbortController().signal,
    admission: { operation: 'tts', modelId: 'model', submitPath: '/minimax/v1/t2a_v2' } as never,
    parameters: {} as never,
    preparePreview: vi.fn(),
    previews: {
      listTargets: async () => [{ id: 'id-1', upstreamId: 'upstream-1' }],
      save: async () => ({ hasSample: false }),
    },
    transport: vi.fn(async () => jsonResponse({ base_resp: { status_code: 0 } })),
  });
  expect(summary.errors[0]).toEqual({
    upstreamId: 'upstream-1',
    stage: 'preview',
    code: 'AUDIO_OUTPUT_UNAVAILABLE',
    message: '试听音频下载失败',
  });
});

it('skips a target that already has a preview without submitting paid TTS', async () => {
  const transport = vi.fn();
  const summary = await runVoiceLibrarySync({
    scope: 'previews',
    apiKey: 'safe-key',
    signal: new AbortController().signal,
    lease: { renew: vi.fn(async () => {}) },
    admission: {} as never,
    parameters: {} as never,
    preparePreview: vi.fn(),
    previews: {
      listTargets: async () => [{ id: 'id-1', upstreamId: 'upstream-1', hasPreview: true }],
      save: async () => ({ hasSample: true }),
    },
    transport,
  });
  expect(summary).toMatchObject({ skipped: 1, previewsBackfilled: 0, failed: 0 });
  expect(transport).not.toHaveBeenCalled();
});

it('limits paid submissions to maxVoices even when the target port returns more rows', async () => {
  const transport = vi.fn(async () =>
    jsonResponse({ base_resp: { status_code: 0 }, audio: '494433' }),
  );
  const saved: string[] = [];
  const summary = await runVoiceLibrarySync({
    scope: 'previews',
    apiKey: 'safe-key',
    signal: new AbortController().signal,
    maxVoices: 1,
    lease: { renew: vi.fn(async () => {}) },
    admission: {
      operation: 'tts',
      modelId: 'model',
      submitPath: '/minimax/v1/t2a_v2',
    } as never,
    parameters: {} as never,
    preparePreview: vi.fn(async () => ({
      preview: { key: 'preview-key', etag: 'etag', sha256: 'hash', sizeBytes: 3, durationMs: 2000 },
    })) as never,
    previews: {
      listTargets: async () => [
        { id: 'id-1', upstreamId: 'upstream-1' },
        { id: 'id-2', upstreamId: 'upstream-2' },
      ],
      save: async (target) => {
        saved.push(target.id);
        return { hasSample: false };
      },
    },
    transport,
  });
  expect(summary).toMatchObject({ skipped: 1, previewsBackfilled: 1, failed: 0 });
  expect(saved).toEqual(['id-1']);
  expect(transport).toHaveBeenCalledTimes(1);
});

it('cleans an unbound preview when lease renewal fails after materialization', async () => {
  const renew = vi
    .fn<() => Promise<void>>()
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(
      Object.assign(new Error('lease lost'), { code: 'VOICE_SYNC_LEASE_LOST' }),
    )
    .mockResolvedValue(undefined);
  const cleanupUnbound = vi.fn(async () => {});
  const preview = {
    preview: { key: 'preview-key', etag: 'etag', sha256: 'hash', sizeBytes: 3, durationMs: 2000 },
    sample: null,
  };
  const summary = await runVoiceLibrarySync({
    scope: 'previews',
    apiKey: 'safe-key',
    signal: new AbortController().signal,
    lease: { renew },
    admission: { operation: 'tts', modelId: 'model', submitPath: '/minimax/v1/t2a_v2' } as never,
    parameters: {} as never,
    preparePreview: vi.fn(async () => preview),
    previews: {
      listTargets: async () => [{ id: 'id-1', upstreamId: 'upstream-1' }],
      save: async () => ({ hasSample: false }),
      cleanupUnbound,
    },
    transport: vi.fn(async () => jsonResponse({ base_resp: { status_code: 0 }, audio: '494433' })),
  });
  expect(summary).toMatchObject({ failed: 1, previewsBackfilled: 0 });
  expect(cleanupUnbound).toHaveBeenCalledWith(
    { id: 'id-1', upstreamId: 'upstream-1' },
    preview,
    expect.any(AbortSignal),
  );
});

it('keeps at most fifty safe errors while counting every failed target', async () => {
  const targets = Array.from({ length: 60 }, (_, index) => ({
    id: `id-${index}`,
    upstreamId: `upstream-${index}`,
  }));
  const summary = await runVoiceLibrarySync({
    scope: 'previews',
    apiKey: 'safe-key',
    signal: new AbortController().signal,
    maxVoices: 50,
    lease: { renew: vi.fn(async () => {}) },
    admission: { operation: 'tts', modelId: 'model', submitPath: '/minimax/v1/t2a_v2' } as never,
    parameters: {} as never,
    preparePreview: vi.fn(),
    previews: {
      listTargets: async () => targets,
      save: async () => ({ hasSample: false }),
    },
    transport: vi.fn(async () => {
      throw Object.assign(new Error('upstream details'), { code: 'AUDIO_OUTPUT_UNAVAILABLE' });
    }),
  });
  expect(summary.failed).toBe(50);
  expect(summary.errors).toHaveLength(50);
  expect(summary.errors.every((error) => error.code === 'AUDIO_OUTPUT_UNAVAILABLE')).toBe(true);
});
