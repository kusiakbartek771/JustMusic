// Import playlist z plików CSV (Exportify, TuneMyMusic, Soundiiz, arkusze…) i TXT („Wykonawca - Tytuł” w linii).
// Odczytujemy tylko tytuł, wykonawcę, album i długość; utwór jest potem dopasowywany do YouTube
// tak samo jak przy imporcie ze Spotify (źródło 'spotify', mapa spotifyId → ytId).
const path = require('path');
const crypto = require('crypto');

const MAX_ROWS = 20000;

/** Parser CSV (RFC 4180): cudzysłowy, "" w środku, nowe linie w polach. */
function parseCsv(text, delim) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f.trim())) rows.push(row);
      row = [];
      if (rows.length > MAX_ROWS) break;
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim())) rows.push(row);
  return rows;
}

/** Separator: ten z , ; \t, który najczęściej dzieli pierwszą linię (poza cudzysłowami). */
function detectDelim(text) {
  const line = text.slice(0, text.search(/\r?\n|$/));
  let best = ',';
  let max = 0;
  for (const d of [',', ';', '\t']) {
    let n = 0;
    let q = false;
    for (const c of line) { if (c === '"') q = !q; else if (c === d && !q) n++; }
    if (n > max) { max = n; best = d; }
  }
  return best;
}

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l').replace(/[^a-z0-9]+/g, ' ').trim();

// Nazwy kolumn znanych eksporterów (po normalizacji). Kolejność = pierwszeństwo.
const COLS = {
  uri: ['track uri', 'spotify id', 'spotify track id', 'spotify uri', 'spotify id', 'track id', 'spotify', 'uri', 'id'],
  title: ['track name', 'track title', 'song name', 'song title', 'title', 'name', 'song', 'track', 'tytul', 'nazwa', 'utwor'],
  artist: ['artist name s', 'artist names', 'artist name', 'artists', 'artist', 'performer', 'wykonawca', 'wykonawcy', 'artysta'],
  album: ['album name', 'album title', 'album'],
  ms: ['duration ms', 'track duration ms', 'duration in ms'],
  dur: ['duration', 'length', 'time', 'czas', 'dlugosc'],
  playlist: ['playlist name', 'playlist', 'playlista'],
};

function mapHeader(header) {
  const h = header.map(norm);
  const out = {};
  const used = new Set();
  for (const [key, names] of Object.entries(COLS)) {
    for (const n of names) {
      const i = h.findIndex((x, j) => x === n && !used.has(j));
      if (i >= 0) { out[key] = i; used.add(i); break; }
    }
  }
  return out;
}

/** „3:25”, „1:02:03”, „205” (sekundy) albo ms z kolumny „Duration (ms)” → sekundy */
function seconds(v, isMs) {
  v = String(v || '').trim();
  if (!v) return 0;
  if (/^\d+(:\d{1,2}){1,2}$/.test(v)) return v.split(':').reduce((a, x) => a * 60 + Number(x), 0);
  const n = Number(v.replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(isMs || n > 20000 ? n / 1000 : n);
}

const SP_ID = /^[A-Za-z0-9]{22}$/;
function spotifyIdOf(v) {
  v = String(v || '').trim();
  const m = v.match(/(?:spotify:track:|open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/)([A-Za-z0-9]{22})/);
  if (m) return m[1];
  return SP_ID.test(v) ? v : null;
}

/** Klucz do zapamiętania dopasowania, gdy plik nie ma identyfikatora Spotify (nigdy nie wygląda jak prawdziwe ID). */
const localKey = (artist, title) => 'q_' + crypto.createHash('sha1').update(norm(artist) + '|' + norm(title)).digest('hex').slice(0, 16);

function track({ id, title, artist, album, duration }) {
  title = String(title || '').replace(/\s+/g, ' ').trim();
  artist = String(artist || '').replace(/\s+/g, ' ').trim().replace(/\s*;\s*/g, ', ');
  if (!title) return null;
  const spotifyId = spotifyIdOf(id) || localKey(artist, title);
  return { id: 'sp:' + spotifyId, source: 'spotify', spotifyId, title, artist, album: String(album || '').trim(), duration: duration || 0, thumb: null };
}

/** Plik tekstowy: „Wykonawca - Tytuł” (albo „Wykonawca – Tytuł”), linki do utworów Spotify, lub sam tytuł. */
function parseTxt(text) {
  const tracks = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*(\d+[.)]\s+|[-*•]\s+)/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    const t = m ? track({ artist: m[1], title: m[2] }) : track({ title: line });
    if (t) tracks.push(t);
  }
  return tracks;
}

/**
 * Plik → lista playlist [{ name, tracks }]. Jeden plik może zawierać kilka playlist (kolumna „Playlist name”).
 * Rzuca błąd z wyjaśnieniem, gdy nie rozpozna kolumn.
 */
function parseFile(file, text) {
  text = text.replace(/^\uFEFF/, '');
  const base = path.basename(file).replace(/\.(csv|tsv|txt)$/i, '');
  if (/\.txt$/i.test(file)) {
    const tracks = parseTxt(text);
    return tracks.length ? [{ name: base, tracks }] : [];
  }
  const rows = parseCsv(text, /\.tsv$/i.test(file) ? '\t' : detectDelim(text));
  if (!rows.length) return [];
  const col = mapHeader(rows[0]);
  if (col.title == null) {
    throw new Error(`${path.basename(file)}: nie znaleziono kolumny z tytułem utworu. Plik powinien mieć w pierwszym wierszu nagłówki, np. „Track Name” i „Artist Name”.`);
  }
  const lists = new Map();
  for (const r of rows.slice(1)) {
    const t = track({
      id: col.uri != null ? r[col.uri] : null,
      title: r[col.title],
      artist: col.artist != null ? r[col.artist] : '',
      album: col.album != null ? r[col.album] : '',
      duration: col.ms != null ? seconds(r[col.ms], true) : col.dur != null ? seconds(r[col.dur]) : 0,
    });
    if (!t) continue;
    const name = (col.playlist != null && String(r[col.playlist] || '').trim()) || base;
    if (!lists.has(name)) lists.set(name, []);
    const list = lists.get(name);
    if (!list.some((x) => x.id === t.id)) list.push(t);
  }
  return [...lists].map(([name, tracks]) => ({ name, tracks })).filter((p) => p.tracks.length);
}

module.exports = { parseFile, parseCsv, detectDelim, seconds, isSpotifyId: (s) => SP_ID.test(String(s || '')) };
