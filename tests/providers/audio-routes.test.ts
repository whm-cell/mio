import { expect, it, vi } from 'vitest';
import { checkSegmentedAudio, workbenchAudioCapabilities } from '../../src/audio/workbench.ts';
import type { PlatformRouteRecord } from '../../src/providers/contracts.ts';
import { resolveAudioRoute, routeAudioCapabilities } from '../../src/providers/onelink/audio.ts';
import { makeAudioRouteFixture } from './fixtures/onelink-audio-route.ts';

it.each(['tts', 'clone'] as const)(
  'validates and clones %s capabilities once on resolution without changing the accepted shape',
  (operation) => {
    const raw = makeAudioRouteFixture(
      'speech-2.8-turbo',
      operation === 'tts' ? 'audio.tts' : 'audio.clone',
    );
    const spec = raw.paramSpec!;
    const row: PlatformRouteRecord = {
      provider_type: 'onelink',
      raw_model_id: 'speech-2.8-turbo',
      operation: operation === 'tts' ? 'audio.tts' : 'audio.clone',
      driver: operation === 'tts' ? 'minimax-tts' : 'minimax-clone',
      vendor: 'minimax',
      classification: 'voice',
      submit_path: operation === 'tts' ? '/minimax/v1/t2a_v2' : '/minimax/v1/t2a_pro/voice_clone',
      edit_path: null,
      query_path_template: null,
      enabled: true,
      declaration_version: 3,
      param_spec: spec,
      request_defaults: {},
      output_spec: {},
      capability_metadata: {},
      source_kind: 'protocol-reference',
      source: 'test',
      source_version: 'v1',
    };
    const expected = {
      operation: row.operation,
      profile: row.driver,
      submitPath: row.submit_path,
      capabilities: {
        ...spec,
        ...(operation === 'tts'
          ? {
              voiceModify: {
                pitch: { min: -100, max: 100 },
                intensity: { min: -100, max: 100 },
                timbre: { min: -100, max: 100 },
                soundEffects: ['spacious_echo', 'auditorium_echo', 'lofi_telephone', 'robotic'],
                formats: ['mp3'],
              },
              supportsSegmentedSynthesis: true,
              emotions: [
                'calm',
                'fearful',
                'happy',
                'sad',
                'fluent',
                'angry',
                'surprised',
                'disgusted',
              ],
              textMarkers: {
                pause: true,
                interjections: [
                  'laughs',
                  'chuckle',
                  'coughs',
                  'clear-throat',
                  'groans',
                  'breath',
                  'pant',
                  'inhale',
                  'exhale',
                  'gasps',
                  'sniffs',
                  'sighs',
                  'snorts',
                  'burps',
                  'lip-smacking',
                  'hissing',
                ],
                segmentedEmotion: false,
              },
            }
          : {}),
      },
      declarationVersion: 3,
      source: 'test',
      sourceKind: 'protocol-reference',
      sourceVersion: 'v1',
    };
    const clone = vi.spyOn(globalThis, 'structuredClone');
    try {
      const resolved = resolveAudioRoute(row, operation);
      expect(resolved).toEqual(expected);
      expect(clone).toHaveBeenCalledExactlyOnceWith(spec);
      expect(resolved!.capabilities.speed).not.toBe(spec.speed);

      clone.mockClear();
      expect(routeAudioCapabilities({ ...raw })).toEqual(spec);
      expect(clone).toHaveBeenCalledExactlyOnceWith(spec);

      clone.mockClear();
      const invalid = { ...spec, formats: ['wav', 'wav'] };
      expect(routeAudioCapabilities({ ...raw, paramSpec: invalid })).toBeUndefined();
      expect(resolveAudioRoute({ ...row, param_spec: invalid }, operation)).toBeUndefined();
      expect(routeAudioCapabilities({ ...raw, editPath: '/new-path' })).toBeUndefined();
      expect(resolveAudioRoute({ ...row, edit_path: '/new-path' }, operation)).toBeUndefined();
      expect(resolveAudioRoute({ ...row, enabled: false }, operation)).toBeUndefined();
      expect(resolveAudioRoute(row, operation === 'tts' ? 'clone' : 'tts')).toBeUndefined();
      expect(clone).not.toHaveBeenCalled();
    } finally {
      clone.mockRestore();
    }
  },
);

it('admits alternating runs only on the MP3 workbench route and checks even the last run', () => {
  const modelId = 'speech-2.8-turbo';
  const raw = routeAudioCapabilities({ ...makeAudioRouteFixture(modelId) })!;
  const enabled = workbenchAudioCapabilities(raw, 'tts', modelId);
  const segments = Array.from({ length: 34 }, (_, index) => ({
    text: '好',
    emotion: index % 2 ? 'happy' : 'sad',
  }));
  const text = '好'.repeat(segments.length);
  expect(() => checkSegmentedAudio(text, segments, enabled)).not.toThrow();
  for (const disabled of [
    workbenchAudioCapabilities(raw, 'clone', modelId),
    workbenchAudioCapabilities(raw, 'tts', 'other'),
    workbenchAudioCapabilities({ ...raw, formats: ['wav'] }, 'tts', modelId),
  ]) {
    expect(disabled).not.toHaveProperty('supportsSegmentedSynthesis');
    expect(() => checkSegmentedAudio(text, segments, disabled)).toThrow('AUDIO_PARAMETERS_INVALID');
  }
  segments.at(-1)!.text = '好<#0.5#>';
  expect(() => checkSegmentedAudio(text + '<#0.5#>', segments, enabled)).toThrow(
    'AUDIO_TEXT_MARKER_INVALID',
  );
});
