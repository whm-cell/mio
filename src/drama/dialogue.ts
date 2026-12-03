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
import type {
  AdoptionInput,
  ScriptStructure,
  StructureItem,
  StructureSubject,
} from './script-contracts.ts';
import type { DramaDatabase, PoolClient, StyleSnapshot } from './database.ts';
import type { ScriptWorkspace } from './script-workspace.ts';
import { editable } from './script-workspace.ts';

export type DramaConversations = Pick<ConversationService, 'create' | 'readCompletedTurnText'>;

type DialogueEpisode = Pick<EpisodeRow, 'itemId' | 'episodeNumber' | 'title' | 'summary'>;
type DialogueStructure = {
  data:
    | (Pick<ScriptStructure, 'scriptDesign' | 'worldbuilding' | 'subjects'> & {
        items: readonly Pick<StructureItem, 'itemId' | 'title' | 'summary'>[];
      })
    | null;
  publishedItemIds: readonly (string | null)[] | null;
};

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
  subjects: readonly StructureSubject[],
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
      ...(draft.trim().length === 0 ? {} : { currentDraft: draft }),
    }),
    worldbuilding: JSON.stringify({
      visualStyle: project.visualStyle,
      creationMode: project.creationMode,
      aspectRatio: project.aspectRatio,
      setting: data?.worldbuilding ?? '',
      visualStyleName: style.name,
      visualStyleDna: style.profile,
      language: project.language,
      notes: project.notes,
    }),
    characters: (subjects.length === 0 ? (data?.subjects ?? []) : subjects).map(
      ({ kind, name, description }) => JSON.stringify({ kind, name, description }),
    ),
  };
}

async function dialogueSnapshot(
  db: DramaDatabase,
  client: PoolClient,
  project: ProjectRow,
  draft: string,
) {
  const structure = await client.query<DialogueStructure>(
    `SELECT CASE WHEN data IS NULL OR data='null'::jsonb THEN NULL ELSE jsonb_build_object(
        'scriptDesign',data->'scriptDesign','worldbuilding',data->'worldbuilding',
        'items',ARRAY(
          SELECT jsonb_build_object('itemId',item->'itemId','title',item->'title','summary',item->'summary')
          FROM jsonb_array_elements(data->'items') WITH ORDINALITY i(item,position) ORDER BY position
        ),
        'subjects',data->'subjects'
      ) END AS data,
      CASE WHEN jsonb_typeof(published_data->'items')='array' THEN ARRAY(
        SELECT item->>'itemId' FROM jsonb_array_elements(published_data->'items')
          WITH ORDINALITY i(item,position) ORDER BY position
      ) END AS "publishedItemIds"
     FROM mio_drama_structures WHERE owner_id=$1 AND project_id=$2`,
    [project.ownerId, project.id],
  );
  const episodes = await client.query<DialogueEpisode>(
    `SELECT item_id AS "itemId",episode_number AS "episodeNumber",title,summary
     FROM mio_drama_episodes WHERE owner_id=$1 AND project_id=$2 ORDER BY episode_number,id`,
    [project.ownerId, project.id],
  );
  const subjects = await client.query<StructureSubject>(
    'SELECT kind,name,description FROM mio_drama_subjects WHERE owner_id=$1 AND project_id=$2 ORDER BY kind,name,id',
    [project.ownerId, project.id],
  );
  const style = await db.styleSnapshot(client, project.ownerId, project.visualStyle);
  if (style === undefined) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STYLE_NOT_FOUND');
  return snapshot(project, structure.rows[0] ?? null, episodes.rows, subjects.rows, style, draft);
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
        snapshot: await dialogueSnapshot(db, client, project, linked.draft),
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
      const context = await dialogueSnapshot(db, client, project, workspace.draft);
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
