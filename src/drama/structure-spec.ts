import type { ParseResult, PromptInput, StructuredPromptSpec } from '../prompts/contracts.ts';
import { formatDataBlock } from '../prompts/envelope.ts';
import {
  episodeRegenerateSystem,
  scriptBlueprintCharacterAuditSystem,
  scriptBlueprintSystem,
  scriptEpisodeContentSystem,
  scriptOutlinesSystem,
} from './prompts/script-templates.ts';
import type {
  ScriptBlueprint,
  ScriptPromptSource,
  StructureItem,
  StructureSubject,
} from './script-contracts.ts';
import { parseBlueprint, parseBlueprintCharacterAudit } from './structure-spec-blueprint.ts';
import { parseEpisodeDraft, parseOutlines } from './structure-spec-episode.ts';
import type {
  EpisodeDraft,
  EpisodeOutline,
  episodeSubjectNames,
} from './structure-spec-episode.ts';

type SubjectNames = ReturnType<typeof episodeSubjectNames>;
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
  temperature: number,
  buildInput: (input: TInput) => PromptInput,
  parse: (raw: string, input: TInput) => ParseResult<TOutput>,
): StructuredPromptSpec<TInput, TOutput> {
  return {
    templateVersion,
    temperature,
    minOutputTokens: 512,
    buildInput,
    parseAndValidate: parse,
    repair(input, raw, issues) {
      return {
        temperature: 0.1,
        prompt: [
          buildInput(input).prompt,
          '输出有误。依据同一份创作资料一次性修正下列问题，仅返回完整的正确 JSON。',
          formatDataBlock('invalid_output', raw),
          formatDataBlock('validation_issues', JSON.stringify(issues)),
        ].join('\n'),
        parse: (text) => parse(text, input),
      };
    },
  };
}

export const structureBlueprintSpec = scriptSpec<
  { readonly sharedContext: string },
  ScriptBlueprint
>(
  'drama.script_confirm@v1',
  0.2,
  ({ sharedContext }) => ({
    system: scriptBlueprintSystem,
    sharedContext,
    prompt: '通读原稿，提取剧本设计和主体库。',
  }),
  parseBlueprint,
);

export const structureBlueprintCharacterAuditSpec = scriptSpec<
  { readonly source: ScriptPromptSource; readonly characterNames: readonly string[] },
  readonly StructureSubject[]
>(
  'drama.script_blueprint_character_audit@v1',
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
  0.2,
  ({ sharedContext, instruction }) => ({
    system: scriptBlueprintSystem,
    sharedContext,
    prompt: [
      '依据当前各集正文重新提取四项剧本设计和主体库。已有蓝图中的主体名称供对照。分集正文和次序由工作区保留，无需重新创作。',
      formatDataBlock('instruction', instruction),
    ].join('\n'),
  }),
  parseBlueprint,
);

export const structureOutlinesSpec = scriptSpec<StructureOutlinesInput, readonly EpisodeOutline[]>(
  'drama.script_outlines@v1',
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
  (raw, input) => parseEpisodeDraft(raw, input.subjectNames),
);

export const episodeRegenerateSpec = scriptSpec<EpisodeRegenerateInput, EpisodeDraft>(
  'drama.episode_regenerate@v1',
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
