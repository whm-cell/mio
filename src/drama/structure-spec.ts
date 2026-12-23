import { LONG_STRUCTURED_OUTPUT_BUDGET, STRUCTURED_OUTPUT_BUDGET } from '../prompts/budget.ts';
import { extractStrictJson } from '../prompts/contracts.ts';
import type {
  ParseResult,
  PromptInput,
  StructuredPromptSpec,
  ValidationIssue,
} from '../prompts/contracts.ts';
import { formatDataBlock } from '../prompts/envelope.ts';
import {
  episodeRegenerateSystem,
  formalEpisodeScriptSystem,
  longScriptDesignSystem,
  longScriptOutlinesSystem,
  scriptPartFactsSystem,
  scriptBlueprintCharacterAuditSystem,
  scriptBlueprintSystem,
  scriptEpisodeContentSystem,
  scriptOutlinesSystem,
} from './prompts/script-templates.ts';
import type {
  EpisodeScriptGenerationPlan,
  ScriptBlueprint,
  ScriptPromptSource,
  StructureItem,
  StructureSubject,
} from './script-contracts.ts';
import {
  blueprintSubjectCount,
  parseBlueprint,
  parseBlueprintCharacterAudit,
  parseScriptPartFacts,
} from './structure-spec-blueprint.ts';
import { MAX_EPISODE_TEXT_BYTES } from './structure-limits.ts';
import { exactFields, invalidStructure, modelText } from './structure-spec-fields.ts';
import { parseEpisodeDraft, parseOutlines } from './structure-spec-episode.ts';
import type {
  EpisodeDraft,
  EpisodeOutline,
  episodeSubjectNames,
} from './structure-spec-episode.ts';

type SubjectNames = ReturnType<typeof episodeSubjectNames>;
type RepairIssue = ValidationIssue & { additionalPaths?: ValidationIssue['path'][] };
export interface StructureOutlinesInput {
  readonly sharedContext: string;
  readonly subjectNames: SubjectNames;
  readonly action: 'script_confirm' | 'script_resplit';
  readonly episodeCount: number | null;
  readonly episodeDurationSeconds: number | null;
  readonly instruction: string;
}
export interface StructureEpisodeContentInput {
  readonly sharedContext: string;
  readonly subjectNames: SubjectNames;
  readonly outline: EpisodeOutline;
  readonly previousSummary: string;
  readonly previousCliffhanger: string;
}
export interface EpisodeRegenerateInput {
  readonly sharedContext: string;
  readonly subjectNames: SubjectNames;
  readonly outline: Omit<StructureItem, 'itemId' | 'text'>;
  readonly instruction: string;
}

export function structureSharedContext(
  source: ScriptPromptSource,
  blueprint?: ScriptBlueprint,
): string {
  return [
    formatDataBlock('project', source.project),
    ...(blueprint === undefined ? [] : [formatDataBlock('blueprint', JSON.stringify(blueprint))]),
    formatDataBlock('script', source.text),
  ].join('\n');
}

function scriptSpec<TInput, TOutput>(
  templateVersion: string,
  maxOutputTokens: number,
  temperature: number,
  buildInput: (input: TInput) => PromptInput,
  parse: (raw: string, input: TInput) => ParseResult<TOutput>,
): StructuredPromptSpec<TInput, TOutput> {
  return {
    templateVersion,
    temperature,
    minOutputTokens: 512,
    maxOutputTokens,
    buildInput,
    parseAndValidate: parse,
    repair(input, raw, issues) {
      const subjectIssues = new Map<string, RepairIssue>();
      const repairIssues: RepairIssue[] = [];
      for (const issue of issues) {
        const { path, code, legalCandidates, ...details } = issue;
        const field = path.findLast((part) => typeof part === 'string');
        if (legalCandidates === undefined || field === undefined) {
          repairIssues.push(issue);
          continue;
        }
        const issueGroup = field + ':' + code;
        const grouped = subjectIssues.get(issueGroup);
        if (grouped !== undefined) {
          (grouped.additionalPaths ??= []).push(path);
          continue;
        }
        const first: RepairIssue = { path, code, ...details };
        subjectIssues.set(issueGroup, first);
        repairIssues.push(first);
      }
      return {
        temperature: 0.1,
        prompt: [
          buildInput(input).prompt,
          subjectIssues.size > 0
            ? '修正各处，仅返回完整 JSON。名称取自共享蓝图的同类主体，additionalPaths 沿用该条诊断。'
            : '输出有误。依据同一份创作资料一次性修正下列问题，仅返回完整的正确 JSON。',
          formatDataBlock('invalid_output', raw),
          formatDataBlock('validation_issues', JSON.stringify(repairIssues)),
        ].join('\n'),
        parse: (text) => parse(text, input),
      };
    },
  };
}

export const structureBlueprintSpec = scriptSpec<
  {
    readonly sharedContext: string;
    readonly verifiedSubjects?: readonly StructureSubject[];
    readonly referencedSubjects?: readonly StructureSubject[];
  },
  ScriptBlueprint
>(
  'drama.script_confirm@v1',
  LONG_STRUCTURED_OUTPUT_BUDGET,
  0.2,
  ({ sharedContext, verifiedSubjects, referencedSubjects }) => ({
    system:
      verifiedSubjects === undefined
        ? scriptBlueprintSystem
        : longScriptDesignSystem(blueprintSubjectCount(verifiedSubjects, referencedSubjects)),
    sharedContext,
    prompt:
      verifiedSubjects === undefined
        ? '通读原稿，提取剧本设计和主体库。'
        : '综合按原始顺序列出的各片段事实，形成完整剧本设计。保留最末片段的转折和结果。',
  }),
  (raw, { verifiedSubjects, referencedSubjects }) =>
    parseBlueprint(raw, verifiedSubjects, referencedSubjects),
);

export const structureBlueprintCharacterAuditSpec = scriptSpec<
  { readonly source: ScriptPromptSource; readonly characterNames: readonly string[] },
  readonly StructureSubject[]
>(
  'drama.script_blueprint_character_audit@v1',
  STRUCTURED_OUTPUT_BUDGET,
  0.2,
  ({ source, characterNames }) => ({
    system: scriptBlueprintCharacterAuditSystem,
    sharedContext: structureSharedContext(source),
    prompt: formatDataBlock('character_names', JSON.stringify(characterNames)),
  }),
  (raw, { source }) => parseBlueprintCharacterAudit(raw, source.text),
);

export const structureBlueprintRefreshSpec = scriptSpec<
  { readonly sharedContext: string; readonly instruction: string },
  ScriptBlueprint
>(
  'drama.script_blueprint_refresh@v1',
  STRUCTURED_OUTPUT_BUDGET,
  0.2,
  ({ sharedContext, instruction }) => ({
    system: scriptBlueprintSystem,
    sharedContext,
    prompt: [
      '依据当前各集正文重新提取四项剧本设计和主体库。已有蓝图中的主体名称供对照。分集正文和次序由工作区保留，无需重新创作。',
      formatDataBlock('instruction', instruction),
    ].join('\n'),
  }),
  (raw) => parseBlueprint(raw),
);

export const structureOutlinesSpec = scriptSpec<StructureOutlinesInput, readonly EpisodeOutline[]>(
  'drama.script_outlines@v1',
  STRUCTURED_OUTPUT_BUDGET,
  0.3,
  (input) => ({
    system: scriptOutlinesSystem,
    sharedContext: input.sharedContext,
    prompt: [
      input.action === 'script_resplit'
        ? '重新分集：按目标和本轮指令重排现有剧本。'
        : '按剧情自然拆集并交付全部大纲。',
      `episodeCount: ${input.episodeCount}; episodeDurationSeconds: ${input.episodeDurationSeconds}`,
      formatDataBlock('instruction', input.instruction),
    ].join('\n'),
  }),
  (raw, input) => parseOutlines(raw, input.subjectNames, input.episodeCount),
);

export const structureEpisodeContentSpec = scriptSpec<StructureEpisodeContentInput, EpisodeDraft>(
  'drama.script_episode_content@v1',
  LONG_STRUCTURED_OUTPUT_BUDGET,
  0.35,
  ({ sharedContext, outline, previousSummary, previousCliffhanger }) => ({
    system: scriptEpisodeContentSystem,
    sharedContext,
    prompt: [
      formatDataBlock('episode_outline', JSON.stringify(outline)),
      formatDataBlock('previous_episode_summary', previousSummary),
      formatDataBlock('previous_episode_cliffhanger', previousCliffhanger),
    ].join('\n'),
  }),
  (raw, input) => parseEpisodeDraft(raw, input.subjectNames, input.outline.episodeNumber),
);

export const episodeRegenerateSpec = scriptSpec<EpisodeRegenerateInput, EpisodeDraft>(
  'drama.episode_regenerate@v1',
  LONG_STRUCTURED_OUTPUT_BUDGET,
  0.7,
  ({ sharedContext, outline, instruction }) => ({
    system: episodeRegenerateSystem,
    sharedContext,
    prompt: [
      formatDataBlock('episode_outline', JSON.stringify(outline)),
      formatDataBlock('instruction', instruction),
    ].join('\n'),
  }),
  (raw, input) => parseEpisodeDraft(raw, input.subjectNames),
);

export const scriptPartFactsSpec = scriptSpec(
  'drama.script_part_facts@v1',
  STRUCTURED_OUTPUT_BUDGET,
  0.2,
  (source: ScriptPromptSource) => ({
    system: scriptPartFactsSystem,
    sharedContext: structureSharedContext(source),
    prompt: '核对并提取当前片段。',
  }),
  (raw, { text }) => parseScriptPartFacts(raw, text),
);

export const scriptLongOutlinesSpec = scriptSpec(
  'drama.script_long_outlines@v1',
  STRUCTURED_OUTPUT_BUDGET,
  0.3,
  (input: StructureOutlinesInput & { readonly partBytes: readonly number[] }) => ({
    system: longScriptOutlinesSystem,
    sharedContext: input.sharedContext,
    prompt: [
      'partCount: ' + input.partBytes.length,
      'partBytes: ' + JSON.stringify(input.partBytes),
      'episodeCount: ' +
        input.episodeCount +
        '；episodeDurationSeconds: ' +
        input.episodeDurationSeconds,
      formatDataBlock('instruction', input.instruction),
    ].join('\n'),
  }),
  (raw, input) => parseOutlines(raw, input.subjectNames, input.episodeCount, input.partBytes),
);

export const formalEpisodeScriptSpec = scriptSpec<EpisodeScriptGenerationPlan, string>(
  'drama.episode_script_generate@v1',
  LONG_STRUCTURED_OUTPUT_BUDGET,
  0.65,
  (input) => ({
    system: formalEpisodeScriptSystem,
    sharedContext: formatDataBlock('project', input.project),
    prompt: [
      formatDataBlock('episode', JSON.stringify(input.episode)),
      formatDataBlock('instruction', input.instruction),
    ].join('\n'),
  }),
  (raw) => {
    const output = extractStrictJson(raw);
    if (!output.ok) return output;
    if (
      !exactFields(output.value, ['text']) ||
      !modelText(output.value.text, MAX_EPISODE_TEXT_BYTES) ||
      !output.value.text.trim()
    )
      return invalidStructure(['text'], '请输出可直接编辑的完整分集正文。');
    return { ok: true, value: output.value.text };
  },
);
