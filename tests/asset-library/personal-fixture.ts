import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { onTestFinished } from 'vitest';
import { createPersonalLibraryHandler } from '../../src/personal-library/http.ts';
import { listenLoopback } from '../support/http-server.ts';
import { libraryFixture } from './fixture.ts';

/** Reuse U1's isolated PostgreSQL schema; its call() still targets resolve/history routes. */
export async function personalFixture() {
  const f = await libraryFixture();
  const origin = 'https://app.invalid';
  let identityCalls = 0;
  let expireAfter: number | null = null;
  const handler = createPersonalLibraryHandler(
    f.store.personal,
    async (headers) => {
      identityCalls++;
      if (expireAfter !== null && identityCalls > expireAfter) return null;
      if (headers.get('cookie') === 'owner') return f.actor;
      if (headers.get('cookie') === 'other') return { userId: f.otherId, sessionId: randomUUID() };
      return null;
    },
    [origin],
  );
  const server = createServer((request, response) => void handler(request, response));
  const address = await listenLoopback(server);
  const base = `http://127.0.0.1:${address.port}`;
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const personalCall = (path: string, body?: unknown, cookie = 'owner', method?: string) =>
    fetch(base + '/api/v1/personal-library' + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        origin,
        cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return {
    ...f,
    personal: f.store.personal,
    personalCall,
    base,
    origin,
    expireDuringNextBody() {
      expireAfter = identityCalls + 1;
    },
  };
}
