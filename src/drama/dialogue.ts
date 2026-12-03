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
import type { AdoptionInput, StructureRow, StructureSubject } from './script-contracts.ts';
import { episodeColumns, workspaceColumns } from './database.ts';
import type { PoolClient } from './database.ts';
import type { ScriptWorkspace } from './script-workspace.ts';
import { editable } from './script-workspace.ts';

export type DramaConversations = Pick<ConversationService, 'create' | 'readCompletedTurnText'>;

/** Fixed property order and domain-owned fields; native messages use only the three whitelisted keys. */
function snapshot(
  project: ProjectRow,
  structure: StructureRow | null,
  episodes: readonly EpisodeRow[],
  subjects: readonly StructureSubject[],
): ConversationProjectSnapshot {
  const data = structure?.data ?? null;
  const published = structure?.publishedData?.items;
  const matchesPublished =
    data !== null &&
    published?.length === data.items.length &&
    data.items.every((item, index) => item.itemId === published[index]?.itemId);
  const formalNumbers = matchesPublished
    ? new Map(episodes.map(({ itemId, episodeNumber }) => [itemId, episodeNumber]))
    : undefined;
  return {
    scriptSummary: JSON.stringify({
      scriptDesign: data?.scriptDesign ?? '',
      episodes:
        data === null
          ? episodes.map(({ itemId, episodeNumber, title, summary }) => ({
              itemId,
              episodeNumber,
              title,
              summary,
            }))
          : data.items.map(({ itemId, title, summary }, index) => ({
              itemId,
              episodeNumber: formalNumbers?.get(itemId) ?? index + 1,
              title,
              summary,
            })),
    }),
    worldbuilding: JSON.stringify({
      visualStyle: project.visualStyle,
      creationMode: project.creationMode,
      aspectRatio: project.aspectRatio,
      setting: data?.worldbuilding ?? '',
    }),
    characters: (subjects.length === 0 ? (data?.subjects ?? []) : subjects).map(
      ({ kind, name, description }) => JSON.stringify({ kind, name, description }),
    ),
  };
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
        await client.query<{ projectId: string }>(
          `SELECT project_id AS "projectId" FROM mio_drama_script_workspaces WHERE owner_id=$1 AND conversation_id=$2`,
          [ownerId, conversationId],
        )
      ).rows[0];
      if (!linked) return null;
      const project = await db.project(client, ownerId, linked.projectId);
      const structure = await this.workspace.structure(client, linked.projectId);
      const episodes = await client.query<EpisodeRow>(
        `SELECT ${episodeColumns} FROM mio_drama_episodes WHERE project_id=$1 ORDER BY episode_number,id`,
        [linked.projectId],
      );
      const subjects = await client.query<StructureSubject>(
        'SELECT kind,name,description FROM mio_drama_subjects WHERE project_id=$1 ORDER BY kind,name,id',
        [linked.projectId],
      );
      return {
        ownerId,
        conversationId,
        snapshot: snapshot(project, structure, episodes.rows, subjects.rows),
      };
    }, signal);
  };

  bind(actor: Principal, projectId: string, conversations: DramaConversations, modelRef?: string) {
    const { db } = this.workspace;
    return db.write(actor.userId, async (client) => {
      const project = await db.project(client, actor.userId, projectId, true);
      const workspace = await db.workspace(client, projectId);
      if (workspace.conversationId !== null)
        return { conversationId: workspace.conversationId, purpose: 'drama-script' as const };
      editable(workspace);
      const structure = await this.workspace.structure(client, projectId);
      const episodes = (
        await client.query<EpisodeRow>(
          `SELECT ${episodeColumns} FROM mio_drama_episodes WHERE project_id=$1 ORDER BY episode_number,id`,
          [projectId],
        )
      ).rows;
      const subjects = (
        await client.query<StructureSubject>(
          'SELECT kind,name,description FROM mio_drama_subjects WHERE project_id=$1 ORDER BY kind,name,id',
          [projectId],
        )
      ).rows;
      // Reuse the conversation boundary's serializer and exact 64 KiB check, not a second limit implementation.
      await loadConversationProjectContext(
        async () => ({
          ownerId: actor.userId,
          conversationId: projectId,
          snapshot: snapshot(project, structure, episodes, subjects),
        }),
        { ownerId: actor.userId, conversationId: projectId, signal: new AbortController().signal },
      );
      const conversation = await conversations.create(actor, modelRef, 'drama-script');
      await client.query(
        `UPDATE mio_drama_script_workspaces SET conversation_id=$3,stage='dialogue',revision=revision+1 WHERE owner_id=$1 AND project_id=$2 RETURNING ${workspaceColumns}`,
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
    const checkAdoption = async (client: PoolClient, writing: boolean) => {
      const workspace = await this.workspace.admission(
        client,
        actor.userId,
        projectId,
        input.baseRevision,
        writing,
      );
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
      if (existing === undefined) await checkAdoption(client, false);
      return existing;
    });
    if (prior !== undefined) return prior;

    const body = await conversations.readCompletedTurnText(
      actor,
      input.conversationId,
      input.turnRequestId,
    );
    if (Buffer.byteLength(body.text) > 256 * 1024)
      throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'SCRIPT_TOO_LARGE');

    return db.write(actor.userId, (client) =>
      db.replay(client, actor.userId, scope, input.requestId, input, async () => {
        await checkAdoption(client, true);
        const saved = await this.workspace.save(client, actor.userId, projectId, {
          text: body.text,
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
