const MAX_CONCURRENT_REFERENCE_READS = 4;

/** Stop dispatching after a failure and let earlier reads determine the error. */
export async function readGenerationReferences<Input, Output>(
  inputs: readonly Input[],
  read: (input: Input) => Promise<Output>,
): Promise<Output[]> {
  const results: Output[] = [];
  let next = 0;
  let firstFailure = inputs.length;
  let failure: unknown;
  const work = async () => {
    while (next < firstFailure) {
      const index = next++;
      try {
        results[index] = await read(inputs[index]!);
      } catch (error) {
        if (index < firstFailure) {
          firstFailure = index;
          failure = error;
        }
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(inputs.length, MAX_CONCURRENT_REFERENCE_READS) }, work),
  );
  if (firstFailure < inputs.length) throw failure;
  return results;
}
