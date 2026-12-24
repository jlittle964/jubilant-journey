const trimUrl = (value) => (value || '').trim().replace(/\/+$/, '');

export function loadConfig(env = process.env) {
  const names = (env.PROFILES || 'Player 1,Player 2').split(',').map((n) => n.trim()).filter(Boolean);
  if (names.length !== 2 || names[0] === names[1]) {
    throw new Error('PROFILES must be two different names separated by a comma, for example "Alex,Sam"');
  }
  return {
    port: Number(env.PORT || 8080),
    dataDir: env.DATA_DIR || './data',
    profiles: names.map((name, i) => ({ id: i + 1, name })),
    syncMinutes: Math.max(5, Number(env.SYNC_MINUTES) || 60),
    plex: {
      url: trimUrl(env.PLEX_URL),
      token: (env.PLEX_TOKEN || '').trim(),
      // Library names to use. Empty means every movie library.
      libraries: (env.PLEX_LIBRARIES || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    },
    tautulli: { url: trimUrl(env.TAUTULLI_URL), key: (env.TAUTULLI_API_KEY || '').trim() },
    trakt: {
      url: trimUrl(env.TRAKT_API_URL) || 'https://api.trakt.tv',
      id: (env.TRAKT_CLIENT_ID || '').trim(),
      secret: (env.TRAKT_CLIENT_SECRET || '').trim(),
    },
    tmdbKey: (env.TMDB_API_KEY || '').trim(),
    tmdbUrl: trimUrl(env.TMDB_API_URL) || 'https://api.themoviedb.org',
  };
}
