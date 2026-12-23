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
const asciiUppercase = /[A-Z]/g;
const MAX_EVIDENCE_CHARACTERS = 240;
const sentenceBoundary = /[。！？；.!?;\r\n]/u;

function asciiLowercase(value: string): string {
  return value.replace(asciiUppercase, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));
}

export function foldSubjectText(value: string): string {
  return asciiLowercase(value.replace(ignoredNameCharacters, ''));
}

function foldedIdentity(kind: SubjectKind, name: string): string {
  return subjectIdentityKey(kind, foldSubjectText(name));
}

function containingSentence(
  source: string,
  start: number,
  end: number,
  limit = MAX_EVIDENCE_CHARACTERS,
): string {
  let left = start;
  let right = end;
  while (left > Math.max(0, start - limit * 2) && !sentenceBoundary.test(source.charAt(left - 1)))
    left--;
  while (right < Math.min(source.length, end + limit * 2)) {
    if (sentenceBoundary.test(source.charAt(right++))) break;
  }
  while (/['"’”」』）】》〕]/u.test(source.charAt(right))) right++;
  const before = Array.from(source.slice(left, start).trimStart()).slice(-limit);
  const mention = Array.from(source.slice(start, end));
  const after = Array.from(source.slice(end, right).trimEnd()).slice(0, limit);
  const sentence = [...before, ...mention, ...after];
  const offset = Math.max(
    0,
    Math.min(before.length - Math.floor((limit - mention.length) / 2), sentence.length - limit),
  );
  return sentence
    .slice(offset, offset + limit)
    .join('')
    .trim();
}

/** Searches a folded episode once, with its original offsets retained for source quotes. */
function episodeEvidence(source: string, labels: Iterable<string>) {
  const offsets = new Uint32Array(source.length);
  const runs: string[] = [];
  let cursor = 0;
  for (const { 0: run, index } of source.matchAll(/[^·•・\s]+/gu)) {
    runs.push(asciiLowercase(run));
    for (let offset = index; offset < index + run.length; offset++) offsets[cursor++] = offset;
  }
  const folded = runs.join('');
  const completeNames = [...new Set(Array.from(labels, foldSubjectText))].filter(Boolean);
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

  function match(name: string, from: number, limit: number, exact?: string, counterpart?: string) {
    if (!name || name.length > MAX_EVIDENCE_CHARACTERS * 2) return -1;
    const bounded = limit < folded.length;
    const window = bounded ? folded.slice(from, limit) : folded;
    const base = bounded ? from : 0;
    for (
      let index = window.indexOf(name, from - base);
      index >= 0;
      index = window.indexOf(name, index + 1)
    ) {
      const at = base + index;
      const end = at + name.length;
      const startOffset = offsets[at]!;
      const endOffset = offsets[end - 1]! + 1;
      const width = endOffset - startOffset;
      if (width > MAX_EVIDENCE_CHARACTERS * 2) continue;
      if (
        atWordBoundary(at, end) &&
        !embedded(name, at, end, counterpart) &&
        (exact === undefined || source.slice(startOffset, endOffset) === exact) &&
        (width <= MAX_EVIDENCE_CHARACTERS ||
          Array.from(source.slice(startOffset, endOffset)).length <= MAX_EVIDENCE_CHARACTERS)
      )
        return at;
    }
    return -1;
  }

  function originalSpan(length: number, at: number) {
    const from = offsets[at]!;
    const to = offsets[at + length - 1]! + 1;
    return { from, to };
  }

  function found(length: number, at: number) {
    const { from, to } = originalSpan(length, at);
    return {
      from,
      to,
      quote: containingSentence(source, from, to),
      spelling: source.slice(from, to),
    };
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
    find(label: string, exact = false, start = 0, end = source.length) {
      const name = foldSubjectText(label);
      const from = start === 0 ? 0 : foldedOffset(start);
      const limit = end === source.length ? folded.length : foldedOffset(end);
      const literal = exact ? label : undefined;
      const inside = match(name, from, limit, literal);
      const at =
        inside < 0 && (from > 0 || limit < folded.length)
          ? match(name, 0, folded.length, literal)
          : inside;
      return at >= 0 ? found(name.length, at) : undefined;
    },
    hasExact(label: string, { from, to }: ReturnType<typeof originalSpan>) {
      return match(foldSubjectText(label), foldedOffset(from), foldedOffset(to), label) >= 0;
    },
    *mentions(label: string, exact: boolean) {
      const name = foldSubjectText(label);
      const literal = exact ? label : undefined;
      for (
        let at = match(name, 0, folded.length, literal);
        at >= 0;
        at = match(name, at + name.length, folded.length, literal)
      ) {
        yield originalSpan(name.length, at);
      }
    },
    aliasQuote(quote: string, name: string, alias: string) {
      const text = foldSubjectText(quote);
      const foldedName = foldSubjectText(name);
      const foldedAlias = foldSubjectText(alias);
      if (
        text.length < foldedName.length + foldedAlias.length ||
        !text.includes(foldedName) ||
        !text.includes(foldedAlias)
      )
        return undefined;
      // A second repeated occurrence cannot turn a substring of the counterpart into a name.
      const literal = quote.trim();
      let foldedProof: { quote: string; nameSpelling: string; spelling: string } | undefined;
      for (let at = folded.indexOf(text); at >= 0; at = folded.indexOf(text, at + 1)) {
        const end = at + text.length;
        let nameAt = match(foldedName, at, end, undefined, foldedAlias);
        let aliasAt =
          nameAt < 0
            ? -1
            : match(foldedAlias, nameAt + foldedName.length, end, undefined, foldedName);
        if (aliasAt < 0) {
          aliasAt = match(foldedAlias, at, end, undefined, foldedName);
          if (aliasAt < 0) continue;
          nameAt = match(foldedName, aliasAt + foldedAlias.length, end, undefined, foldedAlias);
          if (nameAt < 0) continue;
        }
        const nameProof = found(foldedName.length, nameAt);
        const aliasSpan = originalSpan(foldedAlias.length, aliasAt);
        const proof = {
          quote: nameProof.quote,
          nameSpelling: nameProof.spelling,
          spelling: source.slice(aliasSpan.from, aliasSpan.to),
        };
        if (source.slice(offsets[at]!, offsets[end - 1]! + 1) === literal) return proof;
        foldedProof ??= proof;
      }
      return foldedProof;
    },
  };
}

export function namedDiscoveryTarget(
  names: ReadonlyMap<string, Name>,
  allowed: Pick<ReadonlySet<string>, 'has'> = names,
) {
  const byName = new Map<string, string | null>();
  for (const [identity, subject] of names) {
    const name = subjectNameKey(subject.name);
    byName.set(name, byName.has(name) ? null : identity);
  }
  return (name: string, kind?: unknown) => {
    if (kind !== undefined) {
      if (kind !== 'character' && kind !== 'scene' && kind !== 'prop') return undefined;
      const direct = subjectIdentityKey(kind, name);
      if (allowed.has(direct)) return names.get(direct);
    }
    const unique = byName.get(subjectNameKey(name));
    return unique && allowed.has(unique) ? names.get(unique) : undefined;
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

  const evidence = episodeEvidence(source.text, labels);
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
  const sharedFoldedName = ({ kind, name }: Name) =>
    (owners.get(foldedIdentity(kind, name))?.size ?? 0) > 1;
  return {
    local,
    invalidRosterName,
    excerptNames: { labels, owners },
    mentionQuote(subject: Name, mention: string, start: number, end: number) {
      const exact = evidence.find(mention, true, start, end);
      if (
        sharedFoldedName(subject) &&
        foldSubjectText(mention).includes(foldSubjectText(subject.name))
      )
        return exact && evidence.hasExact(subject.name, exact) ? exact : undefined;
      return exact ?? evidence.find(mention, false, start, end);
    },
    aliasQuote(subject: Name, alias: string, quote: string) {
      const proof = evidence.aliasQuote(quote, subject.name, alias);
      if (proof && (!sharedFoldedName(subject) || proof.nameSpelling === subject.name))
        return proof;
      return undefined;
    },
    names,
    targets: namedDiscoveryTarget(names, new Set([...pending, ...unlisted].map(([key]) => key))),
    addedTarget(kind: SubjectKind, name: string) {
      const key = subjectIdentityKey(kind, name);
      const exact = names.get(key) ?? indexed.aliases.get(key);
      if (exact !== undefined) return exact;
      const group = owners.get(foldedIdentity(kind, name));
      if (group === undefined) return undefined;
      if (group.size > 1) return evidence.find(name, true) === undefined ? null : undefined;
      return group.values().next().value;
    },
    listed: pending.map(([, subject]) => subject),
    known: unlisted.map(([, subject]) => subject),
    matched: [...local.values()].map(({ subject }) => subject),
  };
}

const CARD_EXCERPT_CHARACTERS = 200;
const CARD_EXCERPTS_PER_EPISODE = 4;
const SCENE_DESCRIPTION_CHARACTERS = 180;
const explicitSceneHeading =
  /^(?:#|场景\s*[:：]|第\s*[\d〇零一二三四五六七八九十百两]+\s*场|\d+\s*[-—–]\s*\d+|(?:INT(?:\.?\/EXT)?|EXT(?:\.?\/INT)?|I\/E)\.)/iu;
const castLine = /^(?:出场人物|出场|人物)\s*[:：]/u;
const dialogueLine = /^[^\s:：。！？]+(?:[ \t]+[^\s:：。！？]+)*[ \t]*[:：]/u;

function shortLine(text: string, limit: number) {
  return text.length <= limit || (text.length <= limit * 2 && Array.from(text).length <= limit);
}

function excerptPrefix(text: string, limit: number) {
  return Array.from(text.slice(0, limit * 2))
    .slice(0, limit)
    .join('')
    .trimEnd();
}

function scriptLines(source: string) {
  return Array.from(source.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/gu), (match) => ({
    start: match.index,
    end: match.index + match[1]!.length,
    text: match[1]!.trim(),
  }));
}

function scriptLineAt(lines: ReturnType<typeof scriptLines>, offset: number) {
  let left = 0;
  let right = lines.length - 1;
  while (left < right) {
    const middle = (left + right + 1) >>> 1;
    if (lines[middle]!.start <= offset) left = middle;
    else right = middle - 1;
  }
  return left;
}

function sceneCardExcerpt(
  lines: ReturnType<typeof scriptLines>,
  lineIndex: number,
  sceneNames: ReadonlySet<string>,
) {
  const heading = lines[lineIndex]!.text;
  if (!explicitSceneHeading.test(heading) && (!shortLine(heading, 40) || /[。！？]/u.test(heading)))
    return undefined;

  let next = lineIndex + 1;
  while (lines[next]?.text === '') next++;
  if (castLine.test(lines[next]?.text ?? '')) {
    next++;
    while (lines[next]?.text === '') next++;
  }

  const header = excerptPrefix(heading, CARD_EXCERPT_CHARACTERS);
  const excerpt = [header];
  let remaining = Math.min(
    SCENE_DESCRIPTION_CHARACTERS,
    CARD_EXCERPT_CHARACTERS - Array.from(header).length - 1,
  );
  for (let line = lines[next]?.text; remaining > 0 && line; line = lines[++next]?.text) {
    if (
      explicitSceneHeading.test(line) ||
      castLine.test(line) ||
      (shortLine(line, 40) && sceneNames.has(foldedIdentity('scene', line)))
    )
      break;
    const clipped = excerptPrefix(line, remaining);
    excerpt.push(clipped);
    remaining -= Array.from(clipped).length + 1;
  }
  return excerpt.join('\n');
}

function subjectExcerptsInEpisode(
  source: string,
  lines: ReturnType<typeof scriptLines>,
  evidence: ReturnType<typeof episodeEvidence>,
  { kind }: Name,
  keywords: ReadonlySet<string>,
  sceneNames: ReadonlySet<string>,
  owners: ReadonlyMap<string, string | null>,
) {
  const options: { readonly from: number; readonly dialogue: boolean; readonly text: string }[] =
    [];
  for (const keyword of keywords) {
    const actionQuotes = new Set<string>();
    const dialogueQuotes = new Set<string>();
    const exact = owners.get(foldedIdentity(kind, keyword)) === null;
    let priorHeading = -1;
    for (const { from, to } of evidence.mentions(keyword, exact)) {
      const index = scriptLineAt(lines, from);
      const line = lines[index]!;
      const dialogue = kind !== 'scene' && shortLine(line.text, 25) && dialogueLine.test(line.text);
      const quotes = dialogue ? dialogueQuotes : actionQuotes;
      if (quotes.size === CARD_EXCERPTS_PER_EPISODE) continue;
      if (index === priorHeading && to <= line.end) continue;
      const scene =
        kind === 'scene' && to <= line.end ? sceneCardExcerpt(lines, index, sceneNames) : undefined;
      if (scene !== undefined) priorHeading = index;
      const text = scene ?? containingSentence(source, from, to, CARD_EXCERPT_CHARACTERS);
      if (quotes.has(text)) continue;
      quotes.add(text);
      options.push({ from, dialogue, text });
      if (actionQuotes.size === CARD_EXCERPTS_PER_EPISODE) break;
    }
  }
  options.sort((a, b) => Number(a.dialogue) - Number(b.dialogue) || a.from - b.from);
  return [...new Set(options.map(({ text }) => text))].slice(0, CARD_EXCERPTS_PER_EPISODE);
}

/** Read visual context from original episode text separately from durable appearance evidence. */
export function episodeSubjectExcerpts(
  source: string,
  subjects: readonly ExtractedSubject[],
  targets: ReadonlyMap<ExtractedSubject, ReadonlySet<string>>,
  pending: ReadonlySet<ExtractedSubject>,
  roster: ReturnType<typeof prepareSubjectDiscovery>['excerptNames'],
) {
  const selected = [...targets].filter(([subject]) => pending.has(subject));
  if (!selected.length) return [];
  const labels = new Set(roster.labels);
  const sceneNames = new Set<string>();
  const owners = new Map<string, string | null>();
  for (const [key, group] of roster.owners) {
    const prior = group.values().next().value!;
    owners.set(key, group.size === 1 ? subjectIdentityKey(prior.kind, prior.name) : null);
    if (prior.kind === 'scene') sceneNames.add(key);
  }
  const registerOwner = (key: string, identity: string) => {
    const owner = owners.get(key);
    owners.set(key, owner === undefined || owner === identity ? identity : null);
  };
  for (const subject of subjects) {
    const identity = subjectIdentityKey(subject.kind, subject.name);
    for (const label of [subject.name, ...(subject.aliases ?? [])]) {
      const key = foldedIdentity(subject.kind, label);
      registerOwner(key, identity);
      labels.add(label);
      if (subject.kind === 'scene') sceneNames.add(key);
    }
  }
  for (const [{ kind, name }, keywords] of targets) {
    const identity = subjectIdentityKey(kind, name);
    for (const spelling of keywords) registerOwner(foldedIdentity(kind, spelling), identity);
  }
  const lines = scriptLines(source);
  const evidence = episodeEvidence(source, labels);
  return selected.map(
    ([subject, keywords]) =>
      [
        subject,
        subjectExcerptsInEpisode(source, lines, evidence, subject, keywords, sceneNames, owners),
      ] as const,
  );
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

// Budget the receipt only after settlement has applied the complete episode facts.
// Reserve whole rows before spending any bytes on redundant evidence.
export function subjectTaskOutput(
  output: readonly ExtractedSubject[],
): readonly ExtractedSubject[] {
  const rows: ExtractedSubject[] = [];
  let remaining = 512 * 1024 - 2; // Brackets. Charge one comma per row for a strict upper bound.
  for (const {
    kind,
    name,
    description,
    attributes,
    displayPrompt,
    artStyle,
    constraint,
    episodeIds,
  } of output) {
    const row = {
      kind,
      name,
      description,
      attributes,
      displayPrompt,
      artStyle,
      constraint,
      episodeIds,
    };
    remaining -= Buffer.byteLength(JSON.stringify(row)) + 1;
    if (remaining < 0) return rows;
    rows.push(row);
  }
  for (const [index, { appearances }] of output.entries()) {
    if (!appearances?.length) continue;
    const evidence = appearances.map(({ episodeId, facts }) => ({
      episodeId,
      quotes: [...new Set(facts.flatMap(({ evidence }) => evidence))],
    }));
    remaining -= Buffer.byteLength(JSON.stringify(evidence)) + ',"evidence":'.length;
    if (remaining < 0) break;
    rows[index] = { ...rows[index]!, evidence };
  }
  return rows;
}
