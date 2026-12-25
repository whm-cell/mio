import { expect, it } from 'vitest';
import {
  canonicalizeVoiceAge,
  canonicalizeVoiceAgeOptions,
  voiceAgeFilterMatch,
} from '../../src/audio/voices/age.ts';

it('maps child aliases onto the 幼年 bucket and leaves unknown ages exact', () => {
  expect(canonicalizeVoiceAge('儿童')).toBe('幼年');
  expect(canonicalizeVoiceAge('CHILD')).toBe('幼年');
  expect(canonicalizeVoiceAge('青年')).toBe('青年');
  expect(canonicalizeVoiceAge('壮年')).toBe('壮年');
  expect(canonicalizeVoiceAgeOptions(['儿童', '幼年', '青年', 'old', '壮年']).sort()).toEqual(
    ['幼年', '壮年', '青年', '老年'].sort(),
  );

  const child = voiceAgeFilterMatch('幼年');
  expect(child.values).toEqual(expect.arrayContaining(['幼年', '儿童', 'child']));
  expect(child.lowered).toEqual(expect.arrayContaining(['child', 'children']));
  expect(child.values).not.toEqual(expect.arrayContaining(['老年', '青年', 'old', 'young']));

  expect(voiceAgeFilterMatch('壮年')).toEqual({ values: ['壮年'], lowered: [] });
  expect(voiceAgeFilterMatch(undefined)).toEqual({ values: null, lowered: null });
});
