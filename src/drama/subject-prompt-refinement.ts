import type { StructuredPromptSpec } from '../prompts/contracts.ts';
import type { PromptResult } from '../prompts/runner.ts';
import type { ExtractedSubject, SubjectPromptInput } from './subject-contracts.ts';
import {
  characterCoverageAuditSpec,
  effectiveSubjectPromptLength,
  subjectPromptEnrichSpec,
} from './subject-spec.ts';

type RunSubjectStage = <TInput, TOutput>(
  spec: StructuredPromptSpec<TInput, TOutput>,
  input: TInput,
  stage: string,
) => Promise<PromptResult<TOutput>>;

function characterKey(name: string): string {
  return name.replace(/\s+/gu, '').toLowerCase();
}

function scriptExcerpt(
  subject: ExtractedSubject,
  chunks: readonly SubjectPromptInput[],
  limit: number,
): string {
  const episodes = new Set(subject.episodeIds);
  let first = '';
  for (const chunk of chunks) {
    if (!chunk.episodes.some(({ id }) => episodes.has(id))) continue;
    if (first.length === 0) first = chunk.text;
    const at = chunk.text.indexOf(subject.name);
    if (at >= 0) {
      const start = Math.max(0, at - Math.floor(limit / 2));
      return chunk.text.slice(start, start + limit).toWellFormed();
    }
  }
  return first.slice(0, limit).toWellFormed();
}

export async function refineSubjectExtraction(
  extracted: readonly ExtractedSubject[],
  chunks: readonly SubjectPromptInput[],
  run: RunSubjectStage,
): Promise<
  | { readonly status: 'succeeded' | 'failed'; readonly value: readonly ExtractedSubject[] }
  | Extract<PromptResult<never>, { status: 'unknown' }>
> {
  const combined = [...extracted];
  const characterNames = new Map(
    extracted
      .filter(({ kind }) => kind === 'character')
      .map(({ name }) => [characterKey(name), name]),
  );
  for (const [index, source] of chunks.entries()) {
    const audit = await run(
      characterCoverageAuditSpec,
      { source, characterNames: [...characterNames.values()] },
      `character-audit:${index}`,
    );
    if (audit.status === 'unknown') return audit;
    if (audit.status === 'succeeded') {
      for (const character of audit.value) {
        const key = characterKey(character.name);
        if (characterNames.has(key)) continue;
        if (combined.length === 54) return { status: 'failed', value: extracted };
        characterNames.set(key, character.name);
        combined.push(character);
      }
    }
  }

  const candidates = combined.flatMap((subject, index) =>
    effectiveSubjectPromptLength(subject.displayPrompt) < 60 ? [{ index, subject }] : [],
  );
  if (candidates.length === 0) return { status: 'succeeded', value: combined };

  const { context, styleProfile } = chunks[0]!;
  const excerptLimit = Math.min(240, Math.floor(2500 / candidates.length));
  const enrich = await run(
    subjectPromptEnrichSpec,
    {
      project: { context, styleProfile },
      candidates: candidates.map((candidate) => ({
        ...candidate,
        scriptExcerpt: scriptExcerpt(candidate.subject, chunks, excerptLimit),
      })),
    },
    'prompt-enrich',
  );
  if (enrich.status === 'unknown') return enrich;
  if (enrich.status === 'succeeded') {
    for (const [index, displayPrompt] of enrich.value)
      combined[index] = { ...combined[index]!, displayPrompt };
  }
  return { status: 'succeeded', value: combined };
}
