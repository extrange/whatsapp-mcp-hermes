import http from 'node:http';
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { config, validateConfig } from './lib/config.js';
import { openStore } from './lib/store.js';
import { startArchive } from './lib/whatsapp.js';
import { handleMcpRequest } from './lib/mcp.js';

const log = (...args: unknown[]) => console.log(new Date().toISOString(), 'wa-archive:', ...args);

validateConfig();

const store = openStore();
const wa = startArchive({ store });
const deps = { store, wa };

function authorized(req: IncomingMessage): boolean {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(config.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = (req.url || '').split('?')[0];

  // Unauthenticated health endpoint (container-internal only; no Traefik).
  if (url === '/healthz') {
    if (req.method !== 'GET') {
      res.writeHead(405, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'method not allowed' }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({ ok: true, connection: wa.state.connection, qr_pending: wa.state.qrPending })
    );
  }

  if (url !== '/mcp') {
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: 'not found' }));
  }

  if (!authorized(req)) {
    res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
    return res.end(JSON.stringify({ error: 'unauthorized' }));
  }

  if (req.method !== 'POST') {
    // Stateless server: no SSE stream / session termination endpoints.
    res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
    return res.end(JSON.stringify({ error: 'method not allowed' }));
  }

  try {
    const body = await readBody(req);
    await handleMcpRequest(req, res, body, deps);
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(400, { 'content-type': 'application/json' });
    }
    res.end(JSON.stringify({ error: err instanceof Error ? err.message || 'bad request' : 'bad request' }));
  }
});

server.on('clientError', (_err: unknown, socket: Socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

server.listen(config.port, () => {
  log(`MCP HTTP server listening on :${config.port}/mcp (store: ${config.store})`);
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} received — shutting down`);
  server.close();
  await wa.stop();
  store.close();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err: unknown) => {
  console.error('wa-archive: unhandled rejection:', err);
});
