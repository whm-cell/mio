import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { QueryResult } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AssetStore } from '../../src/assets/store.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import { libraryFixture } from './fixture.ts';

it.each([
  ['audio', 'first'],
  ['audio', 'replay'],
  ['avatar', 'first'],
  ['avatar', 'replay'],
] as const)(
  'locks the owner before %s %s publication while a holder consumer owns an asset row',
  async (kind, phase) => {
    const f = await libraryFixture();
    const publisherPool = new Pool({
      connectionString: f.database.url,
      max: 1,
      statement_timeout: 5000,
    });
    const consumerPool = new Pool({
      connectionString: f.database.url,
      max: 1,
      statement_timeout: 5000,
    });
    onTestFinished(async () => {
      await Promise.all([publisherPool.end(), consumerPool.end()]);
    });
    const publisher = new AssetStore(publisherPool);
    const consumer = new AssetStore(consumerPool);
    const accounting = new StorageAccounting(consumerPool, () => defaultStoragePolicy);
    const source = await publisher.owned(await f.asset(f.ownerId, 'image/gif'), f.ownerId);
    const targetId = randomUUID();
    const previousId = phase === 'replay' ? targetId : randomUUID();
    const audio = (assetId: string) => ({
      assetId,
      ownerId: f.ownerId,
      filename: 'voice-preview.mp3',
      contentType: 'audio/mpeg',
      sizeBytes: 23,
      key: `mio/raw/${assetId}/preview.mp3`,
      etag: 'verified-preview',
    });
    const avatar = (assetId: string) => ({
      assetId,
      filename: 'avatar.webp',
      sizeBytes: 23,
      key: `mio/derived/${assetId}/avatar.webp`,
      etag: 'verified-avatar',
    });
    if (kind === 'audio') await publisher.publishAudio(audio(previousId));
    else await publisher.publishAvatar(source, avatar(previousId));
    const previous = await publisher.owned(previousId, f.ownerId);
    const publisherClient = await publisherPool.connect();
    const publisherPid = (
      await publisherClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    ).rows[0]!.pid;
    publisherClient.release();
    const client = await consumerPool.connect();
    const consumerPid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
      .rows[0]!.pid;
    const query = client.query.bind(client);
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let armed = true;
    const spy = vi.spyOn(client, 'query').mockImplementation(((...args: unknown[]) => {
      const sql = args[0];
      const bindings = args[1];
      if (
        armed &&
        typeof sql === 'string' &&
        /\bFROM mio_assets\b[\s\S]*\bFOR UPDATE\b/.test(sql) &&
        Array.isArray(bindings) &&
        bindings[0] === f.ownerId &&
        Array.isArray(bindings[1]) &&
        bindings[1].includes(previousId)
      ) {
        armed = false;
        return Reflect.apply(query, client, args).then(async (result: QueryResult) => {
          // The real holder query has locked the asset and owner, but not its GC key yet.
          reached.resolve();
          await resume.promise;
          return result;
        });
      }
      return Reflect.apply(query, client, args);
    }) as typeof client.query);
    client.release();
    const eventId = randomUUID();
    const voiceId = randomUUID();
    const holding = (
      kind === 'audio'
        ? consumer.applyAudioAssetEvent(eventId, {
            ownerId: f.ownerId,
            bootstrapAssetIds: [previousId],
            holders: [{ holderType: 'provider_voice', holderId: voiceId, assetIds: [previousId] }],
          })
        : accounting.reconcileOwner(f.ownerId, [
            {
              type: 'avatar',
              read: async () => [{ type: 'avatar', id: f.ownerId, assetIds: [previousId] }],
            },
          ])
    ).then(
      () => ({ ok: true }),
      (error: unknown) => ({ ok: false, error }),
    );
    let publication: typeof holding | undefined;
    try {
      await Promise.race([
        reached.promise,
        holding.then((result) => {
          if ('error' in result) throw result.error;
          throw new Error('Holder consumer finished before locking the asset row');
        }),
      ]);
      publication = (
        kind === 'audio'
          ? publisher.publishAudio(audio(targetId))
          : publisher.publishAvatar(source, avatar(targetId))
      ).then(
        () => ({ ok: true }),
        (error: unknown) => ({ ok: false, error }),
      );
      await vi.waitFor(async () => {
        const { rows } = await f.pool.query<{ blockers: number[] }>(
          'SELECT pg_blocking_pids($1) AS blockers',
          [publisherPid],
        );
        expect(rows[0]!.blockers).toContain(consumerPid);
      });
      const { rows } = await f.pool.query(
        "SELECT locktype,mode FROM pg_locks WHERE pid=$1 AND relation='mio_assets'::regclass",
        [publisherPid],
      );
      expect(rows).toEqual([]);
    } finally {
      resume.resolve();
      await Promise.all([holding, publication]);
      spy.mockRestore();
    }
    expect(await holding).toEqual({ ok: true });
    expect(await publication).toEqual({ ok: true });
    expect(await publisher.owned(previousId, f.ownerId)).toEqual(previous);
    expect(await publisher.owned(targetId, f.ownerId)).toMatchObject({
      state: 'ready',
      size_bytes: '23',
      source_etag: kind === 'audio' ? 'verified-preview' : 'verified-avatar',
    });
    const held = (
      await f.pool.query(
        'SELECT holder_type,holder_id FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2',
        [f.ownerId, previousId],
      )
    ).rows;
    expect(held).toContainEqual({
      holder_type: kind === 'audio' ? 'provider_voice' : 'avatar',
      holder_id: kind === 'audio' ? voiceId : f.ownerId,
    });
    if (kind === 'audio') {
      expect(held).toHaveLength(1);
      expect(
        (
          await f.pool.query('SELECT event_id FROM mio_audio_asset_receipts WHERE owner_id=$1', [
            f.ownerId,
          ])
        ).rows,
      ).toEqual([{ event_id: eventId }]);
    }
  },
);
