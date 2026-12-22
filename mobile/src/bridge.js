// JustMusic na Androida: ten sam interfejs co na komputerze, a zamiast procesu głównego Electrona
// (window.jm z preload.js) – natywna wtyczka JustNative (YouTube przez NewPipe, pobieranie,
// muzyka z telefonu, powiadomienie odtwarzania). Funkcje typowo komputerowe (okno, mini odtwarzacz,
// skróty globalne, Discord, nakładki, widżety, pluginy) są tu wyłączone.
import { registerPlugin } from '@capacitor/core';
import { App } from '@capacitor/app';
import { fetchSpotify } from '../../src/main/spotify.js';
import { parseFile } from '../../src/main/csvimport.js';

const N = registerPlugin('JustNative');
const v = (p) => p.then((r) => r?.v);
const BUILD = __JM_BUILD__; // wstawiane przy budowaniu (scripts/build-www.mjs)
const info = v(N.info());

// ---------- zdarzenia ----------
const subs = { dl: new Set(), cmd: new Set(), update: new Set() };
const listen = (key) => (fn) => { subs[key].add(fn); return () => subs[key].delete(fn); };
const fire = (key, payload) => subs[key].forEach((fn) => { try { fn(payload); } catch (e) { console.error(e); } });
N.addListener('dl', (p) => fire('dl', p));
N.addListener('command', (p) => fire('cmd', p));

// ---------- YouTube ----------
const JUNK = /\s*[([][^)\]]*\b(official|lyrics?|video|audio|visuali[sz]er|teledysk|clip|hd|hq|4k|mv|m\/v)\b[^)\]]*[)\]]\s*/gi;
function cleanMeta(rawTitle, channel) {
  let title = (rawTitle || '').replace(JUNK, ' ').replace(/\s{2,}/g, ' ').trim();
  let artist = (channel || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim();
  const m = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (m && !/ - Topic$/i.test(channel || '')) { artist = m[1].trim(); title = m[2].trim(); }
  title = title.replace(/^["“](.+)["”]$/, '$1');
  return { title: title || rawTitle || '', artist };
}
function mapEntry(e) {
  if (!e?.id) return null;
  const { title, artist } = cleanMeta(e.title, e.channel);
  return {
    id: 'yt:' + e.id, source: 'youtube', ytId: e.id, title, artist, album: '',
    duration: Math.round(e.duration || 0), thumb: `https://i.ytimg.com/vi/${e.id}/mqdefault.jpg`,
    rawTitle: e.title || '', channel: e.channel || '',
  };
}

const searchCache = new Map();
async function search(q, n = 25) {
  n = Math.max(5, Math.min(60, n | 0));
  const key = `${n}|${String(q).trim().toLowerCase()}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < 15 * 60e3) return hit.list;
  const list = (await v(N.ytSearch({ q, n }))).map(mapEntry).filter(Boolean);
  if (list.length) {
    searchCache.set(key, { list, at: Date.now() });
    if (searchCache.size > 100) searchCache.delete(searchCache.keys().next().value);
  }
  return list;
}

const BAD = ['live', 'cover', 'karaoke', 'instrumental', 'remix', 'sped up', 'slowed', 'nightcore', '8d', 'reverb', 'reaction', 'tutorial', 'lesson', 'bass boosted'];
async function resolve({ title, artist, duration }) {
  const entries = await v(N.ytSearch({ q: `${artist ? artist + ' - ' : ''}${title} audio`, n: 8 }));
  if (!entries.length) throw new Error('Nie znaleziono utworu na YouTube');
  const want = `${title} ${artist}`.toLowerCase();
  const words = title.toLowerCase().split(/\W+/).filter((w) => w.length > 1);
  let best = null;
  let bestScore = -Infinity;
  entries.forEach((e, i) => {
    const t = (e.title || '').toLowerCase();
    const ch = (e.channel || '').toLowerCase();
    let s = -i * 2;
    if (duration && e.duration) {
      const d = Math.abs(e.duration - duration);
      s += d <= 3 ? 30 : d <= 8 ? 15 : d <= 20 ? 0 : -25 - Math.min(d, 120) / 4;
    }
    s += words.filter((w) => t.includes(w)).length * 4;
    if (artist && (ch.includes(artist.toLowerCase()) || t.includes(artist.toLowerCase()))) s += 12;
    if (/ - topic$/.test(ch)) s += 10;
    if (/official audio|audio/.test(t)) s += 4;
    for (const b of BAD) if (t.includes(b) && !want.includes(b)) s -= 18;
    if (s > bestScore) { bestScore = s; best = e; }
  });
  return best.id;
}

async function fromUrl(url) {
  const r = await v(N.ytUrl({ url }));
  return { kind: r.kind, name: r.name || 'YouTube', author: r.author || '', cover: r.cover || null, tracks: (r.entries || []).map(mapEntry).filter(Boolean) };
}

// ---------- pliki ----------
const pick = (multiple = false) => v(N.pickFiles({ multiple }));
const saveText = (name, text, mime = 'application/octet-stream') => v(N.saveFile({ name, text, mime }));

function parseM3U(file) {
  const entries = [];
  let infoLine = null;
  for (const raw of file.text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) { infoLine = line.slice(line.indexOf(',') + 1); continue; }
    if (line.startsWith('#')) continue;
    if (/^https?:/.test(line)) entries.push({ ref: line, info: infoLine });
    infoLine = null;
  }
  return { name: file.name.replace(/\.m3u8?$/i, ''), local: [], urls: entries };
}

// ---------- muzyka z telefonu ----------
const LIB_KEY = 'jm:phoneLibrary';
const PHONE = 'Telefon';
function mapLocal(t, base) {
  const name = t.path.split('/').pop().replace(/\.[^.]+$/, '');
  let title = t.title || name;
  let artist = t.artist || '';
  // pliki bez tagów (np. pobrane): „Wykonawca - Tytuł” w nazwie
  const m = !artist && title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (m) { artist = m[1].trim(); title = m[2].trim(); }
  return {
    id: 'local:' + t.path, source: 'local', path: t.path,
    title, artist: artist || 'Nieznany wykonawca', album: t.album || '',
    year: t.year || null, trackNo: t.trackNo || null, genre: '', duration: t.duration || 0,
    thumb: `${base}/cover?p=${encodeURIComponent(t.path)}`, added: t.added || 0,
  };
}

// ---------- aktualizacje (APK z GitHub Releases) ----------
let upd = { state: 'idle', version: null, percent: 0, notes: '', url: null, error: null, auto: false };
const setUpd = (patch) => { upd = { ...upd, ...patch }; fire('update', upd); return upd; };
function newer(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}
async function checkUpdate() {
  try {
    setUpd({ state: 'checking', error: null });
    const res = await fetch(`https://api.github.com/repos/${BUILD.repo}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error('GitHub: HTTP ' + res.status);
    const r = await res.json();
    const latest = String(r.tag_name || '').replace(/^v/, '');
    const apk = (r.assets || []).find((a) => /android.*\.apk$/i.test(a.name)) || (r.assets || []).find((a) => /\.apk$/i.test(a.name));
    if (!latest || !apk || !newer(latest, (await info).version)) return setUpd({ state: 'none' });
    return setUpd({ state: 'available', version: latest, notes: String(r.body || '').slice(0, 2000), url: r.html_url, download: apk.browser_download_url });
  } catch (e) {
    return setUpd({ state: 'error', error: e.message });
  }
}

// ---------- opinie (webhook Discorda, jak w wersji na komputer) ----------
const sent = [];
async function sendFeedback(msg) {
  if (!BUILD.feedbackWebhook) throw new Error('Wysyłanie opinii nie jest skonfigurowane');
  const now = Date.now();
  while (sent.length && now - sent[0] > 3600e3) sent.shift();
  if (sent.length && now - sent[sent.length - 1] < 30e3) throw new Error('Poczekaj chwilę przed wysłaniem kolejnej opinii');
  if (sent.length >= 8) throw new Error('Limit opinii na godzinę – spróbuj później');
  const clip = (t, n) => String(t || '').slice(0, n);
  const embed = {
    title: clip(msg.title || 'Opinia', 250),
    description: clip(msg.text, 4000) || '—',
    color: { bug: 0xff5c7a, idea: 0xfacc15, ui: 0x7c5cff, survey: 0x3ddc97 }[msg.kind] || 0x7c5cff,
    fields: (msg.fields || []).slice(0, 20).map((f) => ({ name: clip(f.name, 250) || '—', value: clip(f.value, 1000) || '—', inline: !!f.inline })),
    footer: { text: clip(`JustMusic ${(await info).version} · Android`, 200) },
    timestamp: new Date().toISOString(),
  };
  const res = await fetch(BUILD.feedbackWebhook + '?wait=true', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: msg.kind === 'survey' ? 'JustMusic – ankieta' : 'JustMusic – opinie', embeds: [embed], allowed_mentions: { parse: [] } }),
  });
  if (!res.ok) throw new Error('Nie udało się wysłać (HTTP ' + res.status + ')');
  sent.push(now);
  return true;
}

// ---------- pluginy ----------
const PLUGINS_KEY = 'jm:plugins';
const installedIds = () => { try { return JSON.parse(localStorage.getItem(PLUGINS_KEY) || '[]'); } catch { return []; } };
const setInstalled = (ids) => localStorage.setItem(PLUGINS_KEY, JSON.stringify(ids));
const installedPlugins = () => BUILD.plugins.filter((p) => installedIds().includes(p.id));

// ---------- niedostępne na telefonie ----------
const off = () => Promise.reject(new Error('Niedostępne w wersji na telefon'));
const nothing = () => Promise.resolve(null);
const noListen = () => () => {};

window.jm = {
  platform: 'android',
  mobile: true,
  async load() {
    const i = await info;
    const r = await v(N.load());
    window.jm.mediaBase = i.base; // pliki z telefonu: http://127.0.0.1:…/media?p=…
    const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
    return {
      settings: parse(r.settings), data: parse(r.data), lastCrash: null,
      paths: { music: i.musicDir, userData: '', plugins: '' },
      version: i.version, platform: 'android', packaged: true,
      config: { repo: BUILD.repo, syncUrl: BUILD.syncUrl, feedbackUrl: BUILD.feedbackUrl, feedbackEmail: '', pluginCatalogUrl: '', feedbackDirect: !!BUILD.feedbackWebhook },
      sys: { os: `Android ${i.release} (${i.model})`, electron: '', chrome: (navigator.userAgent.match(/Chrome\/([\d.]+)/) || [])[1] || '', desktop: '', session: '' },
    };
  },
  save: (name, data) => v(N.save({ name, json: JSON.stringify(data) })),
  relaunch: () => { location.reload(); return Promise.resolve(); },
  wrapped: { save: off },
  yt: {
    config: nothing,
    status: async () => ({ ready: true, path: 'NewPipe Extractor', version: 'NewPipe', managed: true, ffmpeg: null, ffmpegManaged: false, installing: false, mobile: true }),
    install: nothing,
    onInstallProgress: noListen,
    installFfmpeg: off,
    removeFfmpeg: off,
    onFfmpegProgress: noListen,
    search,
    fromUrl,
    stream: (id, fresh) => v(N.ytAudio({ id, fresh: !!fresh })),
    warm: (ids) => N.ytWarm({ ids: (ids || []).slice(0, 2) }).then(() => null),
    resolve,
    cache: off,
    loudness: null, // bez ffmpeg – wyrównywanie głośności niedostępne
  },
  cache: { info: async () => ({ size: 0, count: 0 }), clear: nothing },
  spotify: { fetch: (url, creds) => fetchSpotify(url, creds) },
  dl: {
    start: (job) => N.download({ id: job.id, ytId: job.ytId, title: job.title || '', artist: job.artist || '', album: job.album || '' }).then(() => null),
    cancel: (id) => N.dlCancel({ id }).then(() => null),
    exists: (paths) => v(N.exists({ paths })),
    remove: (p) => v(N.remove({ path: p })),
    onProgress: listen('dl'),
  },
  lib: {
    get: async () => {
      try { return JSON.parse(localStorage.getItem(LIB_KEY) || '[]'); } catch { return []; }
    },
    scan: async (folders) => {
      if (!(folders || []).length) { localStorage.removeItem(LIB_KEY); return []; }
      const base = (await info).base;
      const tracks = (await v(N.libScan())).map((t) => mapLocal(t, base));
      localStorage.setItem(LIB_KEY, JSON.stringify(tracks));
      return tracks;
    },
    addFiles: async () => [],
    remove: async () => null,
    onProgress: noListen,
  },
  dialog: {
    // na telefonie „folder z muzyką” = cała muzyka zapisana w telefonie
    folder: async (title) => (/pobran/i.test(title || '') ? (await info).musicDir : PHONE),
    audioFiles: nothing,
  },
  m3u: {
    export: (name, tracks) => {
      const lines = ['#EXTM3U', `#PLAYLIST:${name}`];
      for (const t of tracks) { lines.push(`#EXTINF:${t.duration || -1},${t.artist ? t.artist + ' - ' : ''}${t.title}`); lines.push(t.path || t.url); }
      return saveText(`${name}.m3u8`, lines.join('\n'), 'audio/x-mpegurl');
    },
    import: async () => {
      const files = await pick(false);
      if (!files?.length) return null;
      if (files[0].error) throw new Error(files[0].error);
      return parseM3U(files[0]);
    },
  },
  csv: {
    import: async () => {
      const files = await pick(true);
      if (!files?.length) return null;
      const playlists = [];
      const errors = [];
      for (const f of files) {
        if (f.error) { errors.push(f.error); continue; }
        try { playlists.push(...parseFile(f.name, f.text)); } catch (e) { errors.push(e.message); }
      }
      return { playlists, errors };
    },
  },
  // pluginy dołączone do aplikacji (scripts/build-www.mjs) – „instalacja” tylko je włącza na liście
  plugins: {
    list: async () => installedPlugins(),
    openFolder: off,
    catalog: async () => ({ items: BUILD.plugins.map((p) => ({ ...p, remote: false })), error: null }),
    install: async (id) => { setInstalled([...new Set([...installedIds(), id])]); return installedPlugins(); },
    uninstall: async (id) => { setInstalled(installedIds().filter((x) => x !== id)); return installedPlugins(); },
  },
  pluginBase: '/jm-plugins',
  window: { minimize: nothing, toggleMaximize: nothing, close: nothing, state: async () => ({ maximized: true, fullscreen: false, focused: true }), onState: noListen },
  mini: { open: off, toggle: nothing, close: nothing, isOpen: async () => false, state: () => {}, onChanged: noListen },
  system: {
    nowPlaying: (np) => N.nowPlaying(np).then(() => null),
    progress: nothing,
    shortcutStatus: nothing,
    installShortcut: off,
    removeShortcut: off,
    getAutostart: async () => ({ enabled: false, hidden: false }),
    setAutostart: off,
    idle: async () => 0,
    globalRegister: async () => false,
    globalUnregister: nothing,
    globalClear: nothing,
    onCommand: listen('cmd'),
  },
  discord: { connect: off, disconnect: nothing, activity: nothing, status: async () => ({ connected: false }), voice: off, forget: nothing, onEvent: noListen },
  voicemon: { start: off, stop: nothing, configure: nothing, status: async () => ({ running: false }), onEvent: noListen },
  feedback: { save: (text) => saveText('JustMusic-opinia.txt', text, 'text/plain'), send: sendFeedback },
  backup: {
    export: (json, name) => saveText(name || 'JustMusic.jmbackup.json', String(json), 'application/json'),
    import: async () => {
      const files = await pick(false);
      if (!files?.length) return null;
      if (files[0].error) throw new Error(files[0].error);
      return files[0].text;
    },
  },
  update: {
    state: async () => upd,
    check: () => checkUpdate(),
    download: async () => { if (upd.download || upd.url) await N.openUrl({ url: upd.download || upd.url }); return upd; },
    install: async () => { if (upd.download || upd.url) await N.openUrl({ url: upd.download || upd.url }); return upd; },
    onStatus: listen('update'),
  },
  http: {
    get: async (url, type) => {
      if (!/^https:\/\//.test(url)) throw new Error('Tylko HTTPS');
      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return type === 'json' ? res.json() : res.text();
    },
  },
  shell: {
    open: nothing,
    show: nothing,
    external: (url) => N.openUrl({ url }).then(() => null),
  },
  win: { overlay: nothing },
  overlay: { start: off, push: nothing, stop: nothing, writeText: off },
  widgets: { caps: async () => ({}), open: off, update: nothing, post: nothing, close: nothing, closeAll: nothing, onEvent: noListen },
  share: (text) => N.share({ text }),
  setBars: (color, light) => N.setBars({ color, light }),
  onBack: (fn) => { App.addListener('backButton', () => fn()); },
  minimize: () => App.minimizeApp(),
  pathOf: () => null,
};
