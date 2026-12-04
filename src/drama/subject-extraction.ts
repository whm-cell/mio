import type {
  ExtractedSubject,
  KnownSubject,
  SubjectAppearanceFact,
  SubjectKind,
  SubjectPromptInput,
  SubjectRoster,
} from './subject-contracts.ts';
import { preferredSubjectFacts } from './subject-facts.ts';

export function subjectNameKey(name: string): string {
  return name.normalize('NFC');
}

export function subjectIdentityKey(kind: SubjectKind, name: string): string {
  return `${kind}:${subjectNameKey(name)}`;
}

/** Complete names outrank all alternate spellings. A shared alias resolves to no subject. */
export function indexSubjectNames<T extends KnownSubject>(subjects: readonly T[]) {
  const exact = new Map(
    subjects.map((subject) => [subjectIdentityKey(subject.kind, subject.name), subject]),
  );
  const aliases = new Map<string, T | null>();
  for (const subject of subjects) {
    for (const alias of subject.aliases) {
      const key = subjectIdentityKey(subject.kind, alias);
      if (exact.has(key)) continue;
      const prior = aliases.get(key);
      aliases.set(key, prior === undefined || prior === subject ? subject : null);
    }
  }
  return { exact, aliases };
}

interface NameGroup {
  readonly entries: Map<string, string>;
  name: string;
  readonly anchored: boolean;
}

type Name = Pick<KnownSubject, 'kind' | 'name'>;

function identityGroups(
  roster: SubjectRoster | undefined,
  parts: readonly (readonly ExtractedSubject[])[],
) {
  const groups = new Map<string, NameGroup>();
  const register = (kind: SubjectKind, name: string, anchored: boolean) => {
    const key = subjectIdentityKey(kind, name);
    const group = groups.get(key) ?? { name, entries: new Map([[key, name]]), anchored };
    groups.set(key, group);
    return group;
  };
  const frozen = indexSubjectNames(roster?.known ?? []);
  const completeKeys = new Set([
    ...frozen.exact.keys(),
    ...(roster?.reviewed ?? []).map(({ kind, name }) => subjectIdentityKey(kind, name)),
  ]);
  const ambiguous = new Set<string>();
  for (const { kind, name } of frozen.exact.values()) register(kind, name, true);
  for (const [key, owner] of frozen.aliases) {
    if (owner === null) {
      ambiguous.add(key);
      continue;
    }
    const group = register(owner.kind, owner.name, true);
    const alias = owner.aliases.find((label) => subjectIdentityKey(owner.kind, label) === key)!;
    groups.set(key, group);
    group.entries.set(key, alias);
  }
  for (const reviewed of roster?.reviewed ?? [])
    register(reviewed.kind, reviewed.name, true).name = reviewed.name;

  const claims = new Map(
    Array.from(frozen.aliases, ([key, owner]) => [
      key,
      owner === null ? undefined : groups.get(key),
    ]),
  );
  const rows = parts.flat();
  for (const row of rows) {
    const group = register(row.kind, row.name, false);
    for (const alias of row.aliases ?? []) {
      const key = subjectIdentityKey(row.kind, alias);
      const prior = claims.get(key);
      if (prior !== undefined && prior !== group) ambiguous.add(key);
      claims.set(key, group);
    }
  }
  for (const row of rows) {
    const ownerKey = subjectIdentityKey(row.kind, row.name);
    if (ambiguous.has(ownerKey) && !completeKeys.has(ownerKey)) continue;
    for (const alias of row.aliases ?? []) {
      const key = subjectIdentityKey(row.kind, alias);
      if (ambiguous.has(key)) continue;
      const left = register(row.kind, row.name, false);
      const right = register(row.kind, alias, false);
      if (left === right || (left.anchored && right.anchored)) continue;
      const name = right.anchored ? right.name : left.name;
      const [primary, secondary] =
        right.anchored || (!left.anchored && right.entries.size > left.entries.size)
          ? [right, left]
          : [left, right];
      primary.name = name;
      for (const [entry, label] of secondary.entries) {
        primary.entries.set(entry, label);
        groups.set(entry, primary);
      }
    }
  }
  return ({ kind, name }: Name) => {
    const key = subjectIdentityKey(kind, name);
    const group = groups.get(key);
    return ambiguous.has(key) && !completeKeys.has(key) ? undefined : group;
  };
}

export function proofNames(
  input: SubjectPromptInput,
  kind: SubjectKind,
  name: string,
): readonly string[] {
  const roster = input.roster;
  if (!roster) return [name];
  const index = indexSubjectNames(roster.known);
  const key = subjectIdentityKey(kind, name);
  const known = index.exact.get(key) ?? index.aliases.get(key);
  if (!known) {
    const reviewed = roster.reviewed.some(
      (item) => subjectIdentityKey(item.kind, item.name) === key,
    );
    return known === null && !reviewed ? [] : [name];
  }
  return [
    known.name,
    ...known.aliases.filter(
      (label) => index.aliases.get(subjectIdentityKey(kind, label)) === known,
    ),
  ];
}

const wordSegments = new Intl.Segmenter('zh', { granularity: 'word' });
const narrativeFollowers = new Set(
  '的地得了着过在有说问答叫喊看望听提拿抱持戴披穿换脱追跑走停站坐等请来去回出入登拾捡放递搬开关推拉拍碰是一把被给向从将为对同和与及或且也又就正未已皆都再仍可会要能想不没却依',
);
const singleHan = /^\p{Script=Han}$/u;
const rightNameJoiner = /^[-'’·][\p{L}\p{N}]/u;
const leftNameJoiner = /[\p{L}\p{N}][-'’·]$/u;

/** Whether a known label occupies a complete name at this occurrence in the prose. */
export function subjectNameBoundary(source: string, start: number, end: number): boolean {
  const windowStart = Math.max(0, start - 24);
  const window = source.slice(windowStart, end + 24).toWellFormed();
  const segments = wordSegments.segment(window);
  const left = start - windowStart;
  const right = end - windowStart;
  if (segments.containing(left)?.index !== left) return false;
  if (right < window.length && segments.containing(right)?.index !== right) return false;
  if (rightNameJoiner.test(window.slice(right)) || leftNameJoiner.test(window.slice(0, left)))
    return false;
  const next = segments.containing(right)?.segment ?? '';
  // An unmarked, adjacent Han character can be the remainder of a longer name.
  return !singleHan.test(next) || narrativeFollowers.has(next);
}

export function sourceMentionsSubject(
  source: string,
  name: string,
  quote = source,
  completeNames: readonly string[] = [],
): boolean {
  if (!name || !quote) return false;
  for (let start = source.indexOf(quote); start >= 0; start = source.indexOf(quote, start + 1)) {
    const limit = start + quote.length;
    for (
      let at = source.indexOf(name, start);
      at >= 0 && at + name.length <= limit;
      at = source.indexOf(name, at + 1)
    ) {
      const end = at + name.length;
      const embedded = completeNames.some((label) => {
        if (label.length <= name.length) return false;
        const offset = label.indexOf(name);
        return offset >= 0 && at >= offset && source.startsWith(label, at - offset);
      });
      if (!embedded && subjectNameBoundary(source, at, end)) return true;
    }
  }
  return false;
}

export function quoteSupportsAlias(quote: string, name: string, alias: string): boolean {
  if (subjectNameKey(name) === subjectNameKey(alias) || !sourceMentionsSubject(quote, name))
    return false;
  const source = quote;
  const relationship = (left: string, right: string) => {
    const start = source.indexOf(left) + left.length;
    const end = source.indexOf(right, start);
    if (end < 0) return false;
    const between = source.slice(start, end).trim();
    if (/^[（(]$/u.test(between) && /^[）)]/u.test(source.slice(end + right.length).trimStart()))
      return true;
    const connector = between.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
    return /^(?:也就是|也叫|又叫|又名|别名(?:是|为)?|绰号(?:是|为)?|外号(?:是|为)?|昵称(?:是|为)?|简称|人称|被称作|化名|aka|alsoknownas|nicknamed)$/u.test(
      connector,
    );
  };
  return (
    sourceMentionsSubject(quote, alias) && (relationship(name, alias) || relationship(alias, name))
  );
}

function reviewedFacts(entry: SubjectRoster['reviewed'][number] | undefined) {
  return {
    description: entry?.description ?? '',
    attributes: entry?.displayRole && entry.kind === 'character' ? { role: entry.displayRole } : {},
    displayPrompt: '',
    artStyle: '',
    constraint: '',
  };
}

/** A reviewed appearance can fill a model omission only where its name or established alias is in the text. */
export function completeReviewedSubjects(
  rows: readonly ExtractedSubject[],
  source: SubjectPromptInput,
): readonly ExtractedSubject[] {
  if (!source.roster?.listed.length) return rows;
  const groupOf = identityGroups(source.roster, [rows]);
  const seen = new Set(rows.map((row) => groupOf(row)!));
  const episodeId = source.episodes[0]!.id;
  const additions: ExtractedSubject[] = [];
  const completeNames = [...source.roster.known, ...source.roster.reviewed, ...rows].map(
    ({ name }) => name,
  );
  for (const { kind, name } of source.roster.listed) {
    const group = groupOf({ kind, name });
    if (group && seen.has(group)) continue;
    const quote = proofNames(source, kind, name).find((label) =>
      sourceMentionsSubject(source.text, label, source.text, completeNames),
    );
    if (quote === undefined) continue;
    const canonical = group?.name ?? name;
    const reviewed = source.roster.reviewed.find(
      (entry) => subjectIdentityKey(entry.kind, entry.name) === subjectIdentityKey(kind, canonical),
    );
    const fields = reviewedFacts(reviewed);
    if (group) seen.add(group);
    additions.push({
      kind,
      name: canonical,
      ...fields,
      episodeIds: [episodeId],
      appearances: [{ episodeId, facts: [{ ...fields, evidence: [quote] }] }],
    });
  }
  return [...rows, ...additions];
}

/** Canonical identity is resolved before merging facts, including aliases established in a later chunk. */
export function combineSubjectContributions(
  parts: readonly (readonly ExtractedSubject[])[],
  roster?: SubjectRoster,
): readonly ExtractedSubject[] {
  const groupOf = identityGroups(roster, parts);
  const reviewed = new Map(roster?.reviewed.map((entry) => [groupOf(entry), entry]));
  const contributions = new Map<NameGroup, ExtractedSubject[]>();
  for (const row of parts.flat()) {
    const group = groupOf(row);
    if (group === undefined) continue;
    if (!contributions.has(group)) contributions.set(group, []);
    contributions.get(group)!.push(row);
  }
  return Array.from(contributions.entries(), ([group, rows]) => {
    const appearances = new Map<string, SubjectAppearanceFact[]>();
    for (const row of rows) {
      for (const { episodeId, facts } of row.appearances ?? []) {
        if (!appearances.has(episodeId)) appearances.set(episodeId, []);
        appearances.get(episodeId)!.push(...facts);
      }
    }
    return {
      ...rows[0]!,
      ...preferredSubjectFacts([...rows, reviewedFacts(reviewed.get(group))]),
      name: group.name,
      aliases: [
        ...new Set([...group.entries.values(), ...rows.flatMap(({ aliases }) => aliases ?? [])]),
      ].filter((label) => label !== group.name),
      episodeIds: [...new Set(rows.flatMap((row) => row.episodeIds))],
      appearances: Array.from(appearances, ([episodeId, facts]) => ({ episodeId, facts })),
    };
  });
}

/** Persist the quote index with the task. The episode links own the associated facts. */
export function subjectTaskOutput(
  output: readonly ExtractedSubject[],
): readonly ExtractedSubject[] {
  return output.map(
    ({
      kind,
      name,
      description,
      attributes,
      displayPrompt,
      artStyle,
      constraint,
      episodeIds,
      appearances,
    }) => ({
      kind,
      name,
      description,
      attributes,
      displayPrompt,
      artStyle,
      constraint,
      episodeIds,
      ...(appearances?.length
        ? {
            evidence: appearances.map(({ episodeId, facts }) => ({
              episodeId,
              quotes: [...new Set(facts.flatMap(({ evidence }) => evidence))],
            })),
          }
        : {}),
    }),
  );
}
