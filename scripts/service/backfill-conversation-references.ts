import { Context } from '@deepseek-ai/cordis';
import { SessionId } from '@deepseek-ai/dsh-session';
import {
  SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
} from '@deepseek-ai/dsh-session-persistence';
import { Pool } from 'pg';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { checkAssetLibrarySchema } from '../../src/asset-library/schema.ts';
import { bindLibraryReference } from '../../src/asset-library/store.ts';
import { checkConversationSchema } from '../../src/conversations/schema.ts';
import { historyImageReferences } from '../../src/dsh/history-images.ts';
import * as mixedPersistence from '../../src/dsh/mixed-session-persistence.ts';

if (process.argv.slice(2).some((arg) => arg !== '--apply'))
  throw new Error('Usage: conversation-references:backfill [--apply]');
const assetUrl = readAssetDatabaseURL();
const conversationUrl = process.env.MIO_CONVERSATIONS_DATABASE_URL;
const home = process.env.DSH_HOME;
if (!assetUrl || !conversationUrl || !home)
  throw new Error(
    'CONVERSATION_BACKFILL_CONFIG: asset and conversation URLs and DSH_HOME required',
  );
try {
  if (!['postgres:', 'postgresql:'].includes(new URL(conversationUrl).protocol)) throw new Error();
} catch {
  throw new Error('CONVERSATION_BACKFILL_CONFIG: explicit PostgreSQL URL required');
}
const apply = process.argv.includes('--apply');
const poolOptions = {
  max: 2,
  connectionTimeoutMillis: 5000,
  statement_timeout: 15000,
  lock_timeout: 5000,
};
const assets = new Pool({ ...poolOptions, connectionString: assetUrl });
const conversations = new Pool({ ...poolOptions, connectionString: conversationUrl });
const ctx = new Context();
const stop = new AbortController();
let stopSignal: NodeJS.Signals | null = null;
function interrupt(signal: NodeJS.Signals) {
  stopSignal = signal;
  stop.abort(new Error('CONVERSATION_REFERENCE_BACKFILL_INTERRUPTED'));
  console.error('CONVERSATION_REFERENCE_BACKFILL_INTERRUPTING');
}
process.once('SIGINT', () => interrupt('SIGINT'));
process.once('SIGTERM', () => interrupt('SIGTERM'));
type Conversation = { id: string; owner_id: string; dsh_session_id: string };
type Detail = { conversationId: string; code: string; seq?: number; position?: string };
const report = {
  conversations: 0,
  unreadable: 0,
  image_events: 0,
  inputs: 0,
  invalid_asset: 0,
  missing_reference: 0,
  conflicting_reference: 0,
  bound: 0,
  details: [] as Detail[],
  omitted_details: 0,
  cleanup_failures: 0,
};
function note(detail: Detail) {
  if (report.details.length < 100) report.details.push(detail);
  else report.omitted_details++;
}

/** Commit one persisted event's exact positions together; counts include confirmed commits only. */
async function holdEvent(
  row: Conversation,
  event: ReturnType<typeof historyImageReferences>[number],
) {
  stop.signal.throwIfAborted();
  report.image_events++;
  const client = await assets.connect();
  let bound = 0;
  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    const resourceId = JSON.stringify([row.id, 'history:' + event.seq, 'persisted']);
    const inputs = event.assetIds.map((assetId, index) => ({ assetId, index }));
    inputs.sort((a, b) => a.assetId.localeCompare(b.assetId) || a.index - b.index);
    for (const input of inputs) {
      stop.signal.throwIfAborted();
      report.inputs++;
      const position = 'input:' + input.index;
      const asset = await client.query(
        "SELECT 1 FROM mio_assets WHERE id=$1 AND owner_id=$2 AND state='ready' AND raw_key IS NOT NULL AND raw_key<>''" +
          (apply ? ' FOR UPDATE' : ''),
        [input.assetId, row.owner_id],
      );
      const previous = await client.query<{ asset_id: string }>(
        "SELECT asset_id FROM mio_library_references WHERE owner_id=$1 AND consumer_kind='conversation-image' AND resource_id=$2 AND position_key=$3",
        [row.owner_id, resourceId, position],
      );
      if (!asset.rowCount) {
        report.invalid_asset++;
        note({ conversationId: row.id, seq: event.seq, position, code: 'ASSET_NOT_CONFIRMED' });
      }
      if (!previous.rowCount) report.missing_reference++;
      else if (previous.rows[0]!.asset_id !== input.assetId) {
        report.conflicting_reference++;
        note({ conversationId: row.id, seq: event.seq, position, code: 'REFERENCE_CONFLICT' });
      }
      stop.signal.throwIfAborted();
      if (apply && asset.rowCount && !previous.rowCount) {
        await bindLibraryReference(client, {
          ownerId: row.owner_id,
          assetId: input.assetId,
          consumerKind: 'conversation-image',
          resourceId,
          positionKey: position,
        });
        bound++;
      }
    }
    stop.signal.throwIfAborted();
    await client.query('COMMIT');
    report.bound += bound;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

let phase = 'asset-schema';
let failure: unknown;
try {
  stop.signal.throwIfAborted();
  await checkAssetLibrarySchema(assets);
  phase = 'conversation-schema';
  await checkConversationSchema(conversations);
  phase = 'persistence-init';
  if (!(await stat(home)).isDirectory()) throw new Error('CONVERSATION_SESSION_ROOT_INVALID');
  await ctx.plugin(mixedPersistence, {
    legacyRoot: resolve(home, 'sessions'),
    compressedRoot: resolve(home, 'sessions-zstd'),
  });
  phase = 'scan';
  let cursor = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    stop.signal.throwIfAborted();
    const batch = await conversations.query<Conversation>(
      'SELECT id,owner_id,dsh_session_id FROM mio_conversations WHERE id>$1 ORDER BY id LIMIT 100',
      [cursor],
    );
    for (const row of batch.rows) {
      stop.signal.throwIfAborted();
      cursor = row.id;
      report.conversations++;
      let imageEvents: ReturnType<typeof historyImageReferences>;
      try {
        const handle = await ctx.sessionPersistence.open(SessionId(row.dsh_session_id), 'read', {
          signal: stop.signal,
        });
        try {
          imageEvents = historyImageReferences(
            (await handle.read(0, undefined, { signal: stop.signal })).events,
          );
        } finally {
          await handle.close();
        }
      } catch (error) {
        stop.signal.throwIfAborted();
        report.unreadable++;
        const code =
          error instanceof SessionPersistenceNotFoundError
            ? 'SESSION_NOT_FOUND'
            : error instanceof SessionFormatUnsupportedError
              ? 'SESSION_FORMAT_UNSUPPORTED'
              : error instanceof SessionPersistenceCorruptionError
                ? 'SESSION_CORRUPT'
                : error instanceof Error && error.message === 'MIO_IMAGE_HISTORY_INVALID'
                  ? 'IMAGE_IDENTITY_UNREADABLE'
                  : error instanceof Error && error.message === 'MIO_MEDIA_HISTORY_INVALID'
                    ? 'MEDIA_IDENTITY_UNREADABLE'
                    : 'SESSION_READ_FAILED';
        note({ conversationId: row.id, code });
        continue;
      }
      for (const event of imageEvents) await holdEvent(row, event);
    }
    if (batch.rows.length < 100) break;
  }
  stop.signal.throwIfAborted();
} catch (error) {
  failure = error;
} finally {
  const releases = await Promise.allSettled([
    ctx.fiber.dispose(),
    assets.end(),
    conversations.end(),
  ]);
  const rejected = releases.filter((result) => result.status === 'rejected');
  report.cleanup_failures = rejected.length;
  if (rejected.length && failure === undefined) {
    phase = 'cleanup';
    failure = rejected[0]!.reason;
  }
}
const gaps = report.unreadable > 0 || report.invalid_asset > 0 || report.conflicting_reference > 0;
const status = failure !== undefined || gaps ? 'incomplete' : 'observed';
const rawCode = (failure as { code?: unknown } | null)?.code;
const errorCode =
  typeof rawCode === 'string' &&
  (/^[0-9A-Z]{5}$/.test(rawCode) ||
    ['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'EIO'].includes(rawCode))
    ? rawCode
    : null;
if (failure !== undefined) {
  process.exitCode = 1;
  console.error('CONVERSATION_REFERENCE_BACKFILL_FAILED');
} else if (gaps) {
  process.exitCode = 2;
  console.error('CONVERSATION_REFERENCE_BACKFILL_GAPS');
}
console.log(
  JSON.stringify({
    mode: apply ? 'apply' : 'preview',
    status,
    phase: status === 'observed' ? 'done' : phase,
    errorCode,
    signal: stopSignal,
    ...report,
  }),
);
