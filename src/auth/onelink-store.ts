import { createId } from '@mio/foundation/identifiers';
import { sha256Utf8 } from '@mio/foundation/hash';
import type { Pool, PoolClient } from 'pg';
import { generateUniqueDisplayId } from './account.ts';
import { createLoginUser } from './login-methods.ts';
import type { LoginUser } from './login-methods.ts';
import { withAuthTransaction } from './transaction.ts';

export const oneLinkFlowSchema = {
  mioOnelinkSsoFlow: {
    fields: {
      stateHash: { type: 'string', unique: true },
      intent: { type: 'string' },
      status: { type: 'string', index: true },
      userId: {
        type: 'string',
        required: false,
        references: { model: 'user', field: 'id' },
        index: true,
      },
      completionHash: { type: 'string', required: false, unique: true },
      issuer: { type: 'string', required: false },
      clientId: { type: 'string', required: false },
      subject: { type: 'string', required: false },
      phone: { type: 'string', required: false },
      phoneMasked: { type: 'string', required: false },
      profileNickname: { type: 'string', required: false },
      profileAvatarUrl: { type: 'string', required: false },
      identityTrust: { type: 'string', required: false },
      credentialMode: { type: 'string', required: false },
      ownerHash: { type: 'string', required: false },
      returnOrigin: { type: 'string', required: false },
      clientKey: { type: 'string', required: false },
      expiresAt: { type: 'date', index: true },
      createdAt: { type: 'date' },
      consumedAt: { type: 'date', required: false },
    },
  },
  mioOnelinkIdentity: {
    fields: {
      identityKey: { type: 'string', unique: true },
      issuer: { type: 'string' },
      clientId: { type: 'string' },
      subject: { type: 'string' },
      userId: {
        type: 'string',
        unique: true,
        references: { model: 'user', field: 'id' },
      },
      createdAt: { type: 'date' },
    },
  },
} as const;

export type OneLinkFlowIntent = 'login' | 'bind';
export type OneLinkFlowStatus =
  'pending' | 'verifying' | 'verified' | 'consumed' | 'rejected' | 'failed' | 'expired';
export type OneLinkCredentialMode = 'cookie' | 'token';

export interface OneLinkFlowRecord {
  readonly id: string;
  readonly stateHash: string;
  readonly intent: OneLinkFlowIntent;
  readonly status: OneLinkFlowStatus;
  readonly userId: string | null;
  readonly completionHash: string | null;
  readonly issuer: string | null;
  readonly clientId: string | null;
  readonly subject: string | null;
  readonly phone: string | null;
  readonly phoneMasked: string | null;
  readonly profileNickname: string | null;
  readonly profileAvatarUrl: string | null;
  readonly identityTrust: string | null;
  readonly credentialMode: OneLinkCredentialMode;
  readonly ownerHash: string | null;
  readonly returnOrigin: string | null;
  readonly clientKey: string | null;
  readonly expiresAt: Date;
  readonly createdAt: Date;
  readonly consumedAt: Date | null;
  readonly expired: boolean;
}

export interface CreateOneLinkFlowInput {
  readonly stateHash: string;
  readonly intent: OneLinkFlowIntent;
  readonly userId: string | null;
  readonly credentialMode: OneLinkCredentialMode;
  readonly ownerHash: string | null;
  readonly returnOrigin: string | null;
  readonly clientKey: string | null;
  readonly ttlSeconds: number;
}

export interface OneLinkVerifiedFields {
  readonly issuer: string;
  readonly clientId: string;
  readonly subject: string;
  readonly phone: string | null;
  readonly phoneMasked: string | null;
  readonly profileNickname: string | null;
  readonly profileAvatarUrl: string | null;
  readonly identityTrust: 'verified' | 'unverified';
}

export interface OneLinkIdentityRecord {
  readonly identityKey: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly subject: string;
  readonly userId: string;
}

export interface OneLinkPhoneUser extends Readonly<LoginUser> {
  readonly phoneNumber: string | null;
  readonly phoneNumberVerified: boolean;
  readonly deletedAt: Date | null;
}

const FLOW_COLUMNS = `
  id, "stateHash", intent, status, "userId", "completionHash",
  issuer, "clientId", subject, phone, "phoneMasked", "profileNickname",
  "profileAvatarUrl", "identityTrust", "credentialMode", "ownerHash",
  "returnOrigin", "clientKey", "expiresAt", "createdAt", "consumedAt",
  ("expiresAt" <= clock_timestamp()) AS expired
`;

export function oneLinkIdentityKey(issuer: string, clientId: string, subject: string): string {
  return sha256Utf8(`${issuer}\n${clientId}\n${subject}`);
}

export function createOneLinkFlow(pool: Pool, input: CreateOneLinkFlowInput): Promise<string> {
  return withAuthTransaction(pool, async (client) => {
    if (input.userId) {
      const user = await client.query(
        'SELECT id FROM "user" WHERE id=$1 AND COALESCE(disabled,false)=false AND "deletedAt" IS NULL FOR UPDATE',
        [input.userId],
      );
      if (!user.rowCount) throw new Error('SESSION_REQUIRED');
    }
    await client.query(
      `DELETE FROM "mioOnelinkSsoFlow" WHERE id IN (
         SELECT id FROM "mioOnelinkSsoFlow"
         WHERE "expiresAt" <= clock_timestamp() - interval '10 minutes'
         ORDER BY "expiresAt"
         LIMIT 100
         FOR UPDATE SKIP LOCKED
       )`,
    );
    const id = createId();
    await client.query(
      `INSERT INTO "mioOnelinkSsoFlow" (
         id, "stateHash", intent, status, "userId", "credentialMode",
         "ownerHash", "returnOrigin", "clientKey", "expiresAt", "createdAt"
       ) VALUES (
         $1, $2, $3, 'pending', $4, $5,
         $6, $7, $8,
         clock_timestamp() + ($9::int * interval '1 second'),
         clock_timestamp()
       )`,
      [
        id,
        input.stateHash,
        input.intent,
        input.userId,
        input.credentialMode,
        input.ownerHash,
        input.returnOrigin,
        input.clientKey,
        input.ttlSeconds,
      ],
    );
    return id;
  });
}

export async function readOneLinkFlowByStateHash(
  pool: Pool,
  stateHash: string,
): Promise<OneLinkFlowRecord | null> {
  const result = await pool.query<OneLinkFlowRecord>(
    `SELECT ${FLOW_COLUMNS} FROM "mioOnelinkSsoFlow" WHERE "stateHash"=$1`,
    [stateHash],
  );
  return result.rows[0] ?? null;
}

export async function claimOneLinkFlowForVerification(pool: Pool, id: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE "mioOnelinkSsoFlow"
     SET status='verifying'
     WHERE id=$1 AND status='pending' AND "expiresAt" > clock_timestamp()`,
    [id],
  );
  return Boolean(result.rowCount);
}

export async function failOneLinkFlow(
  pool: Pool,
  id: string,
  status: Extract<OneLinkFlowStatus, 'rejected' | 'failed' | 'expired'>,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE "mioOnelinkSsoFlow"
     SET status=$2, "consumedAt"=clock_timestamp()
     WHERE id=$1 AND status IN ('pending','verifying')`,
    [id, status],
  );
  return Boolean(result.rowCount);
}

export async function markOneLinkFlowVerified(
  pool: Pool,
  id: string,
  fields: OneLinkVerifiedFields,
  completionHash: string,
  completionTtlSeconds: number,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE "mioOnelinkSsoFlow"
     SET status='verified', issuer=$2, "clientId"=$3, subject=$4,
         phone=$5, "phoneMasked"=$6, "profileNickname"=$7, "profileAvatarUrl"=$8,
         "identityTrust"=$9, "completionHash"=$10,
         "expiresAt"=clock_timestamp() + ($11::int * interval '1 second')
     WHERE id=$1 AND status='verifying' AND "expiresAt" > clock_timestamp()`,
    [
      id,
      fields.issuer,
      fields.clientId,
      fields.subject,
      fields.phone,
      fields.phoneMasked,
      fields.profileNickname,
      fields.profileAvatarUrl,
      fields.identityTrust,
      completionHash,
      completionTtlSeconds,
    ],
  );
  return Boolean(result.rowCount);
}

export async function readOneLinkFlowByCompletionHash(
  pool: Pool,
  completionHash: string,
): Promise<OneLinkFlowRecord | null> {
  const result = await pool.query<OneLinkFlowRecord>(
    `SELECT ${FLOW_COLUMNS} FROM "mioOnelinkSsoFlow"
     WHERE "completionHash"=$1 AND status='verified' AND "expiresAt" > clock_timestamp()`,
    [completionHash],
  );
  return result.rows[0] ?? null;
}

export async function readOneLinkFlowByIdFromPool(
  pool: Pool,
  flowId: string,
): Promise<OneLinkFlowRecord | null> {
  const result = await pool.query<OneLinkFlowRecord>(
    `SELECT ${FLOW_COLUMNS} FROM "mioOnelinkSsoFlow" WHERE id=$1`,
    [flowId],
  );
  return result.rows[0] ?? null;
}

export function readOneLinkFlowById(
  client: PoolClient,
  flowId: string,
): Promise<OneLinkFlowRecord | null> {
  return client
    .query<OneLinkFlowRecord>({
      text: `SELECT ${FLOW_COLUMNS} FROM "mioOnelinkSsoFlow" WHERE id=$1 FOR UPDATE`,
      values: [flowId],
    })
    .then((result) => result.rows[0] ?? null);
}

export function readOneLinkFlowForCompletion(
  client: PoolClient,
  flowId: string,
): Promise<OneLinkFlowRecord | null> {
  return client
    .query<OneLinkFlowRecord>({
      text: `SELECT ${FLOW_COLUMNS} FROM "mioOnelinkSsoFlow"
             WHERE id=$1 AND status='verified' AND "expiresAt" > clock_timestamp()
             FOR UPDATE`,
      values: [flowId],
    })
    .then((result) => result.rows[0] ?? null);
}

export async function consumeOneLinkFlow(pool: Pool, id: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE "mioOnelinkSsoFlow"
     SET status='consumed', "consumedAt"=clock_timestamp(), phone=NULL, "phoneMasked"=NULL
     WHERE id=$1 AND status='verified'`,
    [id],
  );
  return Boolean(result.rowCount);
}

export function consumeOneLinkFlowInTransaction(client: PoolClient, id: string): Promise<boolean> {
  return client
    .query(
      `UPDATE "mioOnelinkSsoFlow"
       SET status='consumed', "consumedAt"=clock_timestamp(), phone=NULL, "phoneMasked"=NULL
       WHERE id=$1 AND status='verified'`,
      [id],
    )
    .then((result) => Boolean(result.rowCount));
}

export async function readOneLinkIdentity(
  pool: Pool,
  issuer: string,
  clientId: string,
  subject: string,
): Promise<OneLinkIdentityRecord | null> {
  const key = oneLinkIdentityKey(issuer, clientId, subject);
  const result = await pool.query<OneLinkIdentityRecord>(
    `SELECT "identityKey", issuer, "clientId", subject, "userId"
     FROM "mioOnelinkIdentity" WHERE "identityKey"=$1`,
    [key],
  );
  return result.rows[0] ?? null;
}

export async function userHasOneLinkIdentity(pool: Pool, userId: string): Promise<boolean> {
  const result = await pool.query('SELECT 1 FROM "mioOnelinkIdentity" WHERE "userId"=$1 LIMIT 1', [
    userId,
  ]);
  return Boolean(result.rowCount);
}

export async function findBoundOneLinkUser(
  pool: Pool,
  issuer: string,
  clientId: string,
  subject: string,
): Promise<OneLinkPhoneUser | null> {
  const key = oneLinkIdentityKey(issuer, clientId, subject);
  const result = await pool.query<OneLinkPhoneUser>(
    `SELECT u.id, u.name, u.email, u."emailVerified", u.image, u."createdAt", u."updatedAt",
            COALESCE(u.disabled,false) AS disabled, u."phoneNumber", u."phoneNumberVerified",
            u."deletedAt"
     FROM "mioOnelinkIdentity" i JOIN "user" u ON u.id=i."userId"
     WHERE i."identityKey"=$1`,
    [key],
  );
  return result.rows[0] ?? null;
}

export function lockOneLinkIdentity(
  client: PoolClient,
  issuer: string,
  clientId: string,
  subject: string,
): Promise<OneLinkIdentityRecord | null> {
  const key = oneLinkIdentityKey(issuer, clientId, subject);
  return client
    .query<OneLinkIdentityRecord>(
      `SELECT "identityKey", issuer, "clientId", subject, "userId"
       FROM "mioOnelinkIdentity" WHERE "identityKey"=$1 FOR UPDATE`,
      [key],
    )
    .then((result) => result.rows[0] ?? null);
}

export function insertOneLinkIdentity(
  client: PoolClient,
  input: {
    readonly issuer: string;
    readonly clientId: string;
    readonly subject: string;
    readonly userId: string;
  },
): Promise<void> {
  return client
    .query(
      `INSERT INTO "mioOnelinkIdentity" (id, "identityKey", issuer, "clientId", subject, "userId", "createdAt")
       VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp())`,
      [
        createId(),
        oneLinkIdentityKey(input.issuer, input.clientId, input.subject),
        input.issuer,
        input.clientId,
        input.subject,
        input.userId,
      ],
    )
    .then(() => undefined);
}

export function deleteOneLinkIdentity(client: PoolClient, userId: string): Promise<boolean> {
  return client
    .query('DELETE FROM "mioOnelinkIdentity" WHERE "userId"=$1', [userId])
    .then((result) => Boolean(result.rowCount));
}

export function lockUserByPhone(
  client: PoolClient,
  phone: string,
): Promise<OneLinkPhoneUser | null> {
  return client
    .query<OneLinkPhoneUser>(
      `SELECT id, name, email, "emailVerified", image, "createdAt", "updatedAt",
              COALESCE(disabled,false) AS disabled, "phoneNumber", "phoneNumberVerified", "deletedAt"
       FROM "user" WHERE "phoneNumber"=$1 FOR UPDATE`,
      [phone],
    )
    .then((result) => result.rows[0] ?? null);
}

export function lockUserById(client: PoolClient, userId: string): Promise<OneLinkPhoneUser | null> {
  return client
    .query<OneLinkPhoneUser>(
      `SELECT id, name, email, "emailVerified", image, "createdAt", "updatedAt",
              COALESCE(disabled,false) AS disabled, "phoneNumber", "phoneNumberVerified", "deletedAt"
       FROM "user" WHERE id=$1 FOR UPDATE`,
      [userId],
    )
    .then((result) => result.rows[0] ?? null);
}

export async function readOneLinkUser(
  pool: Pool,
  userId: string,
): Promise<OneLinkPhoneUser | null> {
  const result = await pool.query<OneLinkPhoneUser>(
    `SELECT id, name, email, "emailVerified", image, "createdAt", "updatedAt",
            COALESCE(disabled,false) AS disabled, "phoneNumber", "phoneNumberVerified", "deletedAt"
     FROM "user" WHERE id=$1`,
    [userId],
  );
  return result.rows[0] ?? null;
}

export async function markOneLinkUserLogin(client: PoolClient, userId: string): Promise<void> {
  await client.query('UPDATE "user" SET "updatedAt"=clock_timestamp() WHERE id=$1', [userId]);
}

export async function createOneLinkPhoneUser(
  client: PoolClient,
  input: {
    readonly phone: string;
    readonly nickname: string | null;
    readonly avatarUrl: string | null;
    readonly placeholderDomain: string;
  },
): Promise<string> {
  const id = createId();
  const displayId = await generateUniqueDisplayId(async (candidate) =>
    Boolean(
      (await client.query('SELECT 1 FROM "user" WHERE "displayId"=$1 LIMIT 1', [candidate]))
        .rowCount,
    ),
  );
  await client.query(
    `INSERT INTO "user" (
       id, name, email, "emailVerified", image, "phoneNumber", "phoneNumberVerified",
       "displayId", disabled, "createdAt", "updatedAt"
     ) VALUES ($1,$2,$3,false,$4,$5,true,$6,false,clock_timestamp(),clock_timestamp())`,
    [
      id,
      (input.nickname ?? '万联用户').slice(0, 50),
      `onelink-${id}@${input.placeholderDomain}`,
      input.avatarUrl,
      input.phone,
      displayId,
    ],
  );
  return id;
}

export async function createOneLinkEmptyUser(
  client: PoolClient,
  placeholderDomain: string,
): Promise<string> {
  const user = await createLoginUser(client, 'onelink', placeholderDomain, '万联用户', null);
  return user.id;
}
