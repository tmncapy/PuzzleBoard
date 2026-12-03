import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Plugin } from 'vite';

const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};

function serveRootAssetDirs(dirs: string[]): Plugin {
  const rootDir = path.resolve(__dirname);

  const handleStaticRequest = (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void
  ) => {
    const rawUrl = (req.url || '/').split('?')[0];
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawUrl);
    } catch {
      return next();
    }

    const matchedDir = dirs.find(
      (dir) => decodedPath === `/${dir}` || decodedPath.startsWith(`/${dir}/`)
    );
    if (!matchedDir) return next();

    const safeRel = path
      .normalize(decodedPath)
      .replace(/^(\.\.[/\\])+/, '')
      .replace(/^[/\\]+/, '');
    const fullPath = path.resolve(rootDir, safeRel);
    const allowedBase = path.resolve(rootDir, matchedDir);

    if (!fullPath.startsWith(allowedBase + path.sep)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      return next();
    }

    const stat = fs.statSync(fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=3600');

    const range = req.headers.range;
    if (range) {
      const match = /bytes=(\d*)-(\d*)/.exec(range);
      if (match) {
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end = match[2] ? parseInt(match[2], 10) : stat.size - 1;
        if (start >= stat.size || end >= stat.size || start > end) {
          res.statusCode = 416;
          res.setHeader('Content-Range', `bytes */${stat.size}`);
          res.end();
          return;
        }
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
        res.setHeader('Content-Length', String(end - start + 1));
        fs.createReadStream(fullPath, { start, end }).pipe(res);
        return;
      }
    }

    res.statusCode = 200;
    res.setHeader('Content-Length', String(stat.size));
    fs.createReadStream(fullPath).pipe(res);
  };

  return {
    name: 'serve-root-asset-dirs',
    configureServer(server) {
      server.middlewares.use(handleStaticRequest);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handleStaticRequest);
    },
    closeBundle() {
      const distDir = path.resolve(rootDir, 'dist');
      if (!fs.existsSync(distDir)) return;
      for (const dir of dirs) {
        const src = path.resolve(rootDir, dir);
        const dest = path.resolve(distDir, dir);
        if (fs.existsSync(src)) {
          fs.cpSync(src, dest, { recursive: true });
        }
      }
      const syncSrc = path.resolve(rootDir, 'sync.js');
      if (fs.existsSync(syncSrc)) {
        fs.copyFileSync(syncSrc, path.resolve(distDir, 'sync.js'));
      }
    },
  };
}

function gameSyncRelay(): Plugin {
  interface ClientEntry {
    res: ServerResponse;
    room: string;
    role: string;
  }
  const clients = new Set<ClientEntry>();
  const latestStateByRoom = new Map<string, { player?: string; projector?: string }>();

  const handleSyncRequest = (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void
  ) => {
    const fullUrl = new URL(req.url || '/', 'http://localhost');
    const rawUrl = fullUrl.pathname;

    if (rawUrl === '/api/sync/events' && req.method === 'GET') {
      const room = (fullUrl.searchParams.get('room') || '').toUpperCase();
      const role = fullUrl.searchParams.get('role') || '';

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');

      const cached = latestStateByRoom.get(room);
      if (cached) {
        if ((role === 'player' || !role) && cached.player) {
          res.write(`data: ${cached.player}\n\n`);
        }
        if ((role === 'projector' || !role) && cached.projector) {
          res.write(`data: ${cached.projector}\n\n`);
        }
      }

      const entry: ClientEntry = { res, room, role };
      clients.add(entry);

      const keepAlive = setInterval(() => {
        if (!res.writableEnded) {
          res.write(': ping\n\n');
        }
      }, 25000);

      req.on('close', () => {
        clearInterval(keepAlive);
        clients.delete(entry);
      });
      return;
    }

    if (rawUrl === '/api/sync/send' && req.method === 'POST') {
      let body = '';
      let aborted = false;
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
        if (body.length > 131072) {
          aborted = true;
          res.statusCode = 413;
          res.end('Payload Too Large');
          req.destroy();
        }
      });
      req.on('end', () => {
        if (aborted) return;
        try {
          const parsed = JSON.parse(body);
          const serialized = JSON.stringify(parsed);
          const room = String(parsed?._room || '').toUpperCase();
          const payload = parsed?.payload ?? parsed;
          const roomCache = latestStateByRoom.get(room) || {};

          if (payload && payload.type === 'PLAYER_STATE') {
            roomCache.player = serialized;
            latestStateByRoom.set(room, roomCache);
          } else if (payload && (payload.type === 'BOARD_STATE' || payload.type === 'SHOW_BOARD')) {
            roomCache.projector = serialized;
            latestStateByRoom.set(room, roomCache);
          }

          for (const client of clients) {
            if (client.res.writableEnded) continue;
            if (room && client.room && client.room !== room) continue;
            client.res.write(`data: ${serialized}\n\n`);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        } catch {
          res.statusCode = 400;
          res.end('Invalid JSON');
        }
      });
      return;
    }

    next();
  };

  return {
    name: 'game-sync-relay',
    configureServer(server) {
      server.middlewares.use(handleSyncRequest);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handleSyncRequest);
    },
  };
}

export default defineConfig({
  publicDir: false,
  plugins: [serveRootAssetDirs(['Images', 'Sounds']), gameSyncRelay()],
  build: {
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        projector: path.resolve(__dirname, 'projector.html'),
        controller: path.resolve(__dirname, 'controller.html'),
        player: path.resolve(__dirname, 'player.html'),
      },
    },
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    hmr: false,
  },
  preview: {
    host: '0.0.0.0',
    port: 3000,
  },
});
