import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { ConversationService } from '../conversations/service.ts';
import type { Principal } from '../conversations/contracts.ts';
import { loadConversationProjectContext } from '../conversations/project-context.ts';
import type {
  ConversationProjectContextResolver,
  ConversationProjectSnapshot,
} from '../conversations/project-context.ts';
import { DramaError } from './contracts.ts';
import type { EpisodeRow, ProjectRow, WorkspaceRow } from './contracts.ts';
import { emptyScriptDesign } from './script-contracts.ts';
import type { AdoptionInput, StructureSubject } from './script-contracts.ts';
import { MAX_EPISODE_TEXT_BYTES } from './structure-limits.ts';
import type { PoolClient, StyleSnapshot } from './database.ts';
import type { ScriptWorkspace } from './script-workspace.ts';
import { editable } from './script-workspace.ts';

export type DramaConversations = Pick<ConversationService, 'create' | 'readCompletedTurnText'>;

type DialogueEpisode = Pick<EpisodeRow, 'itemId' | 'episodeNumber' | 'title' | 'summary'>;
type DialogueStructure = Awaited<ReturnType<ScriptWorkspace['dialogueStructure']>>;
type DialogueSubject = Pick<StructureSubject, 'kind' | 'name' | 'description'>;

// The draft column can be large. Project and owner both scope the checks before PostgreSQL reads it.
const currentDraftProjection = `CASE WHEN NOT EXISTS (
    SELECT 1 FROM mio_drama_structures s WHERE s.owner_id=w.owner_id AND s.project_id=w.project_id
      AND s.data IS NOT NULL AND s.data<>'null'::jsonb
  ) AND NOT EXISTS (
    SELECT 1 FROM mio_drama_episodes e WHERE e.owner_id=w.owner_id AND e.project_id=w.project_id
  ) THEN w.text ELSE '' END`;

/** Fixed property order and domain-owned fields; native messages use only the three whitelisted keys. */
function snapshot(
  project: ProjectRow,
  structure: DialogueStructure | null,
  episodes: readonly DialogueEpisode[],
  subjects: readonly DialogueSubject[],
  style: StyleSnapshot,
  draft: string,
): ConversationProjectSnapshot {
  const data = structure?.data ?? null;
  const published = structure?.publishedItemIds;
  const matchesPublished =
    data !== null &&
    published?.length === data.items.length &&
    data.items.every((item, index) => item.itemId === published[index]);
  const formalNumbers = matchesPublished
    ? new Map(episodes.map(({ itemId, episodeNumber }) => [itemId, episodeNumber]))
    : undefined;
  const design = data?.scriptDesign ?? emptyScriptDesign;
  const outlines =
    data === null
      ? episodes
      : data.items.map(({ itemId, title, summary }, index) => ({
          episodeNumber: formalNumbers?.get(itemId) ?? index + 1,
          title,
          summary,
        }));
  const kindNames = { character: '角色', scene: '场景', prop: '道具' };
  return {
    scriptSummary: [
      `故事梗概：${design.storySynopsis}`,
      `故事背景：${design.storyBackground}`,
      `核心冲突：${design.coreConflict}`,
      ...outlines.map(
        ({ episodeNumber, title, summary }) => `第${episodeNumber}集：${title}\n${summary}`,
      ),
      ...(draft.trim().length === 0 ? [] : [`当前剧本原稿：\n${draft}`]),
    ].join('\n'),
    worldbuilding: [
      `世界观设定：${design.worldSetting}`,
      `视觉风格：${project.visualStyle}`,
      `风格名称：${style.name}`,
      `风格说明：${style.profile}`,
      `创作模式：${project.creationMode}`,
      `画幅：${project.aspectRatio}`,
      `语言：${project.language}`,
      `项目备注：${project.notes}`,
    ].join('\n'),
    characters: (subjects.length === 0 ? (data?.subjects ?? []) : subjects).map(
      ({ kind, name, description }) => `${kindNames[kind]} ${name}：${description}`,
    ),
  };
}

const firstEpisodeHeading = /^## 第([1-9]\d*)集(?=[ \t：:—\r\n-]|$)/u;
const allEpisodeHeadings = new RegExp(firstEpisodeHeading.source, 'gmu');

function adoptedText(previous: string, incoming: string): string {
  const trimmed = incoming.trimStart();
  const next = firstEpisodeHeading.exec(trimmed);
  if (next === null) return incoming;
  let count = 0;
  for (const heading of previous.matchAll(allEpisodeHeadings))
    if (Number(heading[1]) !== ++count) return incoming;
  return count > 0 && Number(next[1]) > count ? `${previous.trimEnd()}\n\n${trimmed}` : incoming;
}

async function dialogueSnapshot(
  workspace: ScriptWorkspace,
  client: PoolClient,
  project: ProjectRow,
  draft: string,
) {
  const structure = await workspace.dialogueStructure(client, project.ownerId, project.id);
  const episodes = await client.query<DialogueEpisode>(
    `SELECT item_id AS "itemId",episode_number AS "episodeNumber",title,summary
     FROM mio_drama_episodes WHERE owner_id=$1 AND project_id=$2 ORDER BY episode_number,id`,
    [project.ownerId, project.id],
  );
  const subjects = await client.query<DialogueSubject>(
    'SELECT kind,name,description FROM mio_drama_subjects WHERE owner_id=$1 AND project_id=$2 ORDER BY kind,name,id',
    [project.ownerId, project.id],
  );
  const style = await workspace.db.styleSnapshot(client, project.ownerId, project.visualStyle);
  if (style === undefined) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STYLE_NOT_FOUND');
  return snapshot(project, structure, episodes.rows, subjects.rows, style, draft);
}

export class DramaDialogue {
  readonly workspace: ScriptWorkspace;
  constructor(workspace: ScriptWorkspace) {
    this.workspace = workspace;
  }

  readonly resolveContext: ConversationProjectContextResolver = ({
    ownerId,
    conversationId,
    signal,
  }) => {
    const { db } = this.workspace;
    return db.read(async (client) => {
      const linked = (
        await client.query<{ projectId: string; draft: string }>(
          `SELECT project_id AS "projectId", ${currentDraftProjection} AS draft
           FROM mio_drama_script_workspaces w WHERE owner_id=$1 AND conversation_id=$2`,
          [ownerId, conversationId],
        )
      ).rows[0];
      if (!linked) return null;
      const project = await db.project(client, ownerId, linked.projectId);
      return {
        ownerId,
        conversationId,
        snapshot: await dialogueSnapshot(this.workspace, client, project, linked.draft),
      };
    }, signal);
  };

  bind(actor: Principal, projectId: string, conversations: DramaConversations, modelRef?: string) {
    const { db } = this.workspace;
    return db.write(actor.userId, async (client) => {
      const project = await db.project(client, actor.userId, projectId, true);
      const workspace = (
        await client.query<Pick<WorkspaceRow, 'stage' | 'conversationId'> & { draft: string }>(
          `SELECT stage,conversation_id AS "conversationId",
            CASE WHEN conversation_id IS NULL THEN ${currentDraftProjection} ELSE '' END AS draft
           FROM mio_drama_script_workspaces w WHERE owner_id=$1 AND project_id=$2`,
          [actor.userId, projectId],
        )
      ).rows[0]!;
      if (workspace.conversationId !== null)
        return { conversationId: workspace.conversationId, purpose: 'drama-script' as const };
      editable(workspace);
      const context = await dialogueSnapshot(this.workspace, client, project, workspace.draft);
      // Reuse the conversation boundary's serializer and exact 64 KiB check, not a second limit implementation.
      await loadConversationProjectContext(
        async () => ({
          ownerId: actor.userId,
          conversationId: projectId,
          snapshot: context,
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
    type Adoption = WorkspaceRow &
      Pick<Awaited<ReturnType<DramaConversations['readCompletedTurnText']>>, 'truncation'>;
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
        const workspace = await this.workspace.lock(
          client,
          actor.userId,
          projectId,
          input.baseRevision,
        );
        editable(workspace);
        checkConversation(workspace);
        const text = adoptedText(workspace.text, body.text);
        if (Buffer.byteLength(text) > MAX_EPISODE_TEXT_BYTES)
          throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'SCRIPT_TOO_LARGE');
        const saved = await this.workspace.save(client, actor.userId, projectId, {
          text,
          stage: 'dialogue',
          source: 'dialogue',
          structure: null,
        });
        return {
          ...saved,
          ...(body.truncation === undefined ? {} : { truncation: body.truncation }),
        };
      }),
    );
  }
}
