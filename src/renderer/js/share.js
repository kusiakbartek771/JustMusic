// Udostępnianie playlisty krótkim kodem (np. K7MP-2QXA) przez serwer Konta Just.
// Nie trzeba konta. Kod działa 90 dni. Pliki z dysku trafiają do kodu jako „wykonawca – tytuł”
// i u drugiej osoby zostaną dopasowane do nagrania na YouTube (tak jak przy imporcie CSV).
import { S, saveData, tracksOf } from './state.js';
import { h, btn, modal, toast, spinner, songs } from './ui.js';
import { t as tr } from './i18n.js';
import { icon } from './icons.js';
import { serverUrl } from './sync.js';
import { createPlaylist } from './actions.js';
import * as player from './player.js';
import { qrSvg, scanQrCode } from './backup.js';

/** Kod z tekstu: sam kod, „JMP-…” z QR albo cała wklejona wiadomość z kodem */
export const parseShareCode = (s) => {
  const up = String(s || '').toUpperCase();
  const all = [...up.matchAll(/(?<![A-Z0-9])([A-Z0-9]{4})-([A-Z0-9]{4})(?![A-Z0-9])/g)];
  if (all.length) { const m = all[all.length - 1]; return `${m[1]}-${m[2]}`; }
  const raw = up.trim().replace(/^JMP[-:\s]*/, '').replace(/[\s-]/g, '');
  return /^[A-Z0-9]{8}$/.test(raw) ? `${raw.slice(0, 4)}-${raw.slice(4)}` : null;
};

async function call(method, path, body) {
  const server = serverUrl();
  if (!server) throw new Error('Udostępnianie kodem nie jest dostępne w tej wersji');
  let res;
  try {
    res = await fetch(server + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  } catch { throw new Error('Brak połączenia z internetem albo z serwerem JustMusic'); }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Serwer: HTTP ${res.status}`);
  return data;
}

// klucz dla plików z dysku – ten sam co przy imporcie CSV, więc ten sam utwór nie zdubluje się
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l').replace(/[^a-z0-9]+/g, ' ').trim();
async function localKey(artist, title) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(norm(artist) + '|' + norm(title)));
  return 'q_' + [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

async function packTracks(tracks) {
  const out = [];
  for (const t of tracks) {
    const o = { t: t.title, a: t.artist || '' };
    if (t.album) o.l = t.album;
    if (t.duration) o.s = Math.round(t.duration);
    if (t.ytId && t.source !== 'spotify') o.y = t.ytId;
    else if (t.source === 'spotify' && t.spotifyId) { o.p = t.spotifyId; const m = S.data.spMap?.[t.spotifyId]; if (m) o.m = m; }
    else if (t.source === 'local' && t.title) o.p = await localKey(t.artist, t.title);
    else continue;
    out.push(o);
  }
  return out;
}

/** Playlista → kod */
export async function sharePlaylist(pl) {
  const list = tracksOf(pl.trackIds);
  if (!list.length) { toast('Playlista jest pusta', { error: true }); return; }
  const wait = modal([h('h3', { html: `${icon('link')} Udostępnij kodem` }), h('div.spinner-row', null, spinner(), h('span', { text: 'Tworzenie kodu…' }))]);
  let r;
  try {
    r = await call('POST', '/v1/share', { playlist: { name: pl.name, desc: pl.desc || '', color: pl.color, tracks: await packTracks(list) } });
  } catch (e) { wait.close(); toast(e.message, { error: true }); return; }
  wait.close();
  const msg = tr('Posłuchaj mojej playlisty „{0}” w JustMusic 🎵 Kod: {1}').replace('{0}', pl.name).replace('{1}', r.code);
  navigator.clipboard?.writeText(r.code).catch(() => {});
  const local = list.filter((t) => t.source === 'local').length;
  const done = modal([
    h('h3', { html: `${icon('link')} Kod playlisty` }),
    h('p', null, h('b', { text: `„${pl.name}”`, dataset: { noi18n: '' } }), ' · ', h('span', { text: songs(r.tracks) }), h('br'), h('span', { text: 'Druga osoba wpisuje kod w JustMusic: Import → Kod playlisty.' })),
    h('div.share-code', { text: r.code, title: 'Kliknij, żeby skopiować', on: { click: () => navigator.clipboard.writeText(r.code).then(() => toast('Skopiowano kod')) } }),
    S.mobile ? null : h('div.share-qr', { html: qrSvg('JMP-' + r.code) }),
    h('p.muted', { style: { fontSize: '12px' } }, h('span', { text: `Kod skopiowany do schowka. Działa do ${new Date(r.expires).toLocaleDateString()}.` }),
      local ? h('span', { text: ` Pliki z dysku (${local}) zostaną u odbiorcy znalezione na YouTube.` }) : null),
    h('div.modal-actions', null,
      window.jm.share ? btn('Udostępnij', { icon: 'external', onClick: () => window.jm.share(msg) }) : null,
      btn('Kopiuj z wiadomością', { icon: 'copy', onClick: () => navigator.clipboard.writeText(msg).then(() => toast('Skopiowano')) }),
      btn('Gotowe', { primary: true, onClick: () => done.close() })),
  ]);
}

function unpack(t) {
  const base = { title: t.t, artist: t.a || '', album: t.l || '', duration: t.s || 0 };
  if (t.y) return { id: 'yt:' + t.y, source: 'youtube', ytId: t.y, thumb: `https://i.ytimg.com/vi/${t.y}/mqdefault.jpg`, ...base };
  return { id: 'sp:' + t.p, source: 'spotify', spotifyId: t.p, thumb: t.m ? `https://i.ytimg.com/vi/${t.m}/mqdefault.jpg` : null, ...base };
}
function useMatches(shared) {
  // nagrania wybrane przez nadawcę (tylko tam, gdzie odbiorca nie wybrał własnych)
  let changed = false;
  for (const t of shared.tracks) if (t.p && t.m && !S.data.spMap[t.p]) { S.data.spMap[t.p] = t.m; changed = true; }
  if (changed) saveData();
}

/** Kod → podgląd → playlista */
export async function openShareCode(code, onDone) {
  const c = parseShareCode(code);
  if (!c) throw new Error('Kod playlisty ma 8 znaków, np. K7MP-2QXA');
  const r = await call('GET', '/v1/share/' + encodeURIComponent(c));
  const pl = r.playlist;
  const tracks = pl.tracks.map(unpack);
  const add = async (play) => {
    useMatches(pl);
    const name = S.data.playlists.some((p) => p.name === pl.name) ? `${pl.name} (od znajomego)` : pl.name;
    const made = await createPlaylist({ name, tracks, open: !play, silent: true });
    if (made) {
      if (pl.desc) made.desc = pl.desc;
      if (pl.color) made.color = pl.color;
      saveData();
      toast(`Dodano „${name}”`);
      if (play) player.playTracks(tracksOf(made.trackIds), 0, { type: 'playlist', id: made.id });
    }
    m.close();
    onDone?.(made);
  };
  const m = modal([
    h('div.share-prev', null,
      h('div.share-cover', { style: `background: linear-gradient(135deg, ${pl.color || '#7c5cff'}, color-mix(in srgb, ${pl.color || '#7c5cff'} 35%, #000))`, html: icon('listMusic') }),
      h('div', null, h('small.muted', { text: `Playlista z kodu ${c}` }), h('h3', { text: pl.name, dataset: { noi18n: '' } }),
        h('div.muted', { text: songs(tracks.length) }), pl.desc ? h('div.muted', { text: pl.desc, dataset: { noi18n: '' } }) : null)),
    h('ol.share-list', null, ...tracks.slice(0, 8).map((t) => h('li', { dataset: { noi18n: '' } }, h('b', { text: t.title }), t.artist ? h('span.muted', { text: ' · ' + t.artist }) : null)),
      tracks.length > 8 ? h('li.muted', { text: `…i jeszcze ${tracks.length - 8}`}) : null),
    h('div.modal-actions', null,
      btn('Anuluj', { cls: 'ghost', onClick: () => m.close() }),
      btn('Dodaj i odtwórz', { icon: 'play', onClick: () => add(true) }),
      btn('Dodaj do biblioteki', { primary: true, icon: 'plus', onClick: () => add(false) })),
  ], { wide: true });
}

/** Pole do wpisania kodu (Import → Kod playlisty) */
export function shareCodeForm() {
  const input = h('input.input.share-input', { placeholder: 'np. K7MP-2QXA', maxLength: 40, autocomplete: 'off', spellcheck: false });
  const go = async () => {
    b.disabled = true;
    try { await openShareCode(input.value, () => { input.value = ''; }); } catch (e) { toast(e.message, { error: true }); }
    b.disabled = false;
  };
  const b = btn('Otwórz', { primary: true, icon: 'link', onClick: go });
  input.addEventListener('keydown', (e) => e.key === 'Enter' && go());
  input.addEventListener('paste', () => setTimeout(() => { if (parseShareCode(input.value)) go(); }, 0));
  setTimeout(() => input.focus(), 50);
  const scan = S.mobile && navigator.mediaDevices?.getUserMedia
    ? btn('Zeskanuj QR', { icon: 'search', onClick: () => scanQrCode((v) => { input.value = v; go(); }) }) : null;
  return h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' } }, input, b, scan);
}
