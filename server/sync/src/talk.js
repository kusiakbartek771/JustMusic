// JustTalk – znajomi, wiadomości prywatne i statusy na Koncie Just.
//   GET    /v1/users/:name                 → { name } (czy istnieje)
//   GET    /v1/friends                     → { friends: [{ name, status, requester, presence }] }
//   POST   /v1/friends        { name }     → zaproszenie (albo przyjęcie, gdy tamta osoba już zaprosiła)
//   POST   /v1/friends/accept { name }
//   DELETE /v1/friends/:name                odrzucenie / anulowanie / usunięcie ze znajomych
//   GET    /v1/dms                         → { dms: [{ name, last, unread }] }
//   GET    /v1/dm/:name?before=ID&limit=N  → { messages }
//   POST   /v1/dm/:name      { text }      → { message }
//   DELETE /v1/dm/:name/:id                 usunięcie własnej wiadomości
//   POST   /v1/dm/:name/read { id }
//   PUT    /v1/presence      { status, activity }   (aplikacje wysyłają co minutę)
//   GET    /v1/ws?token=…                   WebSocket: zdarzenia na żywo (Hub – Durable Object)

import { serversApi, roomPeople } from './servers.js';

const ONLINE_MS = 150_000; // bez sygnału dłużej = offline
const MAX_TEXT = 2000;
const STATUSES = ['online', 'idle', 'dnd', 'invisible'];

const pair = (x, y) => (x < y ? [x, y] : [y, x]);
const conv = (x, y) => pair(x, y).join('|');

export async function displayName(db, id) {
  const u = await db.prepare('SELECT name FROM users WHERE id = ?').bind(id).first();
  return u?.name || null;
}

/** Status widziany przez innych (niewidoczny = offline). activity w bazie: { [aplikacja]: { …, at } } –
 *  JustTalk ustawia status, a JustMusic / JustMinecraft własne aktywności, bez nadpisywania się nawzajem. */
function publicPresence(row) {
  const now = Date.now();
  if (!row || now - row.seen > ONLINE_MS || row.status === 'invisible') return { status: 'offline', activity: null };
  let acts = {};
  try { acts = row.activity ? JSON.parse(row.activity) : {}; } catch {}
  const fresh = Object.entries(acts).filter(([, a]) => a && now - (a.at || 0) < ONLINE_MS).map(([app, a]) => ({ app, ...a }));
  // gra ma pierwszeństwo przed muzyką, potem najnowsza
  fresh.sort((x, y) => (y.type === 'game') - (x.type === 'game') || (y.at || 0) - (x.at || 0));
  const activity = fresh[0] ? { ...fresh[0] } : null;
  if (activity) delete activity.at;
  return { status: row.status || 'online', activity };
}

export async function friendIds(db, me) {
  const { results } = await db.prepare("SELECT a, b FROM friends WHERE (a = ?1 OR b = ?1) AND status = 'accepted'").bind(me).all();
  return results.map((r) => (r.a === me ? r.b : r.a));
}

/** Zdarzenie na żywo do wszystkich otwartych aplikacji danej osoby */
export async function push(env, user, event) {
  try {
    const stub = env.HUB.get(env.HUB.idFromName(user));
    await stub.fetch('https://hub/push', { method: 'POST', body: JSON.stringify(event) });
  } catch {}
}

async function areFriends(db, x, y) {
  const [a, b] = pair(x, y);
  const r = await db.prepare("SELECT 1 FROM friends WHERE a = ? AND b = ? AND status = 'accepted'").bind(a, b).first();
  return !!r;
}

export async function messageOut(db, row) {
  return { id: row.id, from: row.sender, text: row.deleted ? '' : row.text, at: row.at, deleted: !!row.deleted };
}

export async function talk(req, env, me, url, { json, fail, body, limited }) {
  const db = env.DB;
  const p = url.pathname;
  const m = req.method;
  let mt;

  const sv = await serversApi(req, env, me, url, { json, fail, body, limited });
  if (sv) return sv;

  if ((mt = p.match(/^\/v1\/users\/([^/]+)$/)) && m === 'GET') {
    const name = await displayName(db, decodeURIComponent(mt[1]).toLowerCase());
    return name ? json({ name }) : fail(404, 'Nie ma takiego Konta Just');
  }

  if (p === '/v1/friends' && m === 'GET') {
    const { results } = await db.prepare('SELECT f.a, f.b, f.status, f.requester, u.name, pr.status AS ps, pr.activity, pr.seen FROM friends f '
      + 'JOIN users u ON u.id = CASE WHEN f.a = ?1 THEN f.b ELSE f.a END '
      + 'LEFT JOIN presence pr ON pr.user = u.id WHERE f.a = ?1 OR f.b = ?1').bind(me).all();
    return json({
      friends: results.map((r) => ({
        name: r.name,
        status: r.status === 'accepted' ? 'friend' : r.requester === me ? 'outgoing' : 'incoming',
        presence: r.status === 'accepted' ? publicPresence(r.seen ? { status: r.ps, activity: r.activity, seen: r.seen } : null) : null,
      })),
    });
  }

  if (p === '/v1/friends' && m === 'POST') {
    const b = await body(req);
    const other = String(b.name || '').trim().toLowerCase();
    if (!other) return fail(400, 'Podaj nazwę Konta Just');
    if (other === me) return fail(400, 'Nie możesz zaprosić siebie');
    if (await limited(db, `friend:${me}`, 30, 3600e3)) return fail(429, 'Za dużo zaproszeń – spróbuj za godzinę');
    const otherName = await displayName(db, other);
    if (!otherName) return fail(404, 'Nie ma takiego Konta Just – sprawdź nazwę');
    const [a, bb] = pair(me, other);
    const cur = await db.prepare('SELECT status, requester FROM friends WHERE a = ? AND b = ?').bind(a, bb).first();
    if (cur?.status === 'accepted') return fail(409, 'Już jesteście znajomymi');
    if (cur?.requester === me) return fail(409, 'Zaproszenie już wysłane');
    const myName = await displayName(db, me);
    if (cur) { // tamta osoba zaprosiła wcześniej → przyjęcie
      await db.prepare("UPDATE friends SET status = 'accepted' WHERE a = ? AND b = ?").bind(a, bb).run();
      await push(env, other, { type: 'friend', name: myName, status: 'friend' });
      return json({ name: otherName, status: 'friend' });
    }
    await db.prepare("INSERT INTO friends (a, b, status, requester, created) VALUES (?, ?, 'pending', ?, ?)").bind(a, bb, me, Date.now()).run();
    await push(env, other, { type: 'friend', name: myName, status: 'incoming' });
    return json({ name: otherName, status: 'outgoing' });
  }

  if (p === '/v1/friends/accept' && m === 'POST') {
    const b = await body(req);
    const other = String(b.name || '').trim().toLowerCase();
    const [a, bb] = pair(me, other);
    const cur = await db.prepare('SELECT status, requester FROM friends WHERE a = ? AND b = ?').bind(a, bb).first();
    if (!cur || cur.status !== 'pending' || cur.requester === me) return fail(404, 'Nie ma takiego zaproszenia');
    await db.prepare("UPDATE friends SET status = 'accepted' WHERE a = ? AND b = ?").bind(a, bb).run();
    await push(env, other, { type: 'friend', name: await displayName(db, me), status: 'friend' });
    return json({ name: await displayName(db, other), status: 'friend' });
  }

  if ((mt = p.match(/^\/v1\/friends\/([^/]+)$/)) && m === 'DELETE') {
    const other = decodeURIComponent(mt[1]).toLowerCase();
    const [a, bb] = pair(me, other);
    await db.prepare('DELETE FROM friends WHERE a = ? AND b = ?').bind(a, bb).run();
    await push(env, other, { type: 'friend', name: await displayName(db, me), status: 'none' });
    return json({ ok: true });
  }

  if (p === '/v1/dms' && m === 'GET') {
    // rozmowy: ostatnia wiadomość i liczba nieprzeczytanych (bez LIKE – „_” w nazwach to nie wzorzec)
    const { results } = await db.prepare("SELECT conv, MAX(id) AS id FROM messages WHERE substr(conv, 1, length(?1) + 1) = ?1 || '|' OR substr(conv, -length(?1) - 1) = '|' || ?1 GROUP BY conv ORDER BY id DESC LIMIT 100").bind(me).all();
    const out = [];
    for (const r of results) {
      const [a, b] = r.conv.split('|');
      if (a !== me && b !== me) continue;
      const peer = a === me ? b : a;
      const last = await db.prepare('SELECT * FROM messages WHERE id = ?').bind(r.id).first();
      const read = await db.prepare('SELECT last FROM reads WHERE user = ? AND peer = ?').bind(me, peer).first();
      const un = await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conv = ? AND sender != ? AND deleted = 0 AND id > ?').bind(r.conv, me, read?.last || 0).first();
      const name = await displayName(db, peer);
      if (name) out.push({ name, last: await messageOut(db, last), unread: un.n });
    }
    return json({ dms: out });
  }

  if ((mt = p.match(/^\/v1\/dm\/([^/]+)$/)) && m === 'GET') {
    const other = decodeURIComponent(mt[1]).toLowerCase();
    const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    const { results } = await db.prepare('SELECT * FROM messages WHERE conv = ? AND id < ? ORDER BY id DESC LIMIT ?').bind(conv(me, other), before, limit).all();
    const read = await db.prepare('SELECT last FROM reads WHERE user = ? AND peer = ?').bind(other, me).first();
    return json({ messages: (await Promise.all(results.map((r) => messageOut(db, r)))).reverse(), peerRead: read?.last || 0 });
  }

  if ((mt = p.match(/^\/v1\/dm\/([^/]+)$/)) && m === 'POST') {
    const other = decodeURIComponent(mt[1]).toLowerCase();
    const b = await body(req, 12_000);
    const text = String(b.text || '').replace(/\s+$/, '');
    if (!text.trim()) return fail(400, 'Pusta wiadomość');
    if (text.length > MAX_TEXT) return fail(413, `Wiadomość może mieć najwyżej ${MAX_TEXT} znaków`);
    if (!(await areFriends(db, me, other))) return fail(403, 'Możesz pisać tylko do znajomych');
    if (await limited(db, `msg:${me}`, 20, 10_000)) return fail(429, 'Za szybko – zwolnij trochę');
    const now = Date.now();
    const r = await db.prepare('INSERT INTO messages (conv, sender, text, at) VALUES (?, ?, ?, ?) RETURNING *').bind(conv(me, other), me, text, now).first();
    const msg = await messageOut(db, r);
    const myName = await displayName(db, me);
    await push(env, other, { type: 'message', peer: myName, message: msg });
    await push(env, me, { type: 'message', peer: await displayName(db, other), message: msg, echo: true });
    return json({ message: msg });
  }

  if ((mt = p.match(/^\/v1\/dm\/([^/]+)\/(\d+)$/)) && m === 'DELETE') {
    const other = decodeURIComponent(mt[1]).toLowerCase();
    const id = Number(mt[2]);
    const res = await db.prepare('UPDATE messages SET deleted = 1, text = \'\' WHERE id = ? AND conv = ? AND sender = ?').bind(id, conv(me, other), me).run();
    if (!res.meta.changes) return fail(404, 'Nie ma takiej wiadomości');
    const myName = await displayName(db, me);
    await push(env, other, { type: 'deleted', peer: myName, id });
    await push(env, me, { type: 'deleted', peer: await displayName(db, other), id });
    return json({ ok: true });
  }

  if ((mt = p.match(/^\/v1\/dm\/([^/]+)\/read$/)) && m === 'POST') {
    const other = decodeURIComponent(mt[1]).toLowerCase();
    const b = await body(req);
    const id = Number(b.id) || 0;
    await db.prepare('INSERT INTO reads (user, peer, last) VALUES (?, ?, ?) ON CONFLICT(user, peer) DO UPDATE SET last = MAX(last, excluded.last)').bind(me, other, id).run();
    await push(env, other, { type: 'read', peer: await displayName(db, me), id });
    return json({ ok: true });
  }

  if (p === '/v1/presence' && m === 'PUT') {
    // { status } – JustTalk; { app, activity } – JustMusic / JustMinecraft (activity: null = koniec)
    const b = await body(req);
    const before = await db.prepare('SELECT status, activity, seen FROM presence WHERE user = ?').bind(me).first();
    const now = Date.now();
    const status = STATUSES.includes(b.status) ? b.status : (before && now - before.seen < ONLINE_MS ? before.status : 'online');
    let acts = {};
    try { acts = before?.activity ? JSON.parse(before.activity) : {}; } catch {}
    for (const [k, v] of Object.entries(acts)) if (!v || now - (v.at || 0) > ONLINE_MS) delete acts[k];
    const app = String(b.app || '').slice(0, 20);
    if (app && 'activity' in b) {
      const a = b.activity;
      const s = (v, n) => (v == null ? undefined : String(v).slice(0, n));
      if (a && typeof a === 'object') acts[app] = { type: s(a.type, 10), title: s(a.title, 120), artist: s(a.artist, 120), game: s(a.game, 60), version: s(a.version, 30), detail: s(a.detail, 120), at: now };
      else delete acts[app];
    } else if (app && acts[app]) acts[app].at = now; // odświeżenie bez zmiany
    const act = JSON.stringify(acts);
    await db.prepare('INSERT INTO presence (user, status, activity, seen) VALUES (?, ?, ?, ?) ON CONFLICT(user) DO UPDATE SET status = excluded.status, activity = excluded.activity, seen = excluded.seen')
      .bind(me, status, act, now).run();
    // znajomi dostają zmianę od razu (gdy coś się zmieniło albo ktoś wrócił po przerwie)
    const was = publicPresence(before);
    const nowP = publicPresence({ status, activity: act, seen: now });
    if (JSON.stringify(was) !== JSON.stringify(nowP)) {
      const myName = await displayName(db, me);
      for (const f of await friendIds(db, me)) await push(env, f, { type: 'presence', name: myName, presence: nowP });
    }
    return json({ ok: true, presence: nowP });
  }

  // ---------- grupy ----------
  if ((p === '/v1/groups' || p.startsWith('/v1/groups/')) ) {
    const r = await groupsApi(req, env, me, url, { json, fail, body, limited });
    if (r) return r;
  }

  // ---------- połączenia głosowe (sygnalizacja WebRTC) ----------
  // { to, callId, kind: ring | accept | decline | hangup | busy | offer | answer | ice, data }
  if (p === '/v1/call' && m === 'POST') {
    const b = await body(req, 20_000);
    const other = String(b.to || '').trim().toLowerCase();
    const kind = String(b.kind || '');
    if (!['ring', 'accept', 'decline', 'hangup', 'busy', 'offer', 'answer', 'ice'].includes(kind)) return fail(400, 'Zły rodzaj zdarzenia');
    if (!(await areFriends(db, me, other))) return fail(403, 'Możesz dzwonić tylko do znajomych');
    if (kind === 'ring' && await limited(db, `call:${me}`, 20, 3600e3)) return fail(429, 'Za dużo połączeń – spróbuj później');
    const callId = String(b.callId || '').slice(0, 40);
    await push(env, other, { type: 'call', from: await displayName(db, me), callId, kind, data: b.data ?? null });
    // inne urządzenia dzwoniącego/odbierającego: „odebrano gdzie indziej” – przestają dzwonić
    if (kind === 'accept' || kind === 'decline') await push(env, me, { type: 'call', from: await displayName(db, other), callId, kind: 'handled', data: null });
    return json({ ok: true });
  }

  return null;
}

/** WebSocket aplikacji: /v1/ws?token=… (autoryzacja w index.js) */
export function connectWs(req, env, user) {
  if (req.headers.get('Upgrade') !== 'websocket') return new Response('Oczekiwano WebSocket', { status: 426 });
  const stub = env.HUB.get(env.HUB.idFromName(user));
  return stub.fetch('https://hub/ws', req);
}

// Jeden obiekt na użytkownika: trzyma jego otwarte połączenia (komputer, telefon…) i rozsyła zdarzenia.
// Hibernacja WebSocketów – obiekt nie zużywa czasu, gdy nic się nie dzieje.
export class Hub {
  constructor(ctx) { this.ctx = ctx; }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/ws') {
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ type: 'hello' }));
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === '/push') {
      const text = await req.text();
      for (const ws of this.ctx.getWebSockets()) { try { ws.send(text); } catch {} }
      return new Response('ok');
    }
    return new Response('?', { status: 404 });
  }

  webSocketMessage(ws, msg) {
    if (msg === 'ping') ws.send('pong');
  }

  webSocketClose(ws, code) { try { ws.close(code, 'bye'); } catch {} }
}

// ---------- grupy ----------
const MAX_MEMBERS = 12;
const gconv = (gid) => 'g:' + gid;

async function membersOf(db, gid) {
  const { results } = await db.prepare('SELECT m.user AS id, u.name FROM group_members m JOIN users u ON u.id = m.user WHERE m.gid = ? ORDER BY m.joined').bind(gid).all();
  return results;
}
async function isMember(db, gid, user) {
  return !!(await db.prepare('SELECT 1 FROM group_members WHERE gid = ? AND user = ?').bind(gid, user).first());
}
async function groupOut(db, g, me) {
  const members = await membersOf(db, g.id);
  const last = await db.prepare('SELECT * FROM messages WHERE conv = ? ORDER BY id DESC LIMIT 1').bind(gconv(g.id)).first();
  const read = await db.prepare('SELECT last FROM reads WHERE user = ? AND peer = ?').bind(me, gconv(g.id)).first();
  const un = await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conv = ? AND sender != ? AND deleted = 0 AND id > ?').bind(gconv(g.id), me, read?.last || 0).first();
  return { id: g.id, name: g.name, owner: g.owner, created: g.created, members, last: last ? await messageOut(db, last) : null, unread: un.n, voice: await roomPeople(db, 'g:' + g.id) };
}
async function pushGroup(env, db, gid, event, except = null) {
  for (const m of await membersOf(db, gid)) if (m.id !== except) await push(env, m.id, event);
}

async function groupsApi(req, env, me, url, { json, fail, body, limited }) {
  const db = env.DB;
  const p = url.pathname;
  const m = req.method;
  let mt;

  if (p === '/v1/groups' && m === 'GET') {
    const { results } = await db.prepare('SELECT g.* FROM groups g JOIN group_members m ON m.gid = g.id WHERE m.user = ?').bind(me).all();
    return json({ groups: await Promise.all(results.map((g) => groupOut(db, g, me))) });
  }

  if (p === '/v1/groups' && m === 'POST') {
    const b = await body(req);
    const name = String(b.name || '').trim().slice(0, 40);
    if (!name) return fail(400, 'Podaj nazwę grupy');
    if (await limited(db, `group:${me}`, 10, 3600e3)) return fail(429, 'Za dużo nowych grup – spróbuj za godzinę');
    const want = [...new Set((b.members || []).map((x) => String(x).trim().toLowerCase()).filter((x) => x && x !== me))].slice(0, MAX_MEMBERS - 1);
    const ok = [];
    for (const u of want) if (await areFriends(db, me, u)) ok.push(u);
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const now = Date.now();
    await db.batch([
      db.prepare('INSERT INTO groups (id, name, owner, created) VALUES (?, ?, ?, ?)').bind(id, name, me, now),
      ...[me, ...ok].map((u, i) => db.prepare('INSERT INTO group_members (gid, user, joined) VALUES (?, ?, ?)').bind(id, u, now + i)),
    ]);
    const g = await db.prepare('SELECT * FROM groups WHERE id = ?').bind(id).first();
    for (const u of ok) await push(env, u, { type: 'group', action: 'added', group: await groupOut(db, g, u) });
    return json({ group: await groupOut(db, g, me) });
  }

  if (!(mt = p.match(/^\/v1\/groups\/([a-z0-9]{16})(\/.*)?$/))) return null;
  const gid = mt[1];
  const rest = mt[2] || '';
  const g = await db.prepare('SELECT * FROM groups WHERE id = ?').bind(gid).first();
  if (!g || !(await isMember(db, gid, me))) return fail(404, 'Nie ma takiej grupy');

  if (rest === '' && m === 'PATCH') {
    const b = await body(req);
    const name = String(b.name || '').trim().slice(0, 40);
    if (!name) return fail(400, 'Podaj nazwę grupy');
    await db.prepare('UPDATE groups SET name = ? WHERE id = ?').bind(name, gid).run();
    await pushGroup(env, db, gid, { type: 'group', action: 'renamed', id: gid, name });
    return json({ ok: true });
  }

  if (rest === '/messages' && m === 'GET') {
    const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    const { results } = await db.prepare('SELECT * FROM messages WHERE conv = ? AND id < ? ORDER BY id DESC LIMIT ?').bind(gconv(gid), before, limit).all();
    return json({ messages: (await Promise.all(results.map((r) => messageOut(db, r)))).reverse() });
  }

  if (rest === '/messages' && m === 'POST') {
    const b = await body(req, 12_000);
    const text = String(b.text || '').replace(/\s+$/, '');
    if (!text.trim()) return fail(400, 'Pusta wiadomość');
    if (text.length > MAX_TEXT) return fail(413, `Wiadomość może mieć najwyżej ${MAX_TEXT} znaków`);
    if (await limited(db, `msg:${me}`, 20, 10_000)) return fail(429, 'Za szybko – zwolnij trochę');
    const r = await db.prepare('INSERT INTO messages (conv, sender, text, at) VALUES (?, ?, ?, ?) RETURNING *').bind(gconv(gid), me, text, Date.now()).first();
    const msg = await messageOut(db, r);
    await pushGroup(env, db, gid, { type: 'group_message', group: gid, message: msg });
    return json({ message: msg });
  }

  if ((mt = rest.match(/^\/messages\/(\d+)$/)) && m === 'DELETE') {
    const id = Number(mt[1]);
    const res = await db.prepare('UPDATE messages SET deleted = 1, text = \'\' WHERE id = ? AND conv = ? AND sender = ?').bind(id, gconv(gid), me).run();
    if (!res.meta.changes) return fail(404, 'Nie ma takiej wiadomości');
    await pushGroup(env, db, gid, { type: 'group_deleted', group: gid, id });
    return json({ ok: true });
  }

  if (rest === '/read' && m === 'POST') {
    const b = await body(req);
    await db.prepare('INSERT INTO reads (user, peer, last) VALUES (?, ?, ?) ON CONFLICT(user, peer) DO UPDATE SET last = MAX(last, excluded.last)').bind(me, gconv(gid), Number(b.id) || 0).run();
    return json({ ok: true });
  }

  if (rest === '/members' && m === 'POST') {
    const b = await body(req);
    const u = String(b.name || '').trim().toLowerCase();
    if (!(await areFriends(db, me, u))) return fail(403, 'Do grupy możesz dodać tylko swoich znajomych');
    if (await isMember(db, gid, u)) return fail(409, 'Ta osoba już jest w grupie');
    if ((await membersOf(db, gid)).length >= MAX_MEMBERS) return fail(409, `Grupa może mieć najwyżej ${MAX_MEMBERS} osób`);
    await db.prepare('INSERT INTO group_members (gid, user, joined) VALUES (?, ?, ?)').bind(gid, u, Date.now()).run();
    const fresh = await db.prepare('SELECT * FROM groups WHERE id = ?').bind(gid).first();
    await push(env, u, { type: 'group', action: 'added', group: await groupOut(db, fresh, u) });
    await pushGroup(env, db, gid, { type: 'group', action: 'members', id: gid, members: await membersOf(db, gid) }, u);
    return json({ members: await membersOf(db, gid) });
  }

  if ((mt = rest.match(/^\/members\/([^/]+)$/)) && m === 'DELETE') {
    const u = decodeURIComponent(mt[1]).toLowerCase();
    if (u !== me && g.owner !== me) return fail(403, 'Tylko twórca grupy może usuwać innych');
    await db.prepare('DELETE FROM group_members WHERE gid = ? AND user = ?').bind(gid, u).run();
    await push(env, u, { type: 'group', action: 'removed', id: gid });
    const left = await membersOf(db, gid);
    if (!left.length) {
      await db.batch([db.prepare('DELETE FROM groups WHERE id = ?').bind(gid), db.prepare('DELETE FROM messages WHERE conv = ?').bind(gconv(gid))]);
    } else {
      if (g.owner === u) await db.prepare('UPDATE groups SET owner = ? WHERE id = ?').bind(left[0].id, gid).run();
      await pushGroup(env, db, gid, { type: 'group', action: 'members', id: gid, members: left, owner: g.owner === u ? left[0].id : g.owner });
    }
    return json({ ok: true });
  }

  return fail(404, 'Nie ma takiego adresu');
}
