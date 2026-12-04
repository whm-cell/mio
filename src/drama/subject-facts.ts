import type {
  SubjectExtractionMetadata,
  SubjectFactFields,
  SubjectRow,
} from './subject-contracts.ts';

const textFields = ['description', 'displayPrompt', 'artStyle', 'constraint'] as const;
const attrKey = (key: string) => `attributes.${key}`;

export function preferredSubjectFacts(facts: readonly SubjectFactFields[]): SubjectFactFields {
  const attributes = new Map<string, string>();
  const result = { description: '', displayPrompt: '', artStyle: '', constraint: '' };
  for (const fields of facts) {
    for (const field of textFields) {
      if (!result[field].trim() && fields[field].trim()) result[field] = fields[field];
    }
    for (const [key, value] of Object.entries(fields.attributes)) {
      if (value.trim() && !attributes.has(key) && attributes.size < 32) attributes.set(key, value);
    }
  }
  return { ...result, attributes: Object.fromEntries(attributes) };
}

/** A direct edit keeps ownership even when it clears a value or removes an attribute. */
export function editedSubjectMetadata(
  prior: SubjectRow,
  next: SubjectFactFields & Pick<SubjectRow, 'name'>,
): SubjectExtractionMetadata {
  const authorship = new Map(Object.entries(prior.extraction.authorship ?? {}));
  for (const field of textFields) {
    if (prior[field] !== next[field]) authorship.set(field, 'editor');
  }
  const keys = new Set([...Object.keys(prior.attributes), ...Object.keys(next.attributes)]);
  for (const key of keys) {
    if (
      Object.hasOwn(prior.attributes, key) !== Object.hasOwn(next.attributes, key) ||
      prior.attributes[key] !== next.attributes[key]
    )
      authorship.set(attrKey(key), 'editor');
  }
  const aliases =
    prior.name === next.name
      ? (prior.extraction.aliases ?? [])
      : [...new Set([...(prior.extraction.aliases ?? []), prior.name])];
  return { aliases, authorship: Object.fromEntries(authorship) };
}

export function acceptSubjectFacts(
  prior: SubjectRow | undefined,
  proposed: SubjectFactFields,
  aliases: readonly string[],
) {
  const authorship = new Map(Object.entries(prior?.extraction.authorship ?? {}));
  const refreshed = (key: string, value: string | undefined, candidate: string | undefined) => {
    const source = authorship.get(key);
    if (source === 'editor' || (value?.trim() && source !== 'model')) return value;
    if (!candidate?.trim()) {
      if (source !== 'model') return value;
      authorship.delete(key);
      return undefined;
    }
    authorship.set(key, 'model');
    return candidate;
  };
  const oldAttributes = new Map(Object.entries(prior?.attributes ?? {}));
  const attributes = new Map<string, string>();
  for (const [name, value] of oldAttributes) {
    const candidate = Object.hasOwn(proposed.attributes, name)
      ? proposed.attributes[name]
      : undefined;
    const next = refreshed(attrKey(name), value, candidate);
    if (next !== undefined) attributes.set(name, next);
  }
  for (const [name, value] of Object.entries(proposed.attributes)) {
    if (attributes.size === 32 || oldAttributes.has(name)) continue;
    const next = refreshed(attrKey(name), undefined, value);
    if (next !== undefined) attributes.set(name, next);
  }
  const fields = {
    description: refreshed('description', prior?.description, proposed.description) ?? '',
    displayPrompt: refreshed('displayPrompt', prior?.displayPrompt, proposed.displayPrompt) ?? '',
    artStyle: refreshed('artStyle', prior?.artStyle, proposed.artStyle) ?? '',
    constraint: refreshed('constraint', prior?.constraint, proposed.constraint) ?? '',
    attributes: Object.fromEntries(attributes),
  };
  return {
    ...fields,
    extraction: {
      aliases: [...new Set([...(prior?.extraction.aliases ?? []), ...aliases])],
      authorship: Object.fromEntries(authorship),
    },
  };
}
