// Serwer profili JustMusic (Cloudflare Worker + D1).
//   POST   /v1/register  { name, key, device }  → { token, name }
//   POST   /v1/login     { name, key, device }  → { token, name }
//   POST   /v1/logout                            (Authorization: Bearer <token>)
//   GET    /v1/me                                → { name, created, devices, rev, at }
//   GET    /v1/sync?rev=N                        → { rev, unchanged: true } gdy bez zmian, inaczej { rev, at, device, body }
//   PUT    /v1/sync      { base, body, device }  → { rev, at } albo 409 { rev } (ktoś zapisał wcześniej)
//   DELETE /v1/account                           usuwa profil i wszystkie dane
// `key` to PBKDF2(hasło) policzone w aplikacji – serwer nigdy nie widzi hasła.

import { shareApi } from './share.js';
import { forgetUser } from './servers.js';
import { talk, connectWs, Hub } from './talk.js';
export { Hub };

const MAX_BODY = 1_500_000; // znaków JSON danych jednego profilu
const TOKEN_DAYS = 365;
const NAME_RE = /^[\p{L}\p{N}_.-]{3,24}$/u;

const json = (data, status = 200, extra = {}) => new Response(data === null ? null : JSON.stringify(data), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...extra },
});
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};
const fail = (status, error) => json({ error }, status);

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const random = (n = 32) => hex(crypto.getRandomValues(new Uint8Array(n)));

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function body(req, max = 4096) {
  const text = await req.text();
  if (text.length > max) throw Object.assign(new Error('Za dużo danych'), { status: 413 });
  try { return JSON.parse(text || '{}'); } catch { throw Object.assign(new Error('Zły JSON'), { status: 400 }); }
}

// ---------- ograniczenie prób logowania ----------
async function limited(db, key, max, windowMs) {
  const now = Date.now();
  const row = await db.prepare('SELECT n, until FROM attempts WHERE key = ?').bind(key).first();
  if (!row || row.until < now) {
    await db.prepare('INSERT OR REPLACE INTO attempts (key, n, until) VALUES (?, 1, ?)').bind(key, now + windowMs).run();
    return false;
  }
  if (row.n >= max) return true;
  await db.prepare('UPDATE attempts SET n = n + 1 WHERE key = ?').bind(key).run();
  return false;
}

async function issueToken(db, user, device) {
  const token = random(32);
  const now = Date.now();
  await db.prepare('INSERT INTO tokens (hash, user, device, created, seen) VALUES (?, ?, ?, ?, ?)')
    .bind(await sha256(token), user, String(device || '').slice(0, 60), now, now).run();
  return token;
}

async function auth(req, db) {
  const m = (req.headers.get('Authorization') || '').match(/^Bearer ([a-f0-9]{64})$/);
  if (!m) return null;
  const h = await sha256(m[1]);
  const row = await db.prepare('SELECT user, seen FROM tokens WHERE hash = ?').bind(h).first();
  if (!row) return null;
  const now = Date.now();
  if (now - row.seen > TOKEN_DAYS * 864e5) {
    await db.prepare('DELETE FROM tokens WHERE hash = ?').bind(h).run();
    return null;
  }
  if (now - row.seen > 3600e3) await db.prepare('UPDATE tokens SET seen = ? WHERE hash = ?').bind(now, h).run();
  return { user: row.user, tokenHash: h };
}

const validKey = (k) => typeof k === 'string' && /^[a-f0-9]{64}$/.test(k);

async function handle(req, env) {
  const url = new URL(req.url);
  const db = env.DB;
  const p = url.pathname;
  const ip = req.headers.get('CF-Connecting-IP') || 'local';

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (p === '/' || p === '/v1') return json({ ok: true, service: 'Konto Just (JustMusic, JustTalk)', version: 2 });

  // JustMusic: playlisty udostępniane kodem – bez konta
  if (p.startsWith('/v1/share')) {
    const r = await shareApi(req, env, url, { json, fail, body, limited, ip });
    if (r) return r;
  }

  // WebSocket JustTalk: token w adresie (przeglądarki nie wysyłają nagłówków przy WebSocket)
  if (p === '/v1/ws') {
    const t = url.searchParams.get('token') || '';
    const who = await auth(new Request(req.url, { headers: { Authorization: 'Bearer ' + t } }), db);
    if (!who) return fail(401, 'Zaloguj się ponownie');
    return connectWs(req, env, who.user);
  }

  if (p === '/v1/register' && req.method === 'POST') {
    const b = await body(req);
    const name = String(b.name || '').trim();
    if (!NAME_RE.test(name)) return fail(400, 'Nazwa: 3–24 znaki – litery, cyfry, _ . -');
    if (!validKey(b.key)) return fail(400, 'Zły klucz hasła');
    if (await limited(db, `reg:${ip}`, 5, 3600e3)) return fail(429, 'Za dużo nowych profili z tego adresu – spróbuj za godzinę');
    const id = name.toLowerCase();
    if (await db.prepare('SELECT 1 FROM users WHERE id = ?').bind(id).first()) return fail(409, 'Ta nazwa jest już zajęta');
    const salt = random(16);
    await db.prepare('INSERT INTO users (id, name, salt, hash, created) VALUES (?, ?, ?, ?, ?)')
      .bind(id, name, salt, await sha256(salt + b.key), Date.now()).run();
    return json({ token: await issueToken(db, id, b.device), name });
  }

  if (p === '/v1/login' && req.method === 'POST') {
    const b = await body(req);
    const id = String(b.name || '').trim().toLowerCase();
    if (!id || !validKey(b.key)) return fail(400, 'Podaj nazwę i hasło');
    if (await limited(db, `login:${id}`, 10, 15 * 60e3) || await limited(db, `ip:${ip}`, 40, 15 * 60e3)) {
      return fail(429, 'Za dużo prób logowania – spróbuj za kwadrans');
    }
    const u = await db.prepare('SELECT id, name, salt, hash FROM users WHERE id = ?').bind(id).first();
    const h = u ? await sha256(u.salt + b.key) : await sha256('x' + b.key);
    if (!u || !safeEqual(h, u.hash)) return fail(401, 'Zła nazwa albo hasło');
    await db.prepare('DELETE FROM attempts WHERE key = ?').bind(`login:${id}`).run();
    return json({ token: await issueToken(db, u.id, b.device), name: u.name });
  }

  const me = await auth(req, db);
  if (!me) return fail(401, 'Zaloguj się ponownie');

  if (p === '/v1/logout' && req.method === 'POST') {
    await db.prepare('DELETE FROM tokens WHERE hash = ?').bind(me.tokenHash).run();
    return json({ ok: true });
  }

  if (p === '/v1/me' && req.method === 'GET') {
    const u = await db.prepare('SELECT name, created FROM users WHERE id = ?').bind(me.user).first();
    const d = await db.prepare('SELECT rev, at FROM data WHERE user = ?').bind(me.user).first();
    const { results } = await db.prepare('SELECT device, seen FROM tokens WHERE user = ? ORDER BY seen DESC LIMIT 20').bind(me.user).all();
    return json({ name: u?.name, created: u?.created, rev: d?.rev || 0, at: d?.at || 0, devices: results });
  }

  if (p === '/v1/sync' && req.method === 'GET') {
    const since = Number(url.searchParams.get('rev') || -1);
    const d = await db.prepare('SELECT rev, at, device, body FROM data WHERE user = ?').bind(me.user).first();
    if (!d) return json({ rev: 0, at: 0, body: null });
    // bez zmian: zwykłe 200 (304 bez treści psuje część klientów HTTP, np. natywny HTTP Androida)
    if (since === d.rev) return json({ rev: d.rev, unchanged: true });
    return json({ rev: d.rev, at: d.at, device: d.device, body: JSON.parse(d.body) });
  }

  if (p === '/v1/sync' && req.method === 'PUT') {
    const b = await body(req, MAX_BODY + 2000);
    if (!b.body || typeof b.body !== 'object') return fail(400, 'Brak danych');
    const text = JSON.stringify(b.body);
    if (text.length > MAX_BODY) return fail(413, 'Za dużo danych w profilu');
    const base = Number(b.base || 0);
    const now = Date.now();
    const device = String(b.device || '').slice(0, 60);
    const cur = await db.prepare('SELECT rev FROM data WHERE user = ?').bind(me.user).first();
    const curRev = cur?.rev || 0;
    if (curRev !== base) return json({ error: 'Profil zmienił się na innym urządzeniu', rev: curRev }, 409);
    // zapis warunkowy – dwa urządzenia naraz nie nadpiszą się po cichu
    const res = cur
      ? await db.prepare('UPDATE data SET rev = ?, at = ?, device = ?, body = ? WHERE user = ? AND rev = ?').bind(curRev + 1, now, device, text, me.user, curRev).run()
      : await db.prepare('INSERT OR IGNORE INTO data (user, rev, at, device, body) VALUES (?, 1, ?, ?, ?)').bind(me.user, now, device, text).run();
    if (!res.meta.changes) return json({ error: 'Profil zmienił się na innym urządzeniu', rev: curRev + 1 }, 409);
    return json({ rev: curRev + 1, at: now });
  }

  const t = await talk(req, env, me.user, url, { json, fail, body, limited });
  if (t) return t;

  if (p === '/v1/account' && req.method === 'DELETE') {
    await forgetUser(env, me.user);
    await db.batch([
      db.prepare('DELETE FROM data WHERE user = ?').bind(me.user),
      db.prepare('DELETE FROM tokens WHERE user = ?').bind(me.user),
      db.prepare('DELETE FROM users WHERE id = ?').bind(me.user),
      db.prepare('DELETE FROM friends WHERE a = ?1 OR b = ?1').bind(me.user),
      db.prepare('DELETE FROM presence WHERE user = ?').bind(me.user),
      db.prepare('DELETE FROM reads WHERE user = ?1 OR peer = ?1').bind(me.user),
      db.prepare('DELETE FROM group_members WHERE user = ?').bind(me.user),
    ]);
    return json({ ok: true });
  }

  return fail(404, 'Nie ma takiego adresu');
}

export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (e) {
      return fail(e.status || 500, e.status ? e.message : 'Błąd serwera');
    }
  },
};
