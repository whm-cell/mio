import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { ConversationError } from '../../src/conversations/contracts.ts';
import { conversationSchemaSQL } from '../../src/conversations/schema.ts';
import { createConversationStore } from '../../src/conversations/store.ts';
import { authDatabase } from '../support/auth-database.ts';

it('persists exact native input identity at the input barrier without exposing it or replacing it on replay', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  let store: Awaited<ReturnType<typeof createConversationStore>> | undefined;
  const actor = { userId: randomUUID(), sessionId: 'fixture' };
  const id = randomUUID();
  const inputMessageId = 'native-message:exact-CaSe';
  try {
    await pool.query(conversationSchemaSQL);
    store = await createConversationStore(database.url);
    await store.create(actor, id, undefined, 'drama-script');
    await store.setReady(id, true);
    await store.receive(actor, id, 'request', 'digest', async () => undefined);
    expect(await store.turnInput(actor, id, 'request')).toMatchObject({ inputMessageId: null });
    await store.inputPersisted(id, 'request', inputMessageId);
    expect(await store.turnInput(actor, id, 'request')).toMatchObject({
      inputMessageId,
      receipt: { status: 'input-persisted' },
    });
    await store.inputPersisted(id, 'request', 'different-id');
    await store.finish(id, 'request', 'completed');
    await store.inputPersisted(id, 'request');
    const resolve = vi.fn(async () => undefined);
    expect(await store.receive(actor, id, 'request', 'digest', resolve)).toMatchObject({
      fresh: false,
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(await store.request(actor, id, 'request')).toEqual({
      conversationId: id,
      requestId: 'request',
      status: 'completed',
    });
    expect(JSON.stringify(await store.snapshot(actor, id))).not.toContain(inputMessageId);
    await expect(
      store.turnInput({ ...actor, userId: 'outsider' }, id, 'request'),
    ).rejects.toMatchObject({
      status: 404,
      code: 'CONVERSATION_NOT_FOUND',
    });
    await expect(store.turnInput(actor, id, 'missing')).rejects.toMatchObject({
      code: 'REQUEST_NOT_FOUND',
    });
    await store.close();
    store = await createConversationStore(database.url);
    expect(await store.turnInput(actor, id, 'request')).toMatchObject({
      inputMessageId,
      receipt: { status: 'completed' },
    });
    await store.receive(actor, id, 'legacy', 'digest', async () => undefined);
    await store.inputPersisted(id, 'legacy');
    await store.finish(id, 'legacy', 'completed');
    expect(await store.turnInput(actor, id, 'legacy')).toMatchObject({ inputMessageId: null });
    expect(
      (
        await pool.query(
          'SELECT input_message_id FROM mio_conversation_requests WHERE request_id=$1',
          ['request'],
        )
      ).rows,
    ).toEqual([{ input_message_id: inputMessageId }]);
  } finally {
    await store?.close();
    await pool.end();
    await database.close();
  }
});

it('admits a legacy callback once and replays the original receipt without resolving the model', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  let store: Awaited<ReturnType<typeof createConversationStore>> | undefined;
  try {
    await pool.query(conversationSchemaSQL);
    store = await createConversationStore(database.url);
    const actor = { userId: randomUUID(), sessionId: 'fixture' };
    const id = randomUUID();
    await store.create(actor, id);
    await store.setReady(id, true);

    const unavailable = vi.fn(async () => {
      throw new ConversationError(503, 'MODEL_UNAVAILABLE');
    });
    await expect(store.receive(actor, id, 'rejected', 'digest', unavailable)).rejects.toMatchObject(
      {
        status: 503,
        code: 'MODEL_UNAVAILABLE',
      },
    );
    expect(unavailable).toHaveBeenCalledTimes(1);
    await expect(store.request(actor, id, 'rejected')).rejects.toMatchObject({
      code: 'REQUEST_NOT_FOUND',
    });

    const legacy = vi.fn(async () => undefined);
    const fresh = await store.receive(actor, id, 'request', 'digest', legacy);
    expect(legacy).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id, state: 'ready', model_binding: null }),
    );
    expect(fresh).toMatchObject({ fresh: true, receipt: { status: 'accepted' } });
    expect(fresh.snapshot).toBeUndefined();
    const modelBinding = await pool.query(
      'SELECT model_binding FROM mio_conversation_requests WHERE conversation_id=$1 AND request_id=$2',
      [id, 'request'],
    );
    expect(modelBinding.rows).toEqual([{ model_binding: null }]);

    unavailable.mockClear();
    const replay = await store.receive(actor, id, 'request', 'digest', unavailable);
    expect(replay).toMatchObject({ fresh: false, receipt: fresh.receipt });
    await expect(store.receive(actor, id, 'request', 'changed', unavailable)).rejects.toMatchObject(
      {
        code: 'REQUEST_ID_CONFLICT',
      },
    );
    expect(unavailable).not.toHaveBeenCalled();
  } finally {
    await store?.close();
    await pool.end();
    await database.close();
  }
});
