import { HTTP_STATUS } from '@mio/foundation/http-status';
import { ConversationError } from './contracts.ts';
import type { ScriptDraftPlan } from './contracts.ts';

export const MAX_PROJECT_CONTEXT_BYTES = 64 * 1024;

export interface ConversationProjectSnapshot {
  readonly scriptSummary?: string;
  readonly worldbuilding?: string;
  readonly characters?: readonly string[];
}

interface ProjectContextLookup {
  readonly ownerId: string;
  readonly conversationId: string;
  readonly userText?: string;
  readonly signal: AbortSignal;
}

function serializeProjectSnapshot(
  scriptSummary: string | undefined,
  worldbuilding: string | undefined,
  characters: readonly string[] | undefined,
) {
  return JSON.stringify({ scriptSummary, worldbuilding, characters });
}

export function projectContextFits({
  scriptSummary,
  worldbuilding,
  characters,
}: ConversationProjectSnapshot): boolean {
  return (
    Buffer.byteLength(serializeProjectSnapshot(scriptSummary, worldbuilding, characters)) <=
    MAX_PROJECT_CONTEXT_BYTES
  );
}

/** The business domain owns the lookup and can return null for an unlinked conversation. */
export type ConversationProjectContextResolver = (lookup: ProjectContextLookup) => Promise<{
  readonly ownerId: string;
  readonly conversationId: string;
  readonly snapshot: ConversationProjectSnapshot;
  readonly scriptWriting?: true;
  readonly scriptDraft?: ScriptDraftPlan;
} | null>;

export async function loadConversationProjectContext(
  resolve: ConversationProjectContextResolver,
  lookup: ProjectContextLookup,
): Promise<
  | {
      readonly projectContext: string;
      readonly scriptWriting?: true;
      readonly scriptDraft?: ScriptDraftPlan;
    }
  | undefined
> {
  const { ownerId, conversationId } = lookup;
  let serialized: string;
  let scriptWriting: true | undefined;
  let scriptDraft: ScriptDraftPlan | undefined;
  try {
    const context = await resolve(lookup);
    if (context === null) return;
    if (context.ownerId !== ownerId || context.conversationId !== conversationId)
      throw new Error('Project context ownership mismatch');
    const { snapshot } = context;
    if (
      typeof snapshot !== 'object' ||
      !snapshot ||
      Array.isArray(snapshot) ||
      Object.keys(snapshot).some(
        (key) => !['scriptSummary', 'worldbuilding', 'characters'].includes(key),
      )
    )
      throw new Error('Invalid project snapshot');
    const { scriptSummary, worldbuilding, characters } = snapshot;
    if (
      (scriptSummary !== undefined && typeof scriptSummary !== 'string') ||
      (worldbuilding !== undefined && typeof worldbuilding !== 'string') ||
      (characters !== undefined && !Array.isArray(characters))
    )
      throw new Error('Invalid project snapshot fields');
    const characterNotes = characters === undefined ? undefined : Array.from(characters);
    if (characterNotes?.some((note) => typeof note !== 'string'))
      throw new Error('Invalid project character notes');
    serialized = serializeProjectSnapshot(scriptSummary, worldbuilding, characterNotes);
    if (context.scriptWriting === true) scriptWriting = true;
    if (context.scriptDraft) scriptDraft = context.scriptDraft;
  } catch (error) {
    if (error instanceof ConversationError && error.code === 'CONVERSATION_CONTEXT_TOO_LARGE')
      throw error;
    throw new ConversationError(
      HTTP_STATUS.SERVICE_UNAVAILABLE,
      'CONVERSATION_CONTEXT_UNAVAILABLE',
    );
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PROJECT_CONTEXT_BYTES)
    throw new ConversationError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'CONVERSATION_CONTEXT_TOO_LARGE');
  return {
    projectContext: serialized,
    ...(scriptWriting && { scriptWriting }),
    ...(scriptDraft && { scriptDraft }),
  };
}
