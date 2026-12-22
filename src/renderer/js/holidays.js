// Święta: motywy (do wyboru w Ustawieniach) i dekoracje (padające płatki, serduszka, nietoperze…).
// Ten sam plik jest w JustMinecraft (src/renderer/js/holidays.js) – zmieniać oba naraz.

// Wielkanoc (niedziela) wg kalendarza gregoriańskiego – algorytm Meeusa/Jonesa/Butchera
export function easter(year) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

const DAY = 864e5;
const md = (d) => (d.getMonth() + 1) * 100 + d.getDate(); // 12.24 → 1224

export const HOLIDAYS = {
  christmas: {
    name: 'Boże Narodzenie', emoji: '🎄', particles: ['❄', '❅', '❆'], color: '#ffffff',
    active: (d) => md(d) >= 1206 && md(d) <= 1227,
    palette: { bg: '#0b1410', surface: '#111d17', 'surface-2': '#17271f', elevated: '#1f3229', text: '#f2f7f3', 'text-dim': '#93ad9d', accent: '#e23b3b', 'accent-text': '#ffffff', border: '#21342a' },
  },
  newyear: {
    name: 'Sylwester', emoji: '🎆', particles: ['✦', '✧', '•'], color: '#ffd76a',
    active: (d) => md(d) >= 1228 || md(d) <= 102,
    palette: { bg: '#07091a', surface: '#0d1027', 'surface-2': '#141834', elevated: '#1b2042', text: '#f6f3ff', 'text-dim': '#9a9cc4', accent: '#f5c542', 'accent-text': '#1d1503', border: '#1e2348' },
  },
  valentine: {
    name: 'Walentynki', emoji: '💘', particles: ['❤', '♥', '❣'], color: '#ff6b9a',
    active: (d) => md(d) >= 210 && md(d) <= 215,
    palette: { bg: '#1a0b12', surface: '#24101a', 'surface-2': '#2f1522', elevated: '#3b1b2b', text: '#ffeef4', 'text-dim': '#c391a6', accent: '#ff4d8d', 'accent-text': '#ffffff', border: '#3d1d2d' },
  },
  easter: {
    name: 'Wielkanoc', emoji: '🐣', particles: ['🌸', '✿', '❀'], color: '#f2a7c9',
    active: (d) => { const e = easter(d.getFullYear()); const t = new Date(d.getFullYear(), d.getMonth(), d.getDate()); return t >= e - 7 * DAY && t <= +e + 1 * DAY; },
    palette: { bg: '#f6f4e8', surface: '#fffdf4', 'surface-2': '#f1eedd', elevated: '#ffffff', text: '#2c2a1c', 'text-dim': '#7a7559', accent: '#7cb342', 'accent-text': '#ffffff', border: '#e6e1c8' },
  },
  halloween: {
    name: 'Halloween', emoji: '🎃', particles: ['🦇', '🍂', '🕸'], color: '#ff8a1f',
    active: (d) => (md(d) >= 1024 && md(d) <= 1031) || md(d) === 1101,
    palette: { bg: '#100a14', surface: '#18101e', 'surface-2': '#21162a', elevated: '#2b1d37', text: '#fbefe5', 'text-dim': '#ad97a8', accent: '#ff7a1a', 'accent-text': '#1a0b00', border: '#2e2039' },
  },
};

/** Święto trwające w danym dniu (albo null) */
export function currentHoliday(d = new Date()) {
  for (const [k, h] of Object.entries(HOLIDAYS)) if (h.active(d)) return k;
  return null;
}

// ---------- dekoracje: delikatnie spadające symbole nad interfejsem ----------
let layer = null;
export function setDecorations(key) {
  const h = key && HOLIDAYS[key];
  if (!h || matchMedia('(prefers-reduced-motion: reduce)').matches) { layer?.remove(); layer = null; return; }
  if (layer?.dataset.holiday === key) return;
  layer?.remove();
  layer = document.createElement('div');
  layer.className = 'holiday-layer';
  layer.dataset.holiday = key;
  layer.setAttribute('aria-hidden', 'true');
  const n = Math.min(26, Math.round(window.innerWidth / 55));
  for (let i = 0; i < n; i++) {
    const s = document.createElement('span');
    s.textContent = h.particles[i % h.particles.length];
    const size = 10 + Math.random() * 14;
    s.style.cssText = `left:${Math.random() * 100}%;font-size:${size}px;color:${h.color};`
      + `animation-duration:${9 + Math.random() * 10}s,${3 + Math.random() * 3}s;animation-delay:${-Math.random() * 18}s,${-Math.random() * 3}s;opacity:${0.35 + Math.random() * 0.4}`;
    layer.append(s);
  }
  document.body.append(layer);
}
