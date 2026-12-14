import { createId } from '@mio/foundation/identifiers';
import { sha256Utf8 } from '@mio/foundation/hash';
import type { Pool, PoolClient } from 'pg';
import { normalizeMainlandPhone } from './phone.ts';
import { withAuthTransaction } from './transaction.ts';

const NATIONAL_PHONE = /^1[3-9]\d{9}$/;

export interface TrialActor {
  readonly userId: string;
  readonly nickname: string;
}

export interface TrialAccount {
  readonly userId: string;
  readonly nickname: string;
  readonly phone: string | null;
  readonly isNewUser: boolean;
  readonly claimedAt: string | null;
  readonly claimedBy: TrialActor | null;
}

export type TrialFailure =
  | 'not_found'
  | 'unbound'
  | 'ambiguous'
  | 'phone_mismatch'
  | 'not_claimable'
  | 'idempotency_conflict';

export type TrialResult = { status: 'ok'; account: TrialAccount } | { status: TrialFailure };

export interface ClaimTrialInput {
  readonly userId: string;
  readonly expectedPhone: string;
  readonly idempotencyKey: string;
  readonly adminId: string;
  readonly adminName: string;
}

export interface SetTrialFlagInput {
  readonly userId: string;
  readonly isNewUser: boolean;
  readonly adminId: string;
}

export interface TrialBenefits {
  lookupTrialAccount(phone: string): Promise<TrialResult>;
  claimTrialBenefit(input: ClaimTrialInput): Promise<TrialResult>;
  setTrialFlag(input: SetTrialFlagInput): Promise<TrialResult>;
}

interface AccountRow {
  id: string;
  name: string;
  phoneNumber: string | null;
  phoneNumberVerified: boolean;
  isNewUser: boolean | null;
  deletedAt: Date | null;
  claimed_at: Date | null;
  claimed_by_admin_id: string | null;
  claimed_by_name: string | null;
}

interface IdempotencyRow {
  user_id: string;
  phone_digest: string;
  outcome: 'claimed' | 'not_claimable';
}

const ACCOUNT_SQL = `SELECT u.id, u.name, u."phoneNumber", u."phoneNumberVerified", u."isNewUser", u."deletedAt",
  c.claimed_at, c.claimed_by_admin_id, c.claimed_by_name
  FROM "user" u
  LEFT JOIN mio_user_trial_claims c ON c.user_id = u.id`;

export function nationalPhone(value: unknown): string | null {
  return typeof value === 'string' && NATIONAL_PHONE.test(value) ? value : null;
}

function storedNational(phone: string | null, verified: boolean): string | null {
  if (!verified || phone === null) return null;
  const normalized = normalizeMainlandPhone(phone);
  if (normalized !== phone) return null;
  return normalized.slice(3);
}

function toAccount(row: AccountRow, phone: string | null): TrialAccount {
  if (typeof row.isNewUser !== 'boolean') throw new Error('TRIAL_FLAG_UNREADABLE');
  if (
    (row.claimed_at === null) !==
    (row.claimed_by_admin_id === null || row.claimed_by_name === null)
  )
    throw new Error('TRIAL_CLAIM_UNREADABLE');
  return {
    userId: row.id,
    nickname: row.name,
    phone,
    isNewUser: row.isNewUser,
    claimedAt: row.claimed_at ? row.claimed_at.toISOString() : null,
    claimedBy:
      row.claimed_at && row.claimed_by_admin_id && row.claimed_by_name
        ? { userId: row.claimed_by_admin_id, nickname: row.claimed_by_name }
        : null,
  };
}

async function lockAccount(client: PoolClient, userId: string): Promise<AccountRow | undefined> {
  const result = await client.query<AccountRow>(`${ACCOUNT_SQL} WHERE u.id = $1 FOR UPDATE OF u`, [
    userId,
  ]);
  return result.rows[0];
}

async function insertFlagEvent(
  client: PoolClient,
  userId: string,
  actorKind: 'admin' | 'user',
  actorId: string,
  before: boolean,
  after: boolean,
) {
  await client.query(
    `INSERT INTO mio_user_trial_flag_events
      (id, user_id, actor_kind, actor_id, before_value, after_value)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [createId(), userId, actorKind, actorId, before, after],
  );
}

export async function readTrialEligibility(pool: Pool, userId: string): Promise<boolean | null> {
  const result = await pool.query<{
    isNewUser: boolean | null;
    deletedAt: Date | null;
    disabled: boolean;
  }>(
    `SELECT "isNewUser", "deletedAt", COALESCE(disabled, false) AS disabled
     FROM "user" WHERE id = $1`,
    [userId],
  );
  const row = result.rows[0];
  if (!row || row.deletedAt || row.disabled) return null;
  if (typeof row.isNewUser !== 'boolean') throw new Error('TRIAL_FLAG_UNREADABLE');
  return row.isNewUser;
}

export function lookupTrialAccount(pool: Pool, phone: string): Promise<TrialResult> {
  const national = nationalPhone(phone);
  if (!national) return Promise.resolve({ status: 'unbound' });
  return lookupStored(pool, `+86${national}`, national);
}

async function lookupStored(pool: Pool, stored: string, national: string): Promise<TrialResult> {
  const result = await pool.query<AccountRow>(
    `${ACCOUNT_SQL} WHERE u."phoneNumber" = $1 AND u."deletedAt" IS NULL`,
    [stored],
  );
  if ((result.rowCount ?? 0) === 0) return { status: 'not_found' };
  if ((result.rowCount ?? 0) > 1) return { status: 'ambiguous' };
  const row = result.rows[0]!;
  if (storedNational(row.phoneNumber, row.phoneNumberVerified) !== national)
    return { status: 'unbound' };
  return { status: 'ok', account: toAccount(row, national) };
}

export function dismissTrialReminder(pool: Pool, userId: string): Promise<boolean | null> {
  return withAuthTransaction(pool, async (client) => {
    const row = await lockAccount(client, userId);
    if (!row || row.deletedAt) return null;
    if (typeof row.isNewUser !== 'boolean') throw new Error('TRIAL_FLAG_UNREADABLE');
    if (row.isNewUser) {
      await client.query(
        `UPDATE "user" SET "isNewUser" = false, "updatedAt" = clock_timestamp() WHERE id = $1`,
        [userId],
      );
      await insertFlagEvent(client, userId, 'user', userId, true, false);
    }
    return false;
  });
}

export function claimTrialBenefit(pool: Pool, input: ClaimTrialInput): Promise<TrialResult> {
  const national = nationalPhone(input.expectedPhone);
  if (!national) return Promise.resolve({ status: 'phone_mismatch' });
  return withAuthTransaction(pool, (client) => claimLocked(client, input, national));
}

async function claimLocked(
  client: PoolClient,
  input: ClaimTrialInput,
  national: string,
): Promise<TrialResult> {
  const locked = await lockAccount(client, input.userId);
  if (!locked || locked.deletedAt) return { status: 'not_found' };
  const current = storedNational(locked.phoneNumber, locked.phoneNumberVerified);
  if (!current) return { status: 'unbound' };
  if (current !== national) return { status: 'phone_mismatch' };
  if (typeof locked.isNewUser !== 'boolean') throw new Error('TRIAL_FLAG_UNREADABLE');
  // FOR UPDATE rechecks only the locked user row. Re-read the claim after that wait
  // so a concurrent insert committed while this statement was blocked is visible.
  const claim = await client.query<
    Pick<AccountRow, 'claimed_at' | 'claimed_by_admin_id' | 'claimed_by_name'>
  >(
    `SELECT claimed_at, claimed_by_admin_id, claimed_by_name
     FROM mio_user_trial_claims WHERE user_id = $1`,
    [locked.id],
  );
  const row: AccountRow = {
    ...locked,
    claimed_at: claim.rows[0]?.claimed_at ?? null,
    claimed_by_admin_id: claim.rows[0]?.claimed_by_admin_id ?? null,
    claimed_by_name: claim.rows[0]?.claimed_by_name ?? null,
  };
  const digest = sha256Utf8(row.phoneNumber ?? '');
  const hasClaim = row.claimed_at !== null;
  const outcome = !hasClaim && !row.isNewUser ? 'not_claimable' : 'claimed';
  const inserted = await client.query<IdempotencyRow>(
    `INSERT INTO mio_user_trial_idempotency (idempotency_key, user_id, phone_digest, outcome)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING user_id, phone_digest, outcome`,
    [input.idempotencyKey, row.id, digest, outcome],
  );
  const ownsKey = (inserted.rowCount ?? 0) > 0;
  const key = ownsKey
    ? inserted.rows[0]!
    : (
        await client.query<IdempotencyRow>(
          `SELECT user_id, phone_digest, outcome
           FROM mio_user_trial_idempotency WHERE idempotency_key = $1`,
          [input.idempotencyKey],
        )
      ).rows[0];
  if (!key) throw new Error('TRIAL_IDEMPOTENCY_UNREADABLE');
  if (key.user_id !== row.id || key.phone_digest !== digest)
    return { status: 'idempotency_conflict' };
  if (!ownsKey) {
    if (key.outcome === 'not_claimable') return { status: 'not_claimable' };
    const saved = await lockAccount(client, row.id);
    if (!saved?.claimed_at) throw new Error('TRIAL_CLAIM_UNREADABLE');
    return { status: 'ok', account: toAccount(saved, current) };
  }
  if (outcome === 'not_claimable') return { status: 'not_claimable' };
  if (!hasClaim) {
    await client.query(
      `INSERT INTO mio_user_trial_claims
        (user_id, claimed_at, claimed_by_admin_id, claimed_by_name)
       VALUES ($1, clock_timestamp(), $2, $3)`,
      [row.id, input.adminId, input.adminName],
    );
    await client.query(
      `UPDATE "user" SET "isNewUser" = false, "updatedAt" = clock_timestamp() WHERE id = $1`,
      [row.id],
    );
    await insertFlagEvent(client, row.id, 'admin', input.adminId, true, false);
  }
  const saved = await lockAccount(client, row.id);
  if (!saved) throw new Error('TRIAL_CLAIM_UNREADABLE');
  return { status: 'ok', account: toAccount(saved, current) };
}

export function setTrialFlag(pool: Pool, input: SetTrialFlagInput): Promise<TrialResult> {
  return withAuthTransaction(pool, async (client) => {
    const row = await lockAccount(client, input.userId);
    if (!row || row.deletedAt) return { status: 'not_found' };
    if (typeof row.isNewUser !== 'boolean') throw new Error('TRIAL_FLAG_UNREADABLE');
    if (row.isNewUser !== input.isNewUser) {
      await client.query(
        `UPDATE "user" SET "isNewUser" = $2, "updatedAt" = clock_timestamp() WHERE id = $1`,
        [row.id, input.isNewUser],
      );
      await insertFlagEvent(client, row.id, 'admin', input.adminId, row.isNewUser, input.isNewUser);
    }
    const saved = await lockAccount(client, row.id);
    if (!saved) throw new Error('TRIAL_FLAG_UNREADABLE');
    return {
      status: 'ok',
      account: toAccount(saved, storedNational(saved.phoneNumber, saved.phoneNumberVerified)),
    };
  });
}
