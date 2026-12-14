import { createId } from '@mio/foundation/identifiers';
import type { OneLinkVerifiedIdentity } from '../integrations/onelink/sso.ts';
import type { Pool, PoolClient } from 'pg';
import { bindingSessionIsActive, consumePendingPhoneChallenge } from './phone-store.ts';
import type { BindingIdentity } from './phone-store.ts';
import { withAuthTransaction } from './transaction.ts';
import {
  candidateTokenMatches as oneLinkCandidateTokensMatch,
  createLoginUser,
  isPhoneNumberConflict,
  lockLoginIdentity,
  loginCallbackIsCurrent,
} from './login-methods.ts';
import type { LoginUser } from './login-methods.ts';

export const oneLinkPendingSchema = {
  mioOneLinkPending: {
    fields: {
      tokenDigest: { type: 'string', unique: true },
      intent: { type: 'string' },
      status: { type: 'string', index: true },
      initiatorUserId: { type: 'string', required: false },
      initiatorSessionId: { type: 'string', required: false },
      candidateSub: { type: 'string', required: false },
      candidateClientId: { type: 'string', required: false },
      candidateToken: { type: 'string', required: false },
      candidatePhone: { type: 'string', required: false },
      candidateNickname: { type: 'string', required: false },
      candidateAvatarUrl: { type: 'string', required: false },
      candidateIdentityTrust: { type: 'string', required: false },
      returnPath: { type: 'string' },
      expiresAt: { type: 'date', index: true },
      createdAt: { type: 'date' },
      updatedAt: { type: 'date' },
    },
  },
} as const;

export type OneLinkPendingIntent = 'login' | 'bind';
type OneLinkPendingStatus =
  'started' | 'verifying' | 'candidate_ready' | 'completed' | 'rejected' | 'cancelled';

interface CreateOneLinkPendingInput {
  readonly tokenDigest: string;
  readonly intent: OneLinkPendingIntent;
  readonly initiatorUserId: string | null;
  readonly initiatorSessionId: string | null;
  readonly returnPath: string;
}

interface OneLinkPendingCandidateInput {
  readonly candidateSub: string;
  readonly candidateClientId: string | null;
  readonly candidateToken: string;
  readonly profile?: OneLinkVerifiedIdentity;
}

export interface OneLinkPendingRecord {
  readonly id: string;
  readonly tokenDigest: string;
  readonly intent: OneLinkPendingIntent;
  readonly status: OneLinkPendingStatus;
  readonly initiatorUserId: string | null;
  readonly initiatorSessionId: string | null;
  readonly candidateSub: string | null;
  readonly candidateClientId: string | null;
  readonly candidateToken: string | null;
  readonly candidatePhone: string | null;
  readonly candidateNickname: string | null;
  readonly candidateAvatarUrl: string | null;
  readonly candidateIdentityTrust: OneLinkVerifiedIdentity['identityTrust'] | null;
  readonly returnPath: string;
  readonly expiresAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly expired: boolean;
}

export type BoundOneLinkUser = Readonly<LoginUser>;
const clearProfile = `"candidatePhone" = NULL, "candidateNickname" = NULL, "candidateAvatarUrl" = NULL`;

export async function clearExpiredOneLinkProfiles(pool: Pool) {
  await pool.query(`UPDATE "mioOneLinkPending" SET ${clearProfile}, "updatedAt"=clock_timestamp()
    WHERE id IN (SELECT id FROM "mioOneLinkPending" WHERE "expiresAt" <= clock_timestamp()
      AND ("candidatePhone" IS NOT NULL OR "candidateNickname" IS NOT NULL OR "candidateAvatarUrl" IS NOT NULL)
      ORDER BY "expiresAt" LIMIT 100 FOR UPDATE SKIP LOCKED)`);
}

export async function claimStartedPendingForVerification(pool: Pool, id: string) {
  const result = await pool.query(
    `UPDATE "mioOneLinkPending" SET status='verifying', "updatedAt"=clock_timestamp()
     WHERE id=$1 AND status='started' AND "expiresAt">clock_timestamp()`,
    [id],
  );
  return result.rowCount === 1;
}

/** Retain expired rows for ten minutes before bounded cleanup so expiry remains observable. */
export function createOneLinkPending(
  pool: Pool,
  input: CreateOneLinkPendingInput,
): Promise<string> {
  return withAuthTransaction(pool, async (client) => {
    if (input.initiatorUserId) {
      await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [input.initiatorUserId]);
      if (
        !input.initiatorSessionId ||
        !(await bindingSessionIsActive(client, {
          userId: input.initiatorUserId,
          sessionId: input.initiatorSessionId,
        }))
      )
        throw new Error('SESSION_REQUIRED');
    }
    await client.query(
      `DELETE FROM "mioOneLinkPending" WHERE id IN (
         SELECT id FROM "mioOneLinkPending"
         WHERE "expiresAt" <= clock_timestamp() - interval '10 minutes'
         ORDER BY "expiresAt"
         LIMIT 100
         FOR UPDATE SKIP LOCKED
       )`,
    );
    const id = createId();
    await client.query(
      `INSERT INTO "mioOneLinkPending" (
         id, "tokenDigest", intent, status,
         "initiatorUserId", "initiatorSessionId", "returnPath",
         "expiresAt", "createdAt", "updatedAt"
       ) VALUES (
         $1, $2, $3, 'started',
         $4, $5, $6,
         clock_timestamp() + interval '10 minutes',
         clock_timestamp(),
         clock_timestamp()
       )`,
      [
        id,
        input.tokenDigest,
        input.intent,
        input.initiatorUserId,
        input.initiatorSessionId,
        input.returnPath,
      ],
    );
    return id;
  });
}

export async function readOneLinkPendingByDigest(
  pool: Pool,
  tokenDigest: string,
): Promise<OneLinkPendingRecord | null> {
  const query = {
    text: `SELECT id, "tokenDigest", intent, status,
                  "initiatorUserId", "initiatorSessionId",
                  "candidateSub", "candidateClientId", "candidateToken",
                  "candidatePhone", "candidateNickname", "candidateAvatarUrl", "candidateIdentityTrust",
                  "returnPath", "expiresAt", "createdAt", "updatedAt",
                  ("expiresAt" <= clock_timestamp()) AS expired
           FROM "mioOneLinkPending"
           WHERE "tokenDigest" = $1`,
    values: [tokenDigest],
    query_timeout: 8000,
  };
  const result = await pool.query<OneLinkPendingRecord>(query);
  return result.rows[0] ?? null;
}

/** Atomically stage a candidate only from verifying; late/concurrent callbacks never overwrite it. */
export function transitionStartedPendingToCandidate(
  pool: Pool,
  id: string,
  candidate: OneLinkPendingCandidateInput,
): Promise<boolean> {
  return withAuthTransaction(pool, async (client) => {
    const pending = (
      await client.query<{ createdAt: Date }>(
        'SELECT "createdAt" FROM "mioOneLinkPending" WHERE id=$1 FOR UPDATE',
        [id],
      )
    ).rows[0];
    if (!pending) return false;
    await lockLoginIdentity(client, 'onelink', candidate.candidateSub);
    if (
      !(await loginCallbackIsCurrent(client, 'onelink', candidate.candidateSub, pending.createdAt))
    )
      return false;
    const result = await client.query(
      `UPDATE "mioOneLinkPending"
       SET status = 'candidate_ready',
           "candidateSub" = $2,
           "candidateClientId" = $3,
           "candidateToken" = $4,
           "candidatePhone" = $5, "candidateNickname" = $6,
           "candidateAvatarUrl" = $7, "candidateIdentityTrust" = $8,
           "updatedAt" = clock_timestamp()
       WHERE id = $1
         AND status = 'verifying'
         AND "expiresAt" > clock_timestamp()`,
      [
        id,
        candidate.candidateSub,
        candidate.candidateClientId,
        candidate.candidateToken,
        candidate.profile?.phone,
        candidate.profile?.nickname,
        candidate.profile?.avatarUrl,
        candidate.profile?.identityTrust,
      ],
    );
    return result.rowCount === 1;
  });
}

export function completeStartedPendingLogin(
  pool: Pool,
  id: string,
  sub: string,
  userId: string,
): Promise<boolean> {
  return withAuthTransaction(pool, async (client) => {
    const user = await client.query(
      'SELECT id FROM "user" WHERE id=$1 AND COALESCE(disabled,false)=false FOR UPDATE',
      [userId],
    );
    if (!user.rowCount) return false;
    const pending = (
      await client.query<{ createdAt: Date }>(
        'SELECT "createdAt" FROM "mioOneLinkPending" WHERE id=$1 FOR UPDATE',
        [id],
      )
    ).rows[0];
    if (!pending) return false;
    await lockLoginIdentity(client, 'onelink', sub);
    if (!(await loginCallbackIsCurrent(client, 'onelink', sub, pending.createdAt))) return false;
    const bound = await client.query(
      'SELECT 1 FROM "account" WHERE "providerId"=\'onelink\' AND "accountId"=$1 AND "userId"=$2',
      [sub, userId],
    );
    if (!bound.rowCount) return false;
    const result = await client.query(
      `UPDATE "mioOneLinkPending"
       SET status = 'completed', ${clearProfile},
           "updatedAt" = clock_timestamp()
       WHERE id = $1
         AND status = 'verifying'
         AND intent = 'login'
         AND "expiresAt" > clock_timestamp()`,
      [id],
    );
    return result.rowCount === 1;
  });
}

export function rejectStartedPending(
  pool: Pool,
  id: string,
  from: 'started' | 'verifying',
): Promise<boolean> {
  return withAuthTransaction(pool, async (client) => {
    const result = await client.query(
      `UPDATE "mioOneLinkPending"
       SET status = 'rejected', ${clearProfile},
           "updatedAt" = clock_timestamp()
       WHERE id = $1
         AND status = $2`,
      [id, from],
    );
    return result.rowCount === 1;
  });
}

export function cancelActiveOneLinkPending(pool: Pool, tokenDigest: string): Promise<void> {
  return withAuthTransaction(pool, async (client) => {
    await client.query(
      `UPDATE "mioOneLinkPending"
       SET status = 'cancelled', ${clearProfile},
           "updatedAt" = clock_timestamp()
       WHERE "tokenDigest" = $1
         AND status IN ('started', 'verifying', 'candidate_ready')`,
      [tokenDigest],
    );
  });
}

export async function findBoundOneLinkUser(
  pool: Pool,
  sub: string,
): Promise<(BoundOneLinkUser & { phoneNumber: string | null }) | null> {
  const query = {
    text: `SELECT u.id, u.email, u."emailVerified", u.name, u.image, u."phoneNumber", u."deletedAt",
                  u."createdAt", u."updatedAt", COALESCE(u.disabled, false) AS disabled
           FROM "account" a
           JOIN "user" u ON u.id = a."userId"
           WHERE a."providerId" = 'onelink'
             AND a."accountId" = $1
           LIMIT 1`,
    values: [sub],
    query_timeout: 8000,
  };
  const result = await pool.query<BoundOneLinkUser & { phoneNumber: string | null }>(query);
  return result.rows[0] ?? null;
}

export async function userHasOneLinkAccount(pool: Pool, userId: string): Promise<boolean> {
  const query = {
    text: `SELECT 1 FROM "account"
           WHERE "userId" = $1 AND "providerId" = 'onelink'
           LIMIT 1`,
    values: [userId],
    query_timeout: 8000,
  };
  const result = await pool.query(query);
  return Boolean(result.rowCount);
}

class OneLinkAlreadyBoundError extends Error {}
class OneLinkPendingExpiredError extends Error {}

export { oneLinkCandidateTokensMatch };

async function lockOneLinkPendingByDigest(
  client: PoolClient,
  tokenDigest: string,
): Promise<OneLinkPendingRecord | null> {
  const result = await client.query<Omit<OneLinkPendingRecord, 'expired'>>(
    `SELECT id, "tokenDigest", intent, status,
            "initiatorUserId", "initiatorSessionId",
            "candidateSub", "candidateClientId", "candidateToken",
            "candidatePhone", "candidateNickname", "candidateAvatarUrl", "candidateIdentityTrust",
            "returnPath", "expiresAt", "createdAt", "updatedAt"
     FROM "mioOneLinkPending"
     WHERE "tokenDigest" = $1
     FOR UPDATE`,
    [tokenDigest],
  );
  const row = result.rows[0];
  if (!row) return null;
  const now = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
  return { ...row, expired: row.expiresAt <= now };
}

type ValidatedLoginCandidate =
  | { readonly status: 'ok'; readonly id: string; readonly candidateSub: string }
  | { readonly status: 'not_found' }
  | { readonly status: 'already_completed' }
  | { readonly status: 'invalid' };

function validateLoginCandidatePending(
  row: OneLinkPendingRecord | null,
  candidateToken: string,
): ValidatedLoginCandidate {
  if (!row) return { status: 'not_found' };
  if (row.status === 'completed') return { status: 'already_completed' };
  if (
    row.status !== 'candidate_ready' ||
    row.intent !== 'login' ||
    row.expired ||
    !row.candidateSub ||
    !row.candidateToken ||
    !oneLinkCandidateTokensMatch(row.candidateToken, candidateToken)
  ) {
    return { status: 'invalid' };
  }
  return { status: 'ok', id: row.id, candidateSub: row.candidateSub };
}

async function consumePending(client: PoolClient, id: string) {
  const completed = await client.query(
    `UPDATE "mioOneLinkPending" SET status='completed', ${clearProfile}, "updatedAt"=clock_timestamp()
     WHERE id=$1 AND status='candidate_ready' AND "expiresAt">clock_timestamp()`,
    [id],
  );
  if (!completed.rowCount) throw new OneLinkPendingExpiredError();
}

async function insertOneLinkAccount(client: PoolClient, subject: string, userId: string) {
  try {
    await client.query(
      `INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
           VALUES ($1, $2, 'onelink', $3, clock_timestamp(), clock_timestamp())`,
      [createId(), subject, userId],
    );
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new OneLinkAlreadyBoundError();
    throw error;
  }
}

type CompleteOneLinkCreateResult =
  | {
      readonly status: 'ok';
      readonly user: BoundOneLinkUser;
      readonly subject: string;
      readonly startedAt: Date;
      readonly expiresAt: Date;
    }
  | { readonly status: 'not_found' }
  | { readonly status: 'already_completed' }
  | { readonly status: 'invalid' }
  | { readonly status: 'already_bound' };

/** Atomically create a user, bind its OneLink account and complete the pending row; conflicts roll back entirely. */
export async function completeOneLinkCreate(
  pool: Pool,
  input: {
    readonly tokenDigest: string;
    readonly candidateToken: string;
    readonly placeholderDomain: string;
  },
): Promise<CompleteOneLinkCreateResult> {
  try {
    return await withAuthTransaction<CompleteOneLinkCreateResult>(pool, async (client) => {
      const row = await lockOneLinkPendingByDigest(client, input.tokenDigest);
      const pending = validateLoginCandidatePending(row, input.candidateToken);
      if (pending.status !== 'ok') return pending;
      await lockLoginIdentity(client, 'onelink', pending.candidateSub);
      if (!(await loginCallbackIsCurrent(client, 'onelink', pending.candidateSub, row!.createdAt)))
        return { status: 'invalid' };

      const user = await createLoginUser(client, 'onelink', input.placeholderDomain, '万联用户');

      await insertOneLinkAccount(client, pending.candidateSub, user.id);

      await consumePending(client, pending.id);
      return {
        status: 'ok',
        user,
        subject: pending.candidateSub,
        startedAt: row!.createdAt,
        expiresAt: row!.expiresAt,
      };
    });
  } catch (error) {
    if (error instanceof OneLinkAlreadyBoundError) return { status: 'already_bound' };
    if (error instanceof OneLinkPendingExpiredError) return { status: 'invalid' };
    throw error;
  }
}

type AutoPhoneAction = 'merged' | 'created' | 'bound_phone' | 'merge_blocked' | null;
type AutoPhoneResult =
  | (Extract<CompleteOneLinkCreateResult, { status: 'ok' }> & {
      readonly accountAction: AutoPhoneAction;
      readonly phoneBound: boolean;
    })
  | Exclude<CompleteOneLinkCreateResult, { status: 'ok' }>
  | { status: 'account_disabled' | 'merge_blocked' };

class OneLinkMergeBlockedError extends Error {}

/** Observe the lock set before the transaction. Only the locked snapshot can authorize a write. */
export async function completeOneLinkAutoPhone(
  pool: Pool,
  input: {
    readonly tokenDigest: string;
    readonly candidateToken: string;
    readonly placeholderDomain: string;
  },
): Promise<AutoPhoneResult> {
  const observed = await readOneLinkPendingByDigest(pool, input.tokenDigest);
  const initial = validateLoginCandidatePending(observed, input.candidateToken);
  if (initial.status !== 'ok') return initial;
  if (observed?.candidateIdentityTrust !== 'verified' || !observed.candidatePhone)
    return { status: 'invalid' };
  const phone = observed.candidatePhone;
  const subject = initial.candidateSub;
  const boundId = (
    await pool.query<{ userId: string }>(
      `SELECT "userId" FROM "account" WHERE "providerId"='onelink' AND "accountId"=$1`,
      [subject],
    )
  ).rows[0]?.userId;

  try {
    return await withAuthTransaction<AutoPhoneResult>(pool, async (client) => {
      const { rows: users } = await client.query<
        LoginUser & {
          phoneNumber: string | null;
          phoneNumberVerified: boolean;
          deletedAt: Date | null;
        }
      >(
        `SELECT id, email, "emailVerified", name, image, "createdAt", "updatedAt", COALESCE(disabled, false) AS disabled, "deletedAt",
                "phoneNumber", "phoneNumberVerified" FROM "user"
         WHERE "phoneNumber"=$1 OR id=$2 ORDER BY id FOR UPDATE`,
        [phone, boundId],
      );
      const holder = users.find((user) => user.phoneNumber === phone);
      const row = await lockOneLinkPendingByDigest(client, input.tokenDigest);
      const pending = validateLoginCandidatePending(row, input.candidateToken);
      if (pending.status !== 'ok') return pending;
      if (
        row?.candidateIdentityTrust !== 'verified' ||
        row.candidatePhone !== phone ||
        pending.candidateSub !== subject ||
        pending.id !== initial.id
      )
        return { status: 'invalid' };

      const { rows: accounts } = await client.query<{ userId: string; accountId: string }>(
        `SELECT "userId","accountId" FROM "account" WHERE "providerId"='onelink'
         AND "userId" IN ($1,$2) ORDER BY id FOR UPDATE`,
        [boundId, holder?.id],
      );
      await lockLoginIdentity(client, 'onelink', subject);
      if (!(await loginCallbackIsCurrent(client, 'onelink', subject, row.createdAt)))
        return { status: 'invalid' };
      const owner = accounts.find((account) => account.accountId === subject);
      if (owner?.userId !== boundId) return { status: 'already_bound' };

      let user: LoginUser;
      let accountAction: AutoPhoneAction;
      let phoneBound = true;
      if (owner) {
        const bound = users.find((user) => user.id === owner.userId);
        if (!bound || bound.disabled || bound.deletedAt) return { status: 'account_disabled' };
        user = bound;
        if (bound.phoneNumber) {
          accountAction = null;
          phoneBound = Boolean(bound.phoneNumberVerified);
        } else if (holder) {
          accountAction = 'merge_blocked';
          phoneBound = false;
        } else {
          // A concurrent holder may commit after the user scan. Only the phone update is optional.
          await client.query('SAVEPOINT onelink_phone');
          try {
            await client.query(
              `UPDATE "user" SET "phoneNumber"=$2, "phoneNumberVerified"=true, "updatedAt"=clock_timestamp() WHERE id=$1`,
              [bound.id, phone],
            );
            accountAction = 'bound_phone';
          } catch (error) {
            if (!isPhoneNumberConflict(error)) throw error;
            await client.query('ROLLBACK TO SAVEPOINT onelink_phone');
            accountAction = 'merge_blocked';
            phoneBound = false;
          }
          await client.query('RELEASE SAVEPOINT onelink_phone');
        }
      } else {
        if (holder) {
          if (holder.disabled || holder.deletedAt) return { status: 'account_disabled' };
          if (!holder.phoneNumberVerified || accounts.length) throw new OneLinkMergeBlockedError();
          user = holder;
          accountAction = 'merged';
        } else {
          user = await createLoginUser(
            client,
            'onelink',
            input.placeholderDomain,
            (row.candidateNickname ?? '万联用户').slice(0, 50),
            row.candidateAvatarUrl,
            phone,
          );
          accountAction = 'created';
        }
        await insertOneLinkAccount(client, subject, user.id);
      }
      await consumePending(client, row.id);
      return {
        status: 'ok',
        user,
        subject,
        accountAction,
        phoneBound,
        startedAt: row.createdAt,
        expiresAt: row.expiresAt,
      };
    });
  } catch (error) {
    if (error instanceof OneLinkAlreadyBoundError) return { status: 'already_bound' };
    if (error instanceof OneLinkPendingExpiredError) return { status: 'invalid' };
    if (error instanceof OneLinkMergeBlockedError || isPhoneNumberConflict(error)) {
      return { status: 'merge_blocked' };
    }
    throw error;
  }
}

type CompleteOneLinkLinkExistingResult =
  | {
      readonly status: 'ok';
      readonly user: BoundOneLinkUser;
      readonly subject: string;
      readonly startedAt: Date;
      readonly expiresAt: Date;
    }
  | { readonly status: 'not_found' }
  | { readonly status: 'already_completed' }
  | { readonly status: 'invalid' }
  | { readonly status: 'existing_not_found' }
  | { readonly status: 'account_disabled' }
  | { readonly status: 'session_required' }
  | { readonly status: 'invalid_otp' }
  | { readonly status: 'already_bound' };

/** Atomically link a staged OneLink login candidate to an existing verified, active phone user without creating users. */
export async function completeOneLinkLinkExisting(
  pool: Pool,
  input: {
    readonly tokenDigest: string;
    readonly candidateToken: string;
    readonly phone?: string;
    readonly code?: string;
    readonly secret?: string;
    readonly session?: BindingIdentity;
  },
): Promise<CompleteOneLinkLinkExistingResult> {
  const observed = await readOneLinkPendingByDigest(pool, input.tokenDigest);
  if (!observed) return { status: 'not_found' };
  const initial = validateLoginCandidatePending(observed, input.candidateToken);
  if (initial.status !== 'ok') return initial;
  try {
    return await withAuthTransaction<CompleteOneLinkLinkExistingResult>(pool, async (client) => {
      const userResult = await client.query<
        BoundOneLinkUser & { readonly phoneNumberVerified: boolean | null }
      >(
        `SELECT id, email, "emailVerified", name, image,
                "createdAt", "updatedAt",
                COALESCE(disabled, false) AS disabled,
                "phoneNumberVerified"
         FROM "user"
         WHERE ${input.session ? 'id' : '"phoneNumber"'} = $1
         FOR UPDATE`,
        [input.session?.userId ?? input.phone],
      );
      if (
        input.phone &&
        (!input.code ||
          !input.secret ||
          !(await consumePendingPhoneChallenge(
            client,
            input.secret,
            'onelink_existing',
            input.phone,
            input.code,
            {
              pendingId: observed.id,
              candidateToken: input.candidateToken,
              subjectUserId: userResult.rows[0]?.id ?? null,
            },
          )))
      )
        return { status: 'invalid_otp' };
      if (input.session && !(await bindingSessionIsActive(client, input.session)))
        return { status: 'session_required' };
      const row = await lockOneLinkPendingByDigest(client, input.tokenDigest);
      const pending = validateLoginCandidatePending(row, input.candidateToken);
      if (pending.status !== 'ok') return pending;

      const userRow = userResult.rows[0];
      if (!userRow || (!input.session && !userRow.phoneNumberVerified))
        return { status: 'existing_not_found' };
      if (userRow.disabled) return { status: 'account_disabled' };
      if (input.session) {
        const sameFlow = await client.query(
          'SELECT 1 FROM "session" WHERE id=$1 AND "createdAt">=$2 AND "expiresAt">clock_timestamp()',
          [input.session.sessionId, row!.createdAt],
        );
        if (!sameFlow.rowCount) return { status: 'session_required' };
      }
      await lockLoginIdentity(client, 'onelink', pending.candidateSub);
      if (!(await loginCallbackIsCurrent(client, 'onelink', pending.candidateSub, row!.createdAt)))
        return { status: 'invalid' };

      await insertOneLinkAccount(client, pending.candidateSub, userRow.id);

      await consumePending(client, pending.id);
      const user: BoundOneLinkUser = {
        id: userRow.id,
        email: userRow.email,
        emailVerified: userRow.emailVerified,
        name: userRow.name,
        image: userRow.image,
        createdAt: userRow.createdAt,
        updatedAt: userRow.updatedAt,
        disabled: userRow.disabled,
      };
      return {
        status: 'ok',
        user,
        subject: pending.candidateSub,
        startedAt: row!.createdAt,
        expiresAt: row!.expiresAt,
      };
    });
  } catch (error) {
    if (error instanceof OneLinkAlreadyBoundError) return { status: 'already_bound' };
    if (error instanceof OneLinkPendingExpiredError) return { status: 'invalid' };
    throw error;
  }
}

type CompleteOneLinkBindCurrentResult =
  | { readonly status: 'ok'; readonly userId: string; readonly alreadyBound: boolean }
  | { readonly status: 'session_required' }
  | { readonly status: 'not_found' }
  | { readonly status: 'already_completed' }
  | { readonly status: 'invalid' }
  | { readonly status: 'already_bound' };

/** Atomically verify the initiating recent session, lock the staged bind candidate and write the OneLink account. */
export async function completeOneLinkBindCurrent(
  pool: Pool,
  input: {
    readonly tokenDigest: string;
    readonly candidateToken: string;
    readonly session: BindingIdentity;
  },
): Promise<CompleteOneLinkBindCurrentResult> {
  try {
    return await withAuthTransaction<CompleteOneLinkBindCurrentResult>(pool, async (client) => {
      const lockedUser = await client.query(
        'SELECT id FROM "user" WHERE id = $1 AND COALESCE(disabled, false) = false FOR UPDATE',
        [input.session.userId],
      );
      if (!lockedUser.rowCount || !(await bindingSessionIsActive(client, input.session))) {
        return { status: 'session_required' };
      }

      const row = await lockOneLinkPendingByDigest(client, input.tokenDigest);
      if (!row) return { status: 'not_found' };
      if (row.intent !== 'bind') return { status: 'invalid' };
      if (
        row.initiatorUserId !== input.session.userId ||
        row.initiatorSessionId !== input.session.sessionId
      ) {
        return { status: 'session_required' };
      }
      if (row.status === 'completed') return { status: 'already_completed' };
      if (
        row.status !== 'candidate_ready' ||
        row.expired ||
        !row.candidateSub ||
        !row.candidateToken ||
        !oneLinkCandidateTokensMatch(row.candidateToken, input.candidateToken)
      ) {
        return { status: 'invalid' };
      }
      await lockLoginIdentity(client, 'onelink', row.candidateSub);
      if (!(await loginCallbackIsCurrent(client, 'onelink', row.candidateSub, row.createdAt)))
        return { status: 'invalid' };

      const existing = await client.query(
        `SELECT 1 FROM "account"
         WHERE "userId" = $1 AND "providerId" = 'onelink' AND "accountId" = $2
         LIMIT 1`,
        [input.session.userId, row.candidateSub],
      );
      let alreadyBound = Boolean(existing.rowCount);
      if (!alreadyBound) {
        await client.query('SAVEPOINT onelink_bind_account');
        try {
          await client.query(
            `INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
             VALUES ($1, $2, 'onelink', $3, clock_timestamp(), clock_timestamp())`,
            [createId(), row.candidateSub, input.session.userId],
          );
          await client.query('RELEASE SAVEPOINT onelink_bind_account');
        } catch (error) {
          if ((error as { code?: string }).code !== '23505') throw error;
          await client.query('ROLLBACK TO SAVEPOINT onelink_bind_account');
          const sameOwner = await client.query(
            `SELECT 1 FROM "account"
             WHERE "userId" = $1 AND "providerId" = 'onelink' AND "accountId" = $2
             LIMIT 1`,
            [input.session.userId, row.candidateSub],
          );
          if (!sameOwner.rowCount) throw new OneLinkAlreadyBoundError();
          alreadyBound = true;
        }
      }

      await consumePending(client, row.id);
      return { status: 'ok', userId: input.session.userId, alreadyBound };
    });
  } catch (error) {
    if (error instanceof OneLinkAlreadyBoundError) return { status: 'already_bound' };
    if (error instanceof OneLinkPendingExpiredError) return { status: 'invalid' };
    throw error;
  }
}
