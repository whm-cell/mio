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
  episodeSubjectExcerpts,
  foldSubjectText,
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
  const localContributions = local.map((subject) => ({ subject }));
  const matched = new Set(
    discovered.flatMap(({ subject, mention }) =>
      mention?.type === 'matched' ? [subjectIdentityKey(subject.kind, mention.spelling)] : [],
    ),
  );
  if (matched.size === 0)
    return { output: [...localContributions, ...discovered], suppressed: false };
  const suppressedNames = new Set<string>();
  const retained = discovered.filter(({ subject, mention }) => {
    if (
      mention?.type !== 'added' ||
      !matched.has(subjectIdentityKey(subject.kind, mention.spelling)) ||
      foldSubjectText(subject.name) !== foldSubjectText(mention.spelling)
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
  const output: SubjectDiscoveryContribution[] = [...localContributions];
  for (const contribution of retained) {
    const { subject } = contribution;
    const key = subjectIdentityKey(subject.kind, subject.name);
    if (!suppressedNames.has(key) || confirmed.has(key)) output.push(contribution);
  }
  return { output, suppressed: suppressedNames.size > 0 };
}

interface EpisodeSubjectDiscovery {
  readonly text: string;
  readonly contributions: readonly SubjectDiscoveryContribution[];
  readonly excerptNames: ReturnType<typeof prepareSubjectDiscovery>['excerptNames'];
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
    async ([episodeId, chunks], index, stopped): Promise<Outcome<EpisodeSubjectDiscovery>> => {
      const episodeText = chunks.map(({ text }) => text).join('');
      const discovery = prepareSubjectDiscovery({
        ...chunks[0]!,
        text: episodeText,
      });
      if (discovery.invalidRosterName && !reportedRosterName) {
        log.warn('SUBJECT_ROSTER_NAME_FILTERED', { requestId: task.requestId });
        reportedRosterName = true;
      }
      const local = [...discovery.local.values()].map(({ subject, quote }) =>
        subjectAppearance(subject, episodeId, quote),
      );
      const contributions: SubjectDiscoveryContribution[] = [];
      const earlierAdded = new Map<string, Pick<ExtractedSubject, 'kind' | 'name'>>();
      let offset = 0;
      for (const [part, { text }] of chunks.entries()) {
        if (stopped()) break;
        const result = await run(
          subjectDiscoverSpec,
          { episodeId, offset, text, discovery, earlierAdded },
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
        for (const { subject, mention } of result.value.output) {
          if (mention?.type === 'added')
            earlierAdded.set(subjectIdentityKey(subject.kind, subject.name), subject);
        }
        offset += text.length;
      }
      const { output, suppressed } = episodeDiscoveryOutput(local, contributions);
      if (suppressed) log.warn('SUBJECT_EPISODE_MENTION_DUPLICATE', { requestId: task.requestId });
      return {
        state: 'succeeded',
        output: { text: episodeText, contributions: output, excerptNames: discovery.excerptNames },
      };
    },
  );
  if (discovered.state === 'pending' && observed)
    return { state: 'unknown', error: 'EXECUTION_INTERRUPTED' } as const;
  return discovered;
}

function roundRobinExcerpts(episodes: readonly (readonly string[])[]): string {
  const used = new Set<string>();
  const fragments: string[] = [];
  let remaining = 600;
  for (let round = 0; remaining > 0; round++) {
    const excerpts = episodes.flatMap((quotes) => quotes[round] ?? []);
    if (!excerpts.length) break;
    const available = [...new Set(excerpts)].filter((excerpt) => !used.has(excerpt));
    for (const [index, excerpt] of available.entries()) {
      const separator = fragments.length ? 1 : 0;
      const share = round === 0 ? available.length - index : 1;
      const limit = Math.floor((remaining - separator - (share - 1)) / share);
      if (limit <= 0) break;
      const fragment = Array.from(excerpt).slice(0, limit);
      fragments.push(fragment.join('').trimEnd());
      used.add(excerpt);
      remaining -= fragment.length + separator;
    }
  }
  return fragments.join('\n');
}

function collectScriptExcerpts(
  episodes: readonly EpisodeSubjectDiscovery[],
  subjects: readonly ExtractedSubject[],
  pending: readonly ExtractedSubject[],
) {
  if (!pending.length) return new Map<ExtractedSubject, string>();
  const needsCard = new Set(pending);
  const byName = new Map<string, ExtractedSubject>();
  for (const subject of subjects) {
    for (const name of [subject.name, ...(subject.aliases ?? [])])
      byName.set(subjectIdentityKey(subject.kind, name), subject);
  }
  const episodeQuotes = new Map<ExtractedSubject, (readonly string[])[]>();
  for (const { contributions, text, excerptNames } of episodes) {
    const targets = new Map<ExtractedSubject, Set<string>>();
    for (const { subject, mention } of contributions) {
      const owner = byName.get(subjectIdentityKey(subject.kind, subject.name));
      if (!owner) continue;
      let keywords = targets.get(owner);
      if (!keywords) {
        keywords = new Set([owner.name, ...(owner.aliases ?? [])]);
        targets.set(owner, keywords);
      }
      keywords.add(subject.name);
      if (mention) keywords.add(mention.spelling);
    }
    if (!targets.size) continue;
    for (const [subject, quotes] of episodeSubjectExcerpts(
      text,
      subjects,
      targets,
      needsCard,
      excerptNames,
    )) {
      if (!quotes.length) continue;
      const prior = episodeQuotes.get(subject);
      if (prior) prior.push(quotes);
      else episodeQuotes.set(subject, [quotes]);
    }
  }
  return new Map(
    Array.from(episodeQuotes, ([subject, quotes]) => [subject, roundRobinExcerpts(quotes)]),
  );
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
  episodes: readonly EpisodeSubjectDiscovery[],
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
      scriptExcerpts: '',
    };
    if (card?.description.trim() && card.displayPrompt.trim())
      output[index] = withSubjectCard(subject, completeSubjectCard(candidate, styleProfile));
    else pending.push({ index, candidate });
  }
  const excerpts = collectScriptExcerpts(
    episodes,
    subjects,
    pending.map(({ index }) => subjects[index]!),
  );
  const batches: (typeof pending)[] = [];
  let batch: typeof pending = [];
  for (const { index, candidate } of pending) {
    const next = { ...candidate, scriptExcerpts: excerpts.get(subjects[index]!) ?? '' };
    if (
      batch.length === CARD_BATCH_SIZE ||
      !cardsFitBudget(task.snapshot, {
        styleProfile,
        candidates: [...batch.map((entry) => entry.candidate), next],
      })
    ) {
      if (!batch.length || !cardsFitBudget(task.snapshot, { styleProfile, candidates: [next] }))
        return { state: 'failed', error: 'MODEL_CONTEXT_BUDGET_INSUFFICIENT' };
      batches.push(batch);
      batch = [];
    }
    batch.push({ index, candidate: next });
  }
  if (batch.length) batches.push(batch);

  const inputs = batches.map((batch) => ({
    styleProfile,
    candidates: batch.map(({ candidate }) => candidate),
  }));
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
  const subjects = combineSubjectContributions(
    result.output.map(({ contributions }) => contributions.map(({ subject }) => subject)),
    roster,
  );
  if (subjects.length > MAX_SUBJECTS) return { state: 'failed', error: 'SUBJECT_OUTPUT_TOO_LARGE' };
  return fillSubjectCards(task, subjects, result.output, run);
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
