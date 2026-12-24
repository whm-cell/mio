import { createLogger } from '@mio/foundation/logging';
import { betterAuth } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { Pool } from 'pg';
import { authOptions } from './config.ts';
import type { AuthConfig, AuthPolicyReader, OneLinkAuthRuntime } from './config.ts';
import {
  changeAdminUser,
  isUserDisabled,
  listAdminUsers,
  readAdminUser,
  readUserProfile,
  setUserDisabled,
  updateUserProfile,
} from './account.ts';
import type { AdminUserMutation, AdminUserQuery, UserAudit, UserProfilePatch } from './account.ts';
import { changeTrial, dismissTrialReminder, readTrialStatus } from './trial.ts';
import type { TrialMutation } from './trial.ts';
import { readSmsBudgetSchema } from './phone-budget-schema.ts';
import type { AuthRateLimitStorage } from './rate-limit.ts';
import { createTencentSmsSender } from '../integrations/tencent-sms.ts';
import type { SmsSender } from '../integrations/tencent-sms.ts';
import { unlinkLoginMethod } from './login-methods.ts';
import type { LoginProvider } from './login-methods.ts';
import type { BindingIdentity } from './phone-store.ts';
import { isSixDigitCode } from './phone.ts';
import { cleanupAuthAccount, deleteAccount } from './deletion.ts';
import { checkAccountDeletionSchema } from '../account-deletion/schema.ts';
import { checkAuthDeletionGuards, trialSchemaCurrent } from './deletion-schema.ts';

const log = createLogger('app', 'auth');

/** Runtime only checks schema; applying migrations is a separate, explicit service operation. */
export async function createAuthentication(
  config: AuthConfig,
  rateLimit?: AuthRateLimitStorage,
  sender?: SmsSender,
  getPolicy?: AuthPolicyReader,
  oneLink?: OneLinkAuthRuntime,
) {
  const pool = new Pool({
    connectionString: config.databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    lock_timeout: 3000,
    query_timeout: 8000,
    application_name: 'mio-auth',
  });
  pool.on('error', () => log.error('AUTH_DATABASE_CONNECTION_ERROR'));
  try {
    const smsBudget = await readSmsBudgetSchema(pool);
    if (smsBudget.layout === 'empty' || ((config.sms || sender) && smsBudget.layout !== 'indexed'))
      throw new Error('AUTH_SCHEMA: run auth:migrate --apply before enabling authentication');
    const smsSender = sender ?? (config.sms ? createTencentSmsSender(config.sms) : undefined);
    const sms = smsSender ? { sender: smsSender, tables: smsBudget.tables } : undefined;
    const options = authOptions(config, pool, sms, getPolicy, oneLink);
    if (rateLimit) options.rateLimit = { ...options.rateLimit, customStorage: rateLimit };
    const migration = await getMigrations(options);
    if (
      migration.toBeCreated.length ||
      migration.toBeAdded.length ||
      migration.toBeAddedIndexes.length ||
      migration.schemaProblems.length ||
      !(await trialSchemaCurrent(pool))
    )
      throw new Error('AUTH_SCHEMA: run auth:migrate before enabling authentication');
    if (config.wechat) {
      const namespace = `${JSON.stringify([config.wechat.appId]).slice(0, -1)},`;
      const mismatched = await pool.query(
        `SELECT 1 FROM "account" WHERE "providerId" = 'wechat'
         AND left("accountId", length($1)) <> $1 LIMIT 1`,
        [namespace],
      );
      if (mismatched.rowCount) throw new Error('AUTH_WECHAT_APP_CHANGED: migration required');
    }
    const auth = betterAuth(options);
    await auth.$context;
    await checkAccountDeletionSchema(pool);
    await checkAuthDeletionGuards(pool);
    let deletionDomains: readonly string[] = ['auth', 'archive'];
    return {
      handler: auth.handler,
      deleteAccount: (identity: BindingIdentity, body: Record<string, unknown>) =>
        deleteAccount(pool, config.secret, identity, body, deletionDomains),
      setDeletionDomains: (domains: readonly string[]) => {
        deletionDomains = [...domains];
      },
      cleanupDeletedAccount: (userId: string) => cleanupAuthAccount(pool, userId),
      /** Business services receive this verified identity, never a userId supplied in a body. */
      async identity(headers: Headers) {
        const session = await auth.api.getSession({ headers, query: { disableRefresh: true } });
        if (!session || isUserDisabled(session.user)) return null;
        return { userId: session.user.id, sessionId: session.session.id };
      },
      profile: (userId: string) => readUserProfile(pool, userId),
      trialStatus: (userId: string) => readTrialStatus(pool, userId),
      dismissTrialReminder: (userId: string) => dismissTrialReminder(pool, userId),
      async readAvatarAssetId(userId: string): Promise<string | null> {
        const { rows } = await pool.query<{ avatarAssetId: string | null }>(
          'SELECT "avatarAssetId" FROM "user" WHERE id=$1',
          [userId],
        );
        return rows[0]?.avatarAssetId ?? null;
      },
      /** Skip reconciliation while a profile transaction may still commit its protected avatar. */
      async avatarAssetId(userId: string): Promise<string | null> {
        const result = await pool.query<{ avatarAssetId: string | null }>(
          'SELECT "avatarAssetId" FROM "user" WHERE id=$1 FOR SHARE NOWAIT',
          [userId],
        );
        return result.rows[0]?.avatarAssetId ?? null;
      },
      updateProfile: (
        userId: string,
        patch: UserProfilePatch,
        protectAvatar?: (ownerId: string, assetId: string) => Promise<void>,
      ) => updateUserProfile(pool, userId, patch, protectAvatar),
      setUserDisabled: (userId: string, disabled: boolean) =>
        setUserDisabled(pool, userId, disabled),
      listAdminUsers: (query: AdminUserQuery) => listAdminUsers(pool, query),
      readAdminUser: (userId: string) => readAdminUser(pool, userId),
      changeAdminUser: (
        userId: string,
        change: AdminUserMutation | TrialMutation,
        audit: (entry: UserAudit) => Promise<void>,
      ) =>
        change.action === 'trial-flag' || change.action === 'trial-claim'
          ? changeTrial(pool, userId, change, audit)
          : changeAdminUser(pool, userId, change, audit),
      unlinkLoginMethod: (identity: BindingIdentity, provider: LoginProvider) => {
        const policy = getPolicy?.() ?? {
          emailPasswordEnabled: config.emailPasswordEnabled,
          smsMode: 'live',
          smsBypassCode: null,
        };
        return unlinkLoginMethod(pool, identity, provider, {
          sms:
            policy.smsMode === 'bypass'
              ? isSixDigitCode(policy.smsBypassCode)
              : policy.smsMode === 'live' && Boolean(smsSender),
          emailPassword: policy.emailPasswordEnabled,
          wechat: Boolean(config.wechat),
          onelink: Boolean(oneLink?.config && oneLink.getPolicy().enabled),
        });
      },
      close: () => pool.end(),
    };
  } catch (error) {
    await pool.end();
    throw error instanceof Error &&
      (error.message.startsWith('AUTH_SCHEMA') ||
        error.message.startsWith('AUTH_WECHAT_APP_CHANGED'))
      ? error
      : new Error('AUTH_STARTUP: authentication database is unavailable or incompatible');
  }
}

export type Authentication = Awaited<ReturnType<typeof createAuthentication>>;
