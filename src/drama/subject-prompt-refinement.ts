import type { StructuredPromptSpec } from '../prompts/contracts.ts';
import type { PromptResult } from '../prompts/runner.ts';
import type { ExtractedSubject, SubjectPromptInput } from './subject-contracts.ts';
import { combineSubjectContributions, subjectNameKey } from './subject-extraction.ts';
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
  let combined = [...extracted];
  const roster = chunks[0]?.roster;
  const characterNames = new Map(
    extracted
      .filter(({ kind }) => kind === 'character')
      .map((row) => [subjectNameKey(row.name), row]),
  );
  for (const [index, source] of chunks.entries()) {
    const audit = await run(
      characterCoverageAuditSpec,
      { source, characterNames: [...characterNames.values()].map(({ name }) => name) },
      `character-audit:${index}`,
    );
    if (audit.status === 'unknown') return audit;
    if (audit.status === 'succeeded') {
      const existingEpisode = new Set(
        roster === undefined
          ? characterNames.keys()
          : combined
              .filter(
                (row) =>
                  row.kind === 'character' && row.episodeIds.includes(source.episodes[0]!.id),
              )
              .flatMap(({ name, aliases }) => [name, ...(aliases ?? [])].map(subjectNameKey)),
      );
      const additions = audit.value.filter((row) => !existingEpisode.has(subjectNameKey(row.name)));
      if (additions.length) {
        combined = [...combineSubjectContributions([combined, additions], roster)];
        if (combined.length > 54) return { status: 'failed', value: extracted };
        for (const row of combined)
          if (row.kind === 'character') characterNames.set(subjectNameKey(row.name), row);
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
    for (const [index, displayPrompt] of enrich.value) {
      const row = combined[index]!;
      combined[index] = {
        ...row,
        displayPrompt,
        appearances: (row.appearances ?? []).map((appearance, appearanceIndex) =>
          appearanceIndex !== 0
            ? appearance
            : {
                ...appearance,
                facts: appearance.facts.map((facts, factIndex) =>
                  factIndex === 0 ? { ...facts, displayPrompt } : facts,
                ),
              },
        ),
      };
    }
  }
  return { status: 'succeeded', value: combined };
}
