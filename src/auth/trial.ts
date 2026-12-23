import type { Pool, PoolClient } from 'pg';
import { readAdminUser } from './account.ts';
import type { UserAudit } from './account.ts';
import { withAuthTransaction } from './transaction.ts';

type TrialStatus = 'eligible' | 'dismissed' | 'claimed' | 'ineligible';

export async function readTrialStatus(db: Pool | PoolClient, userId: string) {
  const { rows } = await db.query<{ status: TrialStatus }>(
    `SELECT CASE WHEN c."userId" IS NOT NULL THEN 'claimed'
                 WHEN NOT u."isNewUser" THEN 'ineligible'
                 WHEN u."trialReminderDismissed" THEN 'dismissed'
                 ELSE 'eligible' END AS status
       FROM "user" u LEFT JOIN "mioNewUserTrialClaim" c ON c."userId"=u.id
       WHERE u.id=$1 AND NOT COALESCE(u.disabled,false) AND u."deletedAt" IS NULL`,
    [userId],
  );
  return rows[0]?.status;
}

export function dismissTrialReminder(pool: Pool, userId: string) {
  return withAuthTransaction(pool, async (client) => {
    const locked = await client.query(
      `SELECT id FROM "user" WHERE id=$1 AND NOT COALESCE(disabled,false)
       AND "deletedAt" IS NULL FOR UPDATE`,
      [userId],
    );
    if (!locked.rowCount) return;
    const status = await readTrialStatus(client, userId);
    if (status !== 'eligible' && status !== 'ineligible') return status;
    await client.query(
      'UPDATE "user" SET "trialReminderDismissed"=true WHERE id=$1 AND NOT "trialReminderDismissed"',
      [userId],
    );
    return status === 'eligible' ? ('dismissed' as const) : status;
  });
}

export type TrialMutation =
  | { action: 'trial-flag'; isNewUser: boolean }
  | { action: 'trial-claim'; phoneNumber: string; adminId: string; adminName: string };

export function changeTrial(
  pool: Pool,
  userId: string,
  change: TrialMutation,
  audit: (entry: UserAudit) => Promise<void>,
) {
  return withAuthTransaction(pool, async (client) => {
    const locked = await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [userId]);
    if (!locked.rowCount) return 'USER_NOT_FOUND' as const;
    // A separate statement sees the claim committed by a previous holder of the user lock.
    const user = (await readAdminUser(client, userId))!;
    if (user.status === 'deleted') return 'ACCOUNT_DELETED' as const;
    if (user.status === 'disabled') return 'ACCOUNT_DISABLED' as const;
    const { trial } = user;
    if (trial.status === 'claimed')
      return change.action === 'trial-claim'
        ? { claim: trial.claim }
        : ('TRIAL_ALREADY_CLAIMED' as const);

    if (change.action === 'trial-flag') {
      const { isNewUser } = change;
      if (isNewUser === trial.isNewUser) return { user };
      await client.query('UPDATE "user" SET "isNewUser"=$2 WHERE id=$1', [userId, isNewUser]);
      await audit({
        action: 'user.trial.set_flag',
        before: { isNewUser: trial.isNewUser },
        after: { isNewUser },
      });
      user.trial = { ...trial, isNewUser, status: isNewUser ? 'eligible' : 'ineligible' };
      return { user };
    }

    if (!trial.isNewUser) return 'TRIAL_NOT_ELIGIBLE' as const;
    if (!user.phoneNumberVerified || user.phoneNumber !== change.phoneNumber)
      return 'TRIAL_PHONE_MISMATCH' as const;
    const { phoneNumber, adminId, adminName } = change;
    const { rows } = await client.query<{ claimedAt: Date }>(
      `INSERT INTO "mioNewUserTrialClaim"
         ("userId","claimedPhoneNumber","claimedByAdminId","claimedByAdminName","claimedAt")
       VALUES ($1,$2,$3,$4,date_trunc('milliseconds',clock_timestamp())) RETURNING "claimedAt"`,
      [userId, phoneNumber, adminId, adminName],
    );
    const claimedAt = rows[0]!.claimedAt.toISOString();
    await audit({
      action: 'user.trial.claim',
      before: null,
      after: { claimedAt, phoneLast4: phoneNumber.slice(-4) },
    });
    user.trial = {
      ...trial,
      status: 'claimed',
      claim: {
        claimedAt,
        claimedByAdminId: adminId,
        claimedByAdminName: adminName,
        claimedPhoneNumber: phoneNumber,
      },
    };
    return { user };
  });
}
