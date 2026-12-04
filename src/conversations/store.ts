import type { FrozenAudioContext } from '../audio/jobs/service.ts';
import { isDeepStrictEqual } from 'node:util';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { checkConversationSchema } from './schema.ts';
import {
  ConversationError,
  emptyAudioSelection,
  isInFlightRequest,
  outputTruncation,
} from './contracts.ts';
import { encodeConversationCursor } from './cursor.ts';
import type { ConversationCursor } from './cursor.ts';
import type {
  Conversation,
  AudioSelection,
  ConversationArchive,
  ConversationPurpose,
  ConversationSnapshot,
  Principal,
  Receipt,
  RequestStatus,
  TerminalRequestStatus,
  ModelObservation,
  ScriptDraftPlan,
  ScriptDraftProgress,
  ScriptResumeError,
} from './contracts.ts';
import type {
  ChatReasoningEffort,
  ChatRuntimeSnapshot,
  ChatSelection,
} from '../providers/contracts.ts';
import { legacyReference } from '../providers/catalog.ts';

const log = createLogger('app', 'conversation-store');

export interface ConversationRow {
  id: string;
  owner_id: string;
  dsh_session_id: string;
  created_at: Date;
  updated_at: Date;
  title: string | null;
  title_pinned: boolean;
  archived_at: Date | null;
  state: Conversation['state'];
  active_request: string | null;
  model_binding: ChatSelection | null;
  purpose: ConversationPurpose;
  audio_selection: AudioSelection | null;
  reasoning_effort: ChatReasoningEffort | null;
  forked_from_conversation_id: string | null;
  forked_until_seq: string | null;
  fork_requested_until_seq: string | null;
}

type RequestModelSnapshot = ChatRuntimeSnapshot & {
  readonly reasoningEffort?: ChatReasoningEffort;
};
interface ScriptDraftState extends ScriptDraftPlan {
  readonly segment: number;
  readonly progress?: ScriptDraftProgress;
  readonly resumeError?: ScriptResumeError;
}

export const requestModelBinding = (snapshot: RequestModelSnapshot) => ({
  providerConfigId: snapshot.providerConfigId,
  providerRevision: snapshot.providerRevision,
  credentialVersion: snapshot.credentialVersion,
  catalogVersion: snapshot.catalogVersion,
  modelKey: snapshot.modelKey,
  adaptationVersion: snapshot.adaptationVersion,
  operation: snapshot.operation,
  profile: snapshot.profile,
  modelRef: snapshot.modelRef,
  modelId: snapshot.modelId,
  protocol: snapshot.protocol,
  capabilityVersion: snapshot.capabilityVersion,
  ...(snapshot.reasoningEffort !== undefined ? { reasoningEffort: snapshot.reasoningEffort } : {}),
});

interface RequestRow {
  conversation_id: string;
  request_id: string;
  digest: string;
  status: RequestStatus;
  error_code: string | null;
  truncation_reason: string | null;
  script_draft: ScriptDraftState | null;
}
type ReceiptRow = Omit<RequestRow, 'digest'>;
const receiptColumns =
  'conversation_id, request_id, status, error_code, truncation_reason, script_draft';
const replayRequest = `SELECT ${receiptColumns}, digest
  FROM mio_conversation_requests WHERE conversation_id=$1 AND request_id=$2`;
const receipt = (row: ReceiptRow): Receipt => ({
  conversationId: row.conversation_id,
  requestId: row.request_id,
  status: row.status,
  ...(row.error_code ? { error: row.error_code } : {}),
  ...(row.script_draft?.segment && { scriptSegment: row.script_draft.segment }),
  ...(row.truncation_reason === outputTruncation.reason
    ? {
        truncation: outputTruncation,
        ...(row.script_draft?.progress && { scriptProgress: row.script_draft.progress }),
        ...(row.script_draft?.resumeError && { scriptResumeError: row.script_draft.resumeError }),
      }
    : {}),
});
export const projectConversation = (row: ConversationRow): Conversation => ({
  id: row.id,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
  title: row.title,
  state: row.state,
  ...(row.model_binding ? { modelRef: row.model_binding.modelRef } : {}),
  ...(row.purpose === 'general' ? {} : { purpose: row.purpose }),
  ...(row.purpose === 'audio'
    ? { audioSelection: row.audio_selection ?? emptyAudioSelection }
    : {}),
  ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort } : {}),
  ...(row.forked_from_conversation_id
    ? {
        forkedFromConversationId: row.forked_from_conversation_id,
        forkedUntilSeq: Number(row.forked_until_seq),
      }
    : {}),
});
function requireUnarchived(row: ConversationRow): void {
  if (row.archived_at) throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_ARCHIVED');
}
const LOCK = "hashtext(current_database()), hashtext(current_schema() || ':mio-conversations')";

/** One process owns one metadata schema and native persistence root; no shared auth pool. */
export class ConversationStore {
  private readonly pool: Pool;
  private readonly lease: PoolClient;
  private readonly mutations = new Map<string, Promise<unknown>>();
  private readonly ownership = new AbortController();
  private active = true;
  private closing: Promise<void> | undefined;

  constructor(pool: Pool, lease: PoolClient) {
    this.pool = pool;
    this.lease = lease;
    lease.on('error', () => this.markUnavailable());
  }
  private assertActive(): void {
    if (!this.active)
      throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CONVERSATION_UNAVAILABLE');
  }
  markUnavailable(): void {
    this.active = false;
    this.ownership.abort();
  }
  get ownerSignal(): AbortSignal {
    return this.ownership.signal;
  }
  private async assertOwnership(): Promise<void> {
    this.assertActive();
    // The connection that owns the lease must still answer, including before its error event.
    await this.lease.query('SELECT 1');
    this.assertActive();
  }
  async assertRequestWriter(actor: Principal, id: string, requestId: string): Promise<void> {
    await this.assertOwnership();
    const row = await this.owned(actor, id);
    if (row.active_request !== requestId)
      throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_BUSY');
  }
  /** Keep native work and metadata in the same order without occupying a PG client. */
  private inConversationOrder<T>(id: string, work: () => Promise<T>): Promise<T> {
    this.assertActive();
    const key = id.replace(/[{}-]/g, '').toLowerCase();
    const run = () => {
      this.assertActive();
      return work();
    };
    const previous = this.mutations.get(key) ?? Promise.resolve();
    const pending = previous.then(run, run);
    this.mutations.set(key, pending);
    const forget = () => {
      if (this.mutations.get(key) === pending) this.mutations.delete(key);
    };
    void pending.then(forget, forget);
    return pending;
  }
  /** Compare prepared inputs while holding the row again; activity projection is independent. */
  private assertPrepared(before: ConversationRow, current: ConversationRow): void {
    this.assertActive();
    if (current.archived_at?.getTime() !== before.archived_at?.getTime())
      throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_ARCHIVED');
    if (current.state !== before.state)
      throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_UNKNOWN');
    if (current.active_request !== before.active_request)
      throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_BUSY');
    if (!isDeepStrictEqual(current.audio_selection, before.audio_selection))
      throw new ConversationError(HTTP_STATUS.CONFLICT, 'AUDIO_SELECTION_CONFLICT');
    if (
      current.dsh_session_id !== before.dsh_session_id ||
      current.purpose !== before.purpose ||
      current.reasoning_effort !== before.reasoning_effort ||
      current.forked_until_seq !== before.forked_until_seq ||
      !isDeepStrictEqual(current.model_binding, before.model_binding)
    )
      throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_BUSY');
  }
  async accountClosed(owner: string) {
    this.assertActive();
    return Boolean(
      (await this.pool.query('SELECT 1 FROM mio_closed_accounts WHERE user_id=$1', [owner]))
        .rowCount,
    );
  }
  async closeDeletedAccount(owner: string, finalizedAt: Date) {
    await this.transaction(async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('mio:closed-account:'||$1,0))",
        [owner],
      );
      await client.query(
        `INSERT INTO mio_closed_accounts(user_id,finalized_at) VALUES($1,$2)
        ON CONFLICT(user_id) DO NOTHING`,
        [owner, finalizedAt],
      );
    });
  }
  async deletionRows(owner: string, activeOnly = false) {
    this.assertActive();
    return (
      await this.pool.query<Pick<ConversationRow, 'id' | 'dsh_session_id' | 'active_request'>>(
        `SELECT id,dsh_session_id,active_request FROM mio_conversations c WHERE owner_id=$1
       AND (NOT $2::boolean OR active_request IS NOT NULL)
       AND ($2::boolean OR NOT EXISTS(SELECT 1 FROM mio_conversations child WHERE child.forked_from_conversation_id=c.id))
       ORDER BY id LIMIT 25`,
        [owner, activeOnly],
      )
    ).rows;
  }
  async settleDeletedTurns(owner: string, ids: string[]) {
    return this.transaction(async (client) => {
      await client.query("SELECT set_config('mio.cleanup_owner',$1,true)", [owner]);
      await client.query(
        'UPDATE mio_conversations SET active_request=NULL WHERE owner_id=$1 AND id=ANY($2::uuid[])',
        [owner, ids],
      );
    });
  }
  async deleteAccountRows(owner: string, ids: string[]) {
    return this.transaction(async (client) => {
      await client.query("SELECT set_config('mio.cleanup_owner',$1,true)", [owner]);
      await client.query(
        'DELETE FROM mio_conversation_requests WHERE conversation_id=ANY($1::uuid[])',
        [ids],
      );
      await client.query('DELETE FROM mio_conversations WHERE owner_id=$1 AND id=ANY($2::uuid[])', [
        owner,
        ids,
      ]);
      const remaining = Number(
        (
          await client.query<{ count: string }>(
            'SELECT count(*) FROM mio_conversations WHERE owner_id=$1',
            [owner],
          )
        ).rows[0]!.count,
      );
      await client.query(
        `INSERT INTO mio_account_cleanup_receipts(user_id,domain,remaining,completed_at)
        VALUES($1,'conversations',$2,CASE WHEN $2=0 THEN clock_timestamp() ELSE NULL END)
        ON CONFLICT(user_id,domain) DO UPDATE SET remaining=EXCLUDED.remaining,completed_at=EXCLUDED.completed_at`,
        [owner, remaining],
      );
      return { done: remaining === 0, remaining };
    });
  }
  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    this.assertActive();
    const client = await this.pool.connect();
    let discard = false;
    const disconnected = () => {
      discard = true;
    };
    // The pool handles errors only while this client is idle.
    client.on('error', disconnected);
    try {
      await client.query('BEGIN');
      this.assertActive();
      const result = await work(client);
      this.assertActive();
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (!discard) {
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
        }
      }
      throw error;
    } finally {
      client.removeListener('error', disconnected);
      client.release(discard);
    }
  }
  private async readOwned(
    actor: Principal,
    id: string,
    lock?: PoolClient,
  ): Promise<ConversationRow> {
    const database = lock ?? this.pool;
    const row = (
      await database.query<ConversationRow>(
        `SELECT * FROM mio_conversations WHERE id=$1 AND owner_id=$2${lock ? ' FOR UPDATE' : ''}`,
        [id, actor.userId],
      )
    ).rows[0];
    if (lock) this.assertActive();
    if (!row) throw new ConversationError(HTTP_STATUS.NOT_FOUND, 'CONVERSATION_NOT_FOUND');
    return row;
  }

  async create(
    actor: Principal,
    id: string,
    selection?: ChatSelection,
    purpose: ConversationPurpose = 'general',
    reasoningEffort?: ChatReasoningEffort,
  ): Promise<ConversationRow> {
    this.assertActive();
    return (
      await this.pool.query<ConversationRow>(
        `INSERT INTO mio_conversations(id,owner_id,dsh_session_id,state,model_binding,purpose,reasoning_effort)
         VALUES($1,$2,$3,'creating',$4::jsonb,$5,$6) RETURNING *`,
        [
          id,
          actor.userId,
          `mio-${id}`,
          selection ? JSON.stringify(selection) : null,
          purpose,
          reasoningEffort ?? null,
        ],
      )
    ).rows[0]!;
  }
  /** Freeze the first resolved cutoff before any native target can be written. */
  async reserveFork(
    actor: Principal,
    id: string,
    requestId: string,
    requestedSeq: number | undefined,
    resolveBoundary: (nativeId: string) => Promise<number>,
  ): Promise<{ sourceSessionId: string; targetId: string }> {
    return this.inConversationOrder(id, async () => {
      const { source, reserved } = await this.transaction(async (client) => {
        const source = await this.readOwned(actor, id, client);
        const reserved = (
          await client.query<Pick<ConversationRow, 'id' | 'fork_requested_until_seq'>>(
            `SELECT id, fork_requested_until_seq FROM mio_conversations
             WHERE owner_id=$1 AND forked_from_conversation_id=$2 AND fork_request_id=$3`,
            [actor.userId, id, requestId],
          )
        ).rows[0];
        if (reserved) {
          if (reserved.fork_requested_until_seq !== (requestedSeq?.toString() ?? null))
            throw new ConversationError(HTTP_STATUS.CONFLICT, 'REQUEST_ID_CONFLICT');
        } else if (source.state !== 'ready') {
          throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_UNKNOWN');
        }
        return { source, reserved };
      });
      if (reserved) return { sourceSessionId: source.dsh_session_id, targetId: reserved.id };
      this.assertActive();
      const cutoff = await resolveBoundary(source.dsh_session_id);
      return this.transaction(async (client) => {
        this.assertPrepared(source, await this.readOwned(actor, id, client));
        const targetId = createId();
        const binding = source.model_binding;
        const selection = binding && {
          providerConfigId: binding.providerConfigId,
          modelRef: binding.modelRef,
          modelKey: binding.modelKey,
          modelId: binding.modelId,
          protocol: binding.protocol,
        };
        await client.query(
          `INSERT INTO mio_conversations(
             id,owner_id,dsh_session_id,state,model_binding,purpose,reasoning_effort,title,title_pinned,
             forked_from_conversation_id,forked_until_seq,fork_request_id,fork_requested_until_seq
           ) VALUES($1,$2,$3,'creating',$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [
            targetId,
            actor.userId,
            `mio-${targetId}`,
            selection ? JSON.stringify(selection) : null,
            source.purpose,
            source.reasoning_effort,
            source.title,
            source.title_pinned,
            id,
            cutoff,
            requestId,
            requestedSeq ?? null,
          ],
        );
        return { sourceSessionId: source.dsh_session_id, targetId };
      });
    });
  }
  /** Serialize native retries on the target, leaving the source free to receive a new turn. */
  async completeFork(
    actor: Principal,
    targetId: string,
    materialize: (nativeId: string, cutoff: number, selection?: ChatSelection) => Promise<void>,
    protectNativeWrite = false,
  ): Promise<{ conversation: Conversation; created: boolean }> {
    return this.inConversationOrder(targetId, async () => {
      const write = async (target: ConversationRow, locked?: PoolClient) => {
        if (target.state !== 'creating')
          return { conversation: projectConversation(target), created: false };
        if (target.forked_until_seq === null)
          throw new ConversationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CONVERSATION_UNKNOWN');
        if (locked) await this.assertOwnership();
        else this.assertActive();
        await materialize(
          target.dsh_session_id,
          Number(target.forked_until_seq),
          target.model_binding ?? undefined,
        );
        const finish = async (client: PoolClient) => {
          const current = locked ? target : await this.readOwned(actor, targetId, client);
          this.assertPrepared(target, current);
          await client.query("UPDATE mio_conversations SET state='ready' WHERE id=$1", [targetId]);
          return {
            conversation: projectConversation({ ...current, state: 'ready' }),
            created: true,
          };
        };
        return locked ? finish(locked) : this.transaction(finish);
      };
      // Recovery and reconciliation must see the unfinished fork row locked until native flush.
      if (protectNativeWrite)
        return this.transaction(async (client) =>
          write(await this.readOwned(actor, targetId, client), client),
        );
      return write(await this.transaction((client) => this.readOwned(actor, targetId, client)));
    });
  }
  async selectModel(
    actor: Principal,
    id: string,
    modelRef: string,
    select: (row: Readonly<ConversationRow>) => Promise<ChatSelection>,
  ): Promise<Conversation> {
    return this.inConversationOrder(id, async () => {
      const row = await this.transaction((client) => this.readOwned(actor, id, client));
      requireUnarchived(row);
      if (
        row.model_binding &&
        (row.model_binding.modelRef === modelRef ||
          legacyReference(modelRef)?.id === row.model_binding.modelId)
      )
        return projectConversation(row);
      if (row.active_request)
        throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_BUSY');
      if (row.state !== 'ready')
        throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_UNKNOWN');
      this.assertActive();
      const selection = await select(row);
      return this.transaction(async (client) => {
        const current = await this.readOwned(actor, id, client);
        this.assertPrepared(row, current);
        await client.query('UPDATE mio_conversations SET model_binding=$2::jsonb WHERE id=$1', [
          id,
          JSON.stringify(selection),
        ]);
        return projectConversation({ ...current, model_binding: selection });
      });
    });
  }
  async rename(
    actor: Principal,
    id: string,
    writeNative: (row: Readonly<ConversationRow>) => Promise<string>,
  ): Promise<Conversation> {
    return this.inConversationOrder(id, async () => {
      const row = await this.transaction((client) => this.readOwned(actor, id, client));
      requireUnarchived(row);
      this.assertActive();
      const title = await writeNative(row);
      return this.transaction(async (client) => {
        const current = await this.readOwned(actor, id, client);
        this.assertPrepared(row, current);
        await client.query('UPDATE mio_conversations SET title=$2,title_pinned=true WHERE id=$1', [
          id,
          title,
        ]);
        return projectConversation({ ...current, title });
      });
    });
  }
  async archive(actor: Principal, id: string): Promise<ConversationArchive> {
    return this.inConversationOrder(id, () =>
      this.transaction(async (client) => {
        const row = await this.readOwned(actor, id, client);
        if (row.archived_at) return { id, archivedAt: row.archived_at.toISOString() };
        if (row.active_request || row.state === 'creating')
          throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_BUSY');
        const { rows } = await client.query<{ archived_at: Date }>(
          'UPDATE mio_conversations SET archived_at=clock_timestamp() WHERE id=$1 RETURNING archived_at',
          [id],
        );
        return { id, archivedAt: rows[0]!.archived_at.toISOString() };
      }),
    );
  }
  async setReady(id: string, ready: boolean): Promise<void> {
    return this.inConversationOrder(id, () =>
      this.transaction(async (client) => {
        await client.query('UPDATE mio_conversations SET state=$2 WHERE id=$1', [
          id,
          ready ? 'ready' : 'unknown',
        ]);
      }),
    );
  }
  async owned(actor: Principal, id: string): Promise<ConversationRow> {
    this.assertActive();
    return this.readOwned(actor, id);
  }
  async selectAudioVoice(
    actor: Principal,
    id: string,
    voiceRef: string,
    expectedRevision: number,
    resolve: (voiceRef: string) => Promise<{ voiceRef: string; name: string }>,
    requestId?: string,
  ): Promise<AudioSelection> {
    return this.inConversationOrder(id, async () => {
      const row = await this.transaction((client) => this.readOwned(actor, id, client));
      requireUnarchived(row);
      if (row.state !== 'ready')
        throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_UNKNOWN');
      if (row.purpose !== 'audio')
        throw new ConversationError(HTTP_STATUS.CONFLICT, 'AUDIO_CONTEXT_NOT_ALLOWED');
      if (row.active_request !== (requestId ?? null))
        throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_BUSY');
      const previous = row.audio_selection ?? emptyAudioSelection;
      if (previous.revision !== expectedRevision)
        throw new ConversationError(HTTP_STATUS.CONFLICT, 'AUDIO_SELECTION_CONFLICT');
      this.assertActive();
      const selected = await resolve(voiceRef);
      return this.transaction(async (client) => {
        this.assertPrepared(row, await this.readOwned(actor, id, client));
        if (selected.voiceRef === previous.voiceRef && selected.name === previous.name)
          return previous;
        const selection = { ...selected, revision: previous.revision + 1 };
        await client.query('UPDATE mio_conversations SET audio_selection=$2::jsonb WHERE id=$1', [
          id,
          JSON.stringify(selection),
        ]);
        return selection;
      });
    });
  }
  async list(
    actor: Principal,
    cursor: ConversationCursor | undefined,
    limit: number,
    purpose?: 'audio',
  ) {
    this.assertActive();
    const purposeFilter = purpose === 'audio' ? "purpose='audio'" : "purpose<>'audio'";
    if (cursor?.kind === 'legacy') {
      const { rows } = await this.pool.query<ConversationRow>(
        `SELECT * FROM mio_conversations WHERE owner_id=$1 AND archived_at IS NULL AND ${purposeFilter}
         AND id>$2::uuid ORDER BY id LIMIT $3`,
        [actor.userId, cursor.id, limit + 1],
      );
      return {
        items: rows.slice(0, limit).map(projectConversation),
        nextAfter: rows.length > limit ? rows[limit - 1]!.id : null,
      };
    }
    const args = [actor.userId, limit + 1];
    if (cursor) args.push(cursor.updatedAt, cursor.id);
    const { rows } = await this.pool.query<ConversationRow & { cursor_time: string }>(
      `SELECT *, to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
       FROM mio_conversations WHERE owner_id=$1 AND archived_at IS NULL AND ${purposeFilter}
       ${cursor ? 'AND (updated_at, id) < ($3::timestamptz, $4::uuid)' : ''}
       ORDER BY updated_at DESC, id DESC LIMIT $2`,
      args,
    );
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      items: rows.slice(0, limit).map(projectConversation),
      nextAfter: last ? encodeConversationCursor(last.cursor_time, last.id) : null,
    };
  }
  async request(actor: Principal, id: string, requestId: string): Promise<Receipt> {
    await this.owned(actor, id);
    const row = (
      await this.pool.query<ReceiptRow>(
        `SELECT ${receiptColumns} FROM mio_conversation_requests WHERE conversation_id=$1 AND request_id=$2`,
        [id, requestId],
      )
    ).rows[0];
    if (!row) throw new ConversationError(HTTP_STATUS.NOT_FOUND, 'REQUEST_NOT_FOUND');
    return receipt(row);
  }
  /** Internal request correlation; never included in public receipts or snapshots. */
  async turnInput(actor: Principal, id: string, requestId: string) {
    const row = await this.owned(actor, id);
    const request = (
      await this.pool.query<
        ReceiptRow & {
          input_message_id: string | null;
          model_binding: ReturnType<typeof requestModelBinding> | null;
          latest: boolean;
        }
      >(
        `SELECT ${receiptColumns}, input_message_id, model_binding,
           request_id=(SELECT request_id FROM mio_conversation_requests
             WHERE conversation_id=$1 ORDER BY created_at DESC,request_id DESC LIMIT 1) AS latest
         FROM mio_conversation_requests WHERE conversation_id=$1 AND request_id=$2`,
        [id, requestId],
      )
    ).rows[0];
    if (!request) throw new ConversationError(HTTP_STATUS.NOT_FOUND, 'REQUEST_NOT_FOUND');
    return {
      row,
      receipt: receipt(request),
      inputMessageId: request.input_message_id,
      scriptDraft: request.script_draft,
      modelBinding: request.model_binding,
      latest: request.latest,
    };
  }
  /** Authorize and check an existing request before any mutable provider or asset lookup. */
  async existing(
    actor: Principal,
    id: string,
    requestId: string,
    digest: string,
  ): Promise<{ row: ConversationRow; replay?: Receipt }> {
    const row = await this.owned(actor, id);
    const old = (await this.pool.query<RequestRow>(replayRequest, [id, requestId])).rows[0];
    if (old && old.digest !== digest)
      throw new ConversationError(HTTP_STATUS.CONFLICT, 'REQUEST_ID_CONFLICT');
    if (!old) requireUnarchived(row);
    return { row, ...(old ? { replay: receipt(old) } : {}) };
  }
  async storageConversations(owner: string) {
    this.assertActive();
    return (
      await this.pool.query<
        Pick<ConversationRow, 'id' | 'dsh_session_id' | 'state' | 'active_request'>
      >(
        `SELECT id,dsh_session_id,state,active_request FROM mio_conversations WHERE owner_id=$1 AND archived_at IS NULL
         AND (state='ready' OR (state='creating' AND forked_from_conversation_id IS NOT NULL))
         ORDER BY id FOR SHARE NOWAIT`,
        [owner],
      )
    ).rows;
  }
  /** Media owns its lock first here. An admission with the row locked may be waiting for media. */
  async storageConversation(actor: Principal, id: string) {
    this.assertActive();
    const { rows } = await this.pool.query<Pick<ConversationRow, 'archived_at' | 'active_request'>>(
      'SELECT archived_at,active_request FROM mio_conversations WHERE id=$1 AND owner_id=$2 FOR SHARE NOWAIT',
      [id, actor.userId],
    );
    if (!rows[0]) throw new ConversationError(HTTP_STATUS.NOT_FOUND, 'CONVERSATION_NOT_FOUND');
    return rows[0];
  }
  /** Frozen user-authorized clone samples remain references even when absent from tool arguments. */
  async storageAudioSampleIds(owner: string, id: string): Promise<string[]> {
    this.assertActive();
    const { rows } = await this.pool.query<{ asset_id: string }>(
      `SELECT DISTINCT r.audio_context#>>'{sample,assetId}' AS asset_id
       FROM mio_conversation_requests r JOIN mio_conversations c ON c.id=r.conversation_id
       WHERE c.owner_id=$1 AND c.id=$2 AND c.archived_at IS NULL
         AND r.audio_context#>>'{sample,assetId}' IS NOT NULL`,
      [owner, id],
    );
    return rows.map((row) => row.asset_id);
  }
  async snapshot(actor: Principal, id: string): Promise<ConversationSnapshot> {
    this.assertActive();
    const row = (
      await this.pool.query<
        Pick<ConversationRow, 'active_request' | 'purpose' | 'audio_selection'> & {
          latest: ReceiptRow | null;
        }
      >(
        `SELECT c.active_request, c.purpose, c.audio_selection, row_to_json(r) AS latest
         FROM mio_conversations c
         LEFT JOIN LATERAL (
           SELECT ${receiptColumns}
           FROM mio_conversation_requests WHERE conversation_id=c.id
           ORDER BY created_at DESC, request_id DESC LIMIT 1
         ) r ON true
         WHERE c.id=$1 AND c.owner_id=$2`,
        [id, actor.userId],
      )
    ).rows[0];
    if (!row) throw new ConversationError(HTTP_STATUS.NOT_FOUND, 'CONVERSATION_NOT_FOUND');
    return {
      conversationId: id,
      activeRequestId: row.active_request,
      ...(row.purpose === 'audio'
        ? { audioSelection: row.audio_selection ?? emptyAudioSelection }
        : {}),
      receipt: row.latest && receipt(row.latest),
    };
  }
  private async readReception(
    actor: Principal,
    id: string,
    requestId: string,
    digest: string,
    client: PoolClient,
  ) {
    const row = await this.readOwned(actor, id, client);
    const old = (await client.query<RequestRow>(replayRequest, [id, requestId])).rows[0];
    if (old && old.digest !== digest)
      throw new ConversationError(HTTP_STATUS.CONFLICT, 'REQUEST_ID_CONFLICT');
    if (!old) {
      requireUnarchived(row);
      if (row.state !== 'ready')
        throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_UNKNOWN');
      if (row.active_request)
        throw new ConversationError(HTTP_STATUS.CONFLICT, 'CONVERSATION_BUSY');
    }
    return { row, old };
  }
  async receive(
    actor: Principal,
    id: string,
    requestId: string,
    digest: string,
    resolveFresh: (row: Readonly<ConversationRow>) => Promise<RequestModelSnapshot | undefined>,
    resolveAudio?: (row: Readonly<ConversationRow>) => Promise<FrozenAudioContext | undefined>,
    protectAssets?: (audio: FrozenAudioContext | undefined) => Promise<void>,
  ) {
    return this.inConversationOrder(id, async () => {
      const prepared = await this.transaction((client) =>
        this.readReception(actor, id, requestId, digest, client),
      );
      const { row } = prepared;
      if (prepared.old) return { row, receipt: receipt(prepared.old), fresh: false };
      this.assertActive();
      const snapshot = await resolveFresh(row);
      this.assertActive();
      const audioContext = await resolveAudio?.(row);
      this.assertActive();
      // Only explicit non-secret fields may cross the persistence boundary.
      const binding = snapshot ? requestModelBinding(snapshot) : null;
      return this.transaction(async (client) => {
        const current = await this.readReception(actor, id, requestId, digest, client);
        if (current.old) return { row: current.row, receipt: receipt(current.old), fresh: false };
        this.assertPrepared(row, current.row);
        await protectAssets?.(audioContext);
        const accepted = (
          await client.query<ReceiptRow>(
            `INSERT INTO mio_conversation_requests(conversation_id,request_id,digest,status,model_binding,audio_context)
             VALUES($1,$2,$3,'accepted',$4::jsonb,$5::jsonb) RETURNING ${receiptColumns}`,
            [
              id,
              requestId,
              digest,
              binding ? JSON.stringify(binding) : null,
              audioContext ? JSON.stringify(audioContext) : null,
            ],
          )
        ).rows[0]!;
        await client.query('UPDATE mio_conversations SET active_request=$2 WHERE id=$1', [
          id,
          requestId,
        ]);
        return {
          row: current.row,
          receipt: receipt(accepted),
          fresh: true,
          snapshot,
          audioContext,
        };
      });
    });
  }
  async observe(id: string, requestId: string, observation: ModelObservation): Promise<void> {
    this.assertActive();
    await this.pool.query(
      `UPDATE mio_conversation_requests SET model_observations=model_observations || $3::jsonb WHERE conversation_id=$1 AND request_id=$2`,
      [id, requestId, JSON.stringify([observation])],
    );
  }
  async inputPersisted(
    id: string,
    requestId: string,
    inputMessageId?: string,
    draft?: ScriptDraftPlan,
  ): Promise<void> {
    this.assertActive();
    await this.pool.query(
      `UPDATE mio_conversation_requests SET status='input-persisted',input_message_id=$3,
         script_draft=$4::jsonb, updated_at=now()
       WHERE conversation_id=$1 AND request_id=$2 AND status='accepted'`,
      [
        id,
        requestId,
        inputMessageId ?? null,
        draft && inputMessageId ? JSON.stringify({ ...draft, segment: 0 }) : null,
      ],
    );
  }

  /** Occupy a single native continuation before it can make a provider request. */
  async claimDraftContinuation(
    actor: Principal,
    id: string,
    requestId: string,
    progress: ScriptDraftProgress,
    prepared: ConversationRow,
    automatic: boolean,
  ) {
    return this.inConversationOrder(id, () =>
      this.transaction(async (client) => {
        const row = await this.readOwned(actor, id, client);
        const request = (
          await client.query<ReceiptRow>(
            `SELECT ${receiptColumns} FROM mio_conversation_requests
             WHERE conversation_id=$1 ORDER BY created_at DESC,request_id DESC LIMIT 1`,
            [id],
          )
        ).rows[0];
        if (
          request?.request_id !== requestId ||
          !request.script_draft ||
          row.purpose !== 'drama-script'
        )
          throw new ConversationError(HTTP_STATUS.CONFLICT, 'SCRIPT_DRAFT_RESUME_UNAVAILABLE');
        const draft = request.script_draft;
        if (!automatic && progress.segment < draft.segment)
          return { fresh: false, receipt: receipt(request) };
        this.assertPrepared(prepared, row);
        requireUnarchived(row);
        const eligible = automatic
          ? row.active_request === requestId &&
            request.status === 'input-persisted' &&
            draft.segment === 0
          : row.active_request === null &&
            request.status === 'completed' &&
            request.truncation_reason === outputTruncation.reason &&
            isDeepStrictEqual(draft.progress, progress);
        if (!eligible || progress.segment !== draft.segment)
          throw new ConversationError(HTTP_STATUS.CONFLICT, 'SCRIPT_DRAFT_RESUME_UNAVAILABLE');
        const changed = (
          await client.query<ReceiptRow>(
            `UPDATE mio_conversation_requests SET status='input-persisted',truncation_reason=NULL,
               script_draft=(script_draft-'progress')||jsonb_build_object('segment',$3::integer),updated_at=now()
             WHERE conversation_id=$1 AND request_id=$2 RETURNING ${receiptColumns}`,
            [id, requestId, draft.segment + 1],
          )
        ).rows[0]!;
        if (!automatic)
          await client.query('UPDATE mio_conversations SET active_request=$2 WHERE id=$1', [
            id,
            requestId,
          ]);
        return { fresh: true, receipt: receipt(changed) };
      }),
    );
  }

  async inputAdmitted(
    id: string,
    requestId: string,
    eventTimeMs: number,
    autoTitle?: string | null,
  ): Promise<void> {
    return this.inConversationOrder(id, () =>
      this.transaction(async (client) => {
        // The native event's time is stable across repeated callbacks. A stale fallback cannot replace a pin.
        await client.query(
          `UPDATE mio_conversations
       SET updated_at=GREATEST(updated_at, $3::timestamptz),
           title=CASE WHEN title IS NULL AND NOT title_pinned THEN $4::text ELSE title END
       WHERE id=$1 AND active_request=$2
         AND (updated_at<$3::timestamptz OR (title IS NULL AND NOT title_pinned AND $4::text IS NOT NULL))`,
          [id, requestId, new Date(eventTimeMs).toISOString(), autoTitle ?? null],
        );
      }),
    );
  }
  /** Reconcile a lost reception acknowledgment only when this process has not started that request. */
  async reconcileReception(
    actor: Principal,
    id: string,
    requestId: string,
    digest: string,
  ): Promise<void> {
    return this.inConversationOrder(id, () =>
      this.transaction(async (client) => {
        const owned = await client.query(
          'SELECT id FROM mio_conversations WHERE id=$1 AND owner_id=$2 FOR UPDATE',
          [id, actor.userId],
        );
        this.assertActive();
        if (owned.rowCount) {
          const changed = await client.query(
            `UPDATE mio_conversation_requests SET status='unknown',error_code='RECEPTION_UNKNOWN',updated_at=now() WHERE conversation_id=$1 AND request_id=$2 AND digest=$3 AND status IN ('accepted','input-persisted') RETURNING request_id`,
            [id, requestId, digest],
          );
          if (changed.rowCount)
            await client.query(
              'UPDATE mio_conversations SET active_request=NULL WHERE id=$1 AND active_request=$2',
              [id, requestId],
            );
        }
      }),
    );
  }
  async finish(
    id: string,
    requestId: string,
    status: TerminalRequestStatus,
    error?: string,
    truncationReason?: typeof outputTruncation.reason,
    scriptProgress?: ScriptDraftProgress,
    scriptResumeError?: ScriptResumeError,
  ): Promise<Receipt> {
    return this.inConversationOrder(id, () =>
      this.transaction(async (client) => {
        // Match the conversation-first lock order in receive() and reconcileReception().
        await client.query('SELECT id FROM mio_conversations WHERE id=$1 FOR UPDATE', [id]);
        this.assertActive();
        const changed = (
          await client.query<ReceiptRow>(
            `UPDATE mio_conversation_requests SET status=$3,error_code=$4,truncation_reason=$5,
             script_draft=script_draft||jsonb_strip_nulls(jsonb_build_object('progress',$6::jsonb,'resumeError',$7::text)),
             updated_at=now()
           WHERE conversation_id=$1 AND request_id=$2 AND status IN ('accepted','input-persisted')
           RETURNING ${receiptColumns}`,
            [
              id,
              requestId,
              status,
              error ?? null,
              truncationReason ?? null,
              scriptProgress ? JSON.stringify(scriptProgress) : null,
              scriptResumeError ?? null,
            ],
          )
        ).rows[0];
        if (changed)
          await client.query(
            'UPDATE mio_conversations SET active_request=NULL WHERE id=$1 AND active_request=$2',
            [id, requestId],
          );
        const row =
          changed ??
          (
            await client.query<ReceiptRow>(
              `SELECT ${receiptColumns} FROM mio_conversation_requests WHERE conversation_id=$1 AND request_id=$2`,
              [id, requestId],
            )
          ).rows[0];
        if (!row) throw new ConversationError(HTTP_STATUS.NOT_FOUND, 'REQUEST_NOT_FOUND');
        return receipt(row);
      }),
    );
  }
  /** Read back a committed receipt before attempting to settle an unresolved execution. */
  async reconcileExecution(actor: Principal, id: string, requestId: string): Promise<Receipt> {
    const current = await this.request(actor, id, requestId);
    if (!isInFlightRequest(current.status)) return current;
    try {
      return await this.finish(id, requestId, 'unknown', 'EXECUTION_UNKNOWN');
    } catch (error) {
      const stored = await this.request(actor, id, requestId);
      if (!isInFlightRequest(stored.status)) return stored;
      throw error;
    }
  }
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      this.markUnavailable();
      try {
        await this.lease.query(`SELECT pg_advisory_unlock(${LOCK})`).catch(() => {});
      } finally {
        this.lease.release();
        await this.pool.end();
      }
    })());
  }
}

export async function createConversationStore(
  databaseURL: string,
  assertNativeSettled?: (nativeId: string) => Promise<void>,
): Promise<ConversationStore> {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 8000,
    application_name: 'mio-conversations',
  });
  pool.on('error', () => log.error('CONVERSATION_DATABASE_CONNECTION_ERROR'));
  let lease: PoolClient | undefined;
  try {
    await checkConversationSchema(pool);
    lease = await pool.connect();
    lease.on('error', () => {});
    const lock = await lease.query<{ locked: boolean }>(
      `SELECT pg_try_advisory_lock(${LOCK}) AS locked`,
    );
    if (!lock.rows[0]!.locked)
      throw new Error('CONVERSATION_INSTANCE: metadata schema already owned');
    // Clear interrupted markers only after both metadata and native writers are quiescent.
    await lease.query('BEGIN');
    try {
      if (assertNativeSettled) {
        const interrupted = await lease.query<Pick<ConversationRow, 'dsh_session_id'>>(
          `SELECT dsh_session_id FROM mio_conversations
           WHERE active_request IS NOT NULL OR state='creating' ORDER BY id FOR UPDATE NOWAIT`,
        );
        for (const row of interrupted.rows) await assertNativeSettled(row.dsh_session_id);
      }
      await lease.query(
        `UPDATE mio_conversation_requests SET status='unknown',error_code='PROCESS_INTERRUPTED',updated_at=now() WHERE status IN ('accepted','input-persisted')`,
      );
      await lease.query(
        `UPDATE mio_conversations SET active_request=NULL,
           state=CASE WHEN state='creating' AND fork_request_id IS NULL THEN 'unknown' ELSE state END
         WHERE active_request IS NOT NULL OR (state='creating' AND fork_request_id IS NULL)`,
      );
      await lease.query('COMMIT');
    } catch (error) {
      await lease.query('ROLLBACK').catch(() => {});
      if ((error as { code?: string }).code === '55P03')
        throw new Error('CONVERSATION_INSTANCE: previous metadata writer is still active');
      throw error;
    }
    return new ConversationStore(pool, lease);
  } catch (error) {
    lease?.release();
    await pool.end();
    throw new Error(
      error instanceof Error && error.message.startsWith('CONVERSATION_INSTANCE')
        ? error.message
        : 'CONVERSATION_SCHEMA: run conversations:migrate; database unavailable or incompatible',
    );
  }
}
