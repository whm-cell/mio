import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import { AdminError } from './contracts.ts';
import type { DramaSettings, DramaSettingsUpdate } from './contracts.ts';

const DRAMA_SUBJECT_IMAGE_CONCURRENCY_MIN = 1;
const DRAMA_SUBJECT_IMAGE_CONCURRENCY_MAX = 16;
export const DRAMA_SUBJECT_IMAGE_CONCURRENCY_DEFAULT = 4;
const DRAMA_SETTINGS_TTL_MS = 10_000;
const bounds = Object.freeze({
  min: DRAMA_SUBJECT_IMAGE_CONCURRENCY_MIN,
  max: DRAMA_SUBJECT_IMAGE_CONCURRENCY_MAX,
  default: DRAMA_SUBJECT_IMAGE_CONCURRENCY_DEFAULT,
});
const log = createLogger('app', 'admin');

export const defaultDramaSettings: DramaSettings = Object.freeze({
  revision: 0,
  subjectImageConcurrency: bounds.default,
  bounds,
  updatedBy: null,
  updatedAt: null,
});

interface DramaSettingsQuery {
  query<Row extends object>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>;
}

interface DramaSettingsRow {
  revision: number;
  value: Record<string, unknown>;
  updated_by: string | null;
  updated_at: Date;
}

function isSubjectImageConcurrency(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= bounds.min &&
    value <= bounds.max
  );
}

function settings(row?: DramaSettingsRow): DramaSettings {
  if (!row) return defaultDramaSettings;
  const concurrency = row.value?.subjectImageConcurrency;
  if (!isSubjectImageConcurrency(concurrency) || Object.keys(row.value).length !== 1)
    throw new Error('ADMIN_SCHEMA: invalid drama settings');
  return {
    revision: row.revision,
    subjectImageConcurrency: concurrency,
    bounds,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at.toISOString(),
  };
}

export function validateDramaSettingsUpdate(input: Record<string, unknown>): DramaSettingsUpdate {
  const { expectedRevision, subjectImageConcurrency } = input;
  if (
    typeof expectedRevision !== 'number' ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0 ||
    !isSubjectImageConcurrency(subjectImageConcurrency)
  )
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  return { expectedRevision, subjectImageConcurrency };
}

export async function readDramaSettings(pool: DramaSettingsQuery): Promise<DramaSettings> {
  const { rows } = await pool.query<DramaSettingsRow>(
    "SELECT revision,value,updated_by,updated_at FROM mio_admin_global_settings WHERE setting_key='drama'",
  );
  return settings(rows[0]);
}

export async function saveDramaSettings(
  client: DramaSettingsQuery,
  actor: { id: string; username: string },
  { expectedRevision, subjectImageConcurrency }: DramaSettingsUpdate,
): Promise<DramaSettings> {
  const before = settings(
    expectedRevision === 0
      ? undefined
      : (
          await client.query<DramaSettingsRow>(
            "SELECT revision,value,updated_by,updated_at FROM mio_admin_global_settings WHERE setting_key='drama' FOR UPDATE",
          )
        ).rows[0],
  );
  if (before.revision !== expectedRevision)
    throw new AdminError(HTTP_STATUS.CONFLICT, 'SETTINGS_CONFLICT');

  const value = JSON.stringify({ subjectImageConcurrency });
  const { rows } =
    expectedRevision === 0
      ? await client.query<DramaSettingsRow>(
          `INSERT INTO mio_admin_global_settings(setting_key,value,revision,updated_by,updated_at)
           VALUES('drama',$1::jsonb,1,$2,statement_timestamp()) ON CONFLICT(setting_key) DO NOTHING
           RETURNING revision,value,updated_by,updated_at`,
          [value, actor.username],
        )
      : await client.query<DramaSettingsRow>(
          `UPDATE mio_admin_global_settings
           SET value=$1::jsonb,revision=revision+1,updated_by=$2,updated_at=statement_timestamp()
           WHERE setting_key='drama' AND revision=$3 RETURNING revision,value,updated_by,updated_at`,
          [value, actor.username, expectedRevision],
        );
  if (!rows[0]) throw new AdminError(HTTP_STATUS.CONFLICT, 'SETTINGS_CONFLICT');

  const saved = settings(rows[0]);
  await client.query(
    `INSERT INTO mio_admin_audit_logs(id,actor_id,actor_name,action,target_id,summary,before_state,after_state)
     VALUES($1,$2,$3,'settings.drama.update','drama',$4,$5::jsonb,$6::jsonb)`,
    [
      createId(),
      actor.id,
      actor.username,
      `Updated subject image concurrency (rev=${saved.revision})`,
      JSON.stringify(before),
      JSON.stringify(saved),
    ],
  );
  return saved;
}

export function createDramaSettingsSnapshot(store: {
  readonly initialDramaSettings: DramaSettings;
  readDramaSettings(): Promise<DramaSettings>;
}) {
  let current = store.initialDramaSettings;
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (pending) return;
    const before = current;
    pending = store
      .readDramaSettings()
      .then(
        (next) => {
          if (current === before) current = next;
        },
        () => log.warn('DRAMA_SETTINGS_REFRESH_FAILED'),
      )
      .finally(() => {
        pending = undefined;
      });
  }, DRAMA_SETTINGS_TTL_MS);
  timer.unref();

  return {
    get: () => current.subjectImageConcurrency,
    async save(write: () => Promise<DramaSettings>) {
      const before = current;
      const next = await write();
      const updatedAt = next.updatedAt ?? '';
      const currentUpdatedAt = current.updatedAt ?? '';
      // Recreating a removed row restarts at revision one. Compare revision within a timestamp.
      if (
        current === before ||
        updatedAt > currentUpdatedAt ||
        (updatedAt === currentUpdatedAt && next.revision >= current.revision)
      )
        current = next;
      return next;
    },
    async close() {
      clearInterval(timer);
      await pending;
    },
  };
}
