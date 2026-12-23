import { randomInt } from 'node:crypto';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { epochMs } from '@mio/foundation/time';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware, getAuthoritativeSessionFromCtx } from 'better-auth/api';
import { deleteSessionCookie } from 'better-auth/cookies';
import type { Pool, PoolClient } from 'pg';
import { withAuthTransaction } from './transaction.ts';

const DISPLAY_ID_PREFIX = 'miioo_';
const DISPLAY_ID_MAX_ATTEMPTS = 50;
const PROFILE_NAME_MAX_LENGTH = 50;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SESSION_GUARDED_PATHS = new Set([
  '/list-sessions',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/change-password',
  '/link-social',
  '/phone-binding/send-otp',
  '/phone-binding/confirm',
  '/phone-rebind/send-otp',
  '/phone-rebind/confirm',
  '/account-deletion/send-otp',
]);

interface UserProfile {
  userId: string;
  displayId: string | null;
  name: string;
  avatarAssetId: string | null;
  phoneNumber: string | null;
  phoneNumberVerified: boolean;
  wechatBound: boolean;
  onelinkBound: boolean;
}

export interface ProfileRecord extends UserProfile {
  wechatNickname?: string | null;
}

export interface UserProfilePatch {
  name?: string;
  avatarAssetId?: string | null;
}

export interface UserDisabledStatus {
  userId: string;
  disabled: boolean;
  disabledAt: string | null;
  revokedSessions: number;
}

interface ProfileRow {
  id: string;
  displayId: string | null;
  name: string;
  avatarAssetId: string | null;
  phoneNumber: string | null;
  phoneNumberVerified: boolean | null;
  wechatBound: boolean;
  onelinkBound: boolean;
  wechatNickname: string | null;
}

const accountSchema = {
  verification: {
    fields: { scopeUserId: { type: 'string', required: false, index: true, input: false } },
  },
  user: {
    fields: {
      disabled: { type: 'boolean', required: false, defaultValue: false, input: false },
      disabledAt: { type: 'date', required: false, input: false },
      deletedAt: { type: 'date', required: false, input: false },
      isNewUser: {
        type: 'boolean',
        required: true,
        defaultValue: false,
        input: false,
        returned: false,
      },
      trialReminderDismissed: {
        type: 'boolean',
        required: true,
        defaultValue: false,
        input: false,
        returned: false,
      },
      displayId: { type: 'string', required: false, unique: true, input: false },
      avatarAssetId: { type: 'string', required: false, input: false },
    },
  },
} as const;

export function isUserDisabled(user: unknown): boolean {
  return Boolean(
    user &&
    typeof user === 'object' &&
    ((user as { disabled?: unknown }).disabled === true ||
      (user as { deletedAt?: unknown }).deletedAt != null),
  );
}

export async function generateUniqueDisplayId(exists: (candidate: string) => Promise<boolean>) {
  for (let attempt = 0; attempt < DISPLAY_ID_MAX_ATTEMPTS; attempt += 1) {
    const candidate = `${DISPLAY_ID_PREFIX}${String(randomInt(0, 1_000_000)).padStart(6, '0')}`;
    if (!(await exists(candidate))) return candidate;
  }
  throw new Error('AUTH_DISPLAY_ID_EXHAUSTED');
}

/** Enforce disabled-account rejection across session creation/reads and assign displayId on signup. */
export function accountPlugin(): BetterAuthPlugin {
  return {
    id: 'mio-account',
    schema: accountSchema,
    init(authContext) {
      return {
        options: {
          databaseHooks: {
            user: {
              create: {
                async before(user, ctx) {
                  const adapter = ctx?.context.adapter ?? authContext.adapter;
                  const existing =
                    typeof user.displayId === 'string' && user.displayId.length > 0
                      ? user.displayId
                      : undefined;
                  const displayId =
                    existing ??
                    (await generateUniqueDisplayId(async (candidate) =>
                      Boolean(
                        await adapter.findOne({
                          model: 'user',
                          where: [{ field: 'displayId', value: candidate }],
                        }),
                      ),
                    ));
                  const disabled = isUserDisabled(user);
                  return {
                    data: {
                      ...user,
                      displayId,
                      isNewUser: true,
                      trialReminderDismissed: false,
                      disabled,
                      disabledAt: disabled ? (user.disabledAt ?? new Date(epochMs())) : null,
                    },
                  };
                },
              },
            },
            session: {
              create: {
                async before(session, ctx) {
                  const internalAdapter =
                    ctx?.context.internalAdapter ?? authContext.internalAdapter;
                  const user = await internalAdapter.findUserById(session.userId);
                  if (isUserDisabled(user)) {
                    throw new APIError('FORBIDDEN', {
                      code: 'ACCOUNT_DISABLED',
                      message: 'Account is disabled',
                    });
                  }
                },
              },
            },
          },
        },
      };
    },
    hooks: {
      before: [
        {
          matcher: (ctx) => Boolean(ctx.path && SESSION_GUARDED_PATHS.has(ctx.path)),
          handler: createAuthMiddleware(async (ctx) => {
            const session = await getAuthoritativeSessionFromCtx(ctx);
            if (!session || !isUserDisabled(session.user)) return;
            await ctx.context.internalAdapter.deleteSession(session.session.token);
            ctx.responseHeaders?.delete('set-cookie');
            deleteSessionCookie(ctx);
            throw new APIError('UNAUTHORIZED', { code: 'UNAUTHORIZED', message: 'Unauthorized' });
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => ctx.path === '/get-session',
          handler: createAuthMiddleware(async (ctx) => {
            const session = ctx.context.session;
            if (!session || !isUserDisabled(session.user)) return;
            await ctx.context.internalAdapter.deleteSession(session.session.token);
            ctx.responseHeaders?.delete('set-cookie');
            deleteSessionCookie(ctx);
            return ctx.json(null);
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

export function parseProfilePatch(body: Record<string, unknown>): UserProfilePatch | null {
  const keys = Object.keys(body);
  if (!keys.length || keys.some((key) => key !== 'name' && key !== 'avatarAssetId')) return null;
  const patch: UserProfilePatch = {};
  if ('name' in body) {
    if (typeof body.name !== 'string' || CONTROL_CHARS.test(body.name)) return null;
    const trimmed = body.name.trim();
    const length = [...trimmed].length;
    if (length < 1 || length > PROFILE_NAME_MAX_LENGTH) return null;
    patch.name = trimmed;
  }
  if ('avatarAssetId' in body) {
    if (
      body.avatarAssetId !== null &&
      (typeof body.avatarAssetId !== 'string' || !isUuidV4(body.avatarAssetId))
    )
      return null;
    patch.avatarAssetId = body.avatarAssetId;
  }
  return patch;
}

const PROFILE_SELECT = `
  SELECT u.id, u."displayId", u.name, u."avatarAssetId", u."phoneNumber", u."phoneNumberVerified",
         EXISTS (
           SELECT 1 FROM "account" a WHERE a."userId" = u.id AND a."providerId" = 'wechat'
         ) AS "wechatBound",
         (SELECT a."wechatNickname" FROM "account" a
          WHERE a."userId"=u.id AND a."providerId"='wechat') AS "wechatNickname",
         EXISTS (
           SELECT 1 FROM "account" a WHERE a."userId" = u.id AND a."providerId" = 'onelink'
         ) AS "onelinkBound"
  FROM "user" u
  WHERE u.id = $1 AND COALESCE(u.disabled, false) = false
`;

function toProfile(row: ProfileRow): ProfileRecord {
  return {
    userId: row.id,
    displayId: row.displayId,
    name: row.name,
    avatarAssetId: row.avatarAssetId,
    phoneNumber: row.phoneNumber,
    phoneNumberVerified: Boolean(row.phoneNumberVerified),
    wechatBound: Boolean(row.wechatBound),
    wechatNickname: row.wechatNickname,
    onelinkBound: Boolean(row.onelinkBound),
  };
}

async function queryProfile(
  client: Pool | PoolClient,
  userId: string,
): Promise<ProfileRecord | null> {
  const result = await client.query<ProfileRow>(PROFILE_SELECT, [userId]);
  const row = result.rows[0];
  return row ? toProfile(row) : null;
}

export function readUserProfile(pool: Pool, userId: string): Promise<ProfileRecord | null> {
  return queryProfile(pool, userId);
}

export function updateUserProfile(
  pool: Pool,
  userId: string,
  patch: UserProfilePatch,
  protectAvatar?: (ownerId: string, assetId: string) => Promise<void>,
): Promise<ProfileRecord | null> {
  const sets: string[] = [];
  const values: unknown[] = [userId];
  if (patch.name !== undefined) {
    values.push(patch.name);
    sets.push(`name = $${values.length}`);
  }
  if (patch.avatarAssetId !== undefined) {
    values.push(patch.avatarAssetId);
    sets.push(`"avatarAssetId" = $${values.length}`);
  }
  if (!sets.length) return queryProfile(pool, userId);
  sets.push('"updatedAt" = now()');
  return withAuthTransaction(pool, async (client) => {
    const updated = await client.query(
      `UPDATE "user" SET ${sets.join(', ')}
       WHERE id = $1 AND COALESCE(disabled, false) = false RETURNING id`,
      values,
    );
    if (updated.rowCount !== 1) return null;
    // The uncommitted user row prevents media reconciliation from clearing the new hold.
    if (patch.avatarAssetId) await protectAvatar?.(userId, patch.avatarAssetId);
    return queryProfile(client, userId);
  });
}

async function writeDisabled(client: PoolClient, userId: string, disabled: boolean) {
  if (disabled) {
    const updated = await client.query<{ disabledAt: Date }>(
      `UPDATE "user"
       SET disabled = true, "disabledAt" = COALESCE("disabledAt", now()), "updatedAt" = now()
       WHERE id = $1 RETURNING "disabledAt"`,
      [userId],
    );
    return updated.rows[0]!.disabledAt.toISOString();
  }
  await client.query(
    `UPDATE "user" SET disabled = false, "disabledAt" = NULL, "updatedAt" = now() WHERE id = $1`,
    [userId],
  );
  return null;
}

async function revokeUserSessions(client: PoolClient, userId: string) {
  const revoked = await client.query('DELETE FROM "session" WHERE "userId" = $1', [userId]);
  return revoked.rowCount!;
}

/** Atomically toggle account disabled state and revoke all active sessions when disabling. */
export function setUserDisabled(
  pool: Pool,
  userId: string,
  disabled: boolean,
): Promise<UserDisabledStatus | null> {
  return withAuthTransaction(pool, async (client) => {
    const locked = await client.query<{ id: string; deletedAt: Date | null }>(
      'SELECT id,"deletedAt" FROM "user" WHERE id = $1 FOR UPDATE',
      [userId],
    );
    if (!locked.rowCount || locked.rows[0]!.deletedAt) return null;
    const disabledAt = await writeDisabled(client, userId, disabled);
    const revokedSessions = disabled ? await revokeUserSessions(client, userId) : 0;
    return { userId, disabled, disabledAt, revokedSessions };
  });
}

type UserStatus = 'active' | 'disabled' | 'deleted';

export interface AdminUserQuery {
  readonly q: string | null;
  readonly status: UserStatus | null;
  readonly page: number;
  readonly pageSize: number;
}

interface AdminUserRow {
  id: string;
  displayId: string | null;
  name: string;
  phoneNumber: string | null;
  email: string | null;
  providers: string[];
  status: UserStatus;
  createdAt: Date;
}

// Match authOptions' reserved email suffix before either searching or projecting login methods.
const ADMIN_USER_FIELDS = `
  u.id, u."displayId", u.name, u."phoneNumber",
  CASE WHEN u.email ILIKE '%@auth.mio.invalid' THEN NULL ELSE u.email END AS email,
  CASE WHEN u."deletedAt" IS NOT NULL THEN 'deleted'
       WHEN u.disabled THEN 'disabled' ELSE 'active' END AS status,
  u."createdAt"`;
const USER_PROVIDERS = `ARRAY(
  SELECT a."providerId" FROM "account" a WHERE a."userId" = u.id
) AS providers`;

function adminUser(row: AdminUserRow) {
  const loginMethods: ('phone' | 'email' | 'wechat' | 'onelink')[] = [];
  if (row.phoneNumber) loginMethods.push('phone');
  if (row.email && row.providers.includes('credential')) loginMethods.push('email');
  if (row.providers.includes('wechat')) loginMethods.push('wechat');
  if (row.providers.includes('onelink')) loginMethods.push('onelink');
  return {
    userId: row.id,
    displayId: row.displayId,
    name: row.name,
    phoneNumber: row.phoneNumber,
    email: row.email,
    loginMethods,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listAdminUsers(pool: Pool, { q, status, page, pageSize }: AdminUserQuery) {
  const pattern = q === null ? null : `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  // One snapshot, including the total for an empty page. Read providers only for the page.
  const { rows } = await pool.query<(AdminUserRow | { id: null }) & { total: number }>(
    `WITH users AS (SELECT ${ADMIN_USER_FIELDS} FROM "user" u),
          matches AS (
            SELECT * FROM users WHERE ($1::text IS NULL OR status = $1)
              AND ($2::text IS NULL OR name ILIKE $2 OR "phoneNumber" ILIKE $2
                   OR "displayId" ILIKE $2 OR email ILIKE $2)
          )
     SELECT totals.total, u.*, ${USER_PROVIDERS}
     FROM (SELECT count(*)::int AS total FROM matches) totals
     LEFT JOIN (SELECT * FROM matches ORDER BY "createdAt" DESC, id DESC LIMIT $3 OFFSET $4) u ON true
     ORDER BY u."createdAt" DESC, u.id DESC`,
    [status, pattern, pageSize, (page - 1) * pageSize],
  );
  const total = rows[0]!.total;
  const items = rows.flatMap((row) => (row.id === null ? [] : [adminUser(row)]));
  return { items, total, page, pageSize, hasMore: page * pageSize < total };
}

export interface TrialClaim {
  claimedAt: string;
  claimedByAdminId: string;
  claimedByAdminName: string;
  claimedPhoneNumber: string;
}

type AdminTrial = { isNewUser: boolean; reminderDismissed: boolean } & (
  { status: 'claimed'; claim: TrialClaim } | { status: 'eligible' | 'ineligible'; claim: null }
);

export async function readAdminUser(pool: Pool | PoolClient, userId: string) {
  const { rows } = await pool.query<
    AdminUserRow & {
      phoneNumberVerified: boolean;
      isNewUser: boolean;
      reminderDismissed: boolean;
      claim: TrialClaim | null;
      wechatNickname: string | null;
      disabledAt: Date | null;
      deletedAt: Date | null;
      updatedAt: Date;
      activeSessionCount: number;
      lastSessionAt: Date | null;
    }
  >(
    `SELECT ${ADMIN_USER_FIELDS}, ${USER_PROVIDERS},
            u."phoneNumberVerified" IS TRUE AS "phoneNumberVerified",
            u."isNewUser", u."trialReminderDismissed" AS "reminderDismissed",
            (SELECT row_to_json(c) FROM (
               SELECT "claimedAt", "claimedByAdminId", "claimedByAdminName", "claimedPhoneNumber"
               FROM "mioNewUserTrialClaim" WHERE "userId"=u.id
             ) c) AS claim,
            u."disabledAt", u."deletedAt", u."updatedAt",
            (SELECT a."wechatNickname" FROM "account" a
             WHERE a."userId" = u.id AND a."providerId" = 'wechat') AS "wechatNickname",
            sessions.*
     FROM "user" u CROSS JOIN LATERAL (
       SELECT count(*)::int AS "activeSessionCount", max(s."updatedAt") AS "lastSessionAt"
       FROM "session" s WHERE s."userId" = u.id AND s."expiresAt" > clock_timestamp()
     ) sessions WHERE u.id = $1`,
    [userId],
  );
  const row = rows[0];
  if (!row) return null;
  const { isNewUser, reminderDismissed, claim } = row;
  const trial: AdminTrial = claim
    ? {
        status: 'claimed',
        isNewUser,
        reminderDismissed,
        claim: { ...claim, claimedAt: new Date(claim.claimedAt).toISOString() },
      }
    : { status: isNewUser ? 'eligible' : 'ineligible', isNewUser, reminderDismissed, claim: null };
  return {
    ...adminUser(row),
    phoneNumberVerified: row.phoneNumberVerified,
    trial,
    wechatNickname: row.wechatNickname,
    disabledAt: row.disabledAt?.toISOString() ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
    activeSessionCount: row.activeSessionCount,
    lastSessionAt: row.lastSessionAt?.toISOString() ?? null,
  };
}

export type AdminUserMutation =
  { readonly action: 'rename'; readonly name: string } | { readonly action: 'disable' | 'enable' };

export type UserAudit =
  | { action: 'user.trial.set_flag'; before: { isNewUser: boolean }; after: { isNewUser: boolean } }
  | { action: 'user.trial.claim'; before: null; after: { claimedAt: string; phoneLast4: string } }
  | { action: 'user.rename'; before: { name: string }; after: { name: string } }
  | {
      action: 'user.disable';
      before: { status: 'active' | 'disabled' };
      after: { status: 'disabled'; revokedSessions: number };
    }
  | { action: 'user.enable'; before: { status: 'disabled' }; after: { status: 'active' } };

export function changeAdminUser(
  pool: Pool,
  userId: string,
  change: AdminUserMutation,
  audit: (entry: UserAudit) => Promise<void>,
) {
  return withAuthTransaction(pool, async (client) => {
    const { rows } = await client.query<AdminUserRow & { disabledAt: Date | null }>(
      `SELECT ${ADMIN_USER_FIELDS}, ${USER_PROVIDERS}, u."disabledAt"
       FROM "user" u WHERE u.id = $1 FOR UPDATE`,
      [userId],
    );
    const row = rows[0];
    if (!row) return 'USER_NOT_FOUND' as const;
    if (row.status === 'deleted') return 'ACCOUNT_DELETED' as const;
    const user = adminUser(row);

    if (change.action === 'rename') {
      if (row.name === change.name) return { user };
      const updated = await client.query<{ name: string }>(
        'UPDATE "user" SET name = $2, "updatedAt" = now() WHERE id = $1 RETURNING name',
        [userId, change.name],
      );
      user.name = updated.rows[0]!.name;
      await audit({
        action: 'user.rename',
        before: { name: row.name },
        after: { name: user.name },
      });
      return { user };
    }

    if (change.action === 'disable') {
      if (row.status === 'active' || row.disabledAt === null)
        await writeDisabled(client, userId, true);
      const revokedSessions = await revokeUserSessions(client, userId);
      user.status = 'disabled';
      if (row.status === 'active' || revokedSessions > 0) {
        await audit({
          action: 'user.disable',
          before: { status: row.status },
          after: { status: user.status, revokedSessions },
        });
      }
      return { user, revokedSessions };
    }

    if (row.status === 'disabled' || row.disabledAt !== null)
      await writeDisabled(client, userId, false);
    user.status = 'active';
    if (row.status === 'disabled') {
      await audit({
        action: 'user.enable',
        before: { status: row.status },
        after: { status: user.status },
      });
    }
    return { user, revokedSessions: 0 };
  });
}
