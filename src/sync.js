import { getSetting, setSetting, transaction } from './db.js';

const PAGE = 500;
const TIMEOUT = 30_000;

/** Fetch JSON. Errors name the service only: URLs here can carry API keys. */
export async function getJson(service, url, options = {}) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT), ...options });
  } catch (err) {
    throw new Error(`Can't reach ${service} (${err.cause?.code || err.name})`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    const err = new Error(res.status === 401 ? `${service} refused the sign-in (401)` : `${service} answered with an error (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return { data: await res.json(), headers: res.headers };
}

export const plexHeaders = (config) => ({
  'X-Plex-Token': config.plex.token,
  'X-Plex-Client-Identifier': 'movie-night-picker',
  'X-Plex-Product': 'Movie Night Picker',
});

const RATING_SOURCES = [
  ['rottentomatoes://image.rating.ripe', 'RT critics', 'percent'],
  ['rottentomatoes://image.rating.rotten', 'RT critics', 'percent'],
  ['rottentomatoes://image.rating.upright', 'RT audience', 'percent'],
  ['rottentomatoes://image.rating.spilled', 'RT audience', 'percent'],
  ['imdb://', 'IMDb', 'ten'],
  ['themoviedb://', 'TMDB', 'ten'],
];

export function readRatings(item) {
  const found = [
    { image: item.ratingImage, value: item.rating },
    { image: item.audienceRatingImage, value: item.audienceRating },
    ...(Array.isArray(item.Rating) ? item.Rating : []),
  ];
  const out = new Map();
  for (const { image, value } of found) {
    if (!(Number(value) > 0)) continue;
    const source = RATING_SOURCES.find(([prefix]) => image?.startsWith(prefix));
    const [, label, scale] = source ?? [null, 'Plex', 'ten'];
    if (!out.has(label)) {
      out.set(label, { label, value: scale === 'percent' ? `${Math.round(value * 10)}%` : Number(value).toFixed(1) });
    }
  }
  return [...out.values()];
}

const titleKey = (title, year) => `${String(title).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')}|${year ?? ''}`;

export function createSync(db, config, onChange = () => {}) {
  const status = { running: false, lastSync: getSetting(db, 'lastSync'), errors: {} };
  let queued = null;

  const plexConfigured = () => Boolean(config.plex.url && config.plex.token);
  const tautulliConfigured = () => Boolean(config.tautulli.url && config.tautulli.key);
  const traktConfigured = () => Boolean(config.trakt.id && config.trakt.secret);

  /** Plex account watch marks belong to the server owner. The first profile, unless changed. */
  const sources = () => getSetting(db, 'sources', { plexOwner: config.profiles[0].id, tautulli: {} });

  /** Collection names can hold invisible characters that Plex's own editor leaves behind. */
  const cleanName = (name) => name.replace(/\p{Cf}/gu, '').trim();

  async function plexGet(path, params = {}) {
    const url = `${config.plex.url}${path}?${new URLSearchParams(params)}`;
    const { data } = await getJson('Plex', url, { headers: { ...plexHeaders(config), Accept: 'application/json' } });
    return data.MediaContainer ?? {};
  }

  async function plexAll(section, params = {}) {
    const items = [];
    for (;;) {
      const page = await plexGet(`/library/sections/${section}/all`, {
        type: 1, includeGuids: 1, ...params, 'X-Plex-Container-Start': items.length, 'X-Plex-Container-Size': PAGE,
      });
      const batch = page.Metadata ?? [];
      items.push(...batch);
      if (!batch.length || items.length >= (page.totalSize ?? page.size ?? 0)) return items;
    }
  }

  async function movieSections() {
    return ((await plexGet('/library/sections')).Directory ?? []).filter((s) => s.type === 'movie'
      && (!config.plex.libraries.length || config.plex.libraries.includes(s.title.toLowerCase())));
  }

  async function collections() {
    const lists = await Promise.all((await movieSections()).map((s) => plexGet(`/library/sections/${s.key}/collections`)));
    return lists.flatMap((l) => l.Metadata ?? []).map((c) => ({ key: c.ratingKey, name: cleanName(c.title) }));
  }

  /** Each person can name a Plex collection of their comfort movies. */
  async function syncComfort() {
    const chosen = Object.entries(sources().comfort ?? {});
    const all = chosen.length ? await collections() : [];
    const rows = [];
    for (const [profile, name] of chosen) {
      const found = all.filter((c) => c.name === name);
      if (!found.length) throw new Error(`Plex has no collection called "${name}"`);
      for (const { key } of found) {
        const items = (await plexGet(`/library/collections/${key}/children`)).Metadata ?? [];
        rows.push(...items.map((m) => [Number(profile), m.guid || `plex-item://${m.ratingKey}`]));
      }
    }
    transaction(db, () => {
      db.exec('DELETE FROM comfort');
      const add = db.prepare('INSERT OR IGNORE INTO comfort (profile, movie) VALUES (?, ?)');
      for (const row of rows) add.run(...row);
    });
  }

  async function syncPlex() {
    const sections = await movieSections();
    if (!sections.length) throw new Error('No matching movie library found in Plex');

    const movies = new Map();
    for (const section of sections) {
      const byKey = new Map();
      for (const item of await plexAll(section.key)) {
        const guid = (prefix) => item.Guid?.find((g) => g.id.startsWith(prefix))?.id.slice(prefix.length) ?? null;
        const id = item.guid || `plex-item://${item.ratingKey}`;
        // The same film in two libraries (say HD and 4K) is one card.
        const movie = movies.get(id) ?? {
          id,
          ratingKey: String(item.ratingKey),
          title: item.title,
          year: item.year ?? null,
          runtime: item.duration ? Math.round(item.duration / 60_000) : null,
          summary: item.summary ?? '',
          contentRating: item.contentRating ?? null,
          thumb: item.thumb ?? null,
          ratings: readRatings(item),
          imdb: guid('imdb://'),
          tmdb: guid('tmdb://'),
          watched: 0,
          ownerRating: null,
          genres: new Set((item.Genre ?? []).map((g) => g.tag)),
        };
        if (item.viewCount > 0) movie.watched = 1;
        movie.ownerRating ??= item.userRating || null;
        movies.set(id, movie);
        byKey.set(String(item.ratingKey), movie);
      }
      // Plex shortens the genre list on each movie in a listing, so ask per genre.
      for (const genre of (await plexGet(`/library/sections/${section.key}/genre`, { type: 1 })).Directory ?? []) {
        for (const item of await plexAll(section.key, { genre: genre.key })) {
          byKey.get(String(item.ratingKey))?.genres.add(genre.title);
        }
      }
    }

    transaction(db, () => {
      db.exec('UPDATE movies SET available = 0');
      const save = db.prepare(`
        INSERT INTO movies (id, rating_key, title, year, runtime, summary, content_rating, thumb, genres, ratings, imdb, tmdb, owner_watched, owner_rating, available)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT (id) DO UPDATE SET rating_key = excluded.rating_key, title = excluded.title, year = excluded.year,
          runtime = excluded.runtime, summary = excluded.summary, content_rating = excluded.content_rating,
          thumb = excluded.thumb, genres = excluded.genres, ratings = excluded.ratings, imdb = excluded.imdb,
          tmdb = excluded.tmdb, owner_watched = excluded.owner_watched,
          owner_rating = excluded.owner_rating, available = 1`);
      for (const m of movies.values()) {
        save.run(m.id, m.ratingKey, m.title, m.year, m.runtime, m.summary, m.contentRating, m.thumb,
          JSON.stringify([...m.genres].sort()), JSON.stringify(m.ratings), m.imdb, m.tmdb, m.watched, m.ownerRating);
      }
    });
  }

  function saveWatched(profile, source, movieIds) {
    transaction(db, () => {
      db.prepare('DELETE FROM watched WHERE profile = ? AND source = ?').run(profile, source);
      const add = db.prepare('INSERT OR IGNORE INTO watched (profile, movie, source) VALUES (?, ?, ?)');
      for (const id of movieIds) add.run(profile, id, source);
    });
  }

  function applyPlexOwner() {
    const owner = sources().plexOwner;
    const ids = db.prepare('SELECT id FROM movies WHERE owner_watched = 1').all().map((r) => r.id);
    for (const { id } of config.profiles) saveWatched(id, 'plex', id === owner ? ids : []);
  }

  async function tautulli(cmd, params = {}) {
    const url = `${config.tautulli.url}/api/v2?${new URLSearchParams({ apikey: config.tautulli.key, cmd, ...params })}`;
    const { data } = await getJson('Tautulli', url);
    if (data.response?.result !== 'success') throw new Error('Tautulli refused the request. Check the API key.');
    return data.response.data;
  }

  async function syncTautulli(profile, userId) {
    const ids = new Set(db.prepare('SELECT id FROM movies').all().map((r) => r.id));
    const byTitle = new Map(db.prepare('SELECT id, title, year FROM movies').all().map((m) => [titleKey(m.title, m.year), m.id]));
    const seen = new Set();
    for (let start = 0; ;) {
      const page = await tautulli('get_history', { user_id: userId, media_type: 'movie', grouping: 1, start, length: PAGE });
      for (const row of page.data) {
        if (Number(row.watched_status) !== 1) continue;
        // Never match on Tautulli's rating_key: Plex reuses numbers after a library rebuild.
        const id = ids.has(row.guid) ? row.guid : byTitle.get(titleKey(row.title, row.year));
        if (id) seen.add(id);
      }
      start += page.data.length;
      if (!page.data.length || start >= page.recordsFiltered) break;
    }
    saveWatched(profile, 'tautulli', seen);
  }

  const traktHeaders = (token) => ({
    'Content-Type': 'application/json',
    'User-Agent': 'movie-night-picker/1.0',
    'trakt-api-version': '2',
    'trakt-api-key': config.trakt.id,
    ...(token && { Authorization: `Bearer ${token}` }),
  });

  const traktPost = (path, body) => getJson('Trakt', `${config.trakt.url}${path}`, {
    method: 'POST', headers: traktHeaders(), body: JSON.stringify(body),
  });

  const saveTrakt = (profile, t) => setSetting(db, `trakt:${profile}`, {
    access: t.access_token, refresh: t.refresh_token, expires: Date.now() + t.expires_in * 1000,
  });

  async function traktToken(profile) {
    const saved = getSetting(db, `trakt:${profile}`);
    if (!saved) return null;
    if (saved.expires > Date.now() + 10 * 60_000) return saved.access;
    try {
      const { data } = await traktPost('/oauth/token', {
        refresh_token: saved.refresh, client_id: config.trakt.id, client_secret: config.trakt.secret,
        redirect_uri: 'urn:ietf:wg:oauth:2.0:oob', grant_type: 'refresh_token',
      });
      saveTrakt(profile, data);
      return data.access_token;
    } catch (err) {
      if (err.status === 400 || err.status === 401) throw new Error('Trakt needs to be connected again');
      throw err;
    }
  }

  async function syncTrakt(profile) {
    const token = await traktToken(profile);
    if (!token) return;
    const rows = db.prepare('SELECT id, title, year, imdb, tmdb FROM movies').all();
    const byImdb = new Map(rows.filter((m) => m.imdb).map((m) => [m.imdb, m.id]));
    const byTmdb = new Map(rows.filter((m) => m.tmdb).map((m) => [m.tmdb, m.id]));
    const byTitle = new Map(rows.filter((m) => !m.imdb && !m.tmdb).map((m) => [titleKey(m.title, m.year), m.id]));
    const seen = new Set();
    for (let page = 1; ; page++) {
      const { data, headers } = await getJson('Trakt', `${config.trakt.url}/sync/watched/movies?page=${page}&limit=250`, { headers: traktHeaders(token) });
      for (const { movie } of data) {
        const id = byImdb.get(movie.ids?.imdb) ?? byTmdb.get(String(movie.ids?.tmdb)) ?? byTitle.get(titleKey(movie.title, movie.year));
        if (id) seen.add(id);
      }
      if (!data.length || page >= Number(headers.get('x-pagination-page-count') || 1)) break;
    }
    saveWatched(profile, 'trakt', seen);
  }

  async function runOnce() {
    const errors = {};
    // One source failing keeps its last good data and doesn't stop the others.
    const attempt = async (name, fn) => {
      try { await fn(); } catch (err) { errors[name] = err.message; console.error(`Sync: ${err.message}`); }
    };
    if (plexConfigured()) {
      await attempt('plex', syncPlex);
      if (!errors.plex) await attempt('comfort', syncComfort);
    } else errors.plex = 'Set PLEX_URL and PLEX_TOKEN on the container';
    applyPlexOwner();
    for (const { id } of config.profiles) {
      const user = sources().tautulli[id];
      if (!user) saveWatched(id, 'tautulli', []);
      else if (tautulliConfigured()) await attempt(`tautulli:${id}`, () => syncTautulli(id, user));
      if (traktConfigured()) await attempt(`trakt:${id}`, () => syncTrakt(id));
    }
    status.errors = errors;
    if (!errors.plex) {
      status.lastSync = new Date().toISOString();
      setSetting(db, 'lastSync', status.lastSync);
    }
  }

  /** Runs one sync at a time. A call during a run queues exactly one more. */
  function run() {
    if (status.running) {
      queued ??= status.promise.then(() => { queued = null; return run(); });
      return queued;
    }
    status.running = true;
    onChange();
    status.promise = runOnce()
      .catch((err) => { status.errors = { plex: err.message }; console.error(err); })
      .finally(() => { status.running = false; onChange(); });
    return status.promise;
  }

  // Trakt's device sign-in: show a code here, approve it on trakt.tv, poll until done.
  const pending = new Map();

  async function connectTrakt(profile) {
    if (!traktConfigured()) throw new Error('Trakt is not set up on the container');
    clearTimeout(pending.get(profile)?.timer);
    const { data } = await traktPost('/oauth/device/code', { client_id: config.trakt.id });
    const flow = { code: data.user_code, url: data.verification_url, until: Date.now() + data.expires_in * 1000 };
    let wait = data.interval * 1000;
    const poll = async () => {
      if (pending.get(profile) !== flow) return;
      try {
        const res = await traktPost('/oauth/device/token', {
          code: data.device_code, client_id: config.trakt.id, client_secret: config.trakt.secret,
        });
        if (pending.get(profile) !== flow) return;
        saveTrakt(profile, res.data);
        pending.delete(profile);
        run();
        return;
      } catch (err) {
        // 400 means not approved yet, 429 means slow down. No status is a network blip.
        if (err.status === 429) wait += 1000;
        if ((err.status && ![400, 429].includes(err.status)) || Date.now() > flow.until) {
          if (pending.get(profile) === flow) pending.delete(profile);
          onChange();
          return;
        }
      }
      flow.timer = setTimeout(poll, wait);
      flow.timer.unref();
    };
    pending.set(profile, flow);
    flow.timer = setTimeout(poll, wait);
    flow.timer.unref();
    return { code: flow.code, url: flow.url };
  }

  function disconnectTrakt(profile) {
    clearTimeout(pending.get(profile)?.timer);
    pending.delete(profile);
    setSetting(db, `trakt:${profile}`, null);
    saveWatched(profile, 'trakt', []);
  }

  async function settings() {
    let users = [];
    let tautulliError = null;
    if (tautulliConfigured()) {
      try {
        users = (await tautulli('get_users')).filter((u) => u.is_active !== 0 && Number(u.user_id) !== 0)
          .map((u) => ({ id: String(u.user_id), name: u.friendly_name || u.username }));
      } catch (err) { tautulliError = err.message; }
    }
    // Without Plex the picker just keeps showing the saved choice.
    const names = plexConfigured() ? await collections().then((all) => all.map((c) => c.name), () => []) : [];
    const count = db.prepare('SELECT COUNT(DISTINCT movie) AS n FROM watched WHERE profile = ?');
    return {
      sources: sources(),
      collections: [...new Set([...names, ...Object.values(sources().comfort ?? {})])].sort((a, b) => a.localeCompare(b)),
      tautulli: { configured: tautulliConfigured(), users, error: tautulliError },
      trakt: {
        configured: traktConfigured(),
        profiles: Object.fromEntries(config.profiles.map(({ id }) => {
          const flow = pending.get(id);
          return [id, { connected: Boolean(getSetting(db, `trakt:${id}`)), pending: flow ? { code: flow.code, url: flow.url } : null }];
        })),
      },
      watched: Object.fromEntries(config.profiles.map(({ id }) => [id, count.get(id).n])),
      sync: publicStatus(),
    };
  }

  function setSources({ plexOwner, tautulli: users = {}, comfort = {} }) {
    const valid = config.profiles.map((p) => p.id);
    setSetting(db, 'sources', {
      plexOwner: valid.includes(plexOwner) ? plexOwner : null,
      tautulli: Object.fromEntries(valid.filter((id) => /^\d+$/.test(users[id] ?? '')).map((id) => [id, users[id]])),
      comfort: Object.fromEntries(valid.filter((id) => typeof comfort[id] === 'string' && comfort[id]).map((id) => [id, comfort[id].slice(0, 200)])),
    });
  }

  const publicStatus = () => ({ running: status.running, lastSync: status.lastSync, errors: status.errors });

  return { run, settings, setSources, connectTrakt, disconnectTrakt, status: publicStatus };
}
