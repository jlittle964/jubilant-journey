import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { createApp } from '../src/server.js';
import { readRatings } from '../src/sync.js';
import { guid, startFakes } from './fakes.js';

let fake, app, db, base;

async function boot(env = {}) {
  const config = loadConfig({
    PROFILES: 'Alex,Sam', PLEX_URL: `${fake.url}/`, PLEX_TOKEN: 'plex-secret', TAUTULLI_URL: fake.url, TAUTULLI_API_KEY: 'taut-secret',
    TRAKT_API_URL: fake.url, TRAKT_CLIENT_ID: 'id', TRAKT_CLIENT_SECRET: 'secret', TMDB_API_URL: fake.url, ...env,
  });
  db = openDb(':memory:');
  app = createApp(config, db);
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
  await app.sync.run();
}
const get = async (path) => (await fetch(base + path)).json();
const post = async (path, body) => {
  const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, ...(await res.json()) };
};
const state = (profile) => get(`/api/state?profile=${profile}`);
const deckIds = async (profile) => (await state(profile)).deck.cards.map((c) => c.id);
const swipe = (profile, key, choice, round = 1) => post('/api/swipe', { profile, round, movie: guid(key), choice });
const filters = (f) => post('/api/filters', { maxRuntime: null, genres: [], rewatch: true, ...f });

beforeEach(async () => { fake = await startFakes(); });
afterEach(() => { app?.server.closeAllConnections(); app?.server.close(); fake.close(); });

test('reads every page from Plex, merges copies, and fills in full genre lists', async () => {
  await boot();
  await filters({});
  const s = await state(1);
  assert.equal(s.library, 7);
  const film = s.deck.cards.find((c) => c.id === guid(1));
  assert.equal(film.runtime, 104);
  assert.deepEqual(film.genres, ['Drama', 'Mystery', 'Thriller']);
  assert.deepEqual(film.ratings, [{ label: 'IMDb', value: '8.6' }, { label: 'RT audience', value: '91%' }]);
});

test('a match needs both likes', async () => {
  await boot();
  assert.equal((await swipe(1, 2, 'like')).match, false);
  assert.equal((await state(1)).matches.length, 0);
  assert.equal((await swipe(2, 3, 'like')).match, false);
  assert.equal((await swipe(2, 2, 'like')).match, true);
  assert.deepEqual((await state(1)).matches.map((m) => m.id), [guid(2)]);
  assert.equal((await swipe(1, 3, 'pass')).match, false);
  assert.equal((await state(2)).matches.length, 1);
});

test('resending a swipe changes nothing', async () => {
  await boot();
  await swipe(1, 2, 'like');
  await swipe(1, 2, 'pass');
  assert.equal((await swipe(2, 2, 'like')).match, true);
});

test('a movie the other person liked comes up early', async () => {
  await boot();
  await filters({});
  const last = (await deckIds(2)).at(-1);
  await post('/api/swipe', { profile: 1, round: 1, movie: last, choice: 'like' });
  assert.equal((await deckIds(2))[1], last);
});

test('filters by runtime and genre for both people', async () => {
  await boot();
  await filters({ maxRuntime: 100, genres: ['Comedy'] });
  // Film 6 lists Comedy second, which a plain Plex listing would leave out.
  assert.deepEqual((await deckIds(1)).sort(), [guid(2), guid(4), guid(6)]);
  assert.deepEqual(await deckIds(2), await deckIds(1));
  await filters({ maxRuntime: 150 });
  assert.ok(!(await deckIds(1)).includes(guid(7)), 'unknown runtime is left out when there is a limit');
});

test('new to both leaves out what either person has seen', async () => {
  fake.history = [
    { user_id: 22, guid: guid(2), title: 'Paper Lanterns', year: 2021, watched_status: 1, rating_key: 2 },
    { user_id: 22, guid: guid(4), title: 'Second Helping', year: 2023, watched_status: 0.5, rating_key: 4 },
    // From before a library rebuild: old guid, and a rating_key that is film 6 today.
    { user_id: 22, guid: 'com.plexapp.agents.imdb://tt03', title: 'Low Orbit', year: 2016, watched_status: 1, rating_key: 6 },
  ];
  await boot();
  assert.ok(!(await deckIds(1)).includes(guid(1)), 'the Plex owner has seen film 1');
  assert.ok((await deckIds(1)).includes(guid(2)));
  await post('/api/settings', { plexOwner: 1, tautulli: { 2: '22' } });
  await app.sync.run();
  assert.deepEqual((await deckIds(1)).sort(), [4, 5, 6, 7].map(guid));
  await filters({ rewatch: true });
  assert.equal((await deckIds(1)).length, 7);
});

test('watched movies carry our own rating, and comfort movies are marked', async () => {
  await boot();
  await filters({});
  const card = async (key) => (await state(1)).deck.cards.find((c) => c.id === guid(key));
  assert.equal((await card(1)).ourRating, 4.5);
  assert.equal((await card(1)).seen, true);
  assert.equal((await card(3)).ourRating, null, 'rated but not seen by either');
  assert.deepEqual((await card(1)).comfort, []);

  assert.deepEqual((await get('/api/settings')).collections, ['Cosy Films', 'Other']);
  await post('/api/settings', { plexOwner: 1, tautulli: {}, comfort: { 2: 'Cosy Films' } });
  await app.sync.run();
  assert.deepEqual((await card(1)).comfort, [2]);
  assert.deepEqual((await card(2)).comfort, [2]);
  assert.deepEqual((await card(4)).comfort, []);

  await post('/api/settings', { plexOwner: 1, tautulli: {}, comfort: { 2: 'Gone' } });
  await app.sync.run();
  assert.match((await state(1)).sync.errors.comfort, /no collection called "Gone"/);
  assert.deepEqual((await card(1)).comfort, [2], 'a missing collection keeps the last good list');
});

test('opens a database from version 1.0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'movie-night-'));
  const old = openDb(dir);
  old.exec('ALTER TABLE movies DROP COLUMN owner_rating');
  old.close();
  const reopened = openDb(dir);
  assert.ok(reopened.prepare('PRAGMA table_info(movies)').all().some((c) => c.name === 'owner_rating'));
  reopened.close();
  rmSync(dir, { recursive: true });
});

test('seen it marks the movie for later nights, and undo takes that back', async () => {
  await boot();
  await swipe(2, 2, 'seen');
  assert.ok(!(await deckIds(1)).includes(guid(2)));
  const { card } = await post('/api/undo', { profile: 2 });
  assert.equal(card.id, guid(2));
  assert.ok((await deckIds(1)).includes(guid(2)));
  assert.ok((await deckIds(2)).includes(guid(2)));
  assert.equal((await post('/api/undo', { profile: 2 })).card, null);
});

test('a new night clears swipes and refuses ones from the old night', async () => {
  await boot();
  await swipe(1, 2, 'like');
  await swipe(2, 2, 'like');
  assert.equal((await post('/api/round', {})).round, 2);
  const s = await state(1);
  assert.equal(s.matches.length, 0);
  assert.ok(s.deck.cards.some((c) => c.id === guid(2)));
  assert.equal((await swipe(1, 3, 'like', 1)).status, 409);
});

test('Trakt connects with a code, refreshes its token, and reads every page', async () => {
  fake.trakt = [
    { movie: { title: 'x', year: 1, ids: { imdb: 'tt02' } } },
    { movie: { title: 'y', year: 1, ids: { imdb: null, tmdb: 103 } } },
    { movie: { title: 'Not in Plex', year: 2000, ids: { imdb: 'tt99', tmdb: 999 } } },
  ];
  await boot();
  const { code } = await post('/api/trakt/connect', { profile: 2 });
  assert.equal(code, 'ABCD1234');
  assert.equal((await get('/api/settings')).trakt.profiles[2].pending.code, 'ABCD1234');
  fake.approved = true;
  for (let i = 0; i < 100 && !(await get('/api/settings')).trakt.profiles[2].connected; i++) await new Promise((r) => setTimeout(r, 20));
  await app.sync.run();
  assert.equal(fake.refreshes, 1);
  const ids = await deckIds(1);
  assert.ok(!ids.includes(guid(2)) && !ids.includes(guid(3)));
  await post('/api/trakt/disconnect', { profile: 2 });
  assert.ok((await deckIds(1)).includes(guid(2)));
});

test('movies removed from Plex leave the deck, and an outage keeps the last library', async () => {
  await boot();
  fake.films = fake.films.filter((f) => f.key !== 2);
  await app.sync.run();
  assert.equal((await state(1)).library, 6);
  fake.plexDown = true;
  await app.sync.run();
  const s = await state(1);
  assert.equal(s.library, 6);
  assert.match(s.sync.errors.plex, /503/);
});

test('trailers use TMDB when there is a key and a YouTube search when not', async () => {
  await boot();
  const path = `/api/trailer?id=${encodeURIComponent(guid(2))}`;
  assert.equal((await get(path)).url, 'https://www.youtube.com/results?search_query=Paper%20Lanterns%202021%20official%20trailer');
  app.server.close();
  await boot({ TMDB_API_KEY: 'k' });
  assert.equal((await get(path)).url, 'https://www.youtube.com/watch?v=real');
});

test('posters come through the server and no secret reaches the phone', async () => {
  await boot();
  const s = await state(1);
  const res = await fetch(base + s.deck.cards[0].poster);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control'), /immutable/);
  const everything = JSON.stringify([s, await get('/api/settings'), await get('/api/profiles')]);
  assert.doesNotMatch(everything, /secret/);
});

test('refuses bad input', async () => {
  await boot();
  assert.equal((await post('/api/swipe', { profile: 9, round: 1, movie: guid(1), choice: 'like' })).status, 400);
  assert.equal((await post('/api/swipe', { profile: 1, round: 1, movie: 'nope', choice: 'like' })).status, 400);
  assert.equal((await post('/api/filters', { maxRuntime: '90' })).status, 400);
  const form = await fetch(`${base}/api/round`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(form.status, 400);
  assert.equal((await fetch(`${base}/../package.json`)).status, 404);
});

test('starts without Plex details and says what is missing', async () => {
  await boot({ PLEX_TOKEN: '' });
  assert.match((await state(1)).sync.errors.plex, /PLEX_TOKEN/);
  assert.throws(() => loadConfig({ PROFILES: 'Alex' }), /two different names/);
});

test('reads Rotten Tomatoes and IMDb scales', () => {
  assert.deepEqual(readRatings({ rating: 9.4, ratingImage: 'rottentomatoes://image.rating.ripe', audienceRating: 7.25, audienceRatingImage: 'imdb://image.rating' }),
    [{ label: 'RT critics', value: '94%' }, { label: 'IMDb', value: '7.3' }]);
  assert.deepEqual(readRatings({}), []);
});
