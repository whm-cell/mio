/** Beijing calendar day, independent of the process timezone. */
export function assetNameDay(completedAt: string): string {
  return new Date(new Date(completedAt).getTime() + 8 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)
    .replaceAll('-', '');
}

/** Unicode code points, not UTF-16 units; symbol-only text uses the source label. */
export function defaultAssetName(
  displayPrompt: string | null,
  sourceLabel: string,
  day: string,
  sequence: string,
  extension: string,
): string {
  const characters = displayPrompt === null ? [] : (displayPrompt.match(/[\p{L}\p{N}]/gu) ?? []);
  const prefix = characters.length === 0 ? sourceLabel : characters.slice(0, 4).join('');
  return `${prefix}_${day}_${sequence}.${extension}`;
}
