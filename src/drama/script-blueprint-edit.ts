import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type {
  BlueprintOperation,
  ScriptBlueprint,
  StructureItem,
  StructureSubject,
} from './script-contracts.ts';

const referenceField = { character: 'characters', scene: 'scenes', prop: 'props' } as const;

export function retainReferencedSubjects(
  structure: Pick<ScriptBlueprint, 'subjects'> & { readonly items: readonly StructureItem[] },
  refreshed: readonly StructureSubject[],
) {
  const used = {
    characters: new Set<string>(),
    scenes: new Set<string>(),
    props: new Set<string>(),
  };
  for (const item of structure.items)
    for (const key of Object.values(referenceField))
      for (const name of item[key]) used[key].add(name);
  const present = new Set(refreshed.map(({ kind, name }) => kind + ':' + name));
  return [
    ...refreshed,
    ...structure.subjects.filter(
      ({ kind, name }) => used[referenceField[kind]].has(name) && !present.has(kind + ':' + name),
    ),
  ];
}

export function editScriptBlueprint(
  blueprint: ScriptBlueprint,
  items: StructureItem[],
  operation: BlueprintOperation,
): ScriptBlueprint {
  if (operation.op === 'updateDesign')
    return { ...blueprint, scriptDesign: { ...blueprint.scriptDesign, ...operation.changes } };

  const subjects = [...blueprint.subjects];
  if (operation.op === 'addSubject') {
    const { subject } = operation;
    if (subjects.some(({ kind, name }) => kind === subject.kind && name === subject.name))
      throw new DramaError(HTTP_STATUS.CONFLICT, 'STRUCTURE_SUBJECT_CONFLICT');
    subjects.push(subject);
    return { ...blueprint, subjects };
  }

  const { kind, name } = operation;
  const index = subjects.findIndex((subject) => subject.kind === kind && subject.name === name);
  if (index < 0) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STRUCTURE_SUBJECT_NOT_FOUND');
  let replacement: string | undefined;
  if (operation.op === 'removeSubject') subjects.splice(index, 1);
  else {
    const changed = { ...subjects[index]!, ...operation.changes };
    replacement = changed.name;
    if (
      replacement !== name &&
      subjects.some((subject) => subject.kind === kind && subject.name === replacement)
    )
      throw new DramaError(HTTP_STATUS.CONFLICT, 'STRUCTURE_SUBJECT_CONFLICT');
    subjects[index] = changed;
  }

  if (replacement !== name) {
    const field = referenceField[kind];
    for (const [position, item] of items.entries()) {
      if (!item[field].includes(name)) continue;
      const names =
        replacement === undefined
          ? item[field].filter((entry) => entry !== name)
          : [...new Set(item[field].map((entry) => (entry === name ? replacement : entry)))];
      items[position] = { ...item, [field]: names };
    }
  }
  return { ...blueprint, subjects };
}
