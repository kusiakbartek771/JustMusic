// „Podsumowanie roku” – opowieść w slajdach (jak Wrapped): minuty, utwory i wykonawcy roku, pora słuchania,
// rekordowy dzień, seria dni z muzyką i karta zbiorcza do zapisania jako obraz. Dane: stats.js (tylko lokalnie).
import { S, getTrack, saveSettings } from './state.js';
import { h, btn, cover, toast, plural, confirmDialog } from './ui.js';
import { icon } from './icons.js';
import { registerView, navigate } from './router.js';
import * as player from './player.js';
import { createPlaylist } from './actions.js';
import { currentLang } from './i18n.js';
import * as stats from './stats.js';

const lang = () => currentLang() || 'pl';
const num = (n) => Math.round(n).toLocaleString(lang());
const anim = () => S.settings.style?.animations !== false;

function hoursText(sec) {
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

const monthName = (i) => new Intl.DateTimeFormat(lang(), { month: 'long' }).format(new Date(2026, i, 15));
const dateText = (d) => d.toLocaleDateString(lang(), { day: 'numeric', month: 'long' });
const weekdayName = (i) => new Intl.DateTimeFormat(lang(), { weekday: 'long' }).format(new Date(2026, 1, 1 + i)); // 1.02.2026 = niedziela

/** Liczba „odliczana” od zera przy wejściu slajdu. */
function countUp(el, to, ms = 1400) {
  if (!anim() || to < 10) { el.textContent = num(to); return; }
  const t0 = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - t0) / ms);
    const e = 1 - Math.pow(1 - p, 4);
    el.textContent = num(to * e);
    if (p < 1 && el.isConnected) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function art(src, cls = '') {
  return cover(src, 'wr-cover' + (cls ? ' ' + cls : ''));
}

function trackRow(e, i) {
  return h('div.wr-row', { style: `--i:${i}` },
    h('span.wr-rank', { text: String(i + 1) }),
    art(e.th, 'sm'),
    h('div.wr-row-text', null, h('b.t-title', { text: e.t || '—' }), h('small.t-artist', { text: e.a || '' })),
    h('span.wr-row-val', { text: plural(e.p, 'odtworzenie', 'odtworzenia', 'odtworzeń') }));
}

function artistRow(a, i) {
  return h('div.wr-row', { style: `--i:${i}` },
    h('span.wr-rank', { text: String(i + 1) }),
    art(a.th, 'sm round'),
    h('div.wr-row-text', null, h('b.t-artist', { text: a.name })),
    h('span.wr-row-val', { text: hoursText(a.s) }));
}

function bars(values, labels, highlight, cls = '') {
  const max = Math.max(1, ...values);
  const wrap = h('div.wr-bars' + (cls ? '.' + cls : ''));
  values.forEach((v, i) => {
    wrap.append(h('div.wr-bar' + (i === highlight ? '.on' : ''), { title: `${labels[i]}: ${hoursText(v)}`, style: `--h:${(v / max).toFixed(3)};--i:${i}` },
      h('i'), h('small', { text: labels[i] })));
  });
  return wrap;
}

// ---------- slajdy ----------
function slides(s) {
  const top = s.tracks[0], topA = s.artists[0];
  const list = [];

  list.push({
    cls: 'intro',
    body: () => h('div.wr-center', null,
      h('div.wr-kicker', { text: 'Twój rok w JustMusic' }),
      h('div.wr-year', { text: String(s.year) }),
      h('p.wr-lead', { text: 'Zobacz, czego słuchało się najczęściej, kiedy i ile.' }),
      h('div.wr-hint', { html: `${icon('chevronRight')}<span>Kliknij albo użyj strzałek</span>` })),
  });

  list.push({
    cls: 'minutes',
    body: () => {
      const n = h('div.wr-big');
      setTimeout(() => countUp(n, s.minutes), 120);
      const daysEq = s.sec / 86400;
      return h('div.wr-center', null,
        h('div.wr-kicker', { text: 'W tym roku muzyka grała przez' }),
        n,
        h('div.wr-unit', { text: 'minut' }),
        h('p.wr-lead', { text: daysEq >= 1 ? `To ${daysEq.toLocaleString(lang(), { minimumFractionDigits: 1, maximumFractionDigits: 1 })} doby bez przerwy.` : `To ${hoursText(s.sec)} muzyki.` }),
        h('div.wr-chips', null,
          h('span.wr-chip', { text: plural(s.plays, 'odtworzenie', 'odtworzenia', 'odtworzeń') }),
          h('span.wr-chip', { text: plural(s.uniqueTracks, 'utwór', 'utwory', 'utworów') }),
          h('span.wr-chip', { text: plural(s.uniqueArtists, 'wykonawca', 'wykonawców', 'wykonawców') })));
    },
  });

  if (s.first) {
    list.push({
      cls: 'first',
      body: () => h('div.wr-center', null,
        h('div.wr-kicker', { text: 'Pierwszy utwór roku' }),
        art(s.first.th, 'lg'),
        h('div.wr-title.t-title', { text: s.first.t || '—' }),
        h('div.wr-sub.t-artist', { text: s.first.a || '' }),
        h('p.wr-lead', { text: dateText(new Date(s.first.at)) })),
    });
  }

  if (top) {
    list.push({
      cls: 'track',
      body: () => h('div.wr-center', null,
        h('div.wr-kicker', { text: 'Utwór roku' }),
        art(top.th, 'xl spin'),
        h('div.wr-title.t-title', { text: top.t || '—' }),
        h('div.wr-sub.t-artist', { text: top.a || '' }),
        h('div.wr-chips', null,
          h('span.wr-chip', { text: plural(top.p, 'odtworzenie', 'odtworzenia', 'odtworzeń') }),
          h('span.wr-chip', { text: hoursText(top.s) }))),
    });
    if (s.tracks.length > 1) {
      list.push({
        cls: 'toptracks',
        body: () => h('div.wr-list', null, h('div.wr-kicker', { text: 'Top 5 utworów' }), ...s.tracks.slice(0, 5).map(trackRow)),
      });
    }
  }

  if (topA) {
    list.push({
      cls: 'artist',
      body: () => h('div.wr-center', null,
        h('div.wr-kicker', { text: 'Wykonawca roku' }),
        art(topA.th, 'xl round'),
        h('div.wr-title.t-artist', { text: topA.name }),
        h('div.wr-chips', null,
          h('span.wr-chip', { text: hoursText(topA.s) }),
          h('span.wr-chip', { text: plural(topA.p, 'odtworzenie', 'odtworzenia', 'odtworzeń') }))),
    });
    if (s.artists.length > 1) {
      list.push({
        cls: 'topartists',
        body: () => h('div.wr-list', null, h('div.wr-kicker', { text: 'Top 5 wykonawców' }), ...s.artists.slice(0, 5).map(artistRow)),
      });
    }
  }

  list.push({
    cls: 'persona',
    body: () => h('div.wr-center', null,
      h('div.wr-emoji', { text: s.persona.emoji }),
      h('div.wr-kicker', { text: 'Twój typ słuchacza' }),
      h('div.wr-title', { text: s.persona.name }),
      h('p.wr-lead', { text: s.persona.desc }),
      bars(s.hours, s.hours.map((_, i) => (i % 3 === 0 ? String(i) : '')), s.peakHour, 'hours'),
      h('p.wr-note', { text: `Najwięcej muzyki około ${s.peakHour}:00 · ulubiony dzień tygodnia: ${weekdayName(s.topWeekday)}` })),
  });

  list.push({
    cls: 'months',
    body: () => h('div.wr-center', null,
      h('div.wr-kicker', { text: 'Miesiąc z największą ilością muzyki' }),
      h('div.wr-title.cap', { text: monthName(s.topMonth) }),
      bars(s.months, s.months.map((_, i) => monthName(i).slice(0, 3)), s.topMonth, 'months'),
      s.topDay ? h('p.wr-lead', { text: `Rekordowy dzień: ${dateText(s.topDay.date)} – ${hoursText(s.topDay.sec)}` }) : null),
  });

  list.push({
    cls: 'streak',
    body: () => {
      const n = h('div.wr-big');
      setTimeout(() => countUp(n, s.streak, 900), 120);
      return h('div.wr-center', null,
        h('div.wr-kicker', { text: 'Najdłuższa seria' }),
        n,
        h('div.wr-unit', { text: s.streak === 1 ? 'dzień z muzyką' : 'dni z rzędu z muzyką' }),
        h('p.wr-lead', { text: `Muzyka grała w ${plural(s.days, 'dniu', 'dniach', 'dniach')} tego roku.` }));
    },
  });

  list.push({ cls: 'final', final: true, body: () => finalCard(s) });
  return list;
}

function finalCard(s) {
  const card = h('div.wr-card');
  card.append(
    h('div.wr-card-head', null, h('span.wr-card-logo', { html: icon('logo') }), h('b', { text: 'JustMusic' }), h('span.wr-card-year', { text: String(s.year) })),
    h('div.wr-card-grid', null,
      h('div.wr-card-col', null, h('small', { text: 'Top utwory' }), ...s.tracks.slice(0, 5).map((e, i) => h('div.wr-card-item', null, h('i', { text: String(i + 1) }), h('span.t-title', { text: e.t || '—' })))),
      h('div.wr-card-col', null, h('small', { text: 'Top wykonawcy' }), ...s.artists.slice(0, 5).map((a, i) => h('div.wr-card-item', null, h('i', { text: String(i + 1) }), h('span.t-artist', { text: a.name }))))),
    h('div.wr-card-stats', null,
      h('div', null, h('small', { text: 'Minuty' }), h('b', { text: num(s.minutes) })),
      h('div', null, h('small', { text: 'Typ słuchacza' }), h('b', { text: `${s.persona.emoji} ${s.persona.name}` })),
      h('div', null, h('small', { text: 'Seria' }), h('b', { text: plural(s.streak, 'dzień', 'dni', 'dni') }))));
  const ids = s.tracks.slice(0, 50).map((e) => e.id);
  const tracks = () => ids.map((id) => getTrack(id)).filter(Boolean);
  const actions = h('div.wr-actions', null,
    btn('Zapisz jako obraz', { icon: 'download', primary: true, onClick: () => saveImage(card, s.year) }),
    btn('Odtwórz top utwory', { icon: 'play', onClick: () => { const t = tracks(); if (t.length) player.playTracks(t, 0); else toast('Utworów nie ma już w bibliotece', { error: true }); } }),
    btn('Utwórz playlistę', {
      icon: 'listPlus', onClick: async () => {
        const t = tracks();
        if (!t.length) return toast('Utworów nie ma już w bibliotece', { error: true });
        await createPlaylist({ name: `Top ${s.year}`, tracks: t, open: true });
      },
    }));
  return h('div.wr-final', null, card, actions);
}

async function saveImage(card, year) {
  try {
    card.classList.add('capturing');
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const b = card.getBoundingClientRect();
    const file = await window.jm.wrapped.save({ x: Math.floor(b.left), y: Math.floor(b.top), width: Math.ceil(b.width), height: Math.ceil(b.height) }, `JustMusic-${year}.png`);
    if (file) toast('Zapisano obraz');
  } catch (e) {
    toast('Nie udało się zapisać obrazu: ' + e.message, { error: true });
  } finally {
    card.classList.remove('capturing');
  }
}

// ---------- widok ----------
registerView('wrapped', (root, param) => {
  stats.flush();
  const all = stats.years();
  const now = new Date();
  const year = Number(param) || all[0] || now.getFullYear();
  const wrap = h('div.view-pad.wrapped');
  wrap.append(h('div.wr-head', null,
    h('div', null, h('h1.page-title', { text: 'Podsumowanie roku' }), h('p.page-sub', { text: 'Twoje statystyki słuchania – zbierane tylko na tym komputerze.' })),
    all.length > 1 ? h('div.wr-years', null, ...all.map((y) => h('button.chip' + (y === year ? '.on' : ''), { text: String(y), on: { click: () => navigate('wrapped', y, { replace: true }) } }))) : null));

  const s = stats.summary(year);
  if (!stats.enabled()) {
    wrap.append(h('div.banner.warn', { html: `${icon('info')}<div class="grow">Zbieranie statystyk jest wyłączone – nowe odtworzenia nie trafiają do podsumowania.</div>` }));
  }
  if (!s || (!s.plays && s.sec < 60)) {
    wrap.append(h('div.wr-empty', null,
      h('div.wr-emoji', { text: '🎧' }),
      h('h2', { text: 'Podsumowanie jeszcze się tworzy' }),
      h('p.muted', { text: 'Słuchaj muzyki jak zawsze – JustMusic sam policzy minuty, ulubione utwory i wykonawców. Wróć tu za jakiś czas.' })));
    wrap.append(footer(year));
    root.append(wrap);
    return;
  }

  const list = slides(s);
  let idx = 0;
  const stage = h('div.wr-stage');
  const progress = h('div.wr-progress', null, ...list.map(() => h('i')));
  const prevB = h('button.wr-nav.prev', { html: icon('chevronLeft'), title: 'Wstecz', on: { click: (e) => { e.stopPropagation(); go(idx - 1); } } });
  const nextB = h('button.wr-nav.next', { html: icon('chevronRight'), title: 'Dalej', on: { click: (e) => { e.stopPropagation(); go(idx + 1); } } });
  const deck = h('div.wr-deck', { on: { click: (e) => { if (list[idx].final) return; const r = deck.getBoundingClientRect(); go(e.clientX < r.left + r.width / 3 ? idx - 1 : idx + 1); } } }, progress, stage, prevB, nextB);

  function go(i, first = false) {
    if (i < 0 || i >= list.length) return;
    const dir = i >= idx ? 'fwd' : 'back';
    idx = i;
    const sl = list[i];
    const el = h('div.wr-slide.' + sl.cls + (anim() && !first ? '.enter-' + dir : ''), null, sl.body());
    stage.replaceChildren(el);
    deck.dataset.slide = sl.cls;
    [...progress.children].forEach((b, k) => b.classList.toggle('on', k <= i));
    prevB.disabled = i === 0;
    nextB.disabled = i === list.length - 1;
  }
  go(0, true);
  wrap.append(deck);
  if (s.estimated) wrap.append(h('p.wr-note.muted', { text: 'Część danych sprzed włączenia statystyk jest szacowana na podstawie historii odtwarzania.' }));
  wrap.append(footer(year));
  root.append(wrap);

  const onKey = (e) => {
    if (e.target.closest?.('input, textarea, [contenteditable]')) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); go(idx + 1); }
    if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); go(idx - 1); }
  };
  window.addEventListener('keydown', onKey, true);
  return () => window.removeEventListener('keydown', onKey, true);
});

function footer(year) {
  const on = stats.enabled();
  return h('div.wr-foot', null,
    btn(on ? 'Wyłącz zbieranie statystyk' : 'Włącz zbieranie statystyk', {
      icon: on ? 'eye' : 'activity',
      onClick: () => { S.settings.stats = { ...(S.settings.stats || {}), enabled: !on }; saveSettings(); navigate('wrapped', year, { replace: true }); },
    }),
    btn(`Wyczyść statystyki ${year}`, {
      icon: 'trash',
      onClick: async () => {
        const ok = await confirmDialog({ title: 'Wyczyścić statystyki?', text: `Podsumowanie roku ${year} zostanie usunięte. Tego nie da się cofnąć.`, ok: 'Wyczyść', danger: true });
        if (!ok) return;
        stats.clearStats(year);
        navigate('wrapped', null, { replace: true });
      },
    }));
}

/** Baner na stronie głównej: w grudniu podsumowanie bieżącego roku, w styczniu – poprzedniego. */
export function homeBanner() {
  const d = new Date();
  const y = d.getMonth() === 11 ? d.getFullYear() : d.getMonth() === 0 ? d.getFullYear() - 1 : null;
  if (!y) return null;
  const s = stats.summary(y);
  if (!s || s.plays < 10) return null;
  return h('div.wr-banner', { on: { click: () => navigate('wrapped', y) } },
    h('div.wr-banner-year', { text: String(y) }),
    h('div.grow', null, h('b', { text: `Twoje podsumowanie ${y} jest gotowe` }), h('small', { text: `${num(s.minutes)} minut muzyki · utwór roku: ${s.tracks[0]?.t || '—'}` })),
    h('span.wr-banner-go', { html: icon('chevronRight') }));
}

