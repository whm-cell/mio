import { createHash } from 'node:crypto';
import { recordAssetIntegrities } from './integrity.ts';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { sha256Utf8 } from '@mio/foundation/hash';
import { epochMs } from '@mio/foundation/time';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { fileView, folderDetails, locked, PersonalFolderError } from './personal-folders.ts';
import { checkPersonalLibrarySchema } from './personal-schema.ts';
import {
  MAX_PERSONAL_UPLOAD_BYTES,
  personalUploadFile,
  PersonalUploadError,
  validatePersonalUpload,
} from './personal-upload-files.ts';
import { bindLibraryReference } from './store.ts';

type Completed = { uploadId: string; state: 'completed'; item: ReturnType<typeof fileView> };
type Session = {
  asset_id: string;
  owner_id: string;
  folder_id: string | null;
  state: 'pending' | 'completed' | 'cancelled' | 'failed' | 'expired';
  response: Completed | null;
  error_code: string | null;
  error_status: number | null;
  filename: string;
  content_type: string;
  size_bytes: string;
  staging_key: string;
  asset_state: string;
  expired: boolean;
};
type Ticket = {
  index: number;
  uploadId: string;
  assetId: string;
  uploadUrl: string;
  uploadHeaders: { 'x-cos-acl': 'private' };
  uploadExpiresAt: string;
};
type Batch = { items: (Ticket | { index: number; error: { code: string } })[] };
const unavailable = () =>
  new PersonalUploadError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'PERSONAL_UPLOAD_UNAVAILABLE');

/** A session row owns external confirmation; the owner lock is acquired only for final publication. */
export class PersonalUploads {
  private readonly pool: Pool;
  private readonly objects: AssetObjectStore;
  private readonly derivatives: boolean;
  private readonly stop = new AbortController();
  private readonly active = new Set<Promise<unknown>>();
  private closing: Promise<void> | undefined;
  constructor(pool: Pool, objects: AssetObjectStore, derivatives = false) {
    this.pool = pool;
    this.objects = objects;
    this.derivatives = derivatives;
  }
  private admit<T>(work: () => Promise<T>) {
    if (this.stop.signal.aborted) throw unavailable();
    const task = work();
    this.active.add(task);
    void task.then(
      () => this.active.delete(task),
      () => this.active.delete(task),
    );
    return task;
  }
  create(owner: string, requestId: string, folderId: string | null, files: unknown[]) {
    return this.admit(async () => {
      if (files.length < 1 || files.length > 50) throw new PersonalFolderError('BODY_INVALID');
      if (
        files.some(
          (value) =>
            value &&
            typeof value === 'object' &&
            !Array.isArray(value) &&
            Object.keys(value).some((key) => !['filename', 'contentType', 'size'].includes(key)),
        )
      )
        throw new PersonalFolderError('BODY_INVALID');
      const canonical = files.map((value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? ['filename', 'contentType', 'size'].map((key) => [
              Object.hasOwn(value, key),
              (value as Record<string, unknown>)[key],
            ])
          : value,
      );
      const hash = sha256Utf8(JSON.stringify([folderId, canonical]));
      return locked(this.pool, owner, async (client) => {
        const old = (
          await client.query<{ input_hash: string; response: Batch }>(
            'SELECT input_hash,response FROM mio_personal_upload_requests WHERE owner_id=$1 AND request_id=$2',
            [owner, requestId],
          )
        ).rows[0];
        if (old) {
          if (old.input_hash !== hash) throw new PersonalFolderError('REQUEST_CONFLICT');
          return old.response;
        }
        if (folderId) await folderDetails(client, owner, folderId);
        const response: Batch = { items: [] };
        for (const [index, value] of files.entries()) {
          let file: ReturnType<typeof personalUploadFile>;
          try {
            file = personalUploadFile(value);
          } catch (error) {
            if (!(error instanceof PersonalUploadError) || error.code === 'BODY_INVALID')
              throw error;
            response.items.push({ index, error: { code: error.code } });
            continue;
          }
          const id = createId();
          await client.query(
            `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,state,expires_at)
            VALUES($1,$2,$3,$4,$5,$6,'pending',now()+interval '24 hours')`,
            [id, owner, file.filename, file.contentType, file.size, `mio/staging/${id}`],
          );
          await client.query(
            `INSERT INTO mio_asset_upload_policies(asset_id,purpose) VALUES($1,'personal-library')`,
            [id],
          );
          await client.query(
            'INSERT INTO mio_personal_uploads(asset_id,owner_id,folder_id) VALUES($1,$2,$3)',
            [id, owner, folderId],
          );
          response.items.push({
            index,
            uploadId: id,
            assetId: id,
            uploadUrl: this.objects.uploadUrl(`mio/staging/${id}`, file.size, 'private'),
            uploadHeaders: { 'x-cos-acl': 'private' },
            uploadExpiresAt: new Date(epochMs() + 300000).toISOString(),
          });
        }
        this.stop.signal.throwIfAborted();
        await client.query(
          'INSERT INTO mio_personal_upload_requests(owner_id,request_id,input_hash,response) VALUES($1,$2,$3,$4)',
          [owner, requestId, hash, JSON.stringify(response)],
        );
        return response;
      });
    });
  }
  complete(owner: string, id: string) {
    return this.admit(() => this.transition(owner, id, false));
  }
  cancel(owner: string, id: string) {
    return this.admit(() => this.transition(owner, id, true));
  }
  private wait<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(unavailable());
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(unavailable());
      signal.addEventListener('abort', abort, { once: true });
      Promise.resolve()
        .then(() => {
          signal.throwIfAborted();
          return start();
        })
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', abort));
    });
  }
  private async terminal(
    client: PoolClient,
    row: Session,
    state: 'cancelled' | 'failed' | 'expired',
    error?: PersonalUploadError,
  ) {
    // Keep the original 24h staging expiry: an already signed PUT may still arrive after cancellation.
    await client.query(
      `UPDATE mio_assets SET state='expired',lease_id=NULL,lease_until=NULL WHERE id=$1 AND owner_id=$2 AND state<>'ready'`,
      [row.asset_id, row.owner_id],
    );
    await client.query(
      'UPDATE mio_personal_uploads SET state=$2,error_code=$3,error_status=$4 WHERE asset_id=$1',
      [row.asset_id, state, error?.code ?? null, error?.status ?? null],
    );
  }
  private async publish(
    client: PoolClient,
    row: Session,
    etag: string,
    rawKey: string,
    sha256: string,
  ) {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,72849713))', [
      row.owner_id,
    ]);
    if (row.folder_id) await folderDetails(client, row.owner_id, row.folder_id);
    const ready = (
      await client.query(
        `UPDATE mio_assets SET state='ready',raw_key=$3,source_etag=$4,lease_id=NULL,lease_until=NULL
      WHERE id=$1 AND owner_id=$2 AND state='pending' AND expires_at>clock_timestamp() RETURNING id`,
        [row.asset_id, row.owner_id, rawKey, etag],
      )
    ).rowCount;
    if (!ready) {
      await this.terminal(client, row, 'expired');
      return { error: new PersonalUploadError(HTTP_STATUS.CONFLICT, 'UPLOAD_EXPIRED') };
    }
    await recordAssetIntegrities(client, [
      {
        ownerId: row.owner_id,
        assetId: row.asset_id,
        objectKey: rawKey,
        contentType: row.content_type,
        sizeBytes: Number(row.size_bytes),
        sha256,
      },
    ]);
    const file = (
      await client.query<Parameters<typeof fileView>[0]>(
        `INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key,source_kind,source_id)
      VALUES($1,$2,$3,$4,$5,$6,'local_upload',$4) RETURNING *`,
        [
          createId(),
          row.owner_id,
          row.folder_id,
          row.asset_id,
          row.filename,
          row.filename.toLowerCase(),
        ],
      )
    ).rows[0]!;
    await bindLibraryReference(client, {
      ownerId: row.owner_id,
      assetId: row.asset_id,
      consumerKind: 'personal-library-item',
      resourceId: file.id,
      positionKey: 'source',
    });
    if (this.derivatives && row.content_type === 'video/mp4') {
      await client.query(
        `INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile) VALUES($1,$2,'ordinary') ON CONFLICT(asset_id,profile) DO NOTHING`,
        [row.asset_id, row.owner_id],
      );
      await bindLibraryReference(client, {
        ownerId: row.owner_id,
        assetId: row.asset_id,
        consumerKind: 'asset-derivative-intent',
        resourceId: row.asset_id,
        positionKey: 'ordinary',
      });
    }
    const response: Completed = {
      uploadId: row.asset_id,
      state: 'completed',
      item: fileView({ ...file, content_type: row.content_type, size_bytes: row.size_bytes }),
    };
    await client.query(
      `UPDATE mio_personal_uploads SET state='completed',response=$2 WHERE asset_id=$1`,
      [row.asset_id, JSON.stringify(response)],
    );
    return { response };
  }
  private async transition(owner: string, id: string, cancel: boolean) {
    const client = await this.pool.connect();
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(60000)]);
    let committed = false;
    try {
      await client.query('BEGIN');
      const row = (
        await client.query<Session>(
          `SELECT s.*,a.filename,a.content_type,a.size_bytes,a.staging_key,a.state AS asset_state,
        a.expires_at<=clock_timestamp() AS expired FROM mio_personal_uploads s JOIN mio_assets a ON a.id=s.asset_id AND a.owner_id=s.owner_id
        WHERE s.asset_id=$1 AND s.owner_id=$2 FOR UPDATE OF s`,
          [id, owner],
        )
      ).rows[0];
      if (!row) throw new PersonalUploadError(HTTP_STATUS.NOT_FOUND, 'UPLOAD_NOT_FOUND');
      let outcome: {
        response?: Completed | { uploadId: string; state: string; error?: { code: string } };
        error?: PersonalUploadError;
      };
      if (row.state === 'completed') {
        if (!row.response) throw unavailable();
        outcome = { response: row.response };
      } else if (row.state !== 'pending') {
        outcome = cancel
          ? {
              response: {
                uploadId: id,
                state: row.state,
                ...(row.error_code ? { error: { code: row.error_code } } : {}),
              },
            }
          : {
              error: new PersonalUploadError(
                row.error_status ?? HTTP_STATUS.CONFLICT,
                row.error_code ??
                  (row.state === 'cancelled' ? 'UPLOAD_CANCELLED' : 'UPLOAD_EXPIRED'),
              ),
            };
      } else if (row.expired || row.asset_state === 'expired') {
        await this.terminal(client, row, 'expired');
        outcome = cancel
          ? { response: { uploadId: id, state: 'expired' } }
          : { error: new PersonalUploadError(HTTP_STATUS.CONFLICT, 'UPLOAD_EXPIRED') };
      } else if (row.asset_state !== 'pending') throw unavailable();
      else if (cancel) {
        await this.terminal(client, row, 'cancelled');
        outcome = { response: { uploadId: id, state: 'cancelled' } };
      } else {
        if (row.folder_id) await folderDetails(client, owner, row.folder_id);
        const key = `mio/staging/${id}`;
        if (row.staging_key !== key) throw unavailable();
        try {
          const head = await this.wait(() => this.objects.head(key), signal);
          const size = Number(row.size_bytes);
          if (head.size !== size || size < 1 || size > MAX_PERSONAL_UPLOAD_BYTES)
            throw new PersonalUploadError(HTTP_STATUS.BAD_REQUEST, 'UPLOAD_SIZE_MISMATCH');
          if (!head.etag || head.etag.length > 256 || /[\x00-\x1f\x7f]/.test(head.etag))
            throw unavailable();
          if (!this.objects.readMedia) throw unavailable();
          const data = await this.wait(
            () => this.objects.readMedia!(key, head.etag, size, signal),
            signal,
          );
          if (data.byteLength !== size)
            throw new PersonalUploadError(HTTP_STATUS.BAD_REQUEST, 'UPLOAD_SIZE_MISMATCH');
          await this.wait(() => validatePersonalUpload(data, row.content_type), signal);
          const rawKey = `mio/raw/${id}/${createId()}`;
          await this.wait(() => this.objects.copy(key, rawKey, head.etag, 'private'), signal);
          signal.throwIfAborted();
          outcome = await this.publish(
            client,
            row,
            head.etag,
            rawKey,
            createHash('sha256').update(data).digest('hex'),
          );
        } catch (error) {
          if (
            error instanceof PersonalUploadError &&
            ['UPLOAD_FILE_INVALID', 'UPLOAD_SIZE_MISMATCH'].includes(error.code)
          ) {
            await this.terminal(client, row, 'failed', error);
            outcome = { error };
          } else {
            if (error instanceof PersonalFolderError) throw error;
            const status = (error as { statusCode?: number })?.statusCode;
            throw error instanceof PersonalUploadError
              ? error
              : new PersonalUploadError(
                  status === 404 || status === 412
                    ? HTTP_STATUS.CONFLICT
                    : HTTP_STATUS.SERVICE_UNAVAILABLE,
                  status === 404
                    ? 'UPLOAD_NOT_UPLOADED'
                    : status === 412
                      ? 'UPLOAD_SOURCE_CHANGED'
                      : 'PERSONAL_UPLOAD_UNAVAILABLE',
                );
          }
        }
      }
      signal.throwIfAborted();
      await client.query('COMMIT');
      committed = true;
      if (outcome.error) throw outcome.error;
      return outcome.response!;
    } finally {
      if (!committed) await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }
  close() {
    if (!this.closing) {
      this.stop.abort();
      this.closing = Promise.allSettled([...this.active]).then(() => this.pool.end());
    }
    return this.closing;
  }
}

export async function createPersonalUploads(
  databaseURL: string,
  objects: AssetObjectStore,
  derivatives = false,
) {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 2,
    connectionTimeoutMillis: 5000,
    statement_timeout: 65000,
    query_timeout: 70000,
  });
  try {
    await checkPersonalLibrarySchema(pool);
    return new PersonalUploads(pool, objects, derivatives);
  } catch (error) {
    await pool.end();
    throw error;
  }
}
