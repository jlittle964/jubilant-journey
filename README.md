# Movie night picker

Two people swipe through the movies in a Plex library on their phones. When both like one, it's a match and both phones light up.

- A web page you add to your home screen. No app store, no accounts.
- Two profiles, no passwords. **Keep it on your home network or VPN**: anyone who can open the page can use it.
- Tonight's filters (longest runtime, genre, new to both or rewatch OK) are shared by both phones.
- Swipes last until someone taps **Start a new night** on the matches screen, so you can swipe at different times of day.

## Install on Unraid

1. In the Unraid terminal, fetch the template:
   ```
   wget -O /boot/config/plugins/dockerMan/templates-user/my-movie-night.xml https://raw.githubusercontent.com/jlittle964/jubilant-journey/main/unraid/movie-night.xml
   ```
2. **Docker > Add Container**, pick `movie-night` from the template list, and fill in the two names, the Plex address and the [Plex token](https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/).
3. Open `http://SERVER-IP:8686` on each phone. On iPhone: **Share > Add to Home Screen**. The first load takes a minute while it reads the library.

With Docker Compose instead: copy `.env.example` to `.env`, fill it in, `mkdir data && chown 99:100 data`, then `docker compose up -d`.

## What counts as seen

"New to both" hides a movie if either person has seen it. Tap your initial in the app to say where each person's history comes from. Any mix works:

| Source | Covers | Setup |
|---|---|---|
| Plex | The server owner's watched marks | On for the first profile |
| Tautulli | Anyone who plays from this Plex server under their own user | Set the address and API key, then pick a user for each person |
| Trakt | Anything that reports to Trakt, including Infuse | [Create an API app](https://trakt.tv/oauth/applications), set its ID and secret, then tap Connect for each person |
| The eye button | Movies watched anywhere else | None |

## On watched movies

With "rewatch OK" on, a movie either person has seen shows the Plex server owner's own star rating, or its Rotten Tomatoes score if they never rated it. Each person can also pick a Plex collection of comfort movies in the app, and those cards are marked.

## Trailers

The trailer button opens a YouTube search for the trailer. With a free [TMDB API key](https://www.themoviedb.org/settings/api) it opens the exact video.

## Development

Needs Node 22.13 or later. There are no packages to install.

```
npm test
PROFILES=Alex,Sam PLEX_URL=... PLEX_TOKEN=... npm start
```

The typeface is [Bricolage Grotesque](https://github.com/ateliertriay/bricolage), under the license in `public/font-LICENSE.txt`.
