import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { ConversationService } from '../conversations/service.ts';
import { ConversationError } from '../conversations/contracts.ts';
import type { Principal } from '../conversations/contracts.ts';
import {
  loadConversationProjectContext,
  MAX_PROJECT_CONTEXT_BYTES,
  projectContextFits,
} from '../conversations/project-context.ts';
import type {
  ConversationProjectContextResolver,
  ConversationProjectSnapshot,
} from '../conversations/project-context.ts';
import { DramaError } from './contracts.ts';
import type { ProjectRow, WorkspaceRow } from './contracts.ts';
import { emptyEpisodeDetails, emptyScriptDesign, MAX_DRAMA_EPISODES } from './script-contracts.ts';
import type {
  AdoptionInput,
  ScriptDialogueSettings,
  ScriptBlueprint,
  ScriptStructure,
  ScriptWorkspaceRow,
  StructureSubject,
} from './script-contracts.ts';
import { structureFitsBudget } from './structure-limits.ts';
import {
  countCodePoints,
  MAX_SCRIPT_CODE_POINTS,
  normalizeScriptText,
  scriptTooLarge,
} from './imports/limits.ts';
import type { PoolClient, StyleSnapshot } from './database.ts';
import type { DialogueEpisode, ScriptWorkspace } from './script-workspace.ts';
import { editable } from './script-workspace.ts';
import {
  applyDialogueTurn,
  dialogueEpisodeBody,
  dialogueEpisodes,
  dialogueExcerpt,
  orderedScriptEpisodes,
  readDialogueTurn,
  renderDialogueEpisode,
} from './script-dialogue-turn.ts';

export type DramaConversations = Pick<
  ConversationService,
  'create' | 'readCompletedTurnText' | 'latestCompletedRequestId'
>;

type DialogueSubject = Pick<StructureSubject, 'kind' | 'name' | 'description'>;
type DraftSnapshot = Pick<ScriptWorkspaceRow, 'revision' | 'dialogueSettings'> & { draft: string };

const settingsProjection = 'revision,dialogue_settings AS "dialogueSettings"';

function episodeDraft(episodes: readonly DialogueEpisode[]) {
  return episodes
    .map(({ episodeNumber, title, text }) =>
      renderDialogueEpisode(episodeNumber, title, dialogueEpisodeBody(text ?? '')),
    )
    .join('\n\n');
}

/** Fixed property order and domain-owned fields; native messages use only the three whitelisted keys. */
function snapshot(
  project: ProjectRow,
  data: ScriptBlueprint | null,
  outlines: readonly DialogueEpisode[],
  subjects: readonly DialogueSubject[],
  style: StyleSnapshot,
  source: DraftSnapshot,
  turn: ReturnType<typeof readDialogueTurn>['existing'],
): ConversationProjectSnapshot {
  const design = data?.scriptDesign ?? emptyScriptDesign;
  const { scope, settings } = turn;
  const kindNames = { character: '角色', scene: '场景', prop: '道具' };
  const scopeNames = {
    discussion: '讨论或待明确范围',
    draft: '整稿创作',
    rewrite: '整稿重写',
    append: '续写',
    episode: '分集局改',
    scene: '分场局改',
  };
  const operation = [
    scopeNames[scope.kind],
    'episode' in scope && scope.episode !== undefined ? `第${scope.episode}集` : '',
    scope.kind === 'scene' ? `第${scope.scene}场` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return {
    scriptSummary: [
      `当前修订：${source.revision}`,
      `故事梗概：${design.storySynopsis}`,
      `故事背景：${design.storyBackground}`,
      `核心冲突：${design.coreConflict}`,
      ...outlines.map(
        ({ episodeNumber, title, summary }) => `第${episodeNumber}集：${title}\n${summary}`,
      ),
    ].join('\n'),
    worldbuilding: [
      `项目名称：${project.name}`,
      `世界观设定：${design.worldSetting}`,
      `视觉风格：${project.visualStyle}`,
      `风格名称：${style.name}`,
      `风格说明：${style.profile}`,
      `创作模式：${project.creationMode}`,
      `画幅：${project.aspectRatio}`,
      `语言：${project.language}`,
      `项目备注：${project.notes}`,
      `本轮操作：${operation}`,
      `目标集数：${settings.episodeCount === null ? '自动' : settings.episodeCount + '集'}`,
      `单集时长：${settings.episodeDurationSeconds === null ? '自动' : settings.episodeDurationSeconds + '秒'}`,
    ].join('\n'),
    characters: (subjects.length === 0 ? (data?.subjects ?? []) : subjects).map(
      ({ kind, name, description }) => `${kindNames[kind]} ${name}：${description}`,
    ),
  };
}

function withDraft(
  base: ConversationProjectSnapshot,
  label: string,
  text: string,
): ConversationProjectSnapshot {
  return { ...base, scriptSummary: (base.scriptSummary ?? '') + '\n' + label + '：\n' + text };
}

function fitEnding(base: ConversationProjectSnapshot, ending: string) {
  // JSON escaping changes the byte count. Search for a fitting suffix of the actual body.
  let shortest = 1;
  let longest = Math.min(ending.length, MAX_PROJECT_CONTEXT_BYTES);
  let fitted;
  while (shortest <= longest) {
    const count = Math.floor((shortest + longest) / 2);
    const candidate = withDraft(base, '当前有效剧本末尾', ending.slice(-count).toWellFormed());
    if (projectContextFits(candidate)) {
      fitted = candidate;
      shortest = count + 1;
    } else longest = count - 1;
  }
  return fitted;
}

async function dialogueSnapshot(
  workspace: ScriptWorkspace,
  client: PoolClient,
  project: ProjectRow,
  source: DraftSnapshot,
  userText?: string,
): Promise<ConversationProjectSnapshot> {
  const { ownerId, id, visualStyle } = project;
  const turns = readDialogueTurn(userText ?? '', source.dialogueSettings);
  const requested = turns.existing.scope;
  const targetNumber =
    requested.kind === 'append' ? 'last' : 'episode' in requested ? requested.episode : undefined;
  const { blueprint, episodes: outlines } = await workspace.dialogueSource(
    client,
    ownerId,
    id,
    MAX_PROJECT_CONTEXT_BYTES,
    targetNumber,
  );
  const subjects = await client.query<DialogueSubject>(
    'SELECT kind,name,description FROM mio_drama_subjects WHERE owner_id=$1 AND project_id=$2 ORDER BY kind,name,id',
    [ownerId, id],
  );
  const style = await workspace.db.style(client, ownerId, visualStyle);
  const raw = !blueprint && source.draft.trim() ? source.draft : null;
  const hasDraft = raw !== null || outlines.length > 0;
  const turn = hasDraft ? turns.existing : turns.initial;
  const base = snapshot(project, blueprint, outlines, subjects.rows, style, source, turn);
  if (!hasDraft || !projectContextFits(base)) return base;
  const draft =
    raw ?? (outlines.every(({ text }) => text !== null) ? episodeDraft(outlines) : null);
  if (draft !== null) {
    const complete = withDraft(base, '当前有效剧本', draft);
    if (projectContextFits(complete)) return complete;
  }
  if (userText === undefined) return base;

  const { scope } = turn;
  if (scope.kind === 'discussion') {
    const summary = withDraft(base, '当前有效剧本', '正文超出会话可用空间，本轮提供大纲。');
    return projectContextFits(summary) ? summary : base;
  }
  let scopedDraft = draft;
  if (scopedDraft === null) {
    const target = outlines.find(({ text }) => text !== null);
    if (target?.text) scopedDraft = episodeDraft([target]);
  }

  if (scopedDraft !== null) {
    // For a scene, the containing episode may still give the best context when it fits.
    const scopes =
      scope.kind === 'scene' && scope.episode !== undefined
        ? [{ kind: 'episode' as const, episode: scope.episode }, scope]
        : [scope];
    for (const selectedScope of scopes) {
      const excerpt = dialogueExcerpt(scopedDraft, selectedScope);
      if (excerpt === null) continue;
      const focused = withDraft(base, '当前有效剧本选段', excerpt);
      if (projectContextFits(focused)) return focused;
      if (scope.kind === 'append') {
        const ending = fitEnding(base, excerpt);
        if (ending !== undefined) return ending;
      }
    }
  }
  throw new ConversationError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'CONVERSATION_CONTEXT_TOO_LARGE');
}

function applyStructure(
  current: ScriptStructure,
  episodes: readonly DialogueEpisode[],
  previous: ReturnType<typeof dialogueEpisodes>,
  text: string,
): ScriptStructure {
  const next = dialogueEpisodes(text);
  const items = current.items.map((item, index) => {
    const replacement = next[index]!;
    const prior = previous[index]!;
    const effective = episodes[index]!.text ?? item.text;
    if (replacement.text === prior.text && replacement.title === prior.title)
      return effective === item.text ? item : { ...item, text: effective };
    return { ...item, title: replacement.title || item.title, text: replacement.text };
  });
  for (const episode of next.slice(items.length)) {
    items.push({
      ...emptyEpisodeDetails,
      itemId: createId(),
      title: episode.title || `第${episode.number}集`,
      summary: '',
      text: episode.text,
    });
  }
  return { ...current, items };
}

export class DramaDialogue {
  readonly workspace: ScriptWorkspace;
  constructor(workspace: ScriptWorkspace) {
    this.workspace = workspace;
  }

  readonly resolveContext: ConversationProjectContextResolver = ({
    ownerId,
    conversationId,
    userText,
    signal,
  }) => {
    const { db } = this.workspace;
    return db.read(async (client) => {
      const linked = (
        await client.query<DraftSnapshot & { projectId: string }>(
          `SELECT project_id AS "projectId", ${settingsProjection}, text AS draft
           FROM mio_drama_script_workspaces w WHERE owner_id=$1 AND conversation_id=$2`,
          [ownerId, conversationId],
        )
      ).rows[0];
      if (!linked) return null;
      const project = await db.project(client, ownerId, linked.projectId);
      return {
        ownerId,
        conversationId,
        snapshot: await dialogueSnapshot(this.workspace, client, project, linked, userText),
      };
    }, signal);
  };

  bind(actor: Principal, projectId: string, conversations: DramaConversations, modelRef?: string) {
    const { db } = this.workspace;
    return db.write(actor.userId, async (client) => {
      const project = await db.project(client, actor.userId, projectId, true);
      const workspace = (
        await client.query<Pick<WorkspaceRow, 'stage' | 'conversationId'> & DraftSnapshot>(
          `SELECT stage,conversation_id AS "conversationId", ${settingsProjection},
            CASE WHEN conversation_id IS NULL THEN text ELSE '' END AS draft
           FROM mio_drama_script_workspaces w WHERE owner_id=$1 AND project_id=$2`,
          [actor.userId, projectId],
        )
      ).rows[0]!;
      if (workspace.conversationId !== null)
        return { conversationId: workspace.conversationId, purpose: 'drama-script' as const };
      editable(workspace);
      const snapshot = await dialogueSnapshot(this.workspace, client, project, workspace);
      // Reuse the conversation boundary's serializer and exact 64 KiB check.
      await loadConversationProjectContext(
        async () => ({
          ownerId: actor.userId,
          conversationId: projectId,
          snapshot,
        }),
        { ownerId: actor.userId, conversationId: projectId, signal: new AbortController().signal },
      );
      const conversation = await conversations.create(actor, modelRef, 'drama-script');
      await client.query(
        `UPDATE mio_drama_script_workspaces SET conversation_id=$3,stage='dialogue',revision=revision+1 WHERE owner_id=$1 AND project_id=$2`,
        [actor.userId, projectId, conversation.id],
      );
      return { conversationId: conversation.id, purpose: 'drama-script' as const };
    });
  }

  async adopt(
    actor: Principal,
    projectId: string,
    input: AdoptionInput,
    conversations: DramaConversations,
  ) {
    const { db } = this.workspace;
    const scope = `adoption:${projectId}`;
    const checkConversation = (workspace: Pick<WorkspaceRow, 'conversationId'>) => {
      if (workspace.conversationId !== input.conversationId)
        throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_CONVERSATION_MISMATCH');
    };
    type Adoption = ScriptWorkspaceRow & { applied: boolean } & Pick<
        Awaited<ReturnType<DramaConversations['readCompletedTurnText']>>,
        'truncation'
      >;
    const prior = await db.read(async (client) => {
      const existing = await db.replayed<Adoption>(
        client,
        actor.userId,
        scope,
        input.requestId,
        input,
        true,
      );
      if (existing === undefined)
        checkConversation(
          await this.workspace.admission(client, actor.userId, projectId, input.baseRevision),
        );
      return existing;
    });
    if (prior !== undefined) return prior;

    const body = await conversations.readCompletedTurnText(
      actor,
      input.conversationId,
      input.turnRequestId,
    );
    const mode = input.mode;
    return db.write(actor.userId, (client) =>
      db.replay(client, actor.userId, scope, input.requestId, input, async () => {
        const { project, ...workspace } = await this.workspace.lock(
          client,
          actor.userId,
          projectId,
          input.baseRevision,
        );
        void project;
        editable(workspace);
        checkConversation(workspace);
        if (mode === 'replace') {
          if (body.truncation !== undefined)
            throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_TURN_TRUNCATED');
          const text = normalizeScriptText(body.text);
          if (countCodePoints(text) > MAX_SCRIPT_CODE_POINTS) scriptTooLarge();
          const episodes = orderedScriptEpisodes(text);
          if (
            episodes.length === 0 ||
            episodes.length > MAX_DRAMA_EPISODES ||
            episodes.some((episode) => !episode.text.trim())
          )
            throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_DRAFT_REQUIRED');
          const turn = readDialogueTurn(body.userText, workspace.dialogueSettings).initial;
          const inheritedCount = workspace.dialogueSettings.episodeCount;
          const episodeCount = turn.episodeCountSpecified
            ? turn.settings.episodeCount
            : inheritedCount !== null && inheritedCount !== episodes.length
              ? null
              : inheritedCount;
          const dialogueSettings: ScriptDialogueSettings = {
            episodeCount,
            episodeDurationSeconds: turn.settings.episodeDurationSeconds,
          };
          const structure = await this.workspace.structure(client, projectId);
          if (
            workspace.stage === 'dialogue' &&
            structure?.data == null &&
            text === normalizeScriptText(workspace.text) &&
            dialogueSettings.episodeCount === workspace.dialogueSettings.episodeCount &&
            dialogueSettings.episodeDurationSeconds ===
              workspace.dialogueSettings.episodeDurationSeconds
          )
            return { ...workspace, applied: true };
          const saved = await this.workspace.save(client, actor.userId, projectId, {
            text,
            stage: 'dialogue',
            source: 'dialogue',
            structure: null,
            dialogueSettings,
          });
          await db.recordContentEdit(client, actor.userId, projectId);
          return { ...saved, applied: true };
        }
        if (body.truncation !== undefined)
          return { ...workspace, applied: false, truncation: body.truncation };

        const { current, episodes } = await this.workspace.dialogueSource(
          client,
          actor.userId,
          projectId,
          null,
          undefined,
          true,
        );
        const numbered = current || !workspace.text.trim() ? episodes : [];
        const turns = readDialogueTurn(body.userText, workspace.dialogueSettings);
        const turn = numbered.length || workspace.text.trim() ? turns.existing : turns.initial;
        if (turn.scope.kind === 'discussion') return { ...workspace, applied: false };
        // Parse headings on normalized inputs. The merge adds only LF separators.
        const previous = normalizeScriptText(
          numbered.length ? episodeDraft(numbered) : workspace.text,
        );
        const text = applyDialogueTurn(previous, normalizeScriptText(body.text), turn);
        if (text === null) return { ...workspace, applied: false };
        if (countCodePoints(text) > MAX_SCRIPT_CODE_POINTS) scriptTooLarge();
        let updated: ScriptStructure | null = null;
        if (current && turn.scope.kind !== 'rewrite' && turn.scope.kind !== 'draft') {
          const prior = dialogueEpisodes(previous);
          if (prior.length !== current.items.length) return { ...workspace, applied: false };
          updated = applyStructure(current, numbered, prior, text);
          if (!structureFitsBudget(updated))
            throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'STRUCTURE_TOO_LARGE');
        }
        const dialogueSettings: ScriptDialogueSettings = {
          episodeCount:
            turn.scope.kind === 'append'
              ? turn.settings.episodeCount === null
                ? null
                : dialogueEpisodes(text).length
              : turn.scope.kind === 'episode' || turn.scope.kind === 'scene'
                ? workspace.dialogueSettings.episodeCount
                : turn.settings.episodeCount,
          episodeDurationSeconds: turn.settings.episodeDurationSeconds,
        };
        if (
          text === previous &&
          dialogueSettings.episodeCount === workspace.dialogueSettings.episodeCount &&
          dialogueSettings.episodeDurationSeconds ===
            workspace.dialogueSettings.episodeDurationSeconds
        )
          return { ...workspace, applied: false };

        const saved = await this.workspace.save(client, actor.userId, projectId, {
          text,
          stage: 'dialogue',
          source: 'dialogue',
          structure: updated,
          dialogueSettings,
        });
        await db.recordContentEdit(client, actor.userId, projectId);
        return { ...saved, applied: true };
      }),
    );
  }
}
