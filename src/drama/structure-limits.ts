import type { ScriptStructure } from './script-contracts.ts';

/** Parsed fields can exceed these limits only after edits, chunk merges or item replacement. */
export function structureFitsBudget(value: ScriptStructure): boolean {
  return (
    Buffer.byteLength(JSON.stringify(value)) <= 1024 * 1024 &&
    Buffer.byteLength(value.worldbuilding) <= 64 * 1024 &&
    Buffer.byteLength(value.scriptDesign) <= 64 * 1024 &&
    value.subjects.length <= 54 &&
    value.items.every(
      (item) =>
        Buffer.byteLength(item.text) <= 256 * 1024 && Array.from(item.summary).length <= 3000,
    )
  );
}
