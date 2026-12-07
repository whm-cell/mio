import { createLogger, summarizeModelValidationIssues } from '@mio/foundation/logging';
import type { ValidationIssue } from '../prompts/contracts.ts';
import type { ModelObservation } from '../providers/contracts.ts';
import { estimateTokens, remainingPromptTokens } from '../prompts/budget.ts';
import { isChatRouteAvailabilityFailure } from './prompt-execution.ts';
import type { DramaPromptResult, DramaPromptRunner } from './prompt-execution.ts';
import type {
  ExtractedSubject,
  SubjectFactFields,
  SubjectPromptInput,
} from './subject-contracts.ts';
import {
  combineSubjectContributions,
  prepareSubjectDiscovery,
  subjectAppearance,
  subjectIdentityKey,
  subjectTaskOutput,
} from './subject-extraction.ts';
import {
  completeSubjectCard,
  MAX_SUBJECTS,
  subjectCardsSpec,
  subjectDiscoverSpec,
  subjectFieldsSpec,
} from './subject-spec.ts';
import type {
  SubjectCardCandidate,
  SubjectCardsInput,
  SubjectDiscoveryContribution,
} from './subject-spec.ts';
import type { ClaimedSubjectTask } from './subject-tasks.ts';

const log = createLogger('app', 'drama');

const CONCURRENCY = 4;
const CARD_BATCH_SIZE = 8;

type Run = DramaPromptRunner['run'];
type Failure =
  { readonly state: 'pending' } | { readonly state: 'failed' | 'unknown'; readonly error: string };
type Outcome<T> = Failure | { readonly state: 'succeeded'; readonly output: T };

function promptFailure(
  result: Exclude<DramaPromptResult<unknown>, { status: 'succeeded' }>,
): Failure {
  if (result.status === 'pending') return { state: 'pending' };
  if (result.status === 'unknown') return { state: 'unknown', error: result.error };
  return { state: 'failed', error: result.status === 'cancelled' ? 'CANCELLED' : result.error };
}

async function runSubjectBatches<TInput, TOutput>(
  inputs: readonly TInput[],
  execute: (input: TInput, index: number, stopped: () => boolean) => Promise<Outcome<TOutput>>,
): Promise<Outcome<readonly TOutput[]>> {
  let cursor = 0;
  let stop = false;
  const failures: Failure[] = [];
  const outputs: TOutput[] = [];
  async function worker() {
    while (!stop && cursor < inputs.length) {
      const index = cursor++;
      const result = await execute(inputs[index]!, index, () => stop);
      if (result.state === 'succeeded') outputs[index] = result.output;
      else {
        failures.push(result);
        stop = true;
      }
    }
  }

  // Keep the same task lock/session until every admitted call has written its observations.
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(CONCURRENCY, inputs.length) }, () =>
      worker().catch((error: unknown) => {
        stop = true;
        throw error;
      }),
    ),
  );
  const unknown = failures.find(({ state }) => state === 'unknown');
  if (unknown) return unknown;
  const rejections = workers.filter((entry) => entry.status === 'rejected');
  const rejected =
    rejections.find(({ reason }) => !isChatRouteAvailabilityFailure(reason)) ?? rejections[0];
  if (rejected) throw rejected.reason;
  return (
    failures.find(({ state }) => state === 'pending') ??
    failures[0] ?? { state: 'succeeded', output: outputs }
  );
}

function reportFilteredItems(
  task: ClaimedSubjectTask,
  stage: string,
  issues: readonly ValidationIssue[],
  observations: readonly ModelObservation[],
) {
  if (issues.length === 0) return;
  const purpose =
    observations.at(-1)?.purpose === 'structured-repair' ? 'structured-repair' : 'structured';
  log.warn('MODEL_OUTPUT_INVALID', {
    taskId: task.id,
    requestId: task.requestId,
    action: task.action,
    stage,
    validationIssues: { [purpose]: summarizeModelValidationIssues(issues) },
  });
}

function episodeDiscoveryOutput(
  local: readonly ExtractedSubject[],
  discovered: readonly SubjectDiscoveryContribution[],
) {
  const matched = new Set(
    discovered.flatMap(({ subject, mention }) =>
      mention?.type === 'matched' ? [subjectIdentityKey(subject.kind, mention.spelling)] : [],
    ),
  );
  if (matched.size === 0)
    return { output: [...local, ...discovered.map(({ subject }) => subject)], suppressed: false };
  const suppressedNames = new Set<string>();
  const retained = discovered.filter(({ subject, mention }) => {
    if (
      mention?.type !== 'added' ||
      !matched.has(subjectIdentityKey(subject.kind, mention.spelling))
    )
      return true;
    suppressedNames.add(subjectIdentityKey(subject.kind, subject.name));
    return false;
  });
  const confirmed = new Set(
    [
      ...local,
      ...retained.map(({ subject }) => subject).filter(({ aliases }) => !aliases?.length),
    ].map(({ kind, name }) => subjectIdentityKey(kind, name)),
  );
  const output = [...local];
  for (const { subject } of retained) {
    const key = subjectIdentityKey(subject.kind, subject.name);
    if (!suppressedNames.has(key) || confirmed.has(key)) output.push(subject);
  }
  return { output, suppressed: suppressedNames.size > 0 };
}

async function discoverSubjects(task: ClaimedSubjectTask, run: Run) {
  const episodes = new Map<string, SubjectPromptInput[]>();
  for (const chunk of task.input.chunks) {
    const id = chunk.episodes[0]!.id;
    const parts = episodes.get(id);
    if (parts === undefined) episodes.set(id, [chunk]);
    else parts.push(chunk);
  }
  let observed = task.observations.length > 0;
  let reportedRosterName = false;
  const discovered = await runSubjectBatches(
    [...episodes],
    async ([episodeId, chunks], index, stopped) => {
      const discovery = prepareSubjectDiscovery({
        ...chunks[0]!,
        text: chunks.map(({ text }) => text).join(''),
      });
      if (discovery.invalidRosterName && !reportedRosterName) {
        log.warn('SUBJECT_ROSTER_NAME_FILTERED', { requestId: task.requestId });
        reportedRosterName = true;
      }
      const local = [...discovery.local.values()].map(({ subject, quote }) =>
        subjectAppearance(subject, episodeId, quote),
      );
      const contributions: SubjectDiscoveryContribution[] = [];
      let offset = 0;
      for (const [part, { text }] of chunks.entries()) {
        if (stopped()) break;
        const result = await run(
          subjectDiscoverSpec,
          { episodeId, offset, text, discovery },
          'discover:' + (index + 1) + ':' + (part + 1),
          true,
        );
        if ('observations' in result && result.observations.length > 0) observed = true;
        if (result.status !== 'succeeded') return promptFailure(result);
        reportFilteredItems(
          task,
          'source:' + (index + 1),
          result.value.issues,
          result.observations,
        );
        contributions.push(...result.value.output);
        offset += text.length;
      }
      const { output, suppressed } = episodeDiscoveryOutput(local, contributions);
      if (suppressed) log.warn('SUBJECT_EPISODE_MENTION_DUPLICATE', { requestId: task.requestId });
      return { state: 'succeeded', output };
    },
  );
  if (discovered.state === 'pending' && observed)
    return { state: 'unknown', error: 'EXECUTION_INTERRUPTED' } as const;
  return discovered;
}

function scriptExcerpts(subject: ExtractedSubject): string {
  const quotes = new Set(
    subject.appearances?.flatMap(({ facts }) => facts.flatMap(({ evidence }) => evidence)),
  );
  return Array.from([...quotes].join('\n'))
    .slice(0, 600)
    .join('')
    .trimEnd();
}

function withSubjectCard(subject: ExtractedSubject, fields: SubjectFactFields): ExtractedSubject {
  return {
    ...subject,
    ...fields,
    appearances: subject.appearances!.map(({ episodeId, facts }) => ({
      episodeId,
      facts: [{ ...fields, evidence: [...new Set(facts.flatMap(({ evidence }) => evidence))] }],
    })),
  };
}

async function fillSubjectCards(
  task: ClaimedSubjectTask,
  subjects: readonly ExtractedSubject[],
  run: Run,
): Promise<Outcome<readonly ExtractedSubject[]>> {
  const { styleProfile } = task.input.chunks[0]!;
  const cards = new Map(
    task.input.knownCards?.map((card) => [subjectIdentityKey(card.kind, card.name), card]),
  );
  const output: ExtractedSubject[] = [];
  const pending: { readonly index: number; readonly candidate: SubjectCardCandidate }[] = [];
  for (const [index, subject] of subjects.entries()) {
    const card = cards.get(subjectIdentityKey(subject.kind, subject.name));
    const candidate = {
      subject,
      existingDescription: card?.description.trim() ? card.description : subject.description,
      existingAttributes: { ...subject.attributes, ...card?.attributes },
      existingPrompt: card?.displayPrompt ?? '',
      scriptExcerpts: scriptExcerpts(subject),
    };
    if (card?.description.trim() && card.displayPrompt.trim())
      output[index] = withSubjectCard(subject, completeSubjectCard(candidate, styleProfile));
    else pending.push({ index, candidate });
  }
  const batches: (typeof pending)[] = [];
  for (let start = 0; start < pending.length; start += CARD_BATCH_SIZE)
    batches.push(pending.slice(start, start + CARD_BATCH_SIZE));

  const inputs = batches.map((batch) => ({
    styleProfile,
    candidates: batch.map(({ candidate }) => candidate),
  }));
  if (inputs.some((input) => !cardsFitBudget(task.snapshot, input)))
    return { state: 'failed', error: 'MODEL_CONTEXT_BUDGET_INSUFFICIENT' };
  const result = await runSubjectBatches(inputs, async (input, index) => {
    const response = await run(subjectCardsSpec, input, 'cards:' + (index + 1));
    if (response.status !== 'succeeded') return promptFailure(response);
    reportFilteredItems(task, String(index + 1), response.value.issues, response.observations);
    return { state: 'succeeded', output: response.value.output };
  });
  if (result.state !== 'succeeded') return result;
  for (const [batchIndex, batch] of batches.entries()) {
    const fields = result.output[batchIndex]!;
    for (const [position, { index, candidate }] of batch.entries()) {
      output[index] = withSubjectCard(
        subjects[index]!,
        fields.get(position) ?? completeSubjectCard(candidate, styleProfile),
      );
    }
  }
  return { state: 'succeeded', output };
}

function cardsFitBudget(
  { contextWindow, maxOutputTokens }: ClaimedSubjectTask['snapshot'],
  input: SubjectCardsInput,
): boolean {
  const prompt = subjectCardsSpec.buildInput(input);
  return (
    contextWindow !== undefined &&
    estimateTokens(prompt.prompt) <=
      remainingPromptTokens(
        { contextWindow, maxOutputTokens },
        prompt,
        subjectCardsSpec.maxOutputTokens,
        true,
      )
  );
}

async function executeSubjectExtraction(
  task: ClaimedSubjectTask,
  run: Run,
): Promise<Outcome<readonly ExtractedSubject[]>> {
  const result = await discoverSubjects(task, run);
  if (result.state !== 'succeeded') return result;
  const roster = task.input.chunks[0]!.roster;
  const subjects = combineSubjectContributions(result.output, roster);
  if (subjects.length > MAX_SUBJECTS) return { state: 'failed', error: 'SUBJECT_OUTPUT_TOO_LARGE' };
  return fillSubjectCards(task, subjects, run);
}

async function executeSubjectFields(
  task: ClaimedSubjectTask,
  run: Run,
): Promise<Outcome<readonly ExtractedSubject[]>> {
  const parts: (readonly ExtractedSubject[])[] = [];
  const spec = subjectFieldsSpec(task.input.field);
  for (const [index, chunk] of task.input.chunks.entries()) {
    const result = await run(spec, chunk, String(index), index === 0);
    if (result.status !== 'succeeded') return promptFailure(result);
    parts.push(result.value);
  }
  if (task.input.field === 'description') {
    const descriptions = parts.flat().filter(({ description }) => description.length > 0);
    const first = descriptions[0];
    if (first === undefined) return { state: 'failed', error: 'SCENE_DESCRIPTION_NOT_FOUND' };
    const description = [...new Set(descriptions.map((row) => row.description))].join('\n');
    if (Array.from(description).length > 3000)
      return { state: 'failed', error: 'SUBJECT_OUTPUT_TOO_LARGE' };
    return { state: 'succeeded', output: [{ ...first, description }] };
  }
  return { state: 'succeeded', output: parts[0]! };
}

export async function executeSubjectTask(
  task: ClaimedSubjectTask,
  run: Run,
): Promise<Outcome<readonly ExtractedSubject[]>> {
  const result = await (task.action === 'subject_extract'
    ? executeSubjectExtraction(task, run)
    : executeSubjectFields(task, run));
  if (
    result.state === 'succeeded' &&
    Buffer.byteLength(JSON.stringify(subjectTaskOutput(result.output))) > 512 * 1024
  )
    return { state: 'failed', error: 'SUBJECT_OUTPUT_TOO_LARGE' };
  return result;
}
