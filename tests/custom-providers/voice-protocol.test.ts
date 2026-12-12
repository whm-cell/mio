import { expect, it, vi } from 'vitest';
import type { AudioAdmission } from '../../src/audio/contracts.ts';
import type { CustomProviderEndpoint } from '../../src/providers/contracts.ts';
import { downloadAudio, submitAudio } from '../../src/integrations/onelink/audio.ts';
import {
  createAudioRequestTarget,
  fetchMiniMaxVoices,
} from '../../src/integrations/outbound/audio.ts';

const endpoint: CustomProviderEndpoint = {
  baseUrl: 'https://voice.fixture/versioned/v1',
  authMode: 'bearer',
  allowLoopback: false,
};
const key = 'fixture-key';
const signal = new AbortController().signal;
const entry = { voice_id: 'Voice-A', voice_name: 'Voice A', description: ['English', '😀'] };
const response = () => ({
  base_resp: { status_code: 0 },
  system_voice: [entry],
  voice_cloning: [],
  voice_generation: [],
});

it.each(['bearer', 'token', 'x-api-key'] as const)(
  'uses %s auth and one POST to the saved base path',
  async (authMode) => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({
        ...response(),
        voice_cloning: [{ ...entry, voice_name: 'Cloned' }],
        voice_generation: [{ ...entry, voice_name: 'Generated' }],
      }),
    );
    const voices = await fetchMiniMaxVoices(
      { ...endpoint, authMode },
      key,
      '/get_voice',
      signal,
      fetcher,
    );
    expect(voices).toEqual(
      ['system', 'voice_cloning', 'voice_generation'].map((source, i) => ({
        upstreamId: entry.voice_id,
        source,
        name: ['Voice A', 'Cloned', 'Generated'][i],
        descriptions: entry.description,
      })),
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, options] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe(endpoint.baseUrl + '/get_voice');
    expect(options).toMatchObject({ method: 'POST', redirect: 'error', signal });
    expect(JSON.parse(String(options?.body))).toEqual({ voice_type: 'all' });
    const headers = new Headers(options?.headers);
    expect(headers.get(authMode === 'x-api-key' ? 'x-api-key' : 'authorization')).toBe(
      authMode === 'x-api-key' ? key : (authMode === 'token' ? 'Token ' : 'Bearer ') + key,
    );
    expect(headers.get('content-type')).toBe('application/json');
  },
);

it('uses the relative catalog path supplied by the protocol declaration', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(response()));
  await fetchMiniMaxVoices(endpoint, key, '/fixture/get_voice', signal, fetcher);
  expect(String(fetcher.mock.calls[0]![0])).toBe(endpoint.baseUrl + '/fixture/get_voice');
});

it('accepts empty catalogs, truncates Unicode names safely, and rejects malformed catalog data', async () => {
  const good = { ...response(), system_voice: [{ ...entry, voice_name: '😀'.repeat(100) }] };
  expect(
    await fetchMiniMaxVoices(endpoint, key, '/get_voice', signal, async () => Response.json(good)),
  ).toMatchObject([{ name: '😀'.repeat(100) }]);
  expect(
    await fetchMiniMaxVoices(endpoint, key, '/get_voice', signal, async () =>
      Response.json({ ...response(), system_voice: [] }),
    ),
  ).toEqual([]);
  const longName = { ...response(), system_voice: [{ ...entry, voice_name: '😀'.repeat(101) }] };
  expect(
    await fetchMiniMaxVoices(endpoint, key, '/get_voice', signal, async () =>
      Response.json(longName),
    ),
  ).toMatchObject([{ name: '😀'.repeat(100) }]);
  const longFallback = {
    base_resp: { status_code: 0 },
    system_voice: [{ voice_id: 'A'.repeat(110) }],
  };
  expect(
    await fetchMiniMaxVoices(endpoint, key, '/get_voice', signal, async () =>
      Response.json(longFallback),
    ),
  ).toMatchObject([{ name: 'A'.repeat(100) }]);
  const malformed = [
    null,
    [],
    { base_resp: { status_code: 0 } },
    {
      base_resp: { status_code: 0 },
      system_voice: null,
      voice_cloning: null,
      voice_generation: null,
    },
    { ...response(), voice_cloning: {} },
    { ...response(), base_resp: { status_code: '0' } },
    { ...response(), system_voice: [{ ...entry, voice_id: '' }] },
    { ...response(), system_voice: [{ ...entry, voice_name: 4 }] },
    { ...response(), system_voice: [{ ...entry, description: 'English' }] },
    { ...response(), system_voice: [{ ...entry, description: [4] }] },
    { ...response(), system_voice: [entry, entry] },
  ];
  for (const value of malformed) {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(value));
    await expect(
      fetchMiniMaxVoices(endpoint, key, '/get_voice', signal, fetcher),
    ).rejects.toMatchObject({
      code: 'VOICE_UPSTREAM_UNAVAILABLE',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
});

it('accepts nullable optional categories and voice fields without treating unrelated JSON as an empty catalog', async () => {
  for (const voice_name of [undefined, null, '', '   ']) {
    for (const description of [undefined, null]) {
      const value = {
        base_resp: { status_code: 0 },
        system_voice: [{ voice_id: 'minimal', voice_name, description }],
        voice_cloning: null,
      };
      expect(
        await fetchMiniMaxVoices(endpoint, key, '/get_voice', signal, async () =>
          Response.json(value),
        ),
      ).toEqual([{ upstreamId: 'minimal', source: 'system', name: 'minimal', descriptions: [] }]);
    }
  }
  expect(
    await fetchMiniMaxVoices(endpoint, key, '/get_voice', signal, async () =>
      Response.json({ base_resp: { status_code: 0 }, voice_generation: [] }),
    ),
  ).toEqual([]);
});

it('maps HTTP and protocol rejection without retrying or returning a false empty catalog', async () => {
  for (const status of [400, 401, 403, 404, 422, 429, 500, 503]) {
    const fetcher = vi.fn<typeof fetch>(
      async () => new Response('untrusted upstream detail', { status }),
    );
    await expect(
      fetchMiniMaxVoices(endpoint, key, '/get_voice', signal, fetcher),
    ).rejects.toMatchObject({
      status: 503,
      code: status < 500 ? 'VOICE_UPSTREAM_REJECTED' : 'VOICE_UPSTREAM_UNAVAILABLE',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
  await expect(
    fetchMiniMaxVoices(endpoint, key, '/get_voice', signal, async () =>
      Response.json({ base_resp: { status_code: 1004 } }),
    ),
  ).rejects.toMatchObject({ code: 'VOICE_UPSTREAM_REJECTED' });
  await expect(
    fetchMiniMaxVoices(endpoint, key, '/get_voice', signal, async () => {
      throw new Error(key);
    }),
  ).rejects.toMatchObject({
    code: 'VOICE_UPSTREAM_UNAVAILABLE',
    message: 'VOICE_UPSTREAM_UNAVAILABLE',
  });
});

it('bounds the response, checks UTF-8 and JSON, and rejects raw or JSON-escaped secret echoes', async () => {
  const secretResponse = JSON.stringify({
    ...response(),
    system_voice: [{ ...entry, description: [key] }],
  });
  const encoded = Array.from(key)
    .map((c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
    .join('');
  for (const body of [
    new Uint8Array(2 * 1024 * 1024 + 1),
    new Uint8Array([0xff]),
    '{',
    secretResponse,
    secretResponse.replace(key, encoded),
  ]) {
    await expect(
      fetchMiniMaxVoices(endpoint, key, '/get_voice', signal, async () => new Response(body)),
    ).rejects.toMatchObject({
      code: 'VOICE_UPSTREAM_UNAVAILABLE',
      message: 'VOICE_UPSTREAM_UNAVAILABLE',
    });
  }
  const escapedKey = key + String.fromCharCode(34, 92);
  await expect(
    fetchMiniMaxVoices(endpoint, escapedKey, '/get_voice', signal, async () =>
      Response.json({ ...response(), system_voice: [{ ...entry, description: [escapedKey] }] }),
    ),
  ).rejects.toMatchObject({ code: 'VOICE_UPSTREAM_UNAVAILABLE' });
  const controller = new AbortController();
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({ cancel });
  const fetcher = vi.fn<typeof fetch>(async () => new Response(stream));
  const pending = fetchMiniMaxVoices(endpoint, key, '/get_voice', controller.signal, fetcher);
  await vi.waitFor(() => expect(stream.locked).toBe(true));
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: 'VOICE_UPSTREAM_UNAVAILABLE' });
  expect(cancel).toHaveBeenCalledTimes(1);
});

const admission: AudioAdmission = {
  providerKind: 'custom',
  providerConfigId: 'd7b2055d-97a0-4442-8c16-573acb33b335',
  credentialVersion: 1,
  credential: { cipherFormat: 1, masterKeyId: 'fixture', nonce: '', ciphertext: '', authTag: '' },
  endpoint: { ...endpoint, authMode: 'x-api-key' },
  modelRef: 'custom:model:fixture',
  modelId: 'speech-model',
  catalogVersion: 1,
  adaptationVersion: 1,
  operation: 'tts',
  submitPath: '/t2a_v2',
  capabilities: {
    speed: { min: 0.5, max: 2, default: 1 },
    volume: { min: 0, max: 10, default: 1 },
    pitch: { min: -12, max: 12, default: 0 },
    formats: ['mp3'],
    defaultFormat: 'mp3',
    textMaxCodePoints: 10000,
    textMaxBytes: 80000,
    sampleMaxBytes: 1,
    sampleMinSeconds: 1,
    sampleMaxSeconds: 2,
  },
};
const input = {
  text: 'Hello',
  upstreamVoiceId: entry.voice_id,
  parameters: { speed: 1, volume: 2, pitch: 0, format: 'mp3' as const },
};

it.each([
  ['submit', 200 * 1024 * 1024 + 64 * 1024],
  ['download', 100 * 1024 * 1024],
] as const)('stops %s on the first byte above its own body limit', async (path, limit) => {
  // Both limits end on a chunk boundary. Reuse that buffer, then send one extra byte.
  const chunk = new Uint8Array(64 * 1024);
  const cancel = vi.fn();
  let remaining = limit + 1;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const part = chunk.subarray(0, remaining);
        if (!part.length) throw new Error('read past the limit');
        remaining -= part.length;
        controller.enqueue(part);
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  const result =
    path === 'submit'
      ? submitAudio(admission, key, input, signal, async () => new Response(stream))
      : downloadAudio('https://audio.fixture/output.mp3', signal, async (_url, _signal, consume) =>
          consume(new Response(stream)),
        );
  await expect(result).rejects.toMatchObject({ code: 'AUDIO_RESPONSE_TOO_LARGE' });
  expect(remaining).toBe(0);
  expect(cancel).toHaveBeenCalledOnce();
});

it('preserves OneLink paths/query parameters and the TTS payload while accepting a custom target', async () => {
  const fixed = createAudioRequestTarget('https://onelink.fixture');
  expect(fixed.url('/minimax/v1/t2a_v2?GroupId=one').href).toBe(
    'https://onelink.fixture/minimax/v1/t2a_v2?GroupId=one',
  );
  const custom = createAudioRequestTarget('https://onelink.fixture', endpoint);
  for (const path of ['//escape', '/../escape', '/t2a_v2?x=1', '/t2a_v2#fragment'])
    expect(() => custom.url(path)).toThrow('AUDIO_ROUTE_INVALID');
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({ base_resp: { status_code: 0 }, data: { audio: '494433' } }),
  );
  expect(await submitAudio(admission, key, input, signal, fetcher)).toEqual({
    bytes: Buffer.from('494433', 'hex'),
  });
  const [url, options] = fetcher.mock.calls[0]!;
  expect(String(url)).toBe(endpoint.baseUrl + '/t2a_v2');
  expect(new Headers(options?.headers).get('x-api-key')).toBe(key);
  expect(JSON.parse(String(options?.body))).toEqual({
    model: 'speech-model',
    text: 'Hello',
    stream: false,
    output_format: 'hex',
    voice_setting: { voice_id: entry.voice_id, speed: 1, vol: 2, pitch: 0 },
    audio_setting: { format: 'mp3', sample_rate: 32000, bitrate: 128000, channel: 1 },
  });
});
