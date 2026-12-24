const $ = (id) => document.getElementById(id);
const store = {
  get: (key, fallback = null) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set: (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private browsing */ } },
};

let profiles = [];
let me = null;
let state = null;
let deck = [];
let swiped = new Set(); // swiped here, maybe not yet known to the server
let events = null;
let openSheet = null;   // redraws whichever sheet is showing

/** Build an element. Text always goes in as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  svg.setAttribute('aria-hidden', 'true');
  return svg;
}

async function api(path, body) {
  const res = await fetch(`/api/${path}`, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong'), { status: res.status });
  return data;
}

/** Swipes and undos go one at a time, so an undo can't overtake the swipe it undoes. */
let writes = Promise.resolve();
function write(path, body) {
  const result = writes.then(() => api(path, body));
  writes = result.catch(() => {});
  return result;
}

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('on'), 2600);
}

const runtime = (min) => {
  if (!min) return 'Runtime unknown';
  const h = Math.floor(min / 60);
  return [h && `${h}h`, min % 60 && `${min % 60}m`].filter(Boolean).join(' ');
};

// ---------- State ----------

let loading = null;
let reloadWanted = false;
/** Fetch the latest state. Calls made while one is in flight share one follow-up. */
function refresh() {
  if (loading) { reloadWanted = true; return loading; }
  loading = load().finally(() => {
    loading = null;
    if (reloadWanted) { reloadWanted = false; refresh(); }
  });
  return loading;
}

async function load() {
  const asked = me.id;
  let next;
  try { next = await api(`state?profile=${asked}`); } catch { toast("Can't reach the server"); return; }
  if (me?.id !== asked) return;
  const sameNight = state?.round === next.round;
  const sameFilters = state && JSON.stringify(state.filters) === JSON.stringify(next.filters);
  if (!sameNight) swiped = new Set();
  if (state && sameNight && !sameFilters) toast("Tonight's filters changed");
  if (state && !sameNight) toast('New night, fresh deck');
  state = next;
  const fresh = next.deck.cards.filter((c) => !swiped.has(c.id));
  if (sameNight && sameFilters) {
    const have = new Set(deck.map((c) => c.id));
    deck.push(...fresh.filter((c) => !have.has(c.id)));
  } else {
    deck = fresh;
  }
  render();
  announceMatches();
}

function announceMatches() {
  const key = `matches:${me.id}`;
  const saved = store.get(key, {});
  const shown = new Set(saved.round === state.round ? saved.ids : []);
  const fresh = state.matches.filter((m) => !shown.has(m.id));
  if (fresh.length && $('match').open) return;
  // Saving only current matches lets an undone one be announced again.
  store.set(key, { round: state.round, ids: state.matches.map((m) => m.id) });
  if (!fresh.length) return;
  showMatch(fresh[0], fresh.length - 1);
}

// ---------- Deck ----------

function trailerLink(card, className, ...content) {
  const search = `https://www.youtube.com/results?search_query=${encodeURIComponent(`${card.title} ${card.year ?? ''} official trailer`)}`;
  const link = el('a', { className, href: search, target: '_blank', rel: 'noopener', 'aria-label': `Trailer for ${card.title}` }, content);
  // Swap in the exact trailer if the server knows it. The search works meanwhile.
  api(`trailer?id=${encodeURIComponent(card.id)}`).then(({ url }) => { link.href = url; }).catch(() => {});
  return link;
}

/** "Seen", with your own Plex stars, or the Rotten Tomatoes score when you never rated it. */
function seenText(card) {
  if (!card.seen) return null;
  if (card.ourRating) return `Seen, we gave it ${card.ourRating}/5`;
  const rt = ['RT critics', 'RT audience'].map((label) => card.ratings.find((r) => r.label === label)).find(Boolean);
  return rt ? `Seen, ${rt.value} on Rotten Tomatoes` : 'Seen';
}
const comfortText = (card) => (card.comfort.length
  ? `${card.comfort.map((id) => `${profiles.find((p) => p.id === id).name}'s`).join(' and ')} comfort movie` : null);

function badges(card) {
  const seen = seenText(card);
  const comfort = comfortText(card);
  return (seen || comfort) && el('div', { className: 'badges' },
    comfort && el('span', { className: 'badge comfort' }, icon('sofa'), comfort),
    seen && el('span', { className: 'badge' }, icon(card.ourRating ? 'star' : 'eye'), seen));
}

function buildCard(card) {
  const art = el('div', { className: 'art' });
  const noArt = () => art.prepend(el('div', { className: 'no-art' }, card.title));
  if (card.poster) {
    art.append(el('img', { alt: '', draggable: false, src: card.poster, onerror(e) { e.target.remove(); noArt(); } }));
  } else noArt();
  art.append(el('div', { className: 'verdict yes' }, "Let's watch"), el('div', { className: 'verdict no' }, 'Not tonight'));
  const marks = badges(card);
  if (marks) art.append(marks);
  const facts = [card.year, card.contentRating, card.genres.slice(0, 3).join(', ')].filter(Boolean).join(' · ');
  return el('article', { className: 'card' }, art,
    el('div', { className: 'stub' },
      el('h2', {}, card.title),
      el('p', { className: 'meta' }, el('strong', {}, runtime(card.runtime)), facts && ` · ${facts}`),
      el('div', { className: 'row' },
        el('div', { className: 'ratings' }, card.ratings.length
          ? card.ratings.slice(0, 3).map((r) => el('div', { className: 'rating' }, el('b', {}, r.value), r.label))
          : el('div', { className: 'rating' }, 'No ratings yet')),
        trailerLink(card, 'btn', icon('play'), 'Trailer'))));
}

function render() {
  const { filters: f } = state;
  $('filter-summary').textContent = [
    f.rewatch ? 'Rewatch OK' : 'New to both',
    f.maxRuntime && `up to ${runtime(f.maxRuntime)}`,
    f.genres.length > 1 ? `${f.genres.length} genres` : f.genres[0],
  ].filter(Boolean).join(', ');
  $('match-count').hidden = !state.matches.length;
  $('match-count').textContent = state.matches.length;
  $('open-matches').setAttribute('aria-label', `Matches: ${state.matches.length}`);
  drawDeck();
  openSheet?.();
}

function drawDeck() {
  const stage = $('stage');
  const wanted = deck.slice(0, 2);
  const current = new Map([...stage.querySelectorAll('.card:not(.leave)')].map((n) => [n.dataset.id, n]));
  stage.querySelector('.empty')?.remove();
  for (const [id, node] of current) if (!wanted.some((c) => c.id === id)) node.remove();
  wanted.forEach((card, i) => {
    let node = current.get(card.id);
    if (!node) {
      node = buildCard(card);
      node.dataset.id = card.id;
      stage.prepend(node);
      makeDraggable(node, card);
    }
    node.style.zIndex = 2 - i;
    node.inert = i > 0;
    node.classList.toggle('next', i > 0);
    if (i === 0) node.classList.add('settle');
  });
  for (const id of ['pass', 'like', 'seen']) $(id).disabled = !deck.length;
  if (!deck.length) stage.append(emptyMessage());
}

function emptyMessage() {
  const { sync, library, deck: d } = state;
  const box = (title, text, ...more) => el('div', { className: 'empty' }, el('h2', {}, title), el('p', {}, text), more);
  if (!library) {
    if (sync.running) return box('Loading your library', 'Reading movies from Plex. A big library can take a minute.');
    return box("Can't see your movies", sync.errors.plex || 'Plex has no movies to show.',
      el('button', { className: 'pill', onclick: () => api('sync', {}).catch((e) => toast(e.message)) }, 'Try again'));
  }
  const widen = el('button', { className: 'pill', onclick: showFilters }, 'Change filters');
  if (!d.eligible) return box('Nothing fits tonight', 'No movie in the library passes these filters.', widen);
  return box("That's the whole deck", state.matches.length ? 'You have matches to choose from, or widen the filters for more.' : 'Widen the filters, or wait for the other phone to catch up.',
    state.matches.length && el('button', { className: 'pill', onclick: showMatches }, 'See matches'), widen);
}

function makeDraggable(node, card) {
  let start = null;
  const paint = (dx, dy) => {
    node.style.transform = `translate(${dx}px, ${dy * 0.35}px) rotate(${dx / 22}deg)`;
    node.querySelector('.yes').style.opacity = Math.max(0, Math.min(1, dx / 90));
    node.querySelector('.no').style.opacity = Math.max(0, Math.min(1, -dx / 90));
  };
  const reset = () => {
    node.classList.add('settle');
    node.style.transform = '';
    node.querySelectorAll('.verdict').forEach((v) => { v.style.opacity = 0; });
  };
  node.addEventListener('pointerdown', (e) => {
    if (e.target.closest('a') || deck[0]?.id !== card.id || !e.isPrimary) return;
    start = { x: e.clientX, y: e.clientY, t: performance.now() };
    node.setPointerCapture(e.pointerId);
    node.classList.remove('settle');
  });
  node.addEventListener('pointermove', (e) => { if (start) paint(e.clientX - start.x, e.clientY - start.y); });
  node.addEventListener('pointerup', (e) => {
    if (!start) return;
    const dx = e.clientX - start.x;
    const speed = Math.abs(dx) / Math.max(1, performance.now() - start.t);
    const tapped = Math.hypot(dx, e.clientY - start.y) < 8;
    start = null;
    if (tapped) { reset(); showDetails(card); return; }
    if (Math.abs(dx) > 95 || (Math.abs(dx) > 40 && speed > 0.5)) swipe(dx > 0 ? 'like' : 'pass');
    else reset();
  });
  node.addEventListener('pointercancel', () => { start = null; reset(); });
}

async function swipe(choice) {
  const card = deck.shift();
  if (!card) return;
  const { round } = state;
  swiped.add(card.id);
  const node = [...$('stage').querySelectorAll('.card')].find((n) => n.dataset.id === card.id);
  if (node) {
    node.classList.remove('settle');
    node.classList.add('leave');
    node.style.zIndex = 3;
    const way = choice === 'like' ? 1 : -1;
    node.style.transform = choice === 'seen' ? 'translateY(-130%)' : `translate(${way * 130}%, 30px) rotate(${way * 20}deg)`;
    setTimeout(() => node.remove(), 300);
  }
  state.deck.left--;
  drawDeck();
  try {
    await write('swipe', { profile: me.id, round, movie: card.id, choice });
    // A match arrives through the live connection; ask directly in case that dropped.
    if (choice === 'like' || deck.length < 5) refresh();
  } catch (err) {
    if (err.status === 409) { refresh(); return; }
    if (state.round !== round) return;
    swiped.delete(card.id);
    deck = [card, ...deck.filter((c) => c.id !== card.id)];
    drawDeck();
    toast("That swipe didn't save. Try again.");
  }
}

async function undo() {
  try {
    const { card } = await write('undo', { profile: me.id });
    if (!card) { toast('Nothing to undo'); return; }
    swiped.delete(card.id);
    deck = [card, ...deck.filter((c) => c.id !== card.id)];
    drawDeck();
  } catch (err) { toast(err.message); }
}

// ---------- Match ----------

function showMatch(card, others) {
  const box = $('match');
  box.replaceChildren(...[
    el('h2', { id: 'match-title' }, "It's a match"),
    card.poster && el('img', { src: card.poster, alt: '' }),
    el('p', {}, card.title, el('br'), `${runtime(card.runtime)}${others ? `, plus ${others} more` : ''}`),
    el('div', { className: 'buttons' },
      el('button', { className: 'pill', onclick: () => { box.close(); showMatches(); } }, 'See matches'),
      el('button', { className: 'pill quiet', onclick: () => box.close() }, 'Keep swiping')),
  ].filter(Boolean));
  $('sheet').close();
  box.showModal();
  navigator.vibrate?.([40, 60, 90]);
}

// ---------- Sheets ----------

function sheet(title, ...content) {
  const dialog = $('sheet');
  $('sheet-body').replaceChildren(
    el('div', { className: 'sheet-head' }, el('h2', {}, title),
      el('button', { className: 'close', 'aria-label': 'Close', onclick: () => dialog.close() }, icon('x'))),
    ...content.flat().filter(Boolean));
  if (!dialog.open) { dialog.showModal(); dialog.scrollTop = 0; }
}

function showDetails(card) {
  openSheet = null;
  sheet(card.title,
    el('p', { className: 'group hint' }, [runtime(card.runtime), card.year, card.contentRating, card.genres.join(', ')].filter(Boolean).join(' · ')),
    badges(card),
    el('p', { className: 'group' }, card.summary || 'Plex has no description for this one.'),
    trailerLink(card, 'btn', icon('play'), 'Trailer'));
}

function showMatches() {
  openSheet = showMatches;
  sheet("Tonight's matches",
    state.matches.length
      ? el('div', { className: 'group' }, state.matches.map((m) => el('div', { className: 'match-row' },
        m.poster ? el('img', { src: m.poster, alt: '' }) : el('span', { className: 'blank' }),
        el('div', {}, el('strong', {}, m.title), el('span', { className: 'hint' }, [runtime(m.runtime), m.year].filter(Boolean).join(' · ')), badges(m)),
        trailerLink(m, 'icon-link', icon('play')))))
      : el('p', { className: 'group hint' }, 'Nothing yet. When you both like a movie, it lands here.'),
    newNightButton());
}

function newNightButton() {
  let armed = false;
  return el('button', {
    className: 'pill quiet wide',
    onclick: async (e) => {
      if (!armed) { armed = true; e.target.textContent = 'Clear all swipes and matches?'; return; }
      try { await api('round', {}); $('sheet').close(); } catch (err) { toast(err.message); }
    },
  }, 'Start a new night');
}

function showFilters() {
  openSheet = null;
  const f = structuredClone(state.filters);
  const chip = (label, pressed, onclick) => el('button', { className: 'chip', 'aria-pressed': String(pressed), onclick }, label);
  const draw = () => {
    const scroll = $('sheet').scrollTop;
    sheet('Tonight',
      el('div', { className: 'group' }, el('h3', {}, 'Longest runtime'), el('div', { className: 'chips' },
        [90, 105, 120, 150, null].map((min) => chip(min ? runtime(min) : 'Any', f.maxRuntime === min, () => { f.maxRuntime = min; draw(); })))),
      el('div', { className: 'group' }, el('h3', {}, 'Seen before?'), el('div', { className: 'chips' },
        chip('New to both', !f.rewatch, () => { f.rewatch = false; draw(); }),
        chip('Rewatch OK', f.rewatch, () => { f.rewatch = true; draw(); }))),
      el('div', { className: 'group' }, el('h3', {}, 'Genre'), el('div', { className: 'chips' },
        chip('Any', !f.genres.length, () => { f.genres = []; draw(); }),
        [...new Set([...state.genres, ...f.genres])].map((g) => chip(g, f.genres.includes(g), () => {
          f.genres = f.genres.includes(g) ? f.genres.filter((x) => x !== g) : [...f.genres, g];
          draw();
        })))),
      el('button', {
        className: 'pill wide',
        onclick: async () => {
          try { await api('filters', f); $('sheet').close(); } catch (err) { toast(err.message); }
        },
      }, 'Use for both phones'));
    $('sheet').scrollTop = scroll;
  };
  draw();
}

async function showSettings() {
  openSheet = showSettings;
  let s;
  try { s = await api('settings'); } catch (err) { toast(err.message); return; }
  if (openSheet !== showSettings) return;
  const save = async (change) => {
    change(s.sources);
    try { await api('settings', s.sources); } catch (err) { toast(err.message); }
  };
  const trakt = (p) => {
    const t = s.trakt.profiles[p.id];
    const act = (path) => async () => {
      try { await api(`trakt/${path}`, { profile: p.id }); showSettings(); } catch (err) { toast(err.message); }
    };
    if (t.pending) {
      return el('div', { className: 'field' }, el('div', {},
        el('div', {}, 'Enter this code at ', el('a', { href: t.pending.url, target: '_blank', rel: 'noopener' }, t.pending.url.replace(/^https?:\/\//, ''))),
        el('div', { className: 'code' }, t.pending.code)));
    }
    return el('div', { className: 'field' }, el('span', {}, t.connected ? 'Trakt connected' : 'Trakt'),
      el('button', { className: 'chip', onclick: act(t.connected ? 'disconnect' : 'connect') }, t.connected ? 'Disconnect' : 'Connect'));
  };
  const problems = [...new Set([...Object.values(s.sync.errors), s.tautulli.error].filter(Boolean))];
  sheet(`Hi, ${me.name}`,
    el('button', { className: 'pill quiet wide group', onclick: () => { $('sheet').close(); choosePerson(); } }, 'Switch person'),
    problems.map((p) => el('div', { className: 'problem' }, p)),
    el('div', { className: 'group' },
      el('h3', {}, 'About each of you'),
      el('p', { className: 'hint group' }, 'History decides what counts as new to both. Comfort movies is a Plex collection to mark on the cards.'),
      profiles.map((p) => el('div', { className: 'person' },
        el('h3', {}, p.name),
        el('p', { className: 'hint' }, `Seen in this library: ${s.watched[p.id]}`),
        el('label', { className: 'field' }, 'Owns the Plex server', el('input', {
          type: 'checkbox', checked: s.sources.plexOwner === p.id,
          onchange: (e) => save((x) => { x.plexOwner = e.target.checked ? p.id : null; }),
        })),
        s.tautulli.configured && el('label', { className: 'field' }, 'Tautulli user', el('select', {
          onchange: (e) => save((x) => { x.tautulli = { ...x.tautulli, [p.id]: e.target.value }; }),
        }, el('option', { value: '' }, 'None'), s.tautulli.users.map((u) => el('option', { value: u.id, selected: s.sources.tautulli[p.id] === u.id }, u.name)))),
        s.trakt.configured && trakt(p),
        s.collections.length > 0 && el('label', { className: 'field' }, 'Comfort movies', el('select', {
          onchange: (e) => save((x) => { x.comfort = { ...x.comfort, [p.id]: e.target.value }; }),
        }, el('option', { value: '' }, 'None'), s.collections.map((name) => el('option', { value: name, selected: s.sources.comfort?.[p.id] === name }, name))))))),
    el('p', { className: 'hint group' }, s.sync.running ? 'Updating from Plex now.' : s.sync.lastSync ? `Last updated ${new Date(s.sync.lastSync).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}` : 'Not updated yet'),
    el('button', { className: 'pill quiet wide', disabled: s.sync.running, onclick: () => api('sync', {}).catch((e) => toast(e.message)) }, 'Update library'));
}

// ---------- Start ----------

function choosePerson() {
  events?.close();
  $('app').hidden = true;
  $('who').hidden = false;
  $('who-list').replaceChildren(...profiles.map((p) => el('button', { onclick: () => begin(p) }, p.name)));
}

function begin(person) {
  me = person;
  store.set('profile', person.id);
  state = null;
  deck = [];
  swiped = new Set();
  $('stage').replaceChildren();
  $('who').hidden = true;
  $('app').hidden = false;
  $('open-settings').textContent = person.name[0].toUpperCase();
  events?.close();
  events = new EventSource('/api/events');
  events.addEventListener('open', refresh);
  events.addEventListener('change', refresh);
  refresh();
}

$('open-filters').onclick = () => state && showFilters();
$('open-matches').onclick = () => state && showMatches();
$('open-settings').onclick = showSettings;
$('pass').onclick = () => swipe('pass');
$('like').onclick = () => swipe('like');
$('seen').onclick = () => swipe('seen');
$('undo').onclick = undo;
$('sheet').addEventListener('close', () => { openSheet = null; });
$('sheet').addEventListener('click', (e) => { if (e.target === $('sheet')) $('sheet').close(); });
$('match').addEventListener('close', () => state && announceMatches());
document.addEventListener('keydown', (e) => {
  if (!state || $('app').hidden || document.querySelector('dialog[open]')) return;
  if (e.key === 'ArrowRight') swipe('like');
  if (e.key === 'ArrowLeft') swipe('pass');
});
// iPhones drop the live connection when the screen locks.
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !me || $('app').hidden) return;
  if (events.readyState === EventSource.CLOSED) begin(me);
  else refresh();
});

async function start() {
  try {
    profiles = await api('profiles');
  } catch {
    toast("Can't reach the server. Trying again.");
    setTimeout(start, 3000);
    return;
  }
  const saved = profiles.find((p) => p.id === store.get('profile'));
  if (saved) begin(saved); else choosePerson();
}
start();
