// JustMusic – udostępnianie playlisty krótkim kodem (np. K7MP-2QXA). Bez konta; kod wygasa po 90 dniach.
//   POST /v1/share        { playlist: { name, desc, color, tracks: [{ y?, p?, m?, t, a, l, s }] } } → { code, expires }
//   GET  /v1/share/:code  → { playlist, created, expires }
// Utwór: y = YouTube ID, p = Spotify ID (albo q_<klucz> z CSV), m = dopasowane nagranie YouTube,
// t = tytuł, a = wykonawca, l = album, s = długość w sekundach.
const ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const TTL = 90 * 86400e3;
const MAX_TRACKS = 2000;
const newCode = () => [...crypto.getRandomValues(new Uint8Array(8))].map((x) => ABC[x % ABC.length]).join('');
export const normCode = (s) => String(s || '').toUpperCase().replace(/^.*?JMP[-:\s]*/, '').replace(/[^A-Z0-9]/g, '');
const str = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const YT = /^[\w-]{11}$/;
const SP = /^([A-Za-z0-9]{22}|q_[a-f0-9]{16})$/;

function clean(pl) {
  if (!pl || typeof pl !== 'object' || !Array.isArray(pl.tracks)) return null;
  const tracks = [];
  for (const t of pl.tracks.slice(0, MAX_TRACKS)) {
    if (!t || typeof t !== 'object') continue;
    const o = { t: str(t.t, 200), a: str(t.a, 200) };
    if (YT.test(t.y || '')) o.y = t.y;
    else if (SP.test(t.p || '')) { o.p = t.p; if (YT.test(t.m || '')) o.m = t.m; }
    else continue;
    if (!o.t) continue;
    const l = str(t.l, 200);
    if (l) o.l = l;
    const s = Math.max(0, Math.min(86400, Math.round(Number(t.s) || 0)));
    if (s) o.s = s;
    tracks.push(o);
  }
  if (!tracks.length) return null;
  return { name: str(pl.name, 100) || 'Playlista', desc: str(pl.desc, 300), color: /^#[0-9a-f]{6}$/i.test(pl.color || '') ? pl.color : null, tracks };
}

export async function shareApi(req, env, url, { json, fail, body, limited, ip }) {
  const db = env.DB;
  const p = url.pathname;
  if (p === '/v1/share' && req.method === 'POST') {
    if (await limited(db, `share:${ip}`, 30, 3600e3)) return fail(429, 'Za dużo udostępnień – spróbuj za godzinę');
    const b = await body(req, 600_000);
    const pl = clean(b.playlist);
    if (!pl) return fail(400, 'Playlista jest pusta albo nie ma utworów, które da się udostępnić');
    const now = Date.now();
    await db.prepare('DELETE FROM shares WHERE expires < ?').bind(now).run();
    for (let i = 0; i < 5; i++) {
      const code = newCode();
      const r = await db.prepare('INSERT OR IGNORE INTO shares (code, data, tracks, created, expires) VALUES (?, ?, ?, ?, ?)').bind(code, JSON.stringify(pl), pl.tracks.length, now, now + TTL).run();
      if (r.meta.changes) return json({ code: code.slice(0, 4) + '-' + code.slice(4), expires: now + TTL, tracks: pl.tracks.length });
    }
    return fail(503, 'Nie udało się utworzyć kodu – spróbuj jeszcze raz');
  }
  const m = p.match(/^\/v1\/share\/([^/]+)$/);
  if (m && req.method === 'GET') {
    const code = normCode(decodeURIComponent(m[1]));
    if (code.length !== 8) return fail(400, 'Kod playlisty ma 8 znaków, np. K7MP-2QXA');
    if (await limited(db, `shareget:${ip}`, 120, 3600e3)) return fail(429, 'Za dużo prób – spróbuj za godzinę');
    const r = await db.prepare('SELECT * FROM shares WHERE code = ? AND expires > ?').bind(code, Date.now()).first();
    if (!r) return fail(404, 'Nie ma takiego kodu albo już wygasł');
    return json({ playlist: JSON.parse(r.data), created: r.created, expires: r.expires });
  }
  return null;
}
