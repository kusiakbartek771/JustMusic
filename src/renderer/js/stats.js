// Statystyki słuchania do „Podsumowania roku”. Zbierane tylko lokalnie (S.data.stats), nic nie wychodzi z komputera.
// Liczymy naturalnie przesłuchany czas (przewijanie się nie liczy), a odtworzenie zaliczamy po 30 s
// albo po połowie krótszego utworu – jak w serwisach streamingowych.
import { S, saveData, getTrack } from './state.js';

const pad = (n) => String(n).padStart(2, '0');
export const dayKey = (d) => `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export const splitArtists = (a) => String(a || '').split(/\s*(?:,|&|\bfeat\.?|\bft\.?|\bx\b|\/)\s*/i).map((x) => x.trim()).filter(Boolean);

function store() {
  if (!S.data.stats || typeof S.data.stats !== 'object') S.data.stats = { years: {}, seeded: false };
  if (!S.data.stats.years) S.data.stats.years = {};
  return S.data.stats;
}

export const enabled = () => S.settings?.stats?.enabled !== false;

export function yearData(y, create = true) {
  const st = store();
  if (!st.years[y] && create) {
    st.years[y] = {
      sec: 0, plays: 0, tracks: {}, artists: {}, days: {},
      hours: Array(24).fill(0), weekdays: Array(7).fill(0), months: Array(12).fill(0),
      sources: {}, first: null, estimated: false,
    };
  }
  return st.years[y] || null;
}

export function years() {
  return Object.keys(store().years).map(Number).filter((y) => {
    const d = store().years[y];
    return d && (d.sec > 0 || d.plays > 0);
  }).sort((a, b) => b - a);
}

/** Zapis kawałka słuchania (sec) i ewentualnie odtworzenia (play) w chwili `at`. */
function record(t, sec, play, at = Date.now()) {
  if (!t || (!sec && !play)) return;
  const d = new Date(at);
  const y = yearData(d.getFullYear());
  const key = t.id;
  const e = y.tracks[key] || (y.tracks[key] = { p: 0, s: 0 });
  // metadane przy wpisie – podsumowanie działa także, gdy utwór zniknie z biblioteki
  e.t = t.title || e.t || ''; e.a = t.artist || e.a || ''; if (t.thumb) e.th = t.thumb; e.src = t.source || e.src;
  e.s += sec;
  y.sec += sec;
  const artist = splitArtists(t.artist)[0];
  if (artist) {
    const a = y.artists[artist] || (y.artists[artist] = { p: 0, s: 0 });
    a.s += sec;
    if (play) a.p++;
    if (t.thumb && !a.th) a.th = t.thumb;
  }
  const dk = dayKey(d);
  y.days[dk] = (y.days[dk] || 0) + sec;
  y.hours[d.getHours()] += sec;
  y.weekdays[d.getDay()] += sec;
  y.months[d.getMonth()] += sec;
  const src = t.source || 'youtube';
  y.sources[src] = (y.sources[src] || 0) + sec;
  if (play) {
    e.p++;
    y.plays++;
    if (!y.first || at < y.first.at) y.first = { at, id: key, t: e.t, a: e.a, th: e.th };
    // dni z odtworzeniem – do serii (sam czas mógłby być ułamkiem sekundy)
    if (!y.days[dk]) y.days[dk] = 0.001;
  }
}

// ---------- bieżący utwór ----------
let cur = null; // { t, listened, pending, counted, last }

export function startTrack(t) {
  flush();
  cur = t ? { t, listened: 0, pending: 0, counted: false, last: null } : null;
}

/** Wołane co ~250 ms z odtwarzacza. */
export function tick(pos, playing) {
  if (!cur || !enabled()) return;
  const now = performance.now();
  if (!playing || !Number.isFinite(pos)) { cur.last = null; return; }
  if (cur.last) {
    const dp = pos - cur.last.pos, dt = (now - cur.last.at) / 1000;
    // tylko naturalny postęp: bez przewijania do przodu i do tyłu
    if (dp > 0 && dp < 5 && dp <= dt + 1.5) {
      cur.listened += dp;
      cur.pending += dp;
      const dur = cur.t.duration || 0;
      const need = dur > 0 ? Math.min(30, dur * 0.5) : 30;
      if (!cur.counted && cur.listened >= need) {
        cur.counted = true;
        record(cur.t, cur.pending, true);
        cur.pending = 0;
        saveData();
      } else if (cur.pending >= 15) flush();
    }
  }
  cur.last = { pos, at: now };
}

/** Zapisuje zebrany czas (np. przy zmianie utworu, pauzie, zamknięciu). */
export function flush() {
  if (!cur || cur.pending <= 0) return;
  record(cur.t, cur.pending, false);
  cur.pending = 0;
  saveData();
}

/** Jednorazowo: z historii (ostatnie 500 utworów) tworzymy przybliżone statystyki – żeby rok nie startował od zera. */
export function seedFromHistory() {
  const st = store();
  if (st.seeded) return;
  st.seeded = true;
  const hist = [...(S.data.history || [])].reverse();
  let n = 0;
  for (const x of hist) {
    const t = getTrack(x.id);
    if (!t || !x.at) continue;
    const est = Math.min(Math.max(t.duration || 180, 30), 360);
    record(t, est, true, x.at);
    yearData(new Date(x.at).getFullYear()).estimated = true;
    n++;
  }
  if (n) saveData();
}

export function clearStats(y = null) {
  const st = store();
  if (y == null) st.years = {};
  else delete st.years[y];
  saveData();
}

// ---------- podsumowanie ----------
const PERSONAS = [
  { from: 5, to: 11, name: 'Ranny ptaszek', desc: 'Najwięcej słuchasz rano – muzyka na dobry początek dnia.', emoji: '🌅' },
  { from: 11, to: 17, name: 'Dzienny słuchacz', desc: 'Muzyka towarzyszy Ci w ciągu dnia – w pracy, nauce i w drodze.', emoji: '☀️' },
  { from: 17, to: 22, name: 'Wieczorny relaks', desc: 'Najczęściej włączasz muzykę wieczorem, kiedy dzień zwalnia.', emoji: '🌇' },
  { from: 22, to: 29, name: 'Nocny marek', desc: 'Twoje słuchawki budzą się po zmroku. Najwięcej grasz w nocy.', emoji: '🌙' },
];

export function summary(year) {
  const y = yearData(year, false);
  if (!y) return null;
  const tracks = Object.entries(y.tracks).map(([id, e]) => ({ id, ...e }))
    .filter((e) => e.p > 0 || e.s > 30)
    .sort((a, b) => b.p - a.p || b.s - a.s);
  const artists = Object.entries(y.artists).map(([name, e]) => ({ name, ...e })).sort((a, b) => b.s - a.s || b.p - a.p);
  // najdłuższa seria dni z muzyką
  const keys = Object.keys(y.days).filter((k) => y.days[k] > 0).sort();
  let best = 0, run = 0, prev = null, bestEnd = null;
  for (const k of keys) {
    const d = new Date(`${year}-${k}T12:00:00`);
    run = prev && (d - prev) / 86400000 === 1 ? run + 1 : 1;
    if (run > best) { best = run; bestEnd = d; }
    prev = d;
  }
  const topDayKey = keys.reduce((m, k) => (!m || y.days[k] > y.days[m] ? k : m), null);
  const peakHour = y.hours.reduce((m, v, i, a) => (v > a[m] ? i : m), 0);
  const ph = peakHour < 5 ? peakHour + 24 : peakHour;
  const persona = PERSONAS.find((p) => ph >= p.from && ph < p.to) || PERSONAS[1];
  const topMonth = y.months.reduce((m, v, i, a) => (v > a[m] ? i : m), 0);
  const topWeekday = y.weekdays.reduce((m, v, i, a) => (v > a[m] ? i : m), 0);
  return {
    year, sec: y.sec, minutes: Math.round(y.sec / 60), plays: y.plays,
    tracks, artists, uniqueTracks: tracks.length, uniqueArtists: artists.length,
    days: keys.length, streak: best, streakEnd: bestEnd,
    topDay: topDayKey ? { key: topDayKey, sec: y.days[topDayKey], date: new Date(`${year}-${topDayKey}T12:00:00`) } : null,
    hours: y.hours, months: y.months, weekdays: y.weekdays, peakHour, persona, topMonth, topWeekday,
    sources: y.sources, first: y.first, estimated: !!y.estimated,
  };
}
