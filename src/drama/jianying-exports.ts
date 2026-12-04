import type { PoolClient } from 'pg';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import { waitForObjectHead } from '../assets/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import {
  discardDramaExportAsset,
  dramaExportMimeType,
  readyDramaExportAsset,
  reserveDramaExportAsset,
} from '../asset-library/project-files.ts';
import type { PreparedDramaExport } from '../asset-library/project-files.ts';
import { handoffAssetBootstrap } from '../asset-library/references.ts';
import type { JianyingExportInput } from './composition-contracts.ts';
import type { CompositionStore } from './composition-store.ts';
import { DramaError } from './contracts.ts';
import type { DramaDatabase } from './database.ts';
import {
  buildJianyingExport,
  checkJianyingInputBudget,
  jianyingExportKey,
  putJianyingExport,
} from './jianying-export.ts';
import {
  compositionExportSource,
  exportDraft,
  storyboardExportSource,
} from './jianying-export-source.ts';
import type { ExportSnapshot } from './jianying-export-source.ts';
import { prepareExportMedia } from './jianying-export-probe.ts';
import type { DramaMedia } from './shot-media-contracts.ts';
import { retryableAdmission } from './media-dispatch.ts';
import { withDramaTaskLock } from './media-task-lock.ts';
import { syncDramaReferences } from './references.ts';
import type { StoryboardStore } from './storyboard-store.ts';

const log = createLogger('app', 'drama');
type ExportState = 'pending' | 'running' | 'succeeded' | 'failed' | 'conflicted' | 'unknown';
interface ExportRow {
  readonly id: string;
  readonly ownerId: string;
  readonly projectId: string;
  readonly episodeId: string;
  readonly source: 'storyboard' | 'composition';
  readonly compositionId: string | null;
  readonly requestId: string;
  readonly snapshot: ExportSnapshot;
  readonly prepared: PreparedDramaExport | null;
  readonly assetId: string | null;
  readonly state: ExportState;
  readonly errorCode: string | null;
  readonly createdAt: Date;
  readonly completedAt: Date | null;
}

const columns = `id,owner_id AS "ownerId",project_id AS "projectId",episode_id AS "episodeId",
  source,composition_id AS "compositionId",request_id AS "requestId",snapshot,prepared,
  output_asset_id AS "assetId",state,error_code AS "errorCode",created_at AS "createdAt",
  completed_at AS "completedAt"`;

function view(row: ExportRow) {
  return {
    id: row.id,
    projectId: row.projectId,
    episodeId: row.episodeId,
    source: row.source,
    format: row.snapshot.format ?? 'directory',
    compositionId: row.compositionId,
    requestId: row.requestId,
    state: row.state,
    assetId: row.assetId,
    filename: row.assetId === null ? null : row.prepared!.filename,
    errorCode: row.errorCode,
    createdAt: row.createdAt,
    completedAt: row.completedAt,
  };
}

function holdExportInputs(client: PoolClient, row: ExportRow, release = false) {
  return syncDramaReferences(
    client,
    row.ownerId,
    row.projectId,
    [
      {
        position: { kind: 'export', id: `${row.id}/task/inputs`, episodeId: row.episodeId },
        assetIds: release ? [] : row.snapshot.assets.map(({ assetId }) => assetId),
      },
    ],
    undefined,
    { ownerLocked: true },
  );
}

async function discardDeletedExport(client: PoolClient, row: ExportRow): Promise<void> {
  const removed = await client.query<{ reserved: boolean }>(
    `DELETE FROM mio_drama_exports e WHERE e.owner_id=$1 AND e.id=$2
    AND NOT EXISTS(SELECT 1 FROM mio_drama_episodes ep WHERE ep.owner_id=e.owner_id
      AND ep.project_id=e.project_id AND ep.id=e.episode_id)
    RETURNING prepared IS NOT NULL AS reserved`,
    [row.ownerId, row.id],
  );
  if (removed.rows[0]?.reserved) await discardDramaExportAsset(client, row.ownerId, row.id);
}

async function closeExport(
  client: PoolClient,
  row: ExportRow,
  state: Exclude<ExportState, 'pending' | 'running'>,
  errorCode: string | null,
  etag?: string,
): Promise<void> {
  const result = await client.query<{ reserved: boolean }>(
    `UPDATE mio_drama_exports e SET state=$3,error_code=$4,output_asset_id=$5,
      completed_at=CASE WHEN $3='unknown' THEN NULL ELSE clock_timestamp() END,
      next_attempt_at=CASE WHEN $3='unknown' THEN 'infinity'::timestamptz ELSE next_attempt_at END
    WHERE owner_id=$1 AND id=$2 AND state IN ('pending','running','unknown')
      AND EXISTS(SELECT 1 FROM mio_drama_episodes ep WHERE ep.owner_id=e.owner_id
        AND ep.project_id=e.project_id AND ep.id=e.episode_id)
    RETURNING prepared IS NOT NULL AS reserved`,
    [row.ownerId, row.id, state, errorCode, etag === undefined ? null : row.id],
  );
  if (!result.rowCount) return discardDeletedExport(client, row);
  if (etag !== undefined) {
    await readyDramaExportAsset(client, row.ownerId, row.id, etag);
    await syncDramaReferences(
      client,
      row.ownerId,
      row.projectId,
      [{ position: { kind: 'export', id: row.id, episodeId: row.episodeId }, assetIds: [row.id] }],
      undefined,
      { ownerLocked: true },
    );
    await handoffAssetBootstrap(client, row.ownerId, [row.id], { ownerLocked: true });
  } else if (result.rows[0]!.reserved && state !== 'unknown') {
    await discardDramaExportAsset(client, row.ownerId, row.id);
  }
  if (state !== 'unknown' || result.rows[0]!.reserved) await holdExportInputs(client, row, true);
}

async function archiveEtag(
  objects: AssetObjectStore,
  key: string,
  archive: PreparedDramaExport,
): Promise<string | null> {
  const signal = AbortSignal.timeout(5000);
  try {
    const head = await waitForObjectHead(() => objects.head(key, signal), signal);
    if (
      head.size !== archive.sizeBytes ||
      head.sha256 !== archive.sha256 ||
      head.contentType !== dramaExportMimeType ||
      !head.etag
    )
      throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ARCHIVE_MISMATCH');
    return head.etag;
  } catch (error) {
    if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 404)
      return null;
    if (error instanceof DramaError) throw error;
    throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
  }
}

async function start(db: DramaDatabase, session: PoolClient, row: ExportRow) {
  return db.writeOnSession(session, row.ownerId, async (client) => {
    const result = await client.query<{ status: string }>(
      `SELECT p.status FROM mio_drama_exports e JOIN mio_drama_projects p ON p.id=e.project_id
        AND p.owner_id=e.owner_id WHERE e.owner_id=$1 AND e.id=$2 FOR UPDATE OF e,p`,
      [row.ownerId, row.id],
    );
    if (!result.rowCount) return false;
    if (result.rows[0]!.status === 'archived') {
      await closeExport(client, row, 'conflicted', 'PROJECT_ARCHIVED');
      return false;
    }
    await client.query("UPDATE mio_drama_exports SET state='running' WHERE id=$1", [row.id]);
    return true;
  });
}

async function prepareArchive(
  db: DramaDatabase,
  session: PoolClient,
  row: ExportRow,
  key: string,
  prepared: PreparedDramaExport,
  signal: AbortSignal,
) {
  return db.writeOnSession(session, row.ownerId, async (client) => {
    checkBuildDeadline(signal);
    const result = await client.query(
      `UPDATE mio_drama_exports SET prepared=$3,state='running',error_code=NULL
      WHERE owner_id=$1 AND id=$2 AND state IN ('running','unknown') AND prepared IS NULL`,
      [row.ownerId, row.id, JSON.stringify(prepared)],
    );
    if (!result.rowCount) return false;
    await reserveDramaExportAsset(client, row.ownerId, row.id, key, prepared);
    checkBuildDeadline(signal);
    return true;
  });
}

async function readAcknowledgement(
  db: DramaDatabase,
  session: PoolClient,
  row: ExportRow,
  objects: AssetObjectStore,
  key: string,
  prepared: PreparedDramaExport,
) {
  let etag: string | null = null;
  try {
    etag = await archiveEtag(objects, key, prepared);
  } catch (error) {
    if (error instanceof DramaError && error.status === HTTP_STATUS.CONFLICT) {
      await db.writeOnSession(session, row.ownerId, (client) =>
        closeExport(client, row, 'failed', error.code),
      );
      return;
    }
  }
  await db.writeOnSession(session, row.ownerId, (client) =>
    etag === null
      ? closeExport(client, row, 'unknown', 'JIANYING_EXPORT_RECEIPT_UNKNOWN')
      : closeExport(client, row, 'succeeded', null, etag),
  );
}

function checkBuildDeadline(signal: AbortSignal): void {
  if (signal.aborted)
    throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
}

async function buildArchive(
  row: ExportRow,
  objects: AssetObjectStore,
  media: DramaMedia | undefined,
  signal: AbortSignal,
) {
  // Compute lookups do not accept a caller signal. Bound the wait and let the frozen
  // probe IDs remain observable if admission returns after the deadline.
  try {
    return await waitForObjectHead(async () => {
      const assets = await prepareExportMedia(
        media,
        row.ownerId,
        row.id,
        row.snapshot.assets,
        signal,
      );
      checkBuildDeadline(signal);
      return assets === null
        ? null
        : buildJianyingExport(
            exportDraft(row.snapshot, assets),
            assets,
            objects,
            signal,
            { id: row.id, createdAt: row.createdAt },
            row.snapshot.format,
          );
    }, signal);
  } catch (error) {
    checkBuildDeadline(signal);
    throw error;
  }
}

async function advance(
  db: DramaDatabase,
  session: PoolClient,
  row: ExportRow,
  objects: AssetObjectStore,
  media?: DramaMedia,
) {
  if (row.state === 'pending' && !(await start(db, session, row))) return;
  const key = jianyingExportKey(row.id);
  if (row.prepared !== null) {
    // A persisted locator precedes the only PUT. After restart, observe its receipt without resending.
    await readAcknowledgement(db, session, row, objects, key, row.prepared);
    return;
  }

  const buildSignal = AbortSignal.timeout(90_000);
  let file: Awaited<ReturnType<typeof buildJianyingExport>>;
  let prepared: PreparedDramaExport;
  try {
    const archive = await buildArchive(row, objects, media, buildSignal);
    if (archive === null) {
      await db.writeOnSession(session, row.ownerId, (client) =>
        client.query(
          `UPDATE mio_drama_exports SET next_attempt_at=CASE WHEN state='unknown'
            THEN 'infinity'::timestamptz ELSE clock_timestamp()+interval '1 second' END
          WHERE owner_id=$1 AND id=$2 AND state IN ('running','unknown')`,
          [row.ownerId, row.id],
        ),
      );
      return;
    }
    file = archive;
    prepared = { filename: file.filename, sha256: file.sha256, sizeBytes: file.bytes.length };
    if (!(await prepareArchive(db, session, row, key, prepared, buildSignal))) return;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    const retryable = retryableAdmission(error);
    if (retryable && row.state !== 'unknown') {
      await db.writeOnSession(session, row.ownerId, (client) =>
        client.query(
          `UPDATE mio_drama_exports SET state='pending',error_code=NULL,
            next_attempt_at=clock_timestamp()+interval '5 seconds'
          WHERE owner_id=$1 AND id=$2 AND prepared IS NULL AND state IN ('pending','running')`,
          [row.ownerId, row.id],
        ),
      );
      return;
    }
    const observing = retryable && row.state === 'unknown';
    const state = error.code === 'JIANYING_PROBE_UNKNOWN' || observing ? 'unknown' : 'failed';
    await db.writeOnSession(session, row.ownerId, (client) =>
      closeExport(client, row, state, observing ? row.errorCode : error.code),
    );
    return;
  }

  const uploadSignal = AbortSignal.timeout(60_000);
  let output: Awaited<ReturnType<typeof putJianyingExport>>;
  try {
    output = await waitForObjectHead(
      () => putJianyingExport(objects, row.id, file, uploadSignal),
      uploadSignal,
    );
  } catch {
    await readAcknowledgement(db, session, row, objects, key, prepared);
    return;
  }
  await db.writeOnSession(session, row.ownerId, (client) =>
    closeExport(client, row, 'succeeded', null, output.etag),
  );
}

export class JianyingExports {
  private readonly compositions: CompositionStore;
  private readonly boards: StoryboardStore;

  constructor(compositions: CompositionStore, boards: StoryboardStore) {
    this.compositions = compositions;
    this.boards = boards;
  }

  create(ownerId: string, episodeId: string, input: JianyingExportInput) {
    const { db } = this.compositions;
    return db.write(ownerId, async (client) => {
      const scope = `jianying-export:${episodeId}`;
      const id = await db.replay(client, ownerId, scope, input.requestId, input, async () => {
        const { compositionId } = input;
        const { projectId, snapshot: source } =
          compositionId === undefined
            ? await storyboardExportSource(client, this.boards, ownerId, episodeId, input)
            : await compositionExportSource(
                client,
                this.compositions,
                ownerId,
                episodeId,
                compositionId,
                input.baseRevision,
              );
        const snapshot: ExportSnapshot = {
          ...source,
          ...(input.format ? { format: input.format } : {}),
        };
        const itemCount =
          snapshot.source === 'composition'
            ? snapshot.draft.items.length
            : snapshot.shots.reduce(
                (count, shot) =>
                  count +
                  shot.audioClips.length +
                  (shot.finalVideoAssetId !== null || shot.finalImageAssetId !== null ? 1 : 0) +
                  (shot.text?.dialogue ? 1 : 0),
                0,
              );
        checkJianyingInputBudget(snapshot.draft.name, snapshot.assets, itemCount, snapshot.format);
        const row = (
          await client.query<ExportRow>(
            `INSERT INTO mio_drama_exports(id,owner_id,project_id,episode_id,source,composition_id,
              request_id,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${columns}`,
            [
              createId(),
              ownerId,
              projectId,
              episodeId,
              snapshot.source,
              compositionId ?? null,
              input.requestId,
              JSON.stringify(snapshot),
            ],
          )
        ).rows[0]!;
        await holdExportInputs(client, row);
        return row.id;
      });
      return view(await this.load(client, ownerId, episodeId, id));
    });
  }

  private async load(
    client: Pick<PoolClient, 'query'>,
    ownerId: string,
    episodeId: string,
    exportId: string,
  ): Promise<ExportRow> {
    const row = (
      await client.query<ExportRow>(
        `SELECT ${columns} FROM mio_drama_exports e WHERE owner_id=$1 AND episode_id=$2 AND id=$3
        AND EXISTS(SELECT 1 FROM mio_drama_episodes ep WHERE ep.owner_id=e.owner_id
          AND ep.project_id=e.project_id AND ep.id=e.episode_id)`,
        [ownerId, episodeId, exportId],
      )
    ).rows[0];
    if (!row) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'JIANYING_EXPORT_NOT_FOUND');
    return row;
  }

  async get(ownerId: string, episodeId: string, exportId: string) {
    const { pool } = this.compositions.db;
    const row = await this.load(pool, ownerId, episodeId, exportId);
    if (row.state === 'unknown') {
      // A status request schedules observation without holding the request open for media I/O.
      await pool.query(
        `UPDATE mio_drama_exports SET next_attempt_at=clock_timestamp()
        WHERE owner_id=$1 AND episode_id=$2 AND id=$3 AND state='unknown'
          AND next_attempt_at='infinity'::timestamptz`,
        [ownerId, episodeId, exportId],
      );
    }
    return view(row);
  }

  async round(objects: AssetObjectStore, media?: DramaMedia) {
    const { db } = this.compositions;
    const { rows } = await db.pool.query<{ id: string }>(
      `SELECT id FROM (
        SELECT DISTINCT ON (e.owner_id) e.id,e.next_attempt_at,e.created_at
        FROM (
          SELECT id,owner_id,next_attempt_at,created_at FROM mio_drama_exports
          WHERE state IN ('pending','running','unknown') AND next_attempt_at<=statement_timestamp()
          UNION ALL
          SELECT e.id,e.owner_id,e.next_attempt_at,e.created_at FROM mio_drama_exports e
          WHERE e.state='unknown' AND e.next_attempt_at>statement_timestamp() AND NOT EXISTS(
            SELECT 1 FROM mio_drama_episodes ep WHERE ep.owner_id=e.owner_id
              AND ep.project_id=e.project_id AND ep.id=e.episode_id)
        ) e
        WHERE NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=e.owner_id)
        ORDER BY e.owner_id,e.next_attempt_at,e.created_at,e.id
      ) eligible ORDER BY next_attempt_at,created_at,id LIMIT 4`,
    );
    for (const { id } of rows) {
      try {
        await withDramaTaskLock(db.pool, id, async (client) => {
          const row = (
            await client.query<ExportRow & { episodeExists: boolean; due: boolean }>(
              `SELECT ${columns}, EXISTS(
                SELECT 1 FROM mio_drama_episodes ep WHERE ep.owner_id=e.owner_id
                  AND ep.project_id=e.project_id AND ep.id=e.episode_id) AS "episodeExists",
                e.next_attempt_at<=statement_timestamp() AS due
              FROM mio_drama_exports e WHERE id=$1 AND state IN ('pending','running','unknown')`,
              [id],
            )
          ).rows[0];
          if (row === undefined) return;
          if (!row.episodeExists) {
            await db.writeOnSession(client, row.ownerId, (ownerClient) =>
              discardDeletedExport(ownerClient, row),
            );
          } else if (row.due) {
            await advance(db, client, row, objects, media);
          }
        });
      } catch {
        log.error('DRAMA_JIANYING_EXPORT_ROUND_FAILED');
      }
    }
  }
}
