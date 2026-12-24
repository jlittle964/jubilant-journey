import { createHash } from 'node:crypto';
import { getSetting, setSetting, transaction } from './db.js';

export const DEFAULT_FILTERS = { maxRuntime: null, genres: [], rewatch: false };
const DECK_SIZE = 12;

export class BadRequest extends Error {}
export class Conflict extends Error {}

export function createGame(db, profiles) {
  const ids = profiles.map((p) => p.id);

  const currentRound = () => db.prepare('SELECT MAX(id) AS id FROM rounds').get().id;
  const filters = () => getSetting(db, 'filters', DEFAULT_FILTERS);

  function checkProfile(profile) {
    if (!ids.includes(profile)) throw new BadRequest('Unknown profile');
  }

  const seenBy = db.prepare('SELECT 1 FROM watched WHERE movie = ? LIMIT 1');
  const comfortOf = db.prepare('SELECT profile FROM comfort WHERE movie = ? ORDER BY profile');

  function toCard(row) {
    const seen = Boolean(seenBy.get(row.id));
    return {
      seen,
      // Plex keeps ratings out of 10 and shows them as five stars.
      ourRating: seen && row.owner_rating ? row.owner_rating / 2 : null,
      comfort: comfortOf.all(row.id).map((r) => r.profile),
      id: row.id,
      title: row.title,
      year: row.year,
      runtime: row.runtime,
      summary: row.summary,
      contentRating: row.content_rating,
      genres: JSON.parse(row.genres),
      ratings: JSON.parse(row.ratings),
      // The thumb path changes when artwork does, so it doubles as a cache key.
      poster: row.thumb
        ? `/api/poster?id=${encodeURIComponent(row.id)}&v=${createHash('sha1').update(row.thumb).digest('hex').slice(0, 8)}`
        : null,
    };
  }

  function eligible(f) {
    const rows = db.prepare(`
      SELECT m.*, EXISTS (SELECT 1 FROM watched w WHERE w.movie = m.id) AS seen
      FROM movies m WHERE m.available = 1`).all();
    return rows.filter((m) => {
      if (!f.rewatch && m.seen) return false;
      // An unknown runtime can't be promised to fit, so a limit leaves it out.
      if (f.maxRuntime && (!m.runtime || m.runtime > f.maxRuntime)) return false;
      if (f.genres.length && !JSON.parse(m.genres).some((g) => f.genres.includes(g))) return false;
      return true;
    });
  }

  /**
   * Both phones get the same shuffled order for a round. Movies the other person
   * already liked are dealt into every second slot, so matches turn up quickly
   * without it being obvious which cards those are.
   */
  function deck(profile) {
    const round = currentRound();
    const mine = new Set(db.prepare('SELECT movie FROM swipes WHERE round = ? AND profile = ?').all(round, profile).map((r) => r.movie));
    const liked = new Set(db.prepare("SELECT movie FROM swipes WHERE round = ? AND profile <> ? AND choice = 'like'").all(round, profile).map((r) => r.movie));
    const order = (id) => createHash('sha1').update(`${round}:${id}`).digest('hex');
    const all = eligible(filters());
    const left = all.filter((m) => !mine.has(m.id))
      .map((m) => [order(m.id), m])
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([, m]) => m);
    const hot = left.filter((m) => liked.has(m.id));
    const rest = left.filter((m) => !liked.has(m.id));
    const cards = [];
    while (cards.length < DECK_SIZE && (hot.length || rest.length)) {
      const fromHot = cards.length % 2 === 1 ? hot.length > 0 : rest.length === 0;
      cards.push((fromHot ? hot : rest).shift());
    }
    return { cards: cards.map(toCard), left: left.length, eligible: all.length };
  }

  function matches() {
    return db.prepare(`
      SELECT m.*, MAX(s.seq) AS matched_at FROM swipes s JOIN movies m ON m.id = s.movie
      WHERE s.round = ? AND s.choice = 'like'
      GROUP BY m.id HAVING COUNT(DISTINCT s.profile) = ? ORDER BY matched_at DESC`)
      .all(currentRound(), ids.length).map(toCard);
  }

  function swipe({ profile, round, movie, choice }) {
    checkProfile(profile);
    if (!['like', 'pass', 'seen'].includes(choice)) throw new BadRequest('Unknown choice');
    if (typeof movie !== 'string' || !db.prepare('SELECT 1 FROM movies WHERE id = ?').get(movie)) throw new BadRequest('Unknown movie');
    if (round !== currentRound()) throw new Conflict('A new night has started');
    return transaction(db, () => {
      // A retry after a dropped connection must not count twice.
      const done = db.prepare('SELECT 1 FROM swipes WHERE round = ? AND profile = ? AND movie = ?').get(round, profile, movie);
      if (!done) {
        const added = choice === 'seen'
          ? db.prepare("INSERT OR IGNORE INTO watched (profile, movie, source) VALUES (?, ?, 'manual')").run(profile, movie).changes
          : 0;
        db.prepare('INSERT INTO swipes (round, profile, movie, choice, added_watched) VALUES (?, ?, ?, ?, ?)')
          .run(round, profile, movie, choice, Number(added));
      }
      const likes = db.prepare("SELECT COUNT(DISTINCT profile) AS n FROM swipes WHERE round = ? AND movie = ? AND choice = 'like'").get(round, movie).n;
      return { match: choice === 'like' && likes === ids.length };
    });
  }

  function undo(profile) {
    checkProfile(profile);
    return transaction(db, () => {
      const last = db.prepare('SELECT * FROM swipes WHERE round = ? AND profile = ? ORDER BY seq DESC LIMIT 1').get(currentRound(), profile);
      if (!last) return { card: null };
      db.prepare('DELETE FROM swipes WHERE seq = ?').run(last.seq);
      if (last.added_watched) {
        db.prepare("DELETE FROM watched WHERE profile = ? AND movie = ? AND source = 'manual'").run(profile, last.movie);
      }
      return { card: toCard(db.prepare('SELECT * FROM movies WHERE id = ?').get(last.movie)) };
    });
  }

  function setFilters(input) {
    const { maxRuntime = null, genres = [], rewatch = false } = input ?? {};
    if (maxRuntime !== null && !(Number.isInteger(maxRuntime) && maxRuntime > 0)) throw new BadRequest('Bad runtime');
    if (!Array.isArray(genres) || !genres.every((g) => typeof g === 'string')) throw new BadRequest('Bad genres');
    if (typeof rewatch !== 'boolean') throw new BadRequest('Bad rewatch choice');
    const value = { maxRuntime, genres: [...new Set(genres)], rewatch };
    setSetting(db, 'filters', value);
    return value;
  }

  function newRound() {
    db.exec('INSERT INTO rounds DEFAULT VALUES');
    return currentRound();
  }

  function genres() {
    return db.prepare(`
      SELECT g.value AS name, COUNT(*) AS n FROM movies m, json_each(m.genres) g
      WHERE m.available = 1 GROUP BY g.value ORDER BY n DESC, name`).all().map((r) => r.name);
  }

  function state(profile) {
    checkProfile(profile);
    return {
      round: currentRound(),
      filters: filters(),
      genres: genres(),
      deck: deck(profile),
      matches: matches(),
      library: db.prepare('SELECT COUNT(*) AS n FROM movies WHERE available = 1').get().n,
    };
  }

  return { state, swipe, undo, setFilters, newRound };
}
