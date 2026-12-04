import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session';
import type { SessionEvent, SessionSeq, TurnEndReason } from '@deepseek-ai/dsh-session';
import type { CompletedTurnText, ScriptContinuation } from '../conversations/contracts.ts';
import { outputTruncation } from '../conversations/contracts.ts';
import {
  continueScriptDraft,
  scriptDraftPlanLine,
  startScriptDraft,
} from '../conversations/script-draft.ts';
import type { ScriptDraftBody } from '../conversations/script-draft.ts';

export const SCRIPT_CONTINUATION_SOURCE = 'mio-script-continuation';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'mio-script-continuation': ScriptContinuation & { kind: typeof SCRIPT_CONTINUATION_SOURCE };
  }
}

interface DraftTurn {
  readonly userText: string;
  readonly continuation?: ScriptContinuation;
  readonly parts: string[];
  readonly assistantSeqs: SessionSeq[];
  ending?: { seq: SessionSeq; kind: TurnEndReason['kind'] };
  hasTools: boolean;
}

interface DraftTrack {
  readonly original: DraftTurn;
  readonly continuation: DraftTurn[];
}

function draftOrigins(events: readonly SessionEvent[]) {
  const origins = new Set<string>();
  let candidate: string | undefined;
  for (const event of events) {
    if (event.type === 'user/message') {
      if (event.data.source.kind === SCRIPT_CONTINUATION_SOURCE)
        origins.add(event.data.source.originMessageId);
      if (event.data.source.kind === 'user') candidate = event.data.id;
    }
    if (candidate && event.type === 'assistant/message' && isAppendSurfaceEvent(event)) {
      if (
        event.data.message.content.some(
          (part) => part.type === 'text' && scriptDraftPlanLine.test(part.text.trimStart()),
        )
      )
        origins.add(candidate);
      candidate = undefined;
    }
  }
  return origins;
}

function draftTracks(events: readonly SessionEvent[], origins: ReadonlySet<string>) {
  const tracks = new Map<string, DraftTrack>();
  if (!origins.size) return tracks;

  let current: DraftTurn | undefined;
  let latestUser: string | undefined;
  for (const event of events) {
    if (event.type === 'turn/start') current = undefined;
    if (event.type === 'user/message' && isAppendSurfaceEvent(event)) {
      const { source } = event.data;
      if (source.kind === 'user') {
        latestUser = event.data.id;
        if (!origins.has(latestUser)) continue;
        current = {
          userText: event.data.content
            .flatMap((part) => (part.type === 'text' ? [part.text] : []))
            .join(''),
          parts: [],
          assistantSeqs: [],
          hasTools: false,
        };
        tracks.set(latestUser, { original: current, continuation: [] });
      } else if (
        source.kind === SCRIPT_CONTINUATION_SOURCE &&
        latestUser === source.originMessageId
      ) {
        current = {
          userText: '',
          continuation: source,
          parts: [],
          assistantSeqs: [],
          hasTools: false,
        };
        tracks.get(latestUser)?.continuation.push(current);
      }
    }
    if (!current) continue;
    if (event.type === 'tool/result' || event.type === 'tool/call') current.hasTools = true;
    if (event.type === 'assistant/message' && isAppendSurfaceEvent(event)) {
      const parts = event.data.message.content.flatMap((part) =>
        part.type === 'text' ? [part.text] : [],
      );
      if (parts.length) current.assistantSeqs.push(event.seq);
      if (!event.data.interrupted) current.parts.push(...parts);
    }
    if (event.type === 'turn/end') {
      current.ending = { seq: event.seq, kind: event.data.reason.kind };
      current = undefined;
    }
  }
  return tracks;
}

function manuscript(track: DraftTrack): { draft: ScriptDraftBody; last: DraftTurn } | undefined {
  let last = track.original;
  if (!last.ending || last.hasTools) return;
  let draft = startScriptDraft(last.parts.join(''), last.ending.kind === outputTruncation.reason);
  if (!draft) return;
  for (const turn of track.continuation) {
    if (!turn.continuation || turn.hasTools) return;
    last = turn;
    if (!turn.ending || !['completed', outputTruncation.reason].includes(turn.ending.kind)) break;
    draft = continueScriptDraft(
      draft,
      turn.parts.join(''),
      turn.continuation.progress,
      turn.ending.kind === outputTruncation.reason,
    );
  }
  return { draft, last };
}

/** Read a marked manuscript or a chain linked to the exact native user identity. */
export function readDraftTurn(
  events: readonly SessionEvent[],
  inputMessageId: string,
): CompletedTurnText | undefined {
  const track = draftTracks(events, new Set([inputMessageId])).get(inputMessageId);
  if (!track) return;
  const { original } = track;
  const output = manuscript(track);
  if (!output) return;
  const { draft, last } = output;
  const cutoff = last.ending?.kind === outputTruncation.reason;
  if (!cutoff && last.ending?.kind !== 'completed') return;
  return {
    text: draft.text,
    userText: original.userText,
    ...(cutoff && { truncation: outputTruncation }),
    scriptDraft: {
      episodeCount: draft.episodeCount,
      segment: draft.segment,
      complete: draft.complete,
      ...(draft.progress && { progress: draft.progress }),
    },
  };
}

/** The raw append log retains all attempts. Public history presents one manuscript. */
export function scriptDraftHistory(events: readonly SessionEvent[]) {
  const hidden = new Set<SessionSeq>();
  const text = new Map<SessionSeq, string>();
  const incomplete = new Set<SessionSeq>();
  for (const track of draftTracks(events, draftOrigins(events)).values()) {
    const output = manuscript(track);
    if (!output) continue;
    const { draft, last } = output;
    for (const turn of [track.original, ...track.continuation]) {
      for (const seq of turn.assistantSeqs) hidden.add(seq);
      if (turn !== last && turn.ending) hidden.add(turn.ending.seq);
    }
    const lastSeq = last.assistantSeqs.at(-1) ?? track.original.assistantSeqs.at(-1);
    if (lastSeq !== undefined) {
      hidden.delete(lastSeq);
      text.set(lastSeq, draft.text);
    }
    if (track.continuation.length && last.ending?.kind === 'completed' && !draft.complete)
      incomplete.add(last.ending.seq);
  }
  return { hidden, text, incomplete };
}
