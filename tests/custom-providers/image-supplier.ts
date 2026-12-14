import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { onTestFinished } from 'vitest';
import { listenLoopback } from '../support/http-server.ts';

interface ImageSupplierRequest {
  method: string | undefined;
  path: string | undefined;
  headers: IncomingHttpHeaders;
  body: Buffer<ArrayBuffer>;
}

interface ImageSupplierReply {
  json: unknown;
  status?: number;
}

export async function imageSupplier(
  reply: (request: ImageSupplierRequest) => ImageSupplierReply | Promise<ImageSupplierReply>,
) {
  const requests: ImageSupplierRequest[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const received = {
        method: request.method,
        path: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(received);
      const result = await reply(received);
      response.writeHead(result.status ?? 200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(result.json));
    })().catch(() => response.destroy());
  });
  const { port } = await listenLoopback(server);
  onTestFinished(async () => {
    const stopped = new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    server.closeAllConnections();
    await stopped;
  });
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}
