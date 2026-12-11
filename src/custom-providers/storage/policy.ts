import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { Pool } from 'pg';
import { ProviderError } from '../../providers/contracts.ts';

export interface CustomProviderPolicy {
  enabled: boolean;
  allowLoopback: boolean;
  revision: number;
  updatedAt: string | null;
  updatedBy: string | null;
}

interface PolicyRow {
  enabled: boolean;
  allow_loopback: boolean;
  revision: number;
  updated_at: Date;
  updated_by: string | null;
}

function view(row: PolicyRow): CustomProviderPolicy {
  return {
    enabled: row.enabled,
    allowLoopback: row.allow_loopback,
    revision: row.revision,
    updatedAt: row.updated_at.toISOString(),
    updatedBy: row.updated_by,
  };
}

export async function readCustomProviderPolicy(
  db: Pick<Pool, 'query'>,
): Promise<CustomProviderPolicy> {
  const { rows } = await db.query<PolicyRow>(
    'SELECT enabled,allow_loopback,revision,updated_at,updated_by FROM mio_custom_provider_policy WHERE id=1',
  );
  return rows[0]
    ? view(rows[0])
    : { enabled: false, allowLoopback: false, revision: 0, updatedAt: null, updatedBy: null };
}

/** The caller may commit this CAS together with an admin audit record. */
export async function writeCustomProviderPolicy(
  db: Pick<Pool, 'query'>,
  change: {
    expectedRevision: number;
    enabled: boolean;
    allowLoopback?: boolean;
    updatedBy: string;
  },
): Promise<CustomProviderPolicy | null> {
  const allowLoopback = change.enabled ? (change.allowLoopback ?? null) : false;
  const { rows } =
    change.expectedRevision === 0
      ? await db.query<PolicyRow>(
          `INSERT INTO mio_custom_provider_policy(id,enabled,allow_loopback,updated_by) VALUES(1,$1,$2,$3)
          ON CONFLICT (id) DO NOTHING RETURNING enabled,allow_loopback,revision,updated_at,updated_by`,
          [change.enabled, allowLoopback ?? false, change.updatedBy],
        )
      : await db.query<PolicyRow>(
          `UPDATE mio_custom_provider_policy
          SET enabled=$1,allow_loopback=COALESCE($2,allow_loopback),updated_by=$3,
              revision=revision+1,updated_at=clock_timestamp()
          WHERE id=1 AND revision=$4 RETURNING enabled,allow_loopback,revision,updated_at,updated_by`,
          [change.enabled, allowLoopback, change.updatedBy, change.expectedRevision],
        );
  return rows[0] ? view(rows[0]) : null;
}

/** Keep policy changes ordered with admitted database writes. Release before external I/O. */
export async function lockEnabledCustomProviderPolicy(
  db: Pick<Pool, 'query'>,
): Promise<{ allowLoopback: boolean }> {
  const { rows } = await db.query<Pick<PolicyRow, 'enabled' | 'allow_loopback'>>(
    'SELECT enabled,allow_loopback FROM mio_custom_provider_policy WHERE id=1 FOR SHARE',
  );
  const row = rows[0];
  if (!row?.enabled) {
    throw new ProviderError(HTTP_STATUS.FORBIDDEN, 'CUSTOM_PROVIDER_DISABLED');
  }
  return { allowLoopback: row.allow_loopback };
}
