/** Official catalog, product labels and English aliases share one age bucket. */
const AGE_GROUPS = [
  { label: '幼年', aliases: ['幼年', '儿童', '孩童', 'child', 'kid', 'children'] },
  { label: '青少年', aliases: ['青少年', '少年', 'teen', 'teenager', 'adolescent', 'youth'] },
  { label: '青年', aliases: ['青年', 'young', 'young adult'] },
  {
    label: '中年',
    aliases: ['中年', 'adult', 'middle aged', 'middle-aged', 'middleage', 'midlife'],
  },
  { label: '老年', aliases: ['老年', 'old', 'elder', 'elderly', 'senior'] },
] as const;

function ageGroup(value: string) {
  const cleaned = value.trim();
  if (!cleaned) return;
  const lowered = cleaned.toLowerCase();
  return AGE_GROUPS.find((group) =>
    group.aliases.some((alias) => alias === cleaned || alias.toLowerCase() === lowered),
  );
}

/** Map a stored or queried age onto the product label; unknown values stay unchanged. */
export function canonicalizeVoiceAge(value: string): string {
  return ageGroup(value)?.label ?? value.trim();
}

/**
 * Expand a list query into stored values that belong to the same age bucket.
 * Unrecognized values stay exact, including the original query spelling.
 */
export function voiceAgeFilterMatch(age: string | undefined): {
  values: string[] | null;
  lowered: string[] | null;
} {
  if (age === undefined) return { values: null, lowered: null };
  const group = ageGroup(age);
  if (!group) return { values: [age], lowered: [] };
  const values = [...new Set([...group.aliases, age.trim()])];
  return { values, lowered: values.map((item) => item.toLowerCase()) };
}

export function canonicalizeVoiceAgeOptions(ages: readonly string[]): string[] {
  return [...new Set(ages.map((age) => canonicalizeVoiceAge(age)))].sort((left, right) =>
    left.localeCompare(right, 'zh'),
  );
}
