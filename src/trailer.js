import { getJson } from './sync.js';

/** A direct YouTube link when a TMDB key is set, otherwise a YouTube search that lands on the trailer. */
export async function trailerUrl(movie, config) {
  if (config.tmdbKey && movie.tmdb) {
    try {
      // TMDB issues a short v3 key and a long v4 token. Either one works here.
      const isToken = config.tmdbKey.length > 40;
      const { data } = await getJson('TMDB',
        `${config.tmdbUrl}/3/movie/${encodeURIComponent(movie.tmdb)}/videos${isToken ? '' : `?api_key=${encodeURIComponent(config.tmdbKey)}`}`,
        isToken ? { headers: { Authorization: `Bearer ${config.tmdbKey}` } } : {});
      const videos = data.results.filter((v) => v.site === 'YouTube' && v.type === 'Trailer');
      const best = videos.find((v) => v.official) ?? videos[0];
      if (best) return `https://www.youtube.com/watch?v=${encodeURIComponent(best.key)}`;
    } catch (err) {
      console.error(`Trailer: ${err.message}`);
    }
  }
  const query = `${movie.title} ${movie.year ?? ''} official trailer`.replace(/\s+/g, ' ');
  return `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
}
