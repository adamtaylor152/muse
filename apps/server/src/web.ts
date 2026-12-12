import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain',
};

/**
 * Static files for the web app. Routing is hash-based, so every page is index.html; hashed assets cache forever.
 * ponytail: no compression; put a reverse proxy in front if that matters.
 */
export function serveWeb(app: FastifyInstance, dir: string) {
  app.get('/*', async (req, reply) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(req.url.split('?')[0]!);
    } catch {
      return reply.code(400).send({ error: 'Malformed URL encoding' });
    }
    const rel = decoded.replace(/^\/+/, '') || 'index.html';
    if (rel.startsWith('api/')) return reply.code(404).send({ error: 'Not found' });
    const path = normalize(join(dir, rel));
    if (path !== dir && !path.startsWith(dir + sep)) return reply.code(404).send();
    const s = await stat(path).catch(() => undefined);
    const file = s?.isFile() ? path : join(dir, 'index.html');
    reply.header('content-type', TYPES[extname(file)] ?? 'application/octet-stream');
    reply.header('cache-control', rel.startsWith('assets/') && s?.isFile() ? 'public, max-age=31536000, immutable' : 'no-cache');
    if (rel === 'sw.js') reply.header('service-worker-allowed', './');
    return reply.send(createReadStream(file));
  });
}
