import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { normalizeMainlandPhone } from '../../../src/auth/phone.ts';
import { lockLoginIdentity } from '../../../src/auth/login-methods.ts';
import { withAuthTransaction } from '../../../src/auth/transaction.ts';
import { wechatAccountId } from '../../../src/integrations/wechat.ts';
import { addAssetHolders, handoffAssetBootstrap } from '../../../src/asset-library/references.ts';
import type { MigrationPlan } from './load-model.ts';
import {
  conflict,
  inMediaTransaction,
  MigrationError,
  priorMapping,
  writeMapping,
} from './ledger.ts';

type LegacyUser = MigrationPlan['users'][number];
const receiptTable = 'mio_legacy_migration_receipts';

async function bindWechat(client: PoolClient, userId: string, source: LegacyUser) {
  const value = source.wechat;
  if (!value) return;
  const accountId = wechatAccountId(value.appId, value.openid);
  await lockLoginIdentity(client, 'wechat', accountId);
  if (
    (
      await client.query(
        'SELECT 1 FROM "account" WHERE "providerId"=\'wechat\' AND "accountId"=$1',
        [accountId],
      )
    ).rowCount
  )
    conflict('user', source);

  await client.query(
    `INSERT INTO "account" (id,"accountId","providerId","userId","createdAt","updatedAt")
      VALUES($1,$2,'wechat',$3,COALESCE($4,now()),COALESCE($5,now()))`,
    [value.id, accountId, userId, source.createdAt, source.updatedAt],
  );
}

export async function importUser(media: PoolClient, auth: Pool, source: LegacyUser) {
  const prior = await priorMapping(media, 'user', source);
  if (prior !== undefined) return { id: prior, inserted: false, repaired: false };
  const { id, inserted } = await withAuthTransaction(auth, async (client) => {
    const receipt = await priorMapping(client, 'user', source, receiptTable);
    if (receipt !== undefined) return { id: receipt, inserted: false };
    if (
      source.phoneNumber !== null &&
      normalizeMainlandPhone(source.phoneNumber) !== source.phoneNumber
    )
      throw new MigrationError('MIGRATION_PHONE_FORMAT_INVALID', 'user', source.sourceId);
    const occupied = await client.query(
      `SELECT 1 FROM "user" WHERE id=$1
       UNION ALL SELECT 1 FROM mio_account_cleanup_jobs WHERE user_id=$1`,
      [source.id],
    );
    const targetId = occupied.rowCount ? randomUUID() : source.id;
    await client.query(
      `INSERT INTO "user"(id,name,email,"emailVerified","phoneNumber","phoneNumberVerified",
        "displayId",disabled,"disabledAt","createdAt","updatedAt","isNewUser","trialReminderDismissed")
      VALUES($1,$2,$3,false,$4,$5,$6,$7,$8,COALESCE($9,now()),COALESCE($10,now()),false,false)`,
      [
        targetId,
        source.name,
        'phone-' + targetId + '@auth.mio.invalid',
        source.phoneNumber,
        source.phoneNumberVerified,
        source.displayId,
        source.disabled,
        source.disabledAt,
        source.createdAt,
        source.updatedAt,
      ],
    );
    await bindWechat(client, targetId, source);
    await writeMapping(client, 'user', source, targetId, receiptTable);
    return { id: targetId, inserted: true };
  });
  await writeMapping(media, 'user', source, id);
  return { id, inserted, repaired: !inserted };
}

export async function importAvatar(
  media: PoolClient,
  auth: Pool,
  source: LegacyUser,
  ownerId: string,
  assetId: string,
) {
  const kind = 'avatar';
  const prior = await priorMapping(media, kind, source);
  if (prior !== undefined) {
    if (prior !== assetId) conflict(kind, source);
    return { inserted: false, repaired: false };
  }
  const inserted = await withAuthTransaction(auth, async (client) => {
    const receipt = await priorMapping(client, kind, source, receiptTable);
    if (receipt !== undefined) {
      if (receipt !== assetId) conflict(kind, source);
      return false;
    }
    const result = await client.query(
      `UPDATE "user" SET "avatarAssetId"=$2 WHERE id=$1 AND "avatarAssetId" IS NULL
        AND "deletedAt" IS NULL RETURNING id`,
      [ownerId, assetId],
    );
    if (!result.rowCount) conflict(kind, source);
    await inMediaTransaction(media, async () => {
      await addAssetHolders(
        media,
        ownerId,
        [{ type: 'avatar', id: ownerId, assetIds: [assetId] }],
        'image',
      );
    });
    await writeMapping(client, kind, source, assetId, receiptTable);
    return true;
  });
  await inMediaTransaction(media, async () => {
    await handoffAssetBootstrap(media, ownerId, [assetId]);
    await writeMapping(media, kind, source, assetId);
  });
  return { inserted, repaired: !inserted };
}
