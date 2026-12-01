import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { AttachmentId } from '@deepseek-ai/dsh-attachment';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { Pool } from 'pg';
import { onTestFinished } from 'vitest';
import type { StorageHolderSource } from '../../src/assets/storage-worker.ts';
import { createAuthentication } from '../../src/auth/service.ts';
import { conversationSchemaSQL } from '../../src/conversations/schema.ts';
import { createConversationService } from '../../src/conversations/service.ts';
import { createConversationStore } from '../../src/conversations/store.ts';
import { createDshConversationEngine } from '../../src/dsh/conversations.ts';
import { ProviderStore } from '../../src/providers/store.ts';
import { authDatabase } from '../support/auth-database.ts';
import { kernelRuntime, modelOptions, ScriptedModel } from '../support/kernel-runtime.ts';
import type { migrationFixture } from './load-fixture.ts';

type Fixture = Awaited<ReturnType<typeof migrationFixture>>;

async function persistedConversation(f: Fixture, sample?: { owner: string; assetId: string }) {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  await pool.query(conversationSchemaSQL);
  await pool.end();
  const store = await createConversationStore(database.url);
  const dir = join(f.targets.root, 'native-log');
  await mkdir(dir);
  const ctx = await kernelRuntime(dir, new ScriptedModel([]));
  const engine = createDshConversationEngine(ctx, { databaseURL: database.url, ...modelOptions });
  const service = createConversationService(store, engine);
  onTestFinished(async () => {
    await service.close();
    await ctx.fiber.dispose();
    await database.close();
  });
  if (!sample) return service;
  const { owner, assetId } = sample;
  const actor = { userId: owner, sessionId: 'fixture' };
  const conversation = await service.create(actor);
  const nativeId = (await store.owned(actor, conversation.id)).dsh_session_id;
  const handle = await ctx.mioKernel.resume(nativeId, modelOptions);
  try {
    const session = handle.agent.session;
    session.append('turn/start', { turn: 1 });
    session.append('step/start', { turn: 1, step: 1 });
    session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [
          {
            type: 'image',
            attachment: {
              attachmentId: AttachmentId(
                `mio-v1:${assetId}:${'a'.repeat(64)}:${'b'.repeat(64)}:${'c'.repeat(64)}`,
              ),
              mediaType: 'image/png',
              width: 2,
              height: 2,
              bytes: 15,
            },
          },
        ],
      }),
      { surfaceOp: 'append' },
    );
    session.append('step/end', { turn: 1, step: 1 });
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    await ctx.mioKernel.flush(session);
  } finally {
    await handle.dispose();
  }
  return service;
}

export async function realGcSources(
  f: Fixture,
  sample?: { owner: string; avatar: string; conversation: string; audio: string },
) {
  if (sample) {
    await f.targets.auth.query(
      `INSERT INTO "user"(id,name,email,"emailVerified","avatarAssetId","createdAt","updatedAt")
      VALUES($1,'Fixture','fixture@auth.mio.invalid',false,$2,now(),now())`,
      [sample.owner, sample.avatar],
    );
    await f.targets.providers.query(
      `WITH job AS (
      INSERT INTO mio_audio_jobs(id,owner_id,request_id,digest,kind,status,input,admission,output_asset_id,output_key)
      VALUES(gen_random_uuid(),$1,gen_random_uuid(),'fixture','tts','ready','{}','{}',$2,'synthetic')
      RETURNING id
    )
    INSERT INTO mio_audio_records(id,job_id,owner_id,asset_id,kind,text,voice_snapshot,model_ref,duration_ms,format)
    SELECT gen_random_uuid(),id,$1,$2,'tts','fixture','{}','fixture-model',1000,'mp3' FROM job`,
      [sample.owner, sample.audio],
    );
  }
  const auth = await createAuthentication(f.auth);
  onTestFinished(() => auth.close());
  const conversations = await persistedConversation(
    f,
    sample && { owner: sample.owner, assetId: sample.conversation },
  );
  const audio = new ProviderStore(f.targets.providers, f.targets.providerConfig).audio;
  const reads = { avatar: 0, conversation: 0, audio: 0 };
  const sources: StorageHolderSource[] = [
    {
      type: 'avatar',
      async read(owner) {
        reads.avatar++;
        const asset = await auth.avatarAssetId(owner);
        return asset === null ? [] : [{ type: 'avatar', id: owner, assetIds: [asset] }];
      },
    },
    {
      type: 'conversation',
      read(owner, purpose) {
        reads.conversation++;
        return conversations.storageHolders(owner, purpose);
      },
    },
    {
      type: 'audio',
      async read(owner) {
        reads.audio++;
        return [{ type: 'audio', id: owner, assetIds: await audio.gcAssetIds(owner) }];
      },
    },
  ];
  return { sources, reads };
}
