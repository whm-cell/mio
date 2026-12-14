import type { AudioCapabilities } from '../../audio/contracts.ts';

export interface CustomVoiceTemplate {
  readonly name: string;
  readonly driver: 'minimax-tts';
  readonly operation: 'audio.tts';
  readonly vendor: 'custom';
  readonly submitPath: '/t2a_v2';
  readonly editPath: null;
  readonly queryPathTemplate: null;
  readonly voicesPath: '/get_voice';
  readonly paramSpec: AudioCapabilities;
  readonly requestDefaults: Record<string, never>;
  readonly outputSpec: Record<string, never>;
}

export const customVoiceTemplates: readonly CustomVoiceTemplate[] = [
  {
    name: 'MiniMax Voice',
    driver: 'minimax-tts',
    operation: 'audio.tts',
    vendor: 'custom',
    submitPath: '/t2a_v2',
    editPath: null,
    queryPathTemplate: null,
    voicesPath: '/get_voice',
    paramSpec: {
      speed: { min: 0.5, max: 2, default: 1 },
      volume: { min: 0.01, max: 10, default: 1 },
      pitch: { min: -12, max: 12, default: 0 },
      formats: ['mp3', 'wav', 'flac'],
      defaultFormat: 'mp3',
      textMaxCodePoints: 10000,
      textMaxBytes: 81920,
      sampleMaxBytes: 20971520,
      sampleMinSeconds: 10,
      sampleMaxSeconds: 300,
      voiceModify: null,
      emotions: [],
      textMarkers: { pause: false, interjections: [], segmentedEmotion: false },
    },
    requestDefaults: {},
    outputSpec: {},
  },
];

export function findCustomVoiceTemplate(driver: string, operation: string) {
  return customVoiceTemplates.find(
    (item) => item.driver === driver && item.operation === operation,
  );
}
