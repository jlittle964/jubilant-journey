import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { BadRequest, Conflict, createGame } from './game.js';
import { createSync, plexHeaders } from './sync.js';
import { trailerUrl } from './trailer.js';

const PUBLIC = new URL('../public/', import.meta.url);
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon-180.png': ['icon-180.png', 'image/png'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/font.woff2': ['font.woff2', 'font/woff2'],
};

export function createApp(config, db) {
  const game = createGame(db, config.profiles);
  const clients = new Set();
  const broadcast = (type) => { for (const res of clients) res.write(`event: ${type}\ndata: {}\n\n`); };
  const sync = createSync(db, config, () => broadcast('change'));

  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  async function readBody(req) {
    // Requiring JSON also stops other websites posting here from a visitor's browser.
    if (!req.headers['content-type']?.startsWith('application/json')) throw new BadRequest('Send JSON');
    let text = '';
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 20_000) throw new BadRequest('Too large');
    }
    let body;
    try { body = JSON.parse(text); } catch { throw new BadRequest('Bad JSON'); }
    if (!body || typeof body !== 'object') throw new BadRequest('Bad JSON');
    return body;
  }

  const getMovie = (id) => {
    const movie = db.prepare('SELECT * FROM movies WHERE id = ?').get(id ?? '');
    if (!movie) throw new BadRequest('Unknown movie');
    return movie;
  };
  const getProfile = (id) => {
    if (!config.profiles.some((p) => p.id === id)) throw new BadRequest('Unknown profile');
    return id;
  };

  const routes = {
    'GET /api/profiles': async (req, res) => send(res, 200, config.profiles),
    'GET /api/state': async (req, res, query) => {
      send(res, 200, { ...game.state(Number(query.get('profile'))), sync: sync.status() });
    },
    'POST /api/swipe': async (req, res) => {
      const result = game.swipe(await readBody(req));
      if (result.match) broadcast('change');
      send(res, 200, result);
    },
    'POST /api/undo': async (req, res) => {
      const result = game.undo((await readBody(req)).profile);
      broadcast('change');
      send(res, 200, result);
    },
    'POST /api/filters': async (req, res) => {
      const filters = game.setFilters(await readBody(req));
      broadcast('change');
      send(res, 200, filters);
    },
    'POST /api/round': async (req, res) => {
      await readBody(req);
      const round = game.newRound();
      broadcast('change');
      send(res, 200, { round });
    },
    'GET /api/settings': async (req, res) => send(res, 200, await sync.settings()),
    'POST /api/settings': async (req, res) => {
      sync.setSources(await readBody(req));
      sync.run();
      send(res, 200, {});
    },
    'POST /api/sync': async (req, res) => {
      await readBody(req);
      sync.run();
      send(res, 202, {});
    },
    'POST /api/trakt/connect': async (req, res) => {
      const profile = getProfile((await readBody(req)).profile);
      try {
        send(res, 200, await sync.connectTrakt(profile));
      } catch (err) {
        send(res, 502, { error: err.message });
      }
    },
    'POST /api/trakt/disconnect': async (req, res) => {
      sync.disconnectTrakt(getProfile((await readBody(req)).profile));
      broadcast('change');
      send(res, 200, {});
    },
    'GET /api/trailer': async (req, res, query) => send(res, 200, { url: await trailerUrl(getMovie(query.get('id')), config) }),
    'GET /api/poster': async (req, res, query) => {
      const { thumb } = getMovie(query.get('id'));
      if (!thumb) throw new BadRequest('No poster');
      const params = new URLSearchParams({ url: thumb, width: 800, height: 1200, minSize: 1, upscale: 1 });
      let image;
      try {
        image = await fetch(`${config.plex.url}/photo/:/transcode?${params}`, { headers: plexHeaders(config), signal: AbortSignal.timeout(20_000) });
      } catch { /* reported below */ }
      if (!image?.ok) return send(res, 502, { error: 'Plex did not return the poster' });
      res.writeHead(200, {
        'Content-Type': image.headers.get('content-type') || 'image/jpeg',
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      await pipeline(Readable.fromWeb(image.body), res);
    },
    'GET /api/events': async (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      res.write('retry: 2000\n\n');
      clients.add(res);
      const beat = setInterval(() => res.write(': ping\n\n'), 25_000);
      res.on('close', () => { clearInterval(beat); clients.delete(res); });
    },
    'GET /health': async (req, res) => send(res, 200, { ok: true }),
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      const file = req.method === 'GET' && Object.hasOwn(STATIC, url.pathname) && STATIC[url.pathname];
      if (file) {
        const body = await readFile(new URL(file[0], PUBLIC));
        res.writeHead(200, { 'Content-Type': file[1], 'Cache-Control': 'no-cache' });
        return res.end(body);
      }
      const key = `${req.method} ${url.pathname}`;
      if (!Object.hasOwn(routes, key)) return send(res, 404, { error: 'Not found' });
      await routes[key](req, res, url.searchParams);
    } catch (err) {
      if (res.headersSent) return res.destroy();
      if (err instanceof BadRequest) return send(res, 400, { error: err.message });
      if (err instanceof Conflict) return send(res, 409, { error: err.message });
      console.error(err);
      send(res, 500, { error: 'Something went wrong on the server' });
    }
  });

  return { server, sync };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const { server, sync } = createApp(config, openDb(config.dataDir));
  server.listen(config.port, () => console.log(`Movie night picker is on port ${config.port}`));
  sync.run();
  setInterval(() => sync.run(), config.syncMinutes * 60_000);
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
}
