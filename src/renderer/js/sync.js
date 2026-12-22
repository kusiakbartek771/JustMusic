// Profil JustMusic (nieobowiązkowy): po zalogowaniu ustawienia i biblioteka synchronizują się
// między urządzeniami przez serwer profili (server/sync, Cloudflare Worker).
// Hasło nie wychodzi z urządzenia – serwer dostaje tylko PBKDF2(hasło).
// Nie są synchronizowane rzeczy zależne od urządzenia (foldery, ścieżki, klucze Spotify, dane pluginów).
import { S, on, emit, saveData, saveSettings, DEFAULT_SETTINGS } from './state.js';

const LS = 'jm:sync';
const PUSH_DELAY = 4000;
const PULL_EVERY = 60_000;

// ustawienia, które zostają na tym urządzeniu
const DEVICE_SETTINGS = [
  ['downloads', 'dir'], ['library'], ['system'], ['spotify'], ['plugins', 'data'], ['updates'], ['onboarded'],
  ['youtube', 'cookiesBrowser'], ['youtube', 'ytdlpPath'], ['youtube', 'ffmpegPath'], ['youtube', 'extraArgs'],
];
const LIBRARY_KEYS = ['playlists', 'liked', 'bookmarks', 'history', 'searches', 'spMap', 'stats'];

export const SYNC = { state: 'off', error: null, at: 0 }; // off | idle | syncing | error

let acct = null;
try { acct = JSON.parse(localStorage.getItem(LS) || 'null'); } catch {}
const store = () => (acct ? localStorage.setItem(LS, JSON.stringify(acct)) : localStorage.removeItem(LS));
const setState = (state, error = null) => { SYNC.state = state; SYNC.error = error; if (state === 'idle') SYNC.at = Date.now(); emit('sync'); };

export const account = () => acct;
export const serverUrl = () => (localStorage.getItem('jm:syncServer') || S.config?.syncUrl || '').replace(/\/+$/, '');
export const available = () => !!serverUrl();
const deviceName = () => (S.mobile ? (S.sys?.os || 'Telefon') : ({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[S.platform] || 'Komputer'));

// ---------- serwer ----------
async function api(method, path, body, token = acct?.token) {
  const server = acct?.server || serverUrl();
  if (!server) throw new Error('Synchronizacja nie jest skonfigurowana');
  let res;
  try {
    res = await fetch(server + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch { throw Object.assign(new Error('Brak połączenia z serwerem profili'), { offline: true }); }
  if (res.status === 304) return { status: 304 };
  let data = null;
  try { data = await res.json(); } catch {}
  if (res.status === 401 && token) { loggedOut('Sesja wygasła – zaloguj się ponownie'); }
  if (!res.ok && res.status !== 409) throw Object.assign(new Error(data?.error || `Serwer: HTTP ${res.status}`), { status: res.status });
  return { status: res.status, ...data };
}

/** Hasło → klucz (PBKDF2, 200 000 rund) – liczone na urządzeniu, serwer nie zna hasła */
async function passKey(name, password) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('justmusic:' + name.trim().toLowerCase()), iterations: 200_000 }, base, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------- migawka i scalanie ----------
const getPath = (o, p) => p.reduce((a, k) => (a == null ? undefined : a[k]), o);
function setPath(o, p, v) {
  let cur = o;
  for (const k of p.slice(0, -1)) cur = cur[k] ??= {};
  if (v === undefined) delete cur[p.at(-1)]; else cur[p.at(-1)] = v;
}

function snapshot() {
  const settings = structuredClone(S.settings);
  for (const p of DEVICE_SETTINGS) setPath(settings, p, undefined);
  const lib = {};
  for (const k of LIBRARY_KEYS) lib[k] = structuredClone(S.data[k]);
  lib.history = (lib.history || []).slice(0, 500);
  // tylko utwory, do których coś się odwołuje (bez plików z dysku – ich nie ma na innym urządzeniu)
  const ids = new Set([...lib.liked, ...lib.playlists.flatMap((p) => p.trackIds || []), ...lib.history.map((x) => x.id),
    ...lib.bookmarks.map((b) => b.ref).filter((r) => typeof r === 'string')]);
  lib.tracks = {};
  for (const id of ids) { const t = S.data.tracks[id]; if (t && t.source !== 'local') lib.tracks[id] = t; }
  return { v: 1, settings, library: lib };
}

function hashOf(obj) {
  const s = JSON.stringify(obj);
  let h1 = 0x811c9dc5, h2 = 0;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = (h2 * 31 + c) | 0; }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36) + s.length.toString(36);
}

/** Konflikt (zmiany tu i na innym urządzeniu): biblioteki się łączą, ustawienia zostają z tego urządzenia */
function mergeSnaps(local, remote) {
  const L = local.library, R = remote.library || {};
  const byId = new Map();
  for (const p of [...(R.playlists || []), ...L.playlists]) {
    const cur = byId.get(p.id);
    if (!cur || (p.updated || 0) >= (cur.updated || 0)) byId.set(p.id, p);
  }
  const bm = new Map([...(R.bookmarks || []), ...L.bookmarks].map((b) => [b.id, b]));
  const hist = [...L.history, ...(R.history || [])].sort((a, b) => (b.at || 0) - (a.at || 0))
    .filter((x, i, a) => i === 0 || x.id !== a[i - 1].id || x.at !== a[i - 1].at).slice(0, 500);
  const years = { ...(R.stats?.years || {}) };
  for (const [y, v] of Object.entries(L.stats?.years || {})) if (!years[y] || (v?.sec || 0) >= (years[y].sec || 0)) years[y] = v;
  return {
    v: 1,
    settings: local.settings,
    library: {
      playlists: [...byId.values()],
      liked: [...new Set([...L.liked, ...(R.liked || [])])],
      bookmarks: [...bm.values()],
      history: hist,
      searches: [...new Set([...L.searches, ...(R.searches || [])])].slice(0, 50),
      spMap: { ...(R.spMap || {}), ...L.spMap },
      stats: { ...(L.stats || {}), years },
      tracks: { ...(R.tracks || {}), ...L.tracks },
    },
  };
}

let applying = false;
async function applySnap(snap) {
  if (!snap) return;
  applying = true;
  try {
    const before = JSON.stringify(S.settings);
    if (snap.settings) {
      const next = structuredClone(snap.settings);
      for (const p of DEVICE_SETTINGS) setPath(next, p, structuredClone(getPath(S.settings, p)));
      for (const k of Object.keys(DEFAULT_SETTINGS)) if (!(k in next)) next[k] = structuredClone(S.settings[k]);
      const langBefore = S.settings.lang;
      for (const k of Object.keys(S.settings)) delete S.settings[k];
      Object.assign(S.settings, next);
      if (JSON.stringify(S.settings) !== before) {
        saveSettings();
        (await import('./theme.js')).applyAll();
        if (S.settings.lang !== langBefore) {
          // zmiana języka wymaga przeładowania interfejsu (jak przy ręcznej zmianie) – muzyka gra dalej
          const player = await import('./player.js');
          const wasPlaying = player.P.playing;
          player.saveSession();
          S.data.session = { ...(S.data.session || {}), resumeAfterReload: { playing: wasPlaying } };
          (await import('./state.js')).flush();
          setTimeout(() => location.reload(), 300);
        }
        emit('settings');
      }
    }
    const lib = snap.library;
    if (lib) {
      Object.assign(S.data.tracks, lib.tracks || {});
      for (const k of LIBRARY_KEYS) if (lib[k] !== undefined) S.data[k] = lib[k];
      saveData();
      for (const ev of ['playlists', 'liked', 'bookmarks', 'library']) emit(ev);
      const r = await import('./router.js');
      if (['home', 'playlist', 'liked', 'bookmarks', 'library'].includes(r.route.name)) r.refresh();
    }
  } finally {
    applying = false;
  }
}

// ---------- synchronizacja ----------
let busy = null;
let pushTimer = null;

async function pull() {
  if (!acct) return;
  const r = await api('GET', `/v1/sync?rev=${acct.rev || 0}`);
  if (r.status === 304 || r.unchanged) return;
  if (!r.body) { acct.rev = r.rev || 0; acct.hash = null; store(); return; } // pusty profil – wyśle push
  const dirty = hashOf(snapshot()) !== acct.hash;
  if (dirty && acct.hash) {
    await applySnap(mergeSnaps(snapshot(), r.body));
    acct.rev = r.rev;
    acct.hash = null; // scalone – trzeba wysłać
  } else {
    await applySnap(r.body);
    acct.rev = r.rev;
    acct.hash = hashOf(snapshot());
  }
  store();
}

async function push() {
  if (!acct) return;
  for (let i = 0; i < 3; i++) {
    const snap = snapshot();
    const h = hashOf(snap);
    if (h === acct.hash) return;
    const r = await api('PUT', '/v1/sync', { base: acct.rev || 0, body: snap, device: deviceName() });
    if (r.status === 409) { await pull(); continue; }
    acct.rev = r.rev;
    acct.hash = h;
    store();
    return;
  }
}

/** Pełna synchronizacja: pobierz zmiany z innych urządzeń, potem wyślij swoje */
export function syncNow() {
  if (!acct) return Promise.resolve();
  if (busy) return busy;
  setState('syncing');
  busy = (async () => {
    try {
      await pull();
      await push();
      if (acct) setState('idle');
    } catch (e) {
      if (acct) setState('error', e.message);
    } finally {
      busy = null;
    }
  })();
  return busy;
}

function schedulePush() {
  if (!acct || applying) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(syncNow, PUSH_DELAY);
}

// ---------- konto ----------
function loggedOut(reason) {
  acct = null;
  store();
  setState('off', reason || null);
}

/** Logowanie albo założenie profilu. mode: 'login' | 'register'. Zwraca, czy profil ma już dane. */
export async function signIn(mode, name, password) {
  name = name.trim();
  if (password.length < 8) throw new Error('Hasło musi mieć co najmniej 8 znaków');
  const key = await passKey(name, password);
  const r = await api(mode === 'register' ? 'POST' : 'POST', mode === 'register' ? '/v1/register' : '/v1/login', { name, key, device: deviceName() }, null);
  if (r.status === 409) throw new Error(r.error || 'Ta nazwa jest już zajęta');
  acct = { server: serverUrl(), name: r.name, token: r.token, rev: 0, hash: null };
  store();
  const remote = await api('GET', '/v1/sync');
  return { remote: remote.body ? remote : null };
}

/** Po zalogowaniu: co zrobić z danymi z tego urządzenia */
export async function firstSync(remote, how) {
  if (remote?.body) {
    if (how === 'remote') await applySnap(remote.body);
    else await applySnap(mergeSnaps(snapshot(), remote.body));
    acct.rev = remote.rev;
    acct.hash = how === 'remote' ? hashOf(snapshot()) : null;
    store();
  }
  await syncNow();
}

export const hasLocalData = () => S.data.playlists.length > 0 || S.data.liked.length > 0 || S.data.bookmarks.length > 0;

export async function signOut() {
  try { await api('POST', '/v1/logout'); } catch {}
  loggedOut();
}

export async function deleteAccount() {
  await api('DELETE', '/v1/account');
  loggedOut();
}

export async function profileInfo() {
  return api('GET', '/v1/me');
}

// ---------- start ----------
let started = false;
function startLoop() {
  if (started) return;
  started = true;
  setInterval(() => { if (acct && document.visibilityState === 'visible') syncNow(); }, PULL_EVERY);
  document.addEventListener('visibilitychange', () => { if (acct && document.visibilityState === 'visible') syncNow(); });
  window.addEventListener('online', () => { if (acct) syncNow(); });
}

export function setupSync() {
  on('dirty', schedulePush);
  setupPresence();
  startLoop();
  if (!acct) { setState('off'); return; }
  syncNow();
}

// ---------- JustTalk: znajomi widzą, czego słuchasz ----------
// Po zalogowaniu do Konta Just aplikacja wysyła swoją aktywność (tylko tytuł i wykonawcę grającego utworu).
let presTimer = null;
let lastPres = '';
async function sendPresence(force = false) {
  if (!acct || S.settings?.talk?.share === false) return;
  const player = await import('./player.js');
  const t = player.P.current;
  const activity = t && player.P.playing ? { type: 'music', title: t.title || '', artist: t.artist || '' } : null;
  const sig = JSON.stringify(activity);
  if (!force && sig === lastPres) return;
  lastPres = sig;
  try { await api('PUT', '/v1/presence', { app: 'JustMusic', activity }); } catch {}
}
export async function clearPresence() {
  lastPres = 'null';
  try { await api('PUT', '/v1/presence', { app: 'JustMusic', activity: null }); } catch {}
}
export function setupPresence() {
  const later = () => { clearTimeout(presTimer); presTimer = setTimeout(() => sendPresence(), 2500); };
  on('track', later);
  on('state', later);
  // co minutę odświeżenie, żeby znajomi nie widzieli starej piosenki po zamknięciu aplikacji
  setInterval(() => { if (lastPres !== 'null') sendPresence(true); }, 60_000);
}
