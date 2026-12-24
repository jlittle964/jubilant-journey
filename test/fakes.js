import { createServer } from 'node:http';

const COLORS = ['#22577a', '#7a2f3b', '#386641', '#6d597a', '#9c5b1c', '#30475e'];

export const FILMS = [
  { key: 1, title: 'The Long Harbour', year: 2019, min: 104, genres: ['Drama', 'Mystery', 'Thriller'], rt: 9.1, imdbId: 'tt01', tmdbId: '101', viewCount: 1, stars: 9 },
  { key: 2, title: 'Paper Lanterns', year: 2021, min: 88, genres: ['Comedy', 'Romance'], rt: 7.4, imdbId: 'tt02', tmdbId: '102' },
  { key: 3, title: 'Low Orbit', year: 2016, min: 131, genres: ['Science Fiction', 'Adventure'], rt: 8.6, stars: 6, imdbId: 'tt03', tmdbId: '103' },
  { key: 4, title: 'Second Helping', year: 2023, min: 97, genres: ['Comedy'], rt: 6.8, imdbId: 'tt04', tmdbId: '104' },
  { key: 5, title: 'The Cartographer of Everything and Its Several Edges', year: 2011, min: 156, genres: ['Adventure', 'Drama'], rt: 8.9, imdbId: 'tt05', tmdbId: '105' },
  { key: 6, title: 'Night Bus', year: 2008, min: 91, genres: ['Thriller', 'Comedy'], rt: 7.9, imdbId: 'tt06', tmdbId: '106' },
  { key: 7, title: 'Untimed', year: 1974, min: null, genres: ['Drama'], rt: null, imdbId: 'tt07', tmdbId: '107' },
];
export const guid = (key) => `plex://movie/${key}`;

/** One small server standing in for Plex, Tautulli, Trakt and TMDB. */
export async function startFakes() {
  const fake = { films: structuredClone(FILMS), history: [], trakt: [], requests: [], approved: false, refreshes: 0, plexDown: false };
  const plexItem = (f) => ({
    ratingKey: String(f.key), guid: guid(f.key), title: f.title, year: f.year, duration: f.min ? f.min * 60_000 : undefined,
    summary: `A story called ${f.title}.`, contentRating: 'PG-13', thumb: `/library/metadata/${f.key}/thumb/1`,
    // Real Plex listings shorten this list too.
    Genre: f.genres.slice(0, 1).map((tag) => ({ tag })),
    Guid: [{ id: `imdb://${f.imdbId}` }, { id: `tmdb://${f.tmdbId}` }],
    viewCount: f.viewCount, userRating: f.stars,
    ...(f.rt && { audienceRating: f.rt, audienceRatingImage: 'rottentomatoes://image.rating.upright', rating: f.rt - 0.5, ratingImage: 'imdb://image.rating' }),
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const q = url.searchParams;
    fake.requests.push({ path: url.pathname, query: q, headers: req.headers });
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : {};
    const json = (data, headers = {}, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(data)); };

    if (url.pathname.startsWith('/library') || url.pathname.startsWith('/photo')) {
      if (fake.plexDown) return json({}, {}, 503);
      if (req.headers['x-plex-token'] !== 'plex-secret') return json({}, {}, 401);
    }
    if (url.pathname === '/library/sections') {
      return json({ MediaContainer: { Directory: [{ key: '1', type: 'movie', title: 'Movies' }, { key: '2', type: 'show', title: 'TV' }, { key: '3', type: 'movie', title: '4K' }] } });
    }
    if (/^\/library\/sections\/\d\/collections$/.test(url.pathname)) {
      // Real names can start with an invisible left-to-right mark.
      return json({ MediaContainer: url.pathname.includes('/1/') ? { Metadata: [{ ratingKey: '70', title: '\u200eCosy Films' }, { ratingKey: '71', title: 'Other' }] } : {} });
    }
    if (url.pathname === '/library/collections/70/children') {
      return json({ MediaContainer: { Metadata: fake.films.filter((f) => [1, 2].includes(f.key)).map(plexItem) } });
    }
    if (/^\/library\/sections\/\d\/genre$/.test(url.pathname)) {
      const names = [...new Set(fake.films.flatMap((f) => f.genres))];
      return json({ MediaContainer: { Directory: names.map((title) => ({ key: encodeURIComponent(title), title })) } });
    }
    const all = url.pathname.match(/^\/library\/sections\/(\d)\/all$/);
    if (all) {
      const genre = q.get('genre') && decodeURIComponent(q.get('genre'));
      // The 4K library holds a second copy of film 3 under another ratingKey.
      const source = all[1] === '3' ? fake.films.filter((f) => f.key === 3).map((f) => ({ ...plexItem(f), ratingKey: '903', genres: f.genres })) : fake.films.map((f) => ({ ...plexItem(f), genres: f.genres }));
      const items = source.filter((f) => !genre || f.genres.includes(genre)).map(({ genres, ...f }) => f);
      const start = Number(q.get('X-Plex-Container-Start'));
      const page = items.slice(start, start + 3); // smaller pages than asked for
      return json({ MediaContainer: { size: page.length, totalSize: items.length, Metadata: page } });
    }
    if (url.pathname === '/photo/:/transcode') {
      const film = fake.films.find((f) => q.get('url').includes(`/metadata/${f.key}/`));
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      const c = COLORS[film.key % COLORS.length];
      return res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1200"><rect width="800" height="1200" fill="${c}"/><circle cx="${250 + film.key * 40}" cy="480" r="230" fill="#fff" opacity=".22"/><rect y="760" width="800" height="440" fill="#000" opacity=".28"/></svg>`);
    }
    if (url.pathname === '/api/v2') {
      if (q.get('apikey') !== 'taut-secret') return json({ response: { result: 'error' } });
      if (q.get('cmd') === 'get_users') {
        return json({ response: { result: 'success', data: [{ user_id: 0, username: 'Local' }, { user_id: 11, username: 'one' }, { user_id: 22, username: 'two', friendly_name: 'Two' }] } });
      }
      const rows = fake.history.filter((h) => String(h.user_id) === q.get('user_id'));
      const start = Number(q.get('start'));
      return json({ response: { result: 'success', data: { recordsFiltered: rows.length, data: rows.slice(start, start + 2) } } });
    }
    if (url.pathname === '/oauth/device/code') return json({ device_code: 'dev', user_code: 'ABCD1234', verification_url: 'https://trakt.tv/activate', expires_in: 600, interval: 0.02 });
    if (url.pathname === '/oauth/device/token') {
      return fake.approved ? json({ access_token: 'first', refresh_token: 'r1', expires_in: 1 }) : json({}, {}, 400);
    }
    if (url.pathname === '/oauth/token') {
      if (body.refresh_token !== 'r1') return json({}, {}, 400);
      fake.refreshes++;
      return json({ access_token: 'second', refresh_token: 'r2', expires_in: 86_400 });
    }
    if (url.pathname === '/sync/watched/movies') {
      if (req.headers.authorization !== 'Bearer second') return json({}, {}, 401);
      const page = Number(q.get('page'));
      return json(fake.trakt.slice(page - 1, page), { 'X-Pagination-Page-Count': String(fake.trakt.length || 1) });
    }
    if (/^\/3\/movie\/\d+\/videos$/.test(url.pathname)) {
      return json({ results: [{ site: 'YouTube', type: 'Clip', key: 'clip' }, { site: 'YouTube', type: 'Trailer', key: 'fan' }, { site: 'YouTube', type: 'Trailer', key: 'real', official: true }] });
    }
    json({}, {}, 404);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${server.address().port}`;
  fake.close = () => { server.closeAllConnections(); server.close(); };
  return fake;
}
