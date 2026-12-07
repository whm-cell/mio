import type {
  ExtractedSubject,
  KnownSubject,
  SubjectAppearanceFact,
  SubjectFactFields,
  SubjectKind,
  SubjectPromptInput,
  SubjectRoster,
} from './subject-contracts.ts';
import { preferredSubjectFacts } from './subject-facts.ts';

const MAX_SUBJECT_NAME_CHARACTERS = 100;

export function isStorableSubjectName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_SUBJECT_NAME_CHARACTERS * 2 &&
    value.isWellFormed() &&
    !value.includes('\u0000') &&
    value.trim().length > 0 &&
    Array.from(value).length <= MAX_SUBJECT_NAME_CHARACTERS
  );
}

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
  for (const { kind, name } of roster?.reviewed ?? []) register(kind, name, true);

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

function wordCharacter(value: string): boolean {
  return (
    value === '_' || (value >= '0' && value <= '9') || value.toLowerCase() !== value.toUpperCase()
  );
}

/** Return the first complete name in the requested span of the original source. */
export function subjectMentionIndex(
  source: string,
  name: string,
  completeNames: readonly string[],
  from = 0,
  limit = source.length,
): number {
  for (
    let at = source.indexOf(name, from);
    at >= 0 && at + name.length <= limit;
    at = source.indexOf(name, at + 1)
  ) {
    const end = at + name.length;
    if (
      (wordCharacter(name.charAt(0)) && wordCharacter(source.charAt(at - 1))) ||
      (wordCharacter(name.charAt(name.length - 1)) && wordCharacter(source.charAt(end)))
    )
      continue;
    const embedded = completeNames.some(
      (longer) =>
        longer.length > name.length &&
        source.slice(Math.max(0, end - longer.length), at + longer.length).includes(longer),
    );
    if (!embedded) return at;
  }
  return -1;
}

function reviewedSubjectFacts(entry?: SubjectRoster['reviewed'][number]): SubjectFactFields {
  return {
    description: entry?.description ?? '',
    attributes: entry?.displayRole && entry.kind === 'character' ? { role: entry.displayRole } : {},
    displayPrompt: '',
    artStyle: '',
    constraint: '',
  };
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
      ...preferredSubjectFacts([...rows, reviewedSubjectFacts(reviewed.get(group))]),
      name: group.name,
      aliases: [...group.entries.values()].filter(
        (name) => name !== group.name && groupOf({ kind: rows[0]!.kind, name }) === group,
      ),
      episodeIds: [...new Set(rows.flatMap((row) => row.episodeIds))],
      appearances: Array.from(appearances, ([episodeId, facts]) => ({ episodeId, facts })),
    };
  });
}

const ignoredNameCharacters = /[·•・\s]+/gu;
const MAX_EVIDENCE_CHARACTERS = 240;
const sentenceBoundary = /[。！？；.!?;\r\n]/u;

export function foldSubjectText(value: string): string {
  return value.replace(ignoredNameCharacters, '');
}

function foldedIdentity(kind: SubjectKind, name: string): string {
  return subjectIdentityKey(kind, foldSubjectText(name));
}

function containingSentence(source: string, start: number, end: number): string {
  let left = start;
  let right = end;
  while (
    left > Math.max(0, start - MAX_EVIDENCE_CHARACTERS * 2) &&
    !sentenceBoundary.test(source.charAt(left - 1))
  )
    left--;
  while (right < Math.min(source.length, end + MAX_EVIDENCE_CHARACTERS * 2)) {
    if (sentenceBoundary.test(source.charAt(right++))) break;
  }
  while (/['"’”」』）】》〕]/u.test(source.charAt(right))) right++;
  const before = Array.from(source.slice(left, start).trimStart()).slice(-MAX_EVIDENCE_CHARACTERS);
  const mention = Array.from(source.slice(start, end));
  const after = Array.from(source.slice(end, right).trimEnd()).slice(0, MAX_EVIDENCE_CHARACTERS);
  const sentence = [...before, ...mention, ...after];
  const offset = Math.max(
    0,
    Math.min(
      before.length - Math.floor((MAX_EVIDENCE_CHARACTERS - mention.length) / 2),
      sentence.length - MAX_EVIDENCE_CHARACTERS,
    ),
  );
  return sentence
    .slice(offset, offset + MAX_EVIDENCE_CHARACTERS)
    .join('')
    .trim();
}

/** Searches a folded episode once, with its original offsets retained for source quotes. */
function episodeEvidence(source: string, labels: readonly string[]) {
  const offsets = new Uint32Array(source.length);
  const runs: string[] = [];
  let cursor = 0;
  for (const { 0: run, index } of source.matchAll(/[^·•・\s]+/gu)) {
    runs.push(run);
    for (let offset = index; offset < index + run.length; offset++) offsets[cursor++] = offset;
  }
  const folded = runs.join('');
  const completeNames = [...new Set(labels.map(foldSubjectText))].filter(Boolean);
  const longerNames = new Map<string, readonly string[]>();

  function adjacentWord(offset: number, step: -1 | 1): boolean {
    while (/[·•・]/u.test(source.charAt(offset))) offset += step;
    return wordCharacter(source.charAt(offset));
  }

  function atWordBoundary(start: number, end: number): boolean {
    return (
      !(wordCharacter(folded.charAt(start)) && adjacentWord(offsets[start]! - 1, -1)) &&
      !(wordCharacter(folded.charAt(end - 1)) && adjacentWord(offsets[end - 1]! + 1, 1))
    );
  }

  function coveredByCompleteName(label: string, start: number, end: number) {
    const from = Math.max(0, end - label.length);
    const window = folded.slice(from, start + label.length);
    for (let at = window.indexOf(label); at >= 0; at = window.indexOf(label, at + 1)) {
      if (atWordBoundary(from + at, from + at + label.length)) return true;
    }
    return false;
  }

  function embedded(name: string, start: number, end: number, counterpart?: string) {
    if (
      counterpart !== undefined &&
      counterpart.length > name.length &&
      counterpart.includes(name) &&
      coveredByCompleteName(counterpart, start, end)
    )
      return true;
    let longer = longerNames.get(name);
    if (longer === undefined) {
      longer = completeNames.filter((label) => label.length > name.length && label.includes(name));
      longerNames.set(name, longer);
    }
    return longer.some((label) => coveredByCompleteName(label, start, end));
  }

  function match(
    label: string,
    from: number,
    limit: number,
    {
      exact = false,
      anchor,
      counterpart,
    }: {
      readonly exact?: boolean;
      readonly anchor?: string;
      readonly counterpart?: string;
    } = {},
  ) {
    const name = foldSubjectText(label);
    if (!name || name.length > MAX_EVIDENCE_CHARACTERS * 2) return -1;
    const window = folded.slice(from, limit);
    for (
      let cursor = window.indexOf(name);
      cursor >= 0;
      cursor = window.indexOf(name, cursor + 1)
    ) {
      const at = from + cursor;
      const end = at + name.length;
      const startOffset = offsets[at]!;
      const endOffset = offsets[end - 1]! + 1;
      const width = endOffset - startOffset;
      if (width > MAX_EVIDENCE_CHARACTERS * 2) continue;
      if (
        atWordBoundary(at, end) &&
        !embedded(name, at, end, counterpart) &&
        (!exact || source.slice(startOffset, endOffset) === label) &&
        (width <= MAX_EVIDENCE_CHARACTERS ||
          Array.from(source.slice(startOffset, endOffset)).length <= MAX_EVIDENCE_CHARACTERS) &&
        (anchor === undefined || match(anchor, at, end, { exact: true }) >= 0)
      )
        return at;
    }
    return -1;
  }

  function found(label: string, at: number) {
    const from = offsets[at]!;
    const to = offsets[at + foldSubjectText(label).length - 1]! + 1;
    return { quote: containingSentence(source, from, to), spelling: source.slice(from, to) };
  }

  function foldedOffset(originalOffset: number) {
    let left = 0;
    let right = cursor;
    while (left < right) {
      const pivot = (left + right) >>> 1;
      if (offsets[pivot]! < originalOffset) left = pivot + 1;
      else right = pivot;
    }
    return left;
  }

  return {
    find(label: string, exact = false, start = 0, end = source.length, anchor?: string) {
      const from = start === 0 ? 0 : foldedOffset(start);
      const limit = end === source.length ? folded.length : foldedOffset(end);
      const options = anchor === undefined ? { exact } : { exact, anchor };
      const inside = match(label, from, limit, options);
      const at =
        inside < 0 && (from > 0 || limit < folded.length)
          ? match(label, 0, folded.length, options)
          : inside;
      return at >= 0 ? found(label, at) : undefined;
    },
    aliasQuote(quote: string, name: string, alias: string, exactName: boolean) {
      const text = foldSubjectText(quote);
      const foldedName = foldSubjectText(name);
      const foldedAlias = foldSubjectText(alias);
      if (
        text.length < foldedName.length + foldedAlias.length ||
        !text.includes(foldedName) ||
        !text.includes(foldedAlias)
      )
        return undefined;
      const aliasProof = (nameAt: number, aliasAt: number) => ({
        quote: found(name, nameAt).quote,
        spelling: found(alias, aliasAt).spelling,
      });
      // A second repeated occurrence cannot turn a substring of the counterpart into a name.
      const nameOptions = { exact: exactName, counterpart: foldedAlias };
      for (const exactAlias of [true, false]) {
        const aliasOptions = { exact: exactAlias, counterpart: foldedName };
        for (let at = folded.indexOf(text); at >= 0; at = folded.indexOf(text, at + 1)) {
          const end = at + text.length;
          const nameAt = match(name, at, end, nameOptions);
          if (nameAt >= 0) {
            const afterName = match(alias, nameAt + foldedName.length, end, aliasOptions);
            if (afterName >= 0) return aliasProof(nameAt, afterName);
          }
          const aliasAt = match(alias, at, end, aliasOptions);
          if (aliasAt < 0) continue;
          const afterAlias = match(name, aliasAt + foldedAlias.length, end, nameOptions);
          if (afterAlias >= 0) return aliasProof(afterAlias, aliasAt);
        }
      }
      return undefined;
    },
  };
}

export function namedDiscoveryTarget(names: readonly Name[]) {
  const exact = new Map<string, Name | null>();
  const folded = new Map<string, Name | null>();
  for (const subject of names) {
    for (const [index, key] of [
      [exact, subjectNameKey(subject.name)],
      [folded, foldSubjectText(subject.name)],
    ] as const) {
      const prior = index.get(key);
      index.set(key, prior === undefined || prior === subject ? subject : null);
    }
  }
  return (name: string) => {
    const direct = exact.get(subjectNameKey(name));
    return direct === undefined ? folded.get(foldSubjectText(name)) : direct;
  };
}

export function prepareSubjectDiscovery(source: SubjectPromptInput) {
  const roster = source.roster ?? { known: [], reviewed: [], listed: [] };
  let invalidRosterName = false;
  const storable = ({ name }: Name) => {
    const valid = isStorableSubjectName(name) && foldSubjectText(name).length > 0;
    if (!valid) invalidRosterName = true;
    return valid;
  };
  const stored = roster.known.filter(storable);
  const indexed = indexSubjectNames(stored);
  const known = new Map<string, Name>(indexed.exact);
  for (const entry of roster.reviewed.filter(storable)) {
    const key = subjectIdentityKey(entry.kind, entry.name);
    if (!known.has(key) && !indexed.aliases.get(key)) known.set(key, entry);
  }
  const listed = new Map<string, Name>();
  for (const entry of roster.listed.filter(storable)) {
    const key = subjectIdentityKey(entry.kind, entry.name);
    const target = known.get(key) ?? indexed.aliases.get(key) ?? entry;
    listed.set(subjectIdentityKey(target.kind, target.name), target);
  }
  const names = new Map([...known, ...listed]);
  const owners = new Map<string, Set<Name>>();
  const labels = new Set([...roster.listed, ...roster.reviewed].map(({ name }) => name));
  const register = (subject: Name, label: string) => {
    labels.add(label);
    const key = foldedIdentity(subject.kind, label);
    const group = owners.get(key);
    if (group) group.add(subject);
    else owners.set(key, new Set([subject]));
  };
  for (const entry of names.values()) register(entry, entry.name);
  for (const entry of stored)
    for (const alias of entry.aliases)
      if (indexed.aliases.get(subjectIdentityKey(entry.kind, alias)) === entry)
        register(entry, alias);

  const evidence = episodeEvidence(source.text, [...labels]);
  const local = new Map<string, { subject: Name; quote: string }>();
  for (const [key, entry] of names) {
    if (!listed.has(key) && !indexed.exact.has(key)) continue;
    const { kind, name } = entry;
    const found =
      evidence.find(name, true) ??
      (owners.get(foldedIdentity(kind, name))?.size === 1 ? evidence.find(name) : undefined);
    let quote = found;
    for (const alias of indexed.exact.get(key)?.aliases ?? []) {
      if (quote !== undefined) break;
      if (indexed.aliases.get(subjectIdentityKey(kind, alias)) === entry) {
        quote =
          evidence.find(alias, true) ??
          (owners.get(foldedIdentity(kind, alias))?.size === 1 ? evidence.find(alias) : undefined);
      }
    }
    if (quote !== undefined) local.set(key, { subject: entry, quote: quote.quote });
  }
  const unlisted = [...known].filter(([key]) => !listed.has(key) && !local.has(key));
  const pending = [...listed].filter(([key]) => !local.has(key));
  const requiresExactName = ({ kind, name }: Name) =>
    (owners.get(foldedIdentity(kind, name))?.size ?? 0) > 1;
  return {
    local,
    invalidRosterName,
    mentionQuote(subject: Name, mention: string, start: number, end: number) {
      if (
        requiresExactName(subject) &&
        foldSubjectText(mention).includes(foldSubjectText(subject.name))
      )
        return evidence.find(mention, false, start, end, subject.name);
      return evidence.find(mention, true, start, end) ?? evidence.find(mention, false, start, end);
    },
    aliasQuote(subject: Name, alias: string, quote: string) {
      return evidence.aliasQuote(quote, subject.name, alias, requiresExactName(subject));
    },
    names,
    targets: namedDiscoveryTarget([...pending, ...unlisted].map(([, entry]) => entry)),
    addedTarget(kind: SubjectKind, name: string) {
      const key = subjectIdentityKey(kind, name);
      const exact = names.get(key) ?? indexed.aliases.get(key);
      if (exact !== undefined) return exact;
      const group = owners.get(foldedIdentity(kind, name));
      if (group === undefined) return undefined;
      if (group.size > 1) return evidence.find(name, true) === undefined ? null : undefined;
      const owner = group.values().next().value!;
      // A literal name can name a separate subject when the episode also has the known spelling.
      return evidence.find(name, true) && evidence.find(owner.name, true) ? undefined : owner;
    },
    listed: [...new Set(pending.map(([, { name }]) => name))],
    known: [...new Set(unlisted.map(([, { name }]) => name))],
    matched: [...new Set([...local.values()].map(({ subject }) => subject.name))],
  };
}

export function subjectAppearance(
  { kind, name }: Name,
  episodeId: string,
  quote: string,
  aliases?: readonly string[],
): ExtractedSubject {
  const fields = reviewedSubjectFacts();
  return {
    kind,
    name,
    ...fields,
    ...(aliases === undefined ? {} : { aliases }),
    episodeIds: [episodeId],
    appearances: [{ episodeId, facts: [{ ...fields, evidence: [quote] }] }],
  };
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
