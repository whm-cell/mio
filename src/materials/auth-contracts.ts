import type { CredentialEnvelope } from '../providers/credentials.ts';
export type MaterialAuthState =
  'creating' | 'pending' | 'verifying' | 'completed' | 'failed' | 'expired' | 'unknown';
export interface MaterialAuthRow {
  id: string;
  owner_id: string;
  provider_type: 'onelink';
  supplier_id: string;
  provider_config_id: string;
  credential_version: number;
  request_id: string;
  input_hash: string;
  state: MaterialAuthState;
  protocol_snapshot: { version: 1 };
  return_target: 'materials';
  public_origin: string | null;
  token_digest: string | null;
  cipher_format: number | null;
  master_key_id: string | null;
  nonce: Buffer | null;
  ciphertext: Buffer | null;
  auth_tag: Buffer | null;
  group_id: string | null;
  lease_id: string | null;
  lease_until: Date | null;
  next_query_at: Date | null;
  query_count: number;
  error_code: string | null;
  error_message: string | null;
  upstream_create_request_id: string | null;
  upstream_result_request_id: string | null;
  upstream_group_request_id: string | null;
  created_at: Date;
  updated_at: Date;
  expires_at: Date;
}
export type MaterialAuthStatusRow = Pick<
  MaterialAuthRow,
  'id' | 'state' | 'expires_at' | 'group_id' | 'error_code' | 'error_message' | 'public_origin'
> & { has_ciphertext: boolean };
export interface MaterialAuthView {
  sessionId: string;
  state: MaterialAuthState;
  launchUrl?: string;
  originChanged?: true;
  expiresAt: string;
  groupId?: string;
  pollAfterMs: number;
  errorCode: string | null;
  errorMessage: string | null;
}
export interface MaterialAuthUpstream {
  getKeySuppliers(
    key: string,
    signal: AbortSignal,
  ): Promise<{ assetSupplierId: string | null; onlySuppliers: Record<string, string[]> }>;
  create(
    key: string,
    callback: string,
    signal: AbortSignal,
  ): Promise<{ launchUrl: string; token: string; requestId: string | null }>;
  result(
    key: string,
    token: string,
    signal: AbortSignal,
  ): Promise<{ groupId: string; requestId: string | null }>;
  verifiedGroup(key: string, id: string, signal: AbortSignal): Promise<string | null>;
}
export function materialAuthView(
  row: MaterialAuthStatusRow | MaterialAuthRow,
  currentOrigin?: string | null,
): MaterialAuthView {
  // A legacy callback cannot be reconstructed from today's environment or settings.
  const origin = row.public_origin;
  const hasCiphertext = 'has_ciphertext' in row ? row.has_ciphertext : row.ciphertext !== null;
  return {
    sessionId: row.id,
    state: row.state,
    ...(origin && ['pending', 'unknown'].includes(row.state) && hasCiphertext
      ? { launchUrl: `${origin}/api/v1/materials/auth-sessions/${row.id}/launch` }
      : {}),
    ...(row.state === 'pending' && currentOrigin && currentOrigin !== origin
      ? { originChanged: true as const }
      : {}),
    expiresAt: row.expires_at.toISOString(),
    ...(row.group_id ? { groupId: row.group_id } : {}),
    pollAfterMs: ['creating', 'pending', 'verifying', 'unknown'].includes(row.state) ? 3000 : 0,
    errorCode: row.error_code,
    errorMessage: row.error_message,
  };
}
export function materialAuthEnvelope(row: MaterialAuthRow): CredentialEnvelope {
  if (
    row.cipher_format !== 1 ||
    !row.master_key_id ||
    !row.nonce ||
    !row.ciphertext ||
    !row.auth_tag
  )
    throw new Error('MATERIAL_AUTH_SECRET_UNAVAILABLE');
  return {
    cipher_format: row.cipher_format,
    master_key_id: row.master_key_id,
    nonce: row.nonce,
    ciphertext: row.ciphertext,
    auth_tag: row.auth_tag,
  };
}
