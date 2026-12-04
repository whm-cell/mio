import type { PoolClient } from './database.ts';
import type {
  ScriptEpisodeProgress,
  ScriptEpisodeState,
  ScriptProgressView,
  TaskRow,
} from './script-contracts.ts';
import { SCRIPT_EPISODES_INCOMPLETE } from './script-contracts.ts';
import type { EpisodeDraft } from './structure-spec-episode.ts';

type ProgressSummary = Pick<ScriptEpisodeProgress, 'states' | 'recoveryUsed'>;
type TaskProgressSource = Pick<TaskRow, 'state' | 'errorCode'>;

/** Publish only status; draft bodies remain attached to the task until final settlement. */
export function scriptProgressView(
  task: TaskProgressSource,
  progress: ProgressSummary,
): ScriptProgressView {
  const completedEpisodeNumbers: number[] = [];
  const failedEpisodeNumbers: number[] = [];
  const unknownEpisodeNumbers: number[] = [];
  for (const [key, state] of Object.entries(progress.states)) {
    const number = Number(key);
    if (state === 'succeeded') completedEpisodeNumbers.push(number);
    else if (state === 'failed') failedEpisodeNumbers.push(number);
    else if (state === 'unknown' || (state === 'running' && task.state === 'unknown'))
      unknownEpisodeNumbers.push(number);
  }
  return {
    completedEpisodeNumbers,
    failedEpisodeNumbers,
    unknownEpisodeNumbers,
    canRecover:
      task.state === 'failed' &&
      task.errorCode === SCRIPT_EPISODES_INCOMPLETE &&
      failedEpisodeNumbers.length > 0 &&
      unknownEpisodeNumbers.length === 0 &&
      !Object.values(progress.states).includes('running') &&
      !progress.recoveryUsed,
  };
}

export interface ScriptProgressWriter {
  initialize(progress: ScriptEpisodeProgress): Promise<void>;
  episode(number: number, state: ScriptEpisodeState, draft?: EpisodeDraft): Promise<void>;
}

export function makeScriptProgressWriter(
  client: Pick<PoolClient, 'query'>,
  { ownerId, id }: Pick<TaskRow, 'ownerId' | 'id'>,
): ScriptProgressWriter {
  return {
    async initialize(progress) {
      await client.query(
        "UPDATE mio_drama_tasks SET script_progress=$3 WHERE owner_id=$1 AND id=$2 AND state='running' AND script_progress IS NULL",
        [ownerId, id, JSON.stringify(progress)],
      );
    },
    async episode(number, state, draft) {
      // PostgreSQL merges one entry per write; concurrent episode results cannot lose a peer's entry.
      await client.query(
        `UPDATE mio_drama_tasks SET script_progress=
          jsonb_set(jsonb_set(script_progress,ARRAY['states',$3],to_jsonb($4::text)),ARRAY['drafts',$3],
            COALESCE($5::jsonb,'null'::jsonb))
          WHERE owner_id=$1 AND id=$2 AND state='running'`,
        [ownerId, id, String(number), state, draft ? JSON.stringify(draft) : null],
      );
    },
  };
}
