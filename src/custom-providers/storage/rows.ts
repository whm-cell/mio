import type { CredentialEnvelope } from '../../providers/credentials.ts';
import type { CustomProviderModel, CustomProviderView } from './contracts.ts';

export interface ProviderPublicRow {
  id: string;
  display_name: string;
  base_url: string;
  auth_mode: CustomProviderView['authMode'];
  default_protocol: CustomProviderView['defaultProtocol'];
  sort_order: number;
  enabled: boolean;
  has_key: boolean;
  credential_version: number;
  revision: number;
  default_image_watermark: boolean;
  default_video_watermark: boolean;
  last_test_status: CustomProviderView['lastTestStatus'];
  last_test_at: Date | string | null;
  last_test_error: CustomProviderView['lastTestError'];
  created_at: Date | string;
  updated_at: Date | string;
}
export type ProviderCredentialRow = ProviderPublicRow & CredentialEnvelope;

export const publicProviderColumns = `
  p.id,p.display_name,p.base_url,p.auth_mode,p.default_protocol,p.sort_order,p.enabled,
  octet_length(p.ciphertext)>0 AS has_key,p.credential_version,p.revision,
  p.default_image_watermark,p.default_video_watermark,p.last_test_status,p.last_test_at,
  p.last_test_error,p.created_at,p.updated_at
`;

export function providerView(row: ProviderPublicRow): CustomProviderView {
  return {
    id: row.id,
    type: 'custom',
    displayName: row.display_name,
    baseUrl: row.base_url,
    authMode: row.auth_mode,
    defaultProtocol: row.default_protocol,
    sortOrder: row.sort_order,
    enabled: row.enabled,
    hasKey: row.has_key,
    masked: row.has_key ? '********' : null,
    credentialVersion: row.credential_version,
    revision: row.revision,
    defaultImageWatermark: row.default_image_watermark,
    defaultVideoWatermark: row.default_video_watermark,
    lastTestStatus: row.last_test_status,
    lastTestAt: row.last_test_at === null ? null : new Date(row.last_test_at).toISOString(),
    lastTestError: row.last_test_error,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export interface ModelRow {
  model_key: string;
  provider_id: string;
  raw_model_id: string;
  display_name: string;
  usage: CustomProviderModel['usage'];
  operation: string;
  driver: string;
  submit_path: string | null;
  edit_path: string | null;
  query_path_template: string | null;
  param_spec: CustomProviderModel['paramSpec'];
  request_defaults: CustomProviderModel['requestDefaults'];
  output_spec: CustomProviderModel['outputSpec'];
  capability_metadata: CustomProviderModel['capabilityMetadata'];
  declaration_version: number;
  enabled: boolean;
  is_default: boolean;
  created_at: Date;
  updated_at: Date;
}

export function modelView(row: ModelRow): CustomProviderModel {
  return {
    modelKey: row.model_key,
    modelRef: `custom:model:${row.model_key}`,
    providerId: row.provider_id,
    rawModelId: row.raw_model_id,
    displayName: row.display_name,
    usage: row.usage,
    operation: row.operation,
    driver: row.driver,
    submitPath: row.submit_path,
    editPath: row.edit_path,
    queryPathTemplate: row.query_path_template,
    paramSpec: row.param_spec,
    requestDefaults: row.request_defaults,
    outputSpec: row.output_spec,
    capabilityMetadata: row.capability_metadata,
    declarationVersion: row.declaration_version,
    enabled: row.enabled,
    isDefault: row.is_default,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
