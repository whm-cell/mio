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
import type { EpisodeRow, ProjectRow, WorkspaceRow } from './contracts.ts';
import { emptyEpisodeDetails, emptyScriptDesign } from './script-contracts.ts';
import type {
  AdoptionInput,
  ScriptDialogueSettings,
  ScriptStructure,
  ScriptWorkspaceRow,
  StructureSubject,
} from './script-contracts.ts';
import { MAX_EPISODE_TEXT_BYTES, structureFitsBudget } from './structure-limits.ts';
import type { PoolClient, StyleSnapshot } from './database.ts';
import type { ScriptWorkspace } from './script-workspace.ts';
import { editable } from './script-workspace.ts';
import {
  applyDialogueTurn,
  dialogueEpisodeBody,
  dialogueEpisodes,
  dialogueExcerpt,
  readDialogueTurn,
  renderDialogueEpisode,
  prepareDialogueDelivery,
  type EstimateAdjustment,
  type DialogueDraftIssue,
} from './script-dialogue-turn.ts';

export type DramaConversations = Pick<ConversationService, 'create' | 'readCompletedTurnText'>;

type DialogueEpisode = Pick<EpisodeRow, 'itemId' | 'episodeNumber' | 'title' | 'summary'> & {
  readonly text: string | null;
};
type DialogueStructure = Awaited<ReturnType<ScriptWorkspace['dialogueStructure']>>;
type DialogueSubject = Pick<StructureSubject, 'kind' | 'name' | 'description'>;
type DraftSnapshot = Pick<ScriptWorkspaceRow, 'revision' | 'dialogueSettings'> & { draft: string };

const currentDraftProjection = `CASE WHEN NOT EXISTS (
    SELECT 1 FROM mio_drama_structures s WHERE s.owner_id=w.owner_id AND s.project_id=w.project_id
      AND s.data IS NOT NULL AND s.data<>'null'::jsonb
  ) THEN w.text ELSE '' END`;
const settingsProjection = 'revision,dialogue_settings AS "dialogueSettings"';

function numberedEpisodes(
  episodes: readonly DialogueEpisode[],
  items: readonly Pick<DialogueEpisode, 'itemId' | 'title' | 'summary' | 'text'>[],
  published: readonly string[] | null | undefined,
): DialogueEpisode[] {
  const retainsOrder =
    published?.length && published.every((id, index) => id === items[index]?.itemId);
  const formal = retainsOrder
    ? new Map(episodes.map(({ itemId, episodeNumber }) => [itemId, episodeNumber]))
    : new Map<string, number>();
  const max = retainsOrder ? episodes.reduce((n, item) => Math.max(n, item.episodeNumber), 0) : 0;
  return items.map((item, index) => ({
    ...item,
    episodeNumber:
      formal.get(item.itemId!) ?? (retainsOrder ? max + index + 1 - published.length : index + 1),
  }));
}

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
  structure: DialogueStructure,
  outlines: readonly DialogueEpisode[],
  subjects: readonly DialogueSubject[],
  style: StyleSnapshot,
  source: DraftSnapshot,
  turn: ReturnType<typeof readDialogueTurn>,
): ConversationProjectSnapshot {
  const data = structure?.data;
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

async function readEpisodes(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  bodyBudget: number | null,
  targetNumber?: number,
) {
  return (
    await client.query<DialogueEpisode>(
      `SELECT item_id AS "itemId",episode_number AS "episodeNumber",title,summary,
       CASE WHEN $3::integer IS NULL OR sum(octet_length(text)) OVER ()<=$3 OR episode_number=$4 THEN text END AS text
     FROM mio_drama_episodes WHERE owner_id=$1 AND project_id=$2 ORDER BY episode_number,id`,
      [ownerId, projectId, bodyBudget, targetNumber ?? null],
    )
  ).rows;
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
) {
  const { ownerId, id, visualStyle } = project;
  const structure = await workspace.dialogueStructure(
    client,
    ownerId,
    id,
    MAX_PROJECT_CONTEXT_BYTES,
  );
  const formal = await readEpisodes(
    client,
    ownerId,
    id,
    structure?.data || source.draft.trim() ? 0 : MAX_PROJECT_CONTEXT_BYTES,
  );
  const outlines = structure?.data
    ? numberedEpisodes(formal, structure.data.items, structure.publishedItemIds)
    : formal;
  const subjects = await client.query<DialogueSubject>(
    'SELECT kind,name,description FROM mio_drama_subjects WHERE owner_id=$1 AND project_id=$2 ORDER BY kind,name,id',
    [ownerId, id],
  );
  const style = await workspace.db.styleSnapshot(client, ownerId, visualStyle);
  if (style === undefined) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STYLE_NOT_FOUND');
  const raw = source.draft.trim() ? source.draft : null;
  const hasDraft = raw !== null || outlines.length > 0;
  const turn = readDialogueTurn(userText ?? '', hasDraft, source.dialogueSettings);
  const base = snapshot(project, structure, outlines, subjects.rows, style, source, turn);
  const { scope } = turn;
  const currentEpisodeCount =
    scope.kind === 'rewrite' ? (raw ? dialogueEpisodes(raw).length : outlines.length) : 0;
  const context = (value: ConversationProjectSnapshot) => ({
    snapshot: value,
    ...(turn.scope.kind !== 'discussion' && { scriptWriting: true as const }),
    ...((scope.kind === 'draft' || scope.kind === 'rewrite') && {
      scriptDraft: {
        revision: source.revision,
        maxBodyBytes: MAX_EPISODE_TEXT_BYTES,
        episodeCount: turn.settings.episodeCount ?? (currentEpisodeCount || null),
      },
    }),
  });
  if (!hasDraft || !projectContextFits(base)) return context(base);
  const draft =
    raw ?? (outlines.every(({ text }) => text !== null) ? episodeDraft(outlines) : null);
  if (draft !== null) {
    const complete = withDraft(base, '当前有效剧本', draft);
    if (projectContextFits(complete)) return context(complete);
  }
  if (userText === undefined) return context(base);

  if (scope.kind === 'discussion') {
    const summary = withDraft(base, '当前有效剧本', '正文超出会话可用空间，本轮提供大纲。');
    return context(projectContextFits(summary) ? summary : base);
  }
  let scopedDraft = draft;
  if (scopedDraft === null) {
    const number =
      scope.kind === 'append'
        ? outlines.reduce((max, episode) => Math.max(max, episode.episodeNumber), 0)
        : 'episode' in scope
          ? scope.episode
          : undefined;
    const target = outlines.find(({ episodeNumber }) => episodeNumber === number);
    if (target) {
      const selected = structure?.data
        ? (
            await workspace.dialogueStructure(
              client,
              ownerId,
              id,
              MAX_PROJECT_CONTEXT_BYTES,
              target.itemId!,
            )
          )?.data?.items.find(({ itemId }) => itemId === target.itemId)?.text
        : (await readEpisodes(client, ownerId, id, MAX_PROJECT_CONTEXT_BYTES, number)).find(
            ({ episodeNumber }) => episodeNumber === number,
          )?.text;
      if (selected) scopedDraft = episodeDraft([{ ...target, text: selected }]);
    }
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
      if (projectContextFits(focused)) return context(focused);
      if (scope.kind === 'append') {
        const ending = fitEnding(base, excerpt);
        if (ending !== undefined) return context(ending);
      }
    }
  }
  throw new ConversationError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'CONVERSATION_CONTEXT_TOO_LARGE');
}

function applyStructure(
  current: ScriptStructure | null,
  episodes: readonly DialogueEpisode[],
  text: string,
  kind: ReturnType<typeof readDialogueTurn>['scope']['kind'],
): ScriptStructure | null {
  if (!current || kind === 'draft' || kind === 'rewrite') return null;
  const next = dialogueEpisodes(text);
  const items = current.items.map((item, index) => {
    const replacement = next[index]!;
    const prior = episodes[index]!;
    const effective = prior.text ?? item.text;
    if (
      replacement.text === dialogueEpisodeBody(effective).trim() &&
      replacement.title === prior.title
    )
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
          `SELECT project_id AS "projectId", ${settingsProjection}, ${currentDraftProjection} AS draft
           FROM mio_drama_script_workspaces w WHERE owner_id=$1 AND conversation_id=$2`,
          [ownerId, conversationId],
        )
      ).rows[0];
      if (!linked) return null;
      const project = await db.project(client, ownerId, linked.projectId);
      return {
        ownerId,
        conversationId,
        ...(await dialogueSnapshot(this.workspace, client, project, linked, userText)),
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
            CASE WHEN conversation_id IS NULL THEN ${currentDraftProjection} ELSE '' END AS draft
           FROM mio_drama_script_workspaces w WHERE owner_id=$1 AND project_id=$2`,
          [actor.userId, projectId],
        )
      ).rows[0]!;
      if (workspace.conversationId !== null)
        return { conversationId: workspace.conversationId, purpose: 'drama-script' as const };
      editable(workspace);
      const context = await dialogueSnapshot(this.workspace, client, project, workspace);
      // Reuse the conversation boundary's serializer and exact 64 KiB check.
      await loadConversationProjectContext(
        async () => ({
          ownerId: actor.userId,
          conversationId: projectId,
          snapshot: context.snapshot,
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
    type Adoption = ScriptWorkspaceRow & {
      applied: boolean;
      draftIssue?: DialogueDraftIssue;
      estimateAdjustment?: EstimateAdjustment;
    } & Pick<Awaited<ReturnType<DramaConversations['readCompletedTurnText']>>, 'truncation'>;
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
    return db.write(actor.userId, (client) =>
      db.replay(client, actor.userId, scope, input.requestId, input, async () => {
        const { project, ...workspace } = await this.workspace.lock(
          client,
          actor.userId,
          projectId,
          input.baseRevision,
        );
        editable(workspace);
        checkConversation(workspace);
        if (body.truncation !== undefined)
          return { ...workspace, applied: false, truncation: body.truncation };
        if (body.workspaceRevision !== undefined && body.workspaceRevision !== workspace.revision)
          throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_DRAFT_SOURCE_CHANGED');

        const current = (await this.workspace.structure(client, projectId))?.data ?? null;
        const useEpisodes = current !== null || !workspace.text.trim();
        const formal = useEpisodes
          ? await readEpisodes(
              client,
              actor.userId,
              projectId,
              current ? 0 : MAX_EPISODE_TEXT_BYTES,
            )
          : [];
        const projected = current
          ? await this.workspace.dialogueStructure(client, actor.userId, projectId, null)
          : null;
        const numbered = projected?.data
          ? numberedEpisodes(formal, projected.data.items, projected.publishedItemIds)
          : formal;
        const turn = readDialogueTurn(
          body.userText,
          numbered.length > 0 || workspace.text.trim().length > 0,
          workspace.dialogueSettings,
        );
        if (turn.scope.kind === 'discussion') return { ...workspace, applied: false };
        if (turn.scope.kind !== 'rewrite' && numbered.some(({ text }) => text === null))
          throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'SCRIPT_TOO_LARGE');
        const previous = numbered.length ? episodeDraft(numbered) : workspace.text;
        const scoped = applyDialogueTurn(previous, body.text, turn);
        if (!scoped) return { ...workspace, applied: false };
        const delivery = prepareDialogueDelivery(scoped.text, turn, project.creationMode);
        if ('draftIssue' in delivery)
          return { ...workspace, applied: false, draftIssue: delivery.draftIssue };
        const text = scoped.prefix + delivery.text;
        if (
          current &&
          turn.scope.kind !== 'rewrite' &&
          dialogueEpisodes(previous).length !== current.items.length
        )
          return { ...workspace, applied: false };
        if (Buffer.byteLength(text) > MAX_EPISODE_TEXT_BYTES)
          throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'SCRIPT_TOO_LARGE');
        const updated = applyStructure(current, numbered, text, turn.scope.kind);
        if (updated && !structureFitsBudget(updated))
          throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'STRUCTURE_TOO_LARGE');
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
        return {
          ...saved,
          applied: true,
          ...(delivery.estimateAdjustment && { estimateAdjustment: delivery.estimateAdjustment }),
        };
      }),
    );
  }
}
