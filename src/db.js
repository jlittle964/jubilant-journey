import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS movies (
    id TEXT PRIMARY KEY,            -- Plex guid: survives a library rebuild, unlike ratingKey
    rating_key TEXT NOT NULL,
    title TEXT NOT NULL,
    year INTEGER,
    runtime INTEGER,                -- minutes
    summary TEXT,
    content_rating TEXT,
    thumb TEXT,
    genres TEXT NOT NULL DEFAULT '[]',
    ratings TEXT NOT NULL DEFAULT '[]',
    imdb TEXT,
    tmdb TEXT,
    owner_watched INTEGER NOT NULL DEFAULT 0,
    owner_rating REAL,              -- the Plex owner's own rating, out of 10
    available INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS watched (
    profile INTEGER NOT NULL,
    movie TEXT NOT NULL,
    source TEXT NOT NULL,           -- plex, tautulli, trakt or manual
    PRIMARY KEY (profile, movie, source)
  );
  CREATE TABLE IF NOT EXISTS comfort (
    profile INTEGER NOT NULL,
    movie TEXT NOT NULL,
    PRIMARY KEY (profile, movie)
  );
  CREATE TABLE IF NOT EXISTS rounds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS swipes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    round INTEGER NOT NULL,
    profile INTEGER NOT NULL,
    movie TEXT NOT NULL,
    choice TEXT NOT NULL,           -- like, pass or seen
    added_watched INTEGER NOT NULL DEFAULT 0,
    UNIQUE (round, profile, movie)
  );
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export function openDb(dataDir) {
  let db;
  if (dataDir === ':memory:') {
    db = new DatabaseSync(':memory:');
  } else {
    mkdirSync(dataDir, { recursive: true });
    db = new DatabaseSync(join(dataDir, 'movie-night.db'));
    db.exec('PRAGMA journal_mode = WAL');
  }
  db.exec(SCHEMA);
  // Databases made before 1.1 lack this column.
  if (!db.prepare('PRAGMA table_info(movies)').all().some((c) => c.name === 'owner_rating')) {
    db.exec('ALTER TABLE movies ADD COLUMN owner_rating REAL');
  }
  if (!db.prepare('SELECT 1 FROM rounds LIMIT 1').get()) db.exec('INSERT INTO rounds DEFAULT VALUES');
  return db;
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
}

export function setSetting(db, key, value) {
  if (value === null || value === undefined) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  } else {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }
}
