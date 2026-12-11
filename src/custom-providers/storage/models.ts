import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import type { PoolClient } from 'pg';
import { ProviderError } from '../../providers/contracts.ts';
import type { Category } from '../../providers/contracts.ts';
import { declareCustomModel } from '../templates/declaration.ts';
import type { CreateCustomModel, CustomModelPatch } from './contracts.ts';
import { clearActiveProviderDefault, setActiveProviderDefault } from './defaults.ts';
import { modelView, providerView } from './rows.ts';
import type { ModelRow, ProviderPublicRow } from './rows.ts';

/** The caller holds the parent card lock before mutating either default pointer. */
async function selectDefault(
  client: PoolClient,
  ownerId: string,
  providerId: string,
  usage: Category,
  modelKey: string,
) {
  await client.query(
    `UPDATE mio_custom_provider_models SET is_default=false,updated_at=clock_timestamp()
    WHERE provider_id=$1 AND usage=$2 AND is_default AND model_key<>$3`,
    [providerId, usage, modelKey],
  );
  await setActiveProviderDefault(client, ownerId, usage, 'custom', providerId);
}

export async function insertModel(
  client: PoolClient,
  ownerId: string,
  provider: ProviderPublicRow,
  input: CreateCustomModel,
  allowLoopback: boolean,
): Promise<ModelRow> {
  const next = declareCustomModel(providerView(provider), input.usage, input, allowLoopback);
  const key = createId();
  if (input.isDefault) await selectDefault(client, ownerId, provider.id, input.usage, key);
  const { rows } = await client.query<ModelRow>(
    `INSERT INTO mio_custom_provider_models(model_key,provider_id,owner_id,raw_model_id,display_name,
      usage,operation,driver,submit_path,edit_path,query_path_template,param_spec,request_defaults,
      output_spec,capability_metadata,enabled,is_default)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
    ON CONFLICT (provider_id,raw_model_id,usage) DO NOTHING RETURNING *`,
    [
      key,
      provider.id,
      ownerId,
      input.rawModelId,
      input.displayName ?? input.rawModelId,
      input.usage,
      next.operation,
      next.driver,
      next.submitPath,
      next.editPath,
      next.queryPathTemplate,
      next.paramSpec,
      next.requestDefaults,
      next.outputSpec,
      next.metadata,
      next.enabled,
      next.isDefault,
    ],
  );
  if (!rows[0]) throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_MODEL_ALREADY_EXISTS');
  return rows[0];
}

export async function updateModel(
  client: PoolClient,
  ownerId: string,
  provider: ProviderPublicRow,
  key: string,
  patch: CustomModelPatch,
  allowLoopback: boolean,
): Promise<ModelRow> {
  const {
    rows: [previous],
  } = await client.query<ModelRow>(
    'SELECT * FROM mio_custom_provider_models WHERE model_key=$1 AND provider_id=$2 AND owner_id=$3',
    [key, provider.id, ownerId],
  );
  if (!previous) throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_MODEL_NOT_FOUND');
  const next = declareCustomModel(
    providerView(provider),
    previous.usage,
    patch,
    allowLoopback,
    modelView(previous),
  );
  if (patch.isDefault === true)
    await selectDefault(client, ownerId, provider.id, previous.usage, key);
  else if (!next.isDefault && previous.is_default)
    await clearActiveProviderDefault(client, ownerId, previous.usage, 'custom', provider.id);
  const { rows } = await client.query<ModelRow>(
    `UPDATE mio_custom_provider_models SET display_name=$2,operation=$3,driver=$4,submit_path=$5,
      edit_path=$6,query_path_template=$7,param_spec=$8,request_defaults=$9,output_spec=$10,
      capability_metadata=$11,enabled=$12,is_default=$13,updated_at=clock_timestamp(),
      declaration_version=declaration_version+CASE WHEN
        (display_name,operation,driver,submit_path,edit_path,query_path_template,param_spec,
          request_defaults,output_spec,capability_metadata) IS DISTINCT FROM
        ($2,$3,$4,$5,$6,$7,$8,$9,$10,$11) THEN 1 ELSE 0 END
    WHERE model_key=$1 RETURNING *`,
    [
      key,
      patch.displayName ?? previous.display_name,
      next.operation,
      next.driver,
      next.submitPath,
      next.editPath,
      next.queryPathTemplate,
      next.paramSpec,
      next.requestDefaults,
      next.outputSpec,
      next.metadata,
      next.enabled,
      next.isDefault,
    ],
  );
  return rows[0]!;
}
