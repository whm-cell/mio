export const CUSTOM_MODEL_PREFIX = 'custom:model:';

export function isValidModelRef(ref: string): boolean {
  return /^(onelink|custom):model:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
    ref,
  );
}
