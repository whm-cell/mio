/** Public display snapshot only; source bodies and provider identity stay private. */
export function publicSource(value: unknown): Record<string, string | boolean> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  const result: Record<string, string | boolean> = {};
  for (const key of ['sourceName', 'projectName', 'canvasName', 'contextName'])
    if (typeof source[key] === 'string') result[key] = source[key];
  if (typeof source.sourceDeleted === 'boolean') result.sourceDeleted = source.sourceDeleted;
  return result;
}
