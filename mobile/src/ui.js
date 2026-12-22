// Interfejs JustMusic na telefon: szuflada z menu, dolne zakładki, pełnoekranowy odtwarzacz z kolejką
// i przycisk „wstecz” Androida. Korzysta z tych samych modułów co wersja na komputer (../js/*).
import { S, on, isLiked, toggleLike } from '../js/state.js';
import * as player from '../js/player.js';
import { navigate, goBack, canBack, route } from '../js/router.js';
import { icon } from '../js/icons.js';
import { cover, fmtTime, h, contextMenu, closeMenus, rangeFill } from '../js/ui.js';
import { trackMenu } from '../js/actions.js';
import { downloadTracks } from '../js/downloads.js';

const root = document.documentElement;
const P = player.P;

// ---------- szuflada z menu ----------
const scrim = h('div.m-scrim', { on: { click: () => drawer(false) } });
// tło musi być w #app (ten sam kontekst warstw co menu) – w <body> przykrywało menu i łapało dotknięcia
document.getElementById('app').append(scrim);
const drawer = (open) => root.classList.toggle('m-drawer', open);

function ensureMenuButton() {
  const tb = document.getElementById('titlebar');
  if (!tb || tb.querySelector('.m-menu')) return;
  const b = h('button.icon-btn.m-menu', { title: 'Menu', 'aria-label': 'Menu', html: icon('list'), on: { click: () => drawer(true) } });
  tb.prepend(b);
}
new MutationObserver(ensureMenuButton).observe(document.getElementById('titlebar'), { childList: true });
ensureMenuButton();
// wybór czegoś w menu zamyka szufladę
document.getElementById('sidebar').addEventListener('click', (e) => {
  if (e.target.closest('.nav-item, .pl-item, [data-pl], .sb-item')) setTimeout(() => drawer(false), 60);
});

// ---------- dolne zakładki ----------
const TABS = [
  ['home', 'home', 'Start'],
  ['search', 'search', 'Szukaj'],
  ['library', 'library', 'Biblioteka'],
  ['liked', 'heart', 'Polubione'],
  ['settings', 'settings', 'Ustawienia'],
];
const tabbar = h('nav.m-tabbar');
for (const [name, ic, label] of TABS) {
  tabbar.append(h('button.m-tab', { dataset: { r: name }, html: `${icon(ic)}<span>${label}</span>`, on: { click: () => {
    drawer(false);
    if (name === 'search') {
      const input = document.getElementById('search-input');
      if (input) { input.focus(); return; }
    }
    if (route.name !== name) navigate(name);
  } } }));
}
document.getElementById('app').append(tabbar);
const drawTabs = () => tabbar.querySelectorAll('.m-tab').forEach((b) => b.classList.toggle('on', b.dataset.r === route.name));
on('route', drawTabs);
drawTabs();

// ---------- pełnoekranowy odtwarzacz ----------
const np = h('div.m-np', { role: 'dialog' });
document.body.append(np);
const isOpen = () => root.classList.contains('m-np-open');
function openNp(open) {
  root.classList.toggle('m-np-open', open);
  if (!open) np.classList.remove('q-open');
  if (open) draw();
}

const art = h('div.m-np-art');
const title = h('div.t', { 'data-noi18n': '' });
const artist = h('div.a', { 'data-noi18n': '' });
const likeBtn = h('button.icon-btn', { title: 'Polub', on: { click: () => P.current && toggleLike(P.current) } });
const seekIn = h('input.range', { type: 'range', min: 0, max: 1000, step: 1, value: 0 });
const tNow = h('span', { text: '0:00' });
const tEnd = h('span', { text: '0:00' });
let seeking = false;
seekIn.addEventListener('input', () => { seeking = true; const d = dur(); tNow.textContent = fmtTime((seekIn.value / 1000) * d); });
seekIn.addEventListener('change', () => { player.seek((seekIn.value / 1000) * dur()); seeking = false; });
const shuffleBtn = h('button.icon-btn', { title: 'Losowo', html: icon('shuffle'), on: { click: () => player.toggleShuffle() } });
const repeatBtn = h('button.icon-btn', { title: 'Powtarzaj', on: { click: () => player.cycleRepeat() } });
const playBtn = h('button.big', { title: 'Odtwórz / pauza', on: { click: () => player.toggle() } });
const ctxLabel = h('div.ctx');

np.append(
  h('div.m-np-top', null,
    h('button.icon-btn', { title: 'Zwiń', html: icon('chevronDown'), on: { click: () => openNp(false) } }),
    ctxLabel,
    h('button.icon-btn', { title: 'Więcej', html: icon('more'), on: { click: (e) => P.current && contextMenu(e, trackMenu([P.current])) } })),
  art,
  h('div.m-np-meta', null, h('div.txt', null, title, artist), likeBtn),
  h('div.m-np-seek', null, seekIn, h('div.m-np-times', null, tNow, tEnd)),
  h('div.m-np-ctl', null,
    shuffleBtn,
    h('button.icon-btn', { title: 'Poprzedni', html: icon('prev'), on: { click: () => player.prev() } }),
    playBtn,
    h('button.icon-btn', { title: 'Następny', html: icon('next'), on: { click: () => player.next() } }),
    repeatBtn),
  h('div.m-np-extra', null,
    h('button.icon-btn', { title: 'Pobierz', html: icon('download'), on: { click: () => P.current && downloadTracks([P.current]) } }),
    h('button.icon-btn', { title: 'Wykonawca', html: icon('user'), on: { click: () => { const a = P.current?.artist?.split(',')[0].trim(); if (a) { openNp(false); navigate('artist', { name: a }); } } } }),
    h('button.icon-btn', { title: 'Kolejka', html: icon('queue'), on: { click: () => { np.classList.add('q-open'); drawQueue(); } } })),
);

// przyciski pluginów z paska odtwarzania (na telefonie ukrytego) – przenosimy do pełnego odtwarzacza
const extra = np.querySelector('.m-np-extra');
function adoptPluginSlot() {
  const slot = document.querySelector('#player .right > div:first-child');
  if (slot && slot.parentElement !== extra) extra.append(slot);
}
new MutationObserver(adoptPluginSlot).observe(document.getElementById('player'), { childList: true, subtree: true });
adoptPluginSlot();

// kolejka
const qList = h('div.m-q-list');
np.append(h('div.m-q', null,
  h('div.m-q-head', null,
    h('button.icon-btn', { title: 'Wróć', html: icon('chevronDown'), on: { click: () => np.classList.remove('q-open') } }),
    h('h3', { text: 'Kolejka' })),
  qList));

function qItem(t, i, cur) {
  const el = h('div.m-q-item' + (cur ? '.cur' : ''), { on: { click: () => player.playAt(i) } },
    cover(t.thumb, ''),
    h('div.txt', null, h('div.t', { text: t.title, 'data-noi18n': '' }), h('div.a', { text: t.artist || '', 'data-noi18n': '' })),
    h('button.icon-btn', { title: 'Więcej', html: icon('more'), on: { click: (e) => { e.stopPropagation(); contextMenu(e, trackMenu([t])); } } }));
  return el;
}
function drawQueue() {
  if (!np.classList.contains('q-open')) return;
  const list = player.queueTracks();
  const idx = P.index;
  const items = [];
  if (list[idx]) items.push(h('div.m-q-sec', { text: 'Teraz gra' }), qItem(list[idx], idx, true));
  const rest = list.map((t, i) => [t, i]).filter(([, i]) => i > idx).slice(0, 200);
  if (rest.length) items.push(h('div.m-q-sec', { text: 'Następne' }), ...rest.map(([t, i]) => qItem(t, i, false)));
  if (!items.length) items.push(h('p.muted', { text: 'Kolejka jest pusta.', style: { padding: '16px' } }));
  qList.replaceChildren(...items);
}

const dur = () => (Number.isFinite(P.audio.duration) && P.audio.duration) || P.current?.duration || 0;
let lastArt = null;
function draw() {
  const t = P.current;
  if (!t) { if (isOpen()) openNp(false); return; }
  if (lastArt !== t.thumb) {
    lastArt = t.thumb;
    art.replaceChildren(cover(t.thumb, '', 'music'));
    np.style.setProperty('--np-bg', t.thumb ? `url("${t.thumb}")` : 'none');
  }
  title.textContent = t.title;
  artist.textContent = t.artist || '';
  const liked = isLiked(t.id);
  likeBtn.innerHTML = icon(liked ? 'heartFill' : 'heart');
  likeBtn.classList.toggle('on', liked);
  ctxLabel.textContent = P.context?.name || '';
  drawState();
  drawTime();
}
function drawState() {
  playBtn.innerHTML = P.loading && P.current ? '<div class="loading-spin"></div>' : icon(P.playing ? 'pause' : 'play');
  const pb = S.settings.playback;
  shuffleBtn.classList.toggle('on', !!pb.shuffle);
  repeatBtn.innerHTML = icon(pb.repeat === 'one' ? 'repeat1' : 'repeat');
  repeatBtn.classList.toggle('on', pb.repeat !== 'off');
}
function drawTime() {
  if (!isOpen() || seeking) return;
  const d = dur();
  const c = P.audio.currentTime || 0;
  seekIn.value = d ? Math.round((c / d) * 1000) : 0;
  rangeFill(seekIn);
  tNow.textContent = fmtTime(c);
  tEnd.textContent = d ? fmtTime(d) : '0:00';
}
on('track', () => { if (isOpen()) draw(); drawQueue(); });
// przejście do innego widoku (np. tekst piosenki z przycisku pluginu) zamyka pełny odtwarzacz
on('route', () => { if (isOpen()) openNp(false); });
on('state', () => { if (isOpen()) drawState(); });
on('loading', () => { if (isOpen()) drawState(); });
on('modes', () => { if (isOpen()) drawState(); });
on('liked', () => { if (isOpen()) draw(); });
on('queue', drawQueue);
on('time', drawTime);

// dotknięcie małego paska odtwarzania (poza przyciskami) otwiera pełny odtwarzacz
document.getElementById('player').addEventListener('click', (e) => {
  if (e.target.closest('button, input, .controls')) return;
  if (!P.current) return;
  e.stopPropagation();
  e.preventDefault();
  openNp(true);
}, true);

// przesunięcie palcem w dół zamyka odtwarzacz
let startY = null;
np.addEventListener('touchstart', (e) => { startY = e.target.closest('input, .m-q') ? null : e.touches[0].clientY; }, { passive: true });
np.addEventListener('touchend', (e) => {
  if (startY !== null && e.changedTouches[0].clientY - startY > 120) openNp(false);
  startY = null;
}, { passive: true });

// ---------- dotknięcie = odtwórz ----------
// Na komputerze utwór włącza się dwuklikiem (pojedyncze kliknięcie zaznacza). Na telefonie
// jedno dotknięcie wiersza albo karty od razu gra – zamieniamy je na „dwuklik”.
document.addEventListener('click', (e) => {
  const t = e.target;
  if (!(t instanceof Element) || t.closest('button, a, input, select, textarea, label, [data-act], .m-np, #player, #titlebar, #sidebar, .m-tabbar')) return;
  if (!t.closest('.row, .card, .bm, .tl-body > *')) return;
  t.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY }));
});

// ---------- klawiatura ----------
// gdy klawiatura jest wysunięta, chowamy mały odtwarzacz i zakładki (więcej miejsca na wyniki)
const baseH = { v: window.innerHeight };
const onResize = () => {
  const vv = window.visualViewport;
  const h = vv ? vv.height : window.innerHeight;
  if (!document.activeElement?.matches?.('input, textarea')) baseH.v = Math.max(baseH.v, h);
  root.classList.toggle('m-kb', h < baseH.v * 0.75);
};
(window.visualViewport || window).addEventListener('resize', onResize);
window.addEventListener('orientationchange', () => { baseH.v = 0; setTimeout(onResize, 300); });

// ---------- paski systemowe w kolorze motywu ----------
function syncBars() {
  const c = getComputedStyle(document.body).backgroundColor || getComputedStyle(root).getPropertyValue('--bg');
  const m = c.match(/\d+(\.\d+)?/g);
  if (!m || m.length < 3) return;
  const [r, g, b] = m.map(Number);
  const light = (r * 299 + g * 587 + b * 114) / 1000 > 150;
  window.jm.setBars?.((0xff000000 + (r << 16) + (g << 8) + b) >>> 0, light);
}
on('settings', () => setTimeout(syncBars, 50));
setTimeout(syncBars, 300);

// ---------- przycisk „wstecz” Androida ----------
window.jm.onBack?.(() => {
  const overlay = document.querySelector('#overlays > *:last-child');
  if (document.querySelector('.menu, .popover')) { closeMenus(); return; }
  if (overlay) {
    // okno dialogowe – zamknij jak klawiszem Escape
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return;
  }
  if (np.classList.contains('q-open')) { np.classList.remove('q-open'); return; }
  if (isOpen()) { openNp(false); return; }
  if (root.classList.contains('m-drawer')) { drawer(false); return; }
  if (canBack()) { goBack(); return; }
  if (route.name !== 'home') { navigate('home'); return; }
  window.jm.minimize?.();
});
