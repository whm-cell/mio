import { isIP } from 'node:net';
import { createId } from '@mio/foundation/identifiers';
import { parsePublicHttpsUrl } from '../integrations/outbound/http.ts';
import { AdminError } from './contracts.ts';
import type { AdminSettingsQuery, AdminSettingsRow } from './contracts.ts';

export interface MaterialAuthRuntime {
  available: boolean;
  environmentOrigin: string | null;
}

interface Policy {
  enabled: boolean;
  publicBaseUrl: string | null;
}

function policy(input: Record<string, unknown>): Policy | null {
  const { enabled, publicBaseUrl } = input;
  if (typeof enabled !== 'boolean') return null;
  if (publicBaseUrl === null && !enabled) return { enabled, publicBaseUrl };
  if (typeof publicBaseUrl !== 'string') return null;
  const url = parsePublicHttpsUrl(publicBaseUrl);
  if (
    !url ||
    url.origin !== publicBaseUrl ||
    url.port === '0' ||
    url.hostname.endsWith('.') ||
    url.hostname.startsWith('[') ||
    isIP(url.hostname)
  )
    return null;
  return { enabled, publicBaseUrl };
}

export function validateMaterialAuthUpdate(input: Record<string, unknown>) {
  const { expectedRevision } = input;
  const value = policy(input);
  if (
    !value ||
    typeof expectedRevision !== 'number' ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0 ||
    expectedRevision > 2_147_483_647
  )
    throw new AdminError(400, 'ADMIN_INPUT_INVALID');
  return { expectedRevision, value };
}

function settings({ available, environmentOrigin }: MaterialAuthRuntime, row?: AdminSettingsRow) {
  if (!row)
    return {
      available,
      enabled: environmentOrigin !== null,
      publicBaseUrl: environmentOrigin,
      source: environmentOrigin === null ? 'unset' : 'environment',
      revision: 0,
      updatedBy: null,
      updatedAt: null,
    };
  const value = policy(row.value);
  if (!value || Object.keys(row.value).length !== 2)
    throw new Error('ADMIN_SCHEMA: invalid material auth settings');
  return {
    ...value,
    available,
    source: 'admin',
    revision: row.revision,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function readMaterialAuthSettings(
  pool: AdminSettingsQuery,
  runtime: MaterialAuthRuntime,
) {
  const result = await pool.query<AdminSettingsRow>(
    "SELECT revision,value,updated_by,updated_at FROM mio_admin_global_settings WHERE setting_key='material_auth'",
  );
  return settings(runtime, result.rows[0]);
}

export async function saveMaterialAuthSettings(
  client: AdminSettingsQuery,
  actor: { id: string; username: string },
  runtime: MaterialAuthRuntime,
  { expectedRevision, value }: ReturnType<typeof validateMaterialAuthUpdate>,
) {
  if (value.enabled && !runtime.available) throw new AdminError(409, 'MATERIAL_AUTH_UNAVAILABLE');
  const before = await readMaterialAuthSettings(client, runtime);
  if (before.revision !== expectedRevision) throw new AdminError(409, 'SETTINGS_CONFLICT');
  // The conditional write also covers two simultaneous first writers or readers of the same revision.
  const args = [JSON.stringify(value), actor.username];
  const result =
    expectedRevision === 0
      ? await client.query<AdminSettingsRow>(
          `INSERT INTO mio_admin_global_settings(setting_key,value,revision,updated_by,updated_at)
         VALUES('material_auth',$1::jsonb,1,$2,statement_timestamp()) ON CONFLICT(setting_key) DO NOTHING
         RETURNING revision,value,updated_by,updated_at`,
          args,
        )
      : await client.query<AdminSettingsRow>(
          `UPDATE mio_admin_global_settings SET value=$1::jsonb,revision=revision+1,updated_by=$2,updated_at=statement_timestamp()
         WHERE setting_key='material_auth' AND revision=$3 RETURNING revision,value,updated_by,updated_at`,
          [...args, expectedRevision],
        );
  if (!result.rows[0]) throw new AdminError(409, 'SETTINGS_CONFLICT');
  const saved = settings(runtime, result.rows[0]);
  await client.query(
    `INSERT INTO mio_admin_audit_logs(id,actor_id,actor_name,action,target_id,summary,before_state,after_state)
     VALUES($1,$2,$3,'settings.material_auth.update','material_auth',$4,$5::jsonb,$6::jsonb)`,
    [
      createId(),
      actor.id,
      actor.username,
      `Updated material authentication (rev=${saved.revision})`,
      JSON.stringify(before),
      JSON.stringify(saved),
    ],
  );
  return saved;
}
