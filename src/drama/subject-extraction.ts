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
  const folded = name.normalize('NFKC').toLowerCase();
  return folded.replace(/[^\p{L}\p{N}_]/gu, '') || folded;
}

export function subjectIdentityKey(kind: SubjectKind, name: string): string {
  return `${kind}:${subjectNameKey(name)}`;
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
  const distinct = new Set<string>();
  for (const entries of [roster?.known ?? [], roster?.reviewed ?? [], ...parts]) {
    const exact = new Map<string, string>();
    for (const { kind, name } of entries) {
      const key = subjectIdentityKey(kind, name);
      const previous = exact.get(key);
      if (previous !== undefined && previous !== name) distinct.add(key);
      exact.set(key, name);
    }
  }
  const keyOf = ({ kind, name }: Name) => {
    const key = subjectIdentityKey(kind, name);
    return distinct.has(key) ? `${key}/${name}` : key;
  };
  const groups = new Map<string, NameGroup>();
  const register = (kind: SubjectKind, name: string, anchored: boolean) => {
    const key = keyOf({ kind, name });
    const group = groups.get(key) ?? { name, entries: new Map([[key, name]]), anchored };
    groups.set(key, group);
    return group;
  };
  const link = ({ kind, name, aliases }: KnownSubject) => {
    for (const alias of aliases) {
      const left = register(kind, name, false);
      const right = register(kind, alias, false);
      if (left === right || (left.anchored && right.anchored)) continue;
      const [primary, secondary] = right.anchored ? [right, left] : [left, right];
      for (const [key, label] of secondary.entries) {
        primary.entries.set(key, label);
        groups.set(key, primary);
      }
    }
  };
  for (const known of roster?.known ?? []) register(known.kind, known.name, true);
  for (const known of roster?.known ?? []) link(known);
  for (const reviewed of roster?.reviewed ?? [])
    register(reviewed.kind, reviewed.name, true).name = reviewed.name;
  for (const part of parts) {
    for (const row of part) {
      register(row.kind, row.name, false);
      if (row.aliases?.length) link({ ...row, aliases: row.aliases });
    }
  }
  return (entry: Name) => groups.get(keyOf(entry));
}

export function proofNames(
  input: SubjectPromptInput,
  kind: SubjectKind,
  name: string,
): readonly string[] {
  const roster = input.roster;
  if (!roster) return [name];
  const key = subjectIdentityKey(kind, name);
  const registered = roster.known.find(
    (row) =>
      row.kind === kind &&
      [row.name, ...row.aliases].some((label) => subjectIdentityKey(kind, label) === key),
  );
  const names = registered ? [name, registered.name, ...registered.aliases] : [name];
  const keys = new Set(names.map(subjectNameKey));
  for (const item of roster.reviewed) {
    if (item.kind === kind && keys.has(subjectNameKey(item.name))) names.push(item.name);
  }
  return names;
}

export function sourceMentionsSubject(quote: string, name: string): boolean {
  const label = name.normalize('NFKC').toLowerCase();
  const source = quote.normalize('NFKC').toLowerCase();
  if (!/^[a-z0-9_]+$/u.test(label)) return source.includes(label);
  return source.split(/[^a-z0-9_]+/u).includes(label);
}

export function quoteSupportsAlias(quote: string, name: string, alias: string): boolean {
  if (subjectNameKey(name) === subjectNameKey(alias) || !sourceMentionsSubject(quote, name))
    return false;
  const source = quote.normalize('NFKC').toLowerCase();
  const relationship = (left: string, right: string) => {
    const start = source.indexOf(left) + left.length;
    const end = source.indexOf(right, start);
    if (end < 0) return false;
    const between = source.slice(start, end).trim();
    if (
      between === '(' &&
      source
        .slice(end + right.length)
        .trimStart()
        .startsWith(')')
    )
      return true;
    const connector = between.replace(/[^\p{L}\p{N}]/gu, '');
    return /^(?:也就是|也叫|又叫|又名|别名(?:是|为)?|绰号(?:是|为)?|外号(?:是|为)?|昵称(?:是|为)?|简称|人称|被称作|化名|aka|alsoknownas|nicknamed)$/u.test(
      connector,
    );
  };
  const canonical = name.normalize('NFKC').toLowerCase();
  const other = alias.normalize('NFKC').toLowerCase();
  return (
    sourceMentionsSubject(quote, alias) &&
    (relationship(canonical, other) || relationship(other, canonical))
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
  for (const { kind, name } of source.roster.listed) {
    const group = groupOf({ kind, name });
    if (group && seen.has(group)) continue;
    const quote = proofNames(source, kind, name).find(
      (label) => source.text.includes(label) && sourceMentionsSubject(source.text, label),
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
    const group = groupOf(row)!;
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
      aliases: [...group.entries.values()].filter((label) => label !== group.name),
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
