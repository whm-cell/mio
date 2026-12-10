/** Match the complete raw ID before the segment following its last slash. */
export function customModelIdMatchKeys(
  rawId: string,
): readonly [fullLowerCase: string, lastSegmentLowerCase: string] {
  const full = rawId.toLowerCase();
  return [full, full.slice(full.lastIndexOf('/') + 1)];
}
