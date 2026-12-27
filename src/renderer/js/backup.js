// Eksport i import ustawień JustMusic (i opcjonalnie biblioteki) do pliku JSON –
// np. żeby przenieść wszystko na inny komputer albo zrobić kopię przed eksperymentami.
import { S, DEFAULT_SETTINGS, saveData, flush } from './state.js';
import { h, btn, modal, toast } from './ui.js';
import { icon } from './icons.js';
import * as player from './player.js';
import qrcode from './vendor/qrcode.mjs';

const FORMAT = 2;
// dane, które nie mają sensu na innym komputerze albo odtworzą się same
const DATA_SKIP = ['session', 'downloads'];

const PARTS = [
  ['settings', 'Ustawienia', 'Wygląd i motyw, układ, odtwarzanie, korektor, skróty klawiszowe, język, pluginy i ich ustawienia'],
  ['library', 'Biblioteka', 'Playlisty, polubione, zakładki, historia słuchania i wyszukiwań'],
];

function checks(available, initial) {
  const state = { ...initial };
  const box = h('div.bk-parts');
  for (const [k, label, hint] of PARTS) {
    if (!available[k]) continue;
    const cb = h('input', { type: 'checkbox', checked: !!state[k], on: { change: () => { state[k] = cb.checked; } } });
    box.append(h('label.bk-part', null, cb, h('div', null, h('b', { text: label }), h('small.muted', { text: hint }))));
  }
  return { box, state };
}

export function exportBackup() {
  const { box, state } = checks({ settings: true, library: true }, { settings: true, library: true });
  const m = modal([
    h('h3', { html: `${icon('download')} Eksportuj ustawienia` }),
    h('p', { text: 'Zapisz ustawienia JustMusic do pliku – przeniesiesz je na inny komputer albo przywrócisz później.' }),
    box,
    h('p.muted', { style: { fontSize: '12px' }, text: 'Plik może zawierać ustawienia pluginów, np. klucze i tokeny – nie udostępniaj go publicznie.' }),
    h('div.modal-actions', null,
      btn('Anuluj', { cls: 'ghost', onClick: () => m.close() }),
      btn('Kopiuj jako kod', { icon: 'copy', onClick: async () => {
        if (!state.settings && !state.library) return toast('Wybierz, co skopiować', { error: true });
        flush();
        try {
          const code = await makeCode(state);
          const copied = await navigator.clipboard.writeText(code).then(() => true, () => false);
          m.close();
          showCode(code, copied);
        } catch (e) { toast('Nie udało się utworzyć kodu: ' + e.message, { error: true }); }
      } }),
      btn('Zapisz plik', { primary: true, icon: 'download', onClick: async () => {
        if (!state.settings && !state.library) return toast('Wybierz, co zapisać', { error: true });
        flush();
        const out = makeBackup(state);
        const day = new Date().toISOString().slice(0, 10);
        try {
          const f = await window.jm.backup.export(JSON.stringify(out, null, 1), `JustMusic ${day}.json`);
          if (!f) return;
          m.close();
          toast('Zapisano ustawienia', { action: { label: 'Pokaż', onClick: () => window.jm.shell.show(f) } });
        } catch (e) { toast('Nie udało się zapisać: ' + e.message, { error: true }); }
      } }),
    ),
  ]);
}

// ---------- kod tekstowy (do wklejenia na innym urządzeniu, np. telefonie) ----------
// JM1.<base64url(deflate(JSON))>. W kodzie nie ma kluczy Spotify ani danych pluginów (tokenów),
// bo kod łatwo przypadkiem wkleić w publicznym miejscu.
const CODE_PREFIX = 'JM1.';

async function pack(text, compress) {
  const stream = new Blob([text]).stream().pipeThrough(compress ? new CompressionStream('deflate-raw') : new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
const toB64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const fromB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

// Kod ma być krótki: tylko ustawienia różne od domyślnych i sama biblioteka (playlisty, polubione,
// zakładki + potrzebne utwory) – bez historii, statystyk i zapamiętanych pomiarów (te są w pliku).
function diff(v, def) {
  if (def === undefined || v === null || typeof v !== 'object' || Array.isArray(v) || typeof def !== 'object' || def === null || Array.isArray(def)) {
    return JSON.stringify(v) === JSON.stringify(def) ? undefined : v;
  }
  const out = {};
  for (const k of Object.keys(v)) { const d = diff(v[k], def[k]); if (d !== undefined) out[k] = d; }
  return Object.keys(out).length ? out : undefined;
}
function fill(v, def) {
  if (v === undefined) return structuredClone(def);
  if (typeof def !== 'object' || def === null || Array.isArray(def) || typeof v !== 'object' || v === null || Array.isArray(v)) return v;
  const out = structuredClone(def);
  for (const k of Object.keys(v)) out[k] = fill(v[k], def[k]);
  return out;
}
const ytThumb = (id) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;

export async function makeCode(parts) {
  const b = { justmusic: 'backup', format: FORMAT, code: 1, version: S.version, exportedAt: new Date().toISOString() };
  if (parts.settings) {
    const s = structuredClone(S.settings);
    if (s.spotify) s.spotify = { ...s.spotify, clientId: '', clientSecret: '' };
    if (s.plugins) s.plugins = { ...s.plugins, data: {} };
    if (s.downloads) delete s.downloads.dir;
    b.settings = diff(s, DEFAULT_SETTINGS) || {};
  }
  if (parts.library) {
    const d = S.data;
    const ids = new Set([...d.liked, ...d.playlists.flatMap((p) => p.trackIds || []), ...d.bookmarks.filter((x) => x.type === 'track').map((x) => x.ref)]);
    const tracks = {};
    for (const id of ids) {
      const t = d.tracks[id];
      if (!t || t.source === 'local') continue; // pliki z dysku nie istnieją na innym urządzeniu
      const o = { ...t };
      delete o.id;
      if (o.ytId && o.thumb === ytThumb(o.ytId)) delete o.thumb;
      tracks[id] = o;
    }
    b.data = { playlists: d.playlists, liked: d.liked, bookmarks: d.bookmarks, tracks };
  }
  return CODE_PREFIX + toB64(await pack(JSON.stringify(b), true));
}

async function parseCode(code) {
  const raw = String(code || '').replace(/\s+/g, '');
  if (!raw.startsWith(CODE_PREFIX)) throw new Error('To nie jest kod ustawień JustMusic (powinien zaczynać się od „JM1.”)');
  let text;
  try { text = new TextDecoder().decode(await pack(fromB64(raw.slice(CODE_PREFIX.length)), false)); } catch { throw new Error('Kod jest niepełny albo uszkodzony – skopiuj go jeszcze raz w całości'); }
  const b = parse(text);
  const j = JSON.parse(text);
  if (j.code && b.settings) b.settings = fill(b.settings, DEFAULT_SETTINGS);
  if (j.code && b.data?.tracks) {
    for (const [id, t] of Object.entries(b.data.tracks)) {
      t.id = id;
      if (t.ytId && !t.thumb) t.thumb = ytThumb(t.ytId);
    }
  }
  return b;
}

// ---------- kod QR (komputer → telefon) ----------
// Krótki kod = jeden kod QR. Dłuższy = kilka kodów „JMQ/<nr>/<ile>/<kawałek>” wyświetlanych po kolei;
// skaner w aplikacji zbiera wszystkie części.
const QR_CHUNK = 500;
export function qrSvg(text) {
  const q = qrcode(0, 'L');
  q.addData(text, 'Byte');
  q.make();
  return q.createSvgTag({ cellSize: 4, margin: 3, scalable: true });
}
export function qrParts(code) {
  if (code.length <= QR_CHUNK) return [code];
  const n = Math.ceil(code.length / QR_CHUNK);
  return Array.from({ length: n }, (_, i) => `JMQ/${i + 1}/${n}/${code.slice(i * QR_CHUNK, (i + 1) * QR_CHUNK)}`);
}
function qrBox(code) {
  const parts = qrParts(code);
  const svgs = parts.map(qrSvg);
  const pic = h('div.qr-pic', { html: svgs[0] });
  const label = h('div.muted', { style: { fontSize: '12px', textAlign: 'center' } });
  let i = 0;
  const show = () => { pic.innerHTML = svgs[i]; label.textContent = parts.length > 1 ? `Kod ${i + 1} z ${parts.length} – zmienia się sam, trzymaj telefon skierowany na ekran` : ''; };
  show();
  const timer = parts.length > 1 ? setInterval(() => { i = (i + 1) % parts.length; show(); }, 1100) : null;
  return { el: h('div.qr-box', null, pic, label), stop: () => clearInterval(timer) };
}

function showCode(code, copied = true) {
  const ta = h('textarea.input', { rows: 3, readonly: true, style: { fontFamily: 'monospace', fontSize: '12px', wordBreak: 'break-all' } });
  ta.value = code;
  const qr = S.mobile ? null : qrBox(code);
  const m = modal([
    h('h3', { html: `${icon('copy')} Kod ustawień` }),
    h('p', { text: S.mobile
      ? `${copied ? 'Skopiowano do schowka' : 'Kod poniżej'} (${code.length} znaków). Na drugim urządzeniu: Ustawienia → O aplikacji → Wklej kod.`
      : 'Na telefonie: Ustawienia → O aplikacji → Wklej kod → Zeskanuj kod QR i skieruj aparat na ten ekran. Kod jest też w schowku – możesz go wkleić np. na innym komputerze.' }),
    qr?.el,
    ta,
    h('p.muted', { style: { fontSize: '12px' }, text: 'Kod nie zawiera kluczy Spotify ani danych pluginów.' }),
    h('div.modal-actions', null,
      window.jm.share ? btn('Udostępnij', { icon: 'external', onClick: () => window.jm.share(code) }) : null,
      btn('Kopiuj ponownie', { icon: 'copy', onClick: () => navigator.clipboard.writeText(code).then(() => toast('Skopiowano')) }),
      btn('Gotowe', { primary: true, onClick: () => m.close() })),
  ], { wide: true, onClose: () => qr?.stop() });
}

// ---------- skaner QR (telefon) ----------
// skaner tylko na telefonie (na komputerze kod się wkleja); dekoder jsQR działa bez Usług Google
const canScan = () => !!S.mobile && !!navigator.mediaDevices?.getUserMedia;

function scanQr(onCode) {
  const video = h('video', { playsInline: true, muted: true, autoplay: true });
  const status = h('div.qr-status', { text: 'Skieruj aparat na kod QR na ekranie komputera…' });
  let stream = null;
  let stopped = false;
  const parts = new Map();
  const stop = () => { stopped = true; stream?.getTracks().forEach((t) => t.stop()); };
  const close = () => { stop(); m.close(); };
  const m = modal([
    h('h3', { html: `${icon('search')} Skanowanie kodu QR` }),
    h('div.qr-video', null, video),
    status,
    h('div.modal-actions', null, btn('Anuluj', { cls: 'ghost', onClick: close })),
  ], { onClose: stop });
  const found = (v) => {
    if (v.startsWith(CODE_PREFIX) || /^JMP-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(v)) { close(); onCode(v); return true; }
    const mm = v.match(/^JMQ\/(\d+)\/(\d+)\/(.*)$/s);
    if (!mm) return false;
    const total = Number(mm[2]);
    if (!parts.has(mm[1])) { parts.set(mm[1], mm[3]); navigator.vibrate?.(30); }
    status.textContent = `Zeskanowano ${parts.size} z ${total} kodów…`;
    if (parts.size < total) return false;
    close();
    onCode(Array.from({ length: total }, (_, i) => parts.get(String(i + 1))).join(''));
    return true;
  };
  (async () => {
    let jsQR;
    try {
      [stream, jsQR] = await Promise.all([
        navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 1280 } }, audio: false }),
        import('./vendor/jsqr.mjs').then((x) => x.default),
      ]);
    } catch { status.textContent = 'Brak dostępu do aparatu – zezwól na niego w ustawieniach telefonu albo wklej kod ręcznie.'; return; }
    if (stopped) { stop(); return; }
    video.srcObject = stream;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    while (!stopped) {
      if (video.readyState >= 2 && video.videoWidth) {
        const scale = Math.min(1, 900 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const r = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
        if (r?.data && found(r.data)) return;
      }
      await new Promise((res) => setTimeout(res, 120));
    }
  })();
}

export { scanQr as scanQrCode };

/** Import z kodu: okienko do wklejenia, potem ten sam wybór co przy pliku */
export function importCode() {
  const ta = h('textarea.input', { rows: 5, placeholder: 'JM1.…', style: { fontFamily: 'monospace', fontSize: '12px', wordBreak: 'break-all' } });
  const go = async () => {
    try {
      const b = await parseCode(ta.value);
      m.close();
      chooseImport(b);
    } catch (e) { toast(e.message, { error: true }); }
  };
  const m = modal([
    h('h3', { html: `${icon('upload')} Wklej kod ustawień` }),
    h('p', { text: canScan()
      ? 'Na komputerze: Ustawienia → O aplikacji → Eksportuj → Kopiuj jako kod. Potem zeskanuj pokazany kod QR albo wklej kod tekstowy.'
      : 'Wklej kod skopiowany w JustMusic na innym urządzeniu (Eksportuj → Kopiuj jako kod).' }),
    canScan() ? btn('Zeskanuj kod QR', { primary: true, icon: 'search', onClick: () => scanQr((code) => { ta.value = code; go(); }) }) : null,
    ta,
    h('div.modal-actions', null,
      btn('Wklej ze schowka', { icon: 'copy', onClick: async () => { try { ta.value = await navigator.clipboard.readText(); } catch { toast('Wklej kod ręcznie (przytrzymaj pole → Wklej)'); } } }),
      btn('Anuluj', { cls: 'ghost', onClick: () => m.close() }),
      btn('Dalej', { primary: true, onClick: go })),
  ], { wide: true });
}

function parse(text) {
  const j = JSON.parse(text);
  if (j?.justmusic === 'backup') return { settings: j.settings || null, data: j.data || null, version: j.version, at: j.exportedAt };
  if (j?.justmusicBackup) return { settings: null, data: j.data || null }; // dawna kopia ze schowka
  throw new Error('To nie jest plik z ustawieniami JustMusic');
}

/** łączy bibliotekę z pliku z obecną (nic nie znika) */
function mergeLibrary(d) {
  const cur = S.data;
  Object.assign(cur.tracks, d.tracks || {});
  const ids = new Set(cur.playlists.map((p) => p.id));
  for (const p of d.playlists || []) if (p?.id && !ids.has(p.id)) cur.playlists.push(p);
  cur.liked = [...new Set([...(d.liked || []), ...cur.liked])];
  const bm = new Set(cur.bookmarks.map((b) => b.id));
  for (const b of d.bookmarks || []) if (b?.id && !bm.has(b.id)) cur.bookmarks.push(b);
  cur.history = [...cur.history, ...(d.history || [])].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 1000);
  cur.searches = [...new Set([...(cur.searches || []), ...(d.searches || [])])].slice(0, 50);
  for (const k of ['spMap', 'lufs', 'trim']) cur[k] = { ...(d[k] || {}), ...(cur[k] || {}) };
  // podsumowanie roku: z każdego roku zostaje pełniejsza wersja (więcej przesłuchanego czasu)
  if (d.stats?.years) {
    cur.stats = cur.stats || { years: {}, seeded: true };
    cur.stats.years = cur.stats.years || {};
    for (const [y, v] of Object.entries(d.stats.years)) {
      if (!cur.stats.years[y] || (v?.sec || 0) > (cur.stats.years[y].sec || 0)) cur.stats.years[y] = structuredClone(v);
    }
  }
}

/** Wczytuje kopię do stanu aplikacji (bez przeładowania interfejsu) */
export function applyBackup(b, { settings = true, library = true, mode = 'merge' } = {}) {
  if (settings && b.settings) {
    const keepDir = S.settings.downloads?.dir;
    for (const k of Object.keys(S.settings)) if (!(k in b.settings) && !(k in DEFAULT_SETTINGS)) delete S.settings[k];
    Object.assign(S.settings, structuredClone(b.settings));
    // folder pobierania jest z innego komputera – zostaje obecny
    if (S.settings.downloads && keepDir) S.settings.downloads.dir = keepDir;
    S.settings.onboarded = true;
  }
  if (library && b.data) {
    if (mode === 'replace') {
      for (const [k, v] of Object.entries(b.data)) if (!DATA_SKIP.includes(k)) S.data[k] = structuredClone(v);
    } else mergeLibrary(b.data);
    saveData();
  }
}

/** Zawartość pliku kopii → obiekt kopii (rzuca błąd, gdy to nie kopia JustMusic) */
export { parse as parseBackup };

/** Obecny stan jako obiekt kopii */
export function makeBackup({ settings = true, library = true } = {}) {
  const out = { justmusic: 'backup', format: FORMAT, version: S.version, exportedAt: new Date().toISOString() };
  if (settings) out.settings = structuredClone(S.settings);
  if (library) {
    out.data = {};
    for (const [k, v] of Object.entries(S.data)) if (!DATA_SKIP.includes(k)) out.data[k] = v;
  }
  return out;
}

function reloadUi() {
  const wasPlaying = player.P.playing;
  player.saveSession();
  S.data.session = { ...(S.data.session || {}), resumeAfterReload: { playing: wasPlaying } };
  flush();
  setTimeout(() => location.reload(), 200);
}

export async function importBackup() {
  let b;
  try {
    const text = await window.jm.backup.import();
    if (!text) return;
    b = parse(text);
  } catch (e) {
    return toast(e.message.startsWith('Unexpected') ? 'Plik jest uszkodzony' : e.message, { error: true });
  }
  chooseImport(b);
}

function chooseImport(b) {
  const { box, state } = checks({ settings: !!b.settings, library: !!b.data }, { settings: true, library: true });
  let mode = 'merge';
  const modeSel = h('select.input', { on: { change: () => { mode = modeSel.value; } } },
    h('option', { value: 'merge', text: 'Połącz z obecną (nic nie znika)' }),
    h('option', { value: 'replace', text: 'Zastąp obecną' }));
  const info = [b.version ? `JustMusic ${b.version}` : null, b.at ? new Date(b.at).toLocaleString() : null].filter(Boolean).join(' · ');
  const m = modal([
    h('h3', { html: `${icon('upload')} Importuj ustawienia` }),
    h('p', { text: 'Wybierz, co wczytać.' + (info ? ` (${info})` : '') }),
    box,
    b.data ? h('div.setting', null, h('div.label', null, h('div.t', { text: 'Biblioteka' })), modeSel) : null,
    h('p.muted', { style: { fontSize: '12px' }, text: 'Po imporcie interfejs wczyta się ponownie, a muzyka zagra dalej.' }),
    h('div.modal-actions', null,
      btn('Anuluj', { cls: 'ghost', onClick: () => m.close() }),
      btn('Importuj', { primary: true, icon: 'upload', onClick: () => {
        if (!state.settings && !state.library) return toast('Wybierz, co wczytać', { error: true });
        applyBackup(b, { settings: state.settings, library: state.library, mode });
        m.close();
        toast('Zaimportowano – wczytuję ponownie…');
        reloadUi();
      } }),
    ),
  ]);
}
