// JustTalk – serwery (kanały tekstowe i głosowe, zaproszenia, role), rozmowy głosowe w pokojach
// (grupy i kanały głosowe – WebRTC „każdy z każdym”, serwer tylko przekazuje sygnały) oraz profile.
//   GET    /v1/servers                          → { servers }
//   POST   /v1/servers          { name, icon, color }
//   GET    /v1/servers/:id                      → { server } (z kanałami, członkami i pokojami głosowymi)
//   PATCH  /v1/servers/:id      { name, icon, color }          (admin)
//   DELETE /v1/servers/:id                                       (właściciel)
//   POST   /v1/servers/:id/invite                → { invite }   nowy kod (admin)
//   GET    /v1/invite/:code                      → podgląd zaproszenia
//   POST   /v1/join             { code }         → dołączenie do serwera
//   DELETE /v1/servers/:id/members/:user                         wyjście / wyrzucenie (admin)
//   PATCH  /v1/servers/:id/members/:user { role }               admin | member (właściciel)
//   POST   /v1/servers/:id/channels { name, kind }               (admin)
//   PATCH  /v1/channels/:cid    { name, topic }                  (admin)
//   DELETE /v1/channels/:cid                                     (admin)
//   GET|POST /v1/channels/:cid/messages,  DELETE …/messages/:id,  POST /v1/channels/:cid/read
//   POST   /v1/rooms/:room/join | leave | beat  { muted }      room = g:<grupa> | v:<kanał głosowy>
//   POST   /v1/rooms/:room/signal { to, kind, data }            kind = offer | answer | ice
//   GET    /v1/profiles?u=a,b,c                  → { profiles: { id: { color, emoji, bio } } }
//   PUT    /v1/profile          { color, emoji, bio }
import { push, messageOut, displayName, friendIds } from './talk.js';

const MAX_TEXT = 2000;
const MAX_SERVER_MEMBERS = 200;
const MAX_CHANNELS = 40;
const MAX_ROOM = 8;              // tylu osób „każdy z każdym” wytrzyma zwykłe łącze
const ROOM_STALE = 45_000;       // bez sygnału „jestem” (co 15 s) dłużej = wypadł z rozmowy
const ROLES = ['owner', 'admin', 'member'];
const rid = (n = 16) => crypto.randomUUID().replace(/-/g, '').slice(0, n);
const inviteCode = () => {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  const b = crypto.getRandomValues(new Uint8Array(8));
  return [...b].map((x) => abc[x % abc.length]).join('');
};
const cleanName = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
const channelName = (s) => String(s || '').toLowerCase().trim().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]/gu, '').slice(0, 30);
const cleanEmoji = (s) => String(s || '').trim().slice(0, 8);
const cleanColor = (s) => (/^#[0-9a-f]{6}$/i.test(String(s || '')) ? String(s).toLowerCase() : null);
const cconv = (cid) => 'c:' + cid;

// ---------- pomocnicze ----------
async function serverMembers(db, sid) {
  const { results } = await db.prepare('SELECT m.user AS id, u.name, m.role FROM server_members m JOIN users u ON u.id = m.user WHERE m.sid = ? ORDER BY m.joined').bind(sid).all();
  return results;
}
async function roleIn(db, sid, user) {
  return (await db.prepare('SELECT role FROM server_members WHERE sid = ? AND user = ?').bind(sid, user).first())?.role || null;
}
const isAdmin = (role) => role === 'owner' || role === 'admin';
async function pushServer(env, db, sid, event, except = null) {
  const ms = await serverMembers(db, sid);
  await Promise.all(ms.filter((m) => m.id !== except).map((m) => push(env, m.id, event)));
}
async function channelsOf(db, sid, me) {
  const { results } = await db.prepare('SELECT * FROM channels WHERE sid = ? ORDER BY pos, created').bind(sid).all();
  const out = [];
  for (const c of results) {
    const ch = { id: c.id, name: c.name, kind: c.kind, topic: c.topic || '' };
    if (c.kind === 'text') {
      const last = await db.prepare('SELECT id FROM messages WHERE conv = ? ORDER BY id DESC LIMIT 1').bind(cconv(c.id)).first();
      const read = await db.prepare('SELECT last FROM reads WHERE user = ? AND peer = ?').bind(me, cconv(c.id)).first();
      ch.lastId = last?.id || 0;
      ch.unread = last && last.id > (read?.last || 0)
        ? (await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conv = ? AND sender != ? AND deleted = 0 AND id > ?').bind(cconv(c.id), me, read?.last || 0).first()).n
        : 0;
    } else ch.voice = await roomPeople(db, 'v:' + c.id);
    out.push(ch);
  }
  return out;
}
async function serverOut(db, s, me, full = false) {
  const role = await roleIn(db, s.id, me);
  const out = { id: s.id, name: s.name, icon: s.icon || '', color: s.color || null, owner: s.owner, role, channels: await channelsOf(db, s.id, me) };
  if (isAdmin(role)) out.invite = s.invite;
  if (full) out.members = await serverMembers(db, s.id);
  else out.memberCount = (await db.prepare('SELECT COUNT(*) AS n FROM server_members WHERE sid = ?').bind(s.id).first()).n;
  return out;
}

// ---------- pokoje głosowe ----------
const purgeRoom = async (db, room) => (await db.prepare('DELETE FROM voice WHERE room = ? AND seen < ?').bind(room, Date.now() - ROOM_STALE).run()).meta.changes || 0;
export async function roomPeople(db, room) {
  await purgeRoom(db, room);
  const { results } = await db.prepare('SELECT v.user AS id, u.name, v.muted FROM voice v JOIN users u ON u.id = v.user WHERE v.room = ? ORDER BY v.joined').bind(room).all();
  return results.map((r) => ({ id: r.id, name: r.name, muted: !!r.muted }));
}
/** Kto może wejść do pokoju i komu pokazywać, kto w nim jest */
async function roomScope(db, room, me) {
  if (room.startsWith('g:')) {
    const gid = room.slice(2);
    const ok = await db.prepare('SELECT 1 FROM group_members WHERE gid = ? AND user = ?').bind(gid, me).first();
    if (!ok) return null;
    const { results } = await db.prepare('SELECT user FROM group_members WHERE gid = ?').bind(gid).all();
    const g = await db.prepare('SELECT name FROM groups WHERE id = ?').bind(gid).first();
    return { audience: results.map((r) => r.user), title: g?.name || 'Grupa', ring: true };
  }
  if (room.startsWith('v:')) {
    const c = await db.prepare('SELECT * FROM channels WHERE id = ? AND kind = ?').bind(room.slice(2), 'voice').first();
    if (!c || !(await roleIn(db, c.sid, me))) return null;
    const { results } = await db.prepare('SELECT user FROM server_members WHERE sid = ?').bind(c.sid).all();
    return { audience: results.map((r) => r.user), title: c.name, server: c.sid, ring: false };
  }
  return null;
}
async function announceRoom(env, db, room, scope, extra = {}) {
  const people = await roomPeople(db, room);
  await Promise.all(scope.audience.map((u) => push(env, u, { type: 'room', room, server: scope.server || null, people, ...extra })));
  return people;
}
/** Wyjście z wszystkich pokoi (np. wejście do innego) */
async function leaveAll(env, db, me, except = null) {
  const { results } = await db.prepare('SELECT room FROM voice WHERE user = ?').bind(me).all();
  for (const { room } of results) {
    if (room === except) continue;
    await db.prepare('DELETE FROM voice WHERE room = ? AND user = ?').bind(room, me).run();
    const scope = await roomScope(db, room, me).catch(() => null);
    if (scope) await announceRoom(env, db, room, scope);
  }
}

// ---------- API ----------
export async function serversApi(req, env, me, url, { json, fail, body, limited }) {
  const db = env.DB;
  const p = url.pathname;
  const m = req.method;
  let mt;

  // --- profile ---
  if (p === '/v1/profiles' && m === 'GET') {
    const ids = [...new Set(String(url.searchParams.get('u') || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean))].slice(0, 300);
    const out = {};
    for (let i = 0; i < ids.length; i += 90) {
      const part = ids.slice(i, i + 90);
      const { results } = await db.prepare(`SELECT * FROM profiles WHERE user IN (${part.map(() => '?').join(',')})`).bind(...part).all();
      for (const r of results) out[r.user] = { color: r.color || null, emoji: r.emoji || '', bio: r.bio || '' };
    }
    return json({ profiles: out });
  }
  if (p === '/v1/profile' && m === 'PUT') {
    const b = await body(req);
    const prof = { color: cleanColor(b.color), emoji: cleanEmoji(b.emoji), bio: cleanName(b.bio, 80) };
    await db.prepare('INSERT INTO profiles (user, color, emoji, bio) VALUES (?, ?, ?, ?) ON CONFLICT(user) DO UPDATE SET color = excluded.color, emoji = excluded.emoji, bio = excluded.bio')
      .bind(me, prof.color, prof.emoji, prof.bio).run();
    // widzą to znajomi i ludzie z tych samych grup i serwerów
    const who = new Set([me, ...(await friendIds(db, me))]);
    const g = await db.prepare('SELECT DISTINCT b.user FROM group_members a JOIN group_members b ON a.gid = b.gid WHERE a.user = ?').bind(me).all();
    const s = await db.prepare('SELECT DISTINCT b.user FROM server_members a JOIN server_members b ON a.sid = b.sid WHERE a.user = ?').bind(me).all();
    for (const r of [...g.results, ...s.results]) who.add(r.user);
    await Promise.all([...who].map((u) => push(env, u, { type: 'profile', id: me, profile: prof })));
    return json({ profile: prof });
  }

  // --- pokoje głosowe ---
  if ((mt = p.match(/^\/v1\/rooms\/([gv]:[a-z0-9]{16})\/(join|leave|beat|signal)$/)) && m === 'POST') {
    const room = mt[1];
    const act = mt[2];
    const scope = await roomScope(db, room, me);
    if (!scope) return fail(404, 'Nie ma takiej rozmowy');
    const now = Date.now();
    if (act === 'join') {
      const b = await body(req);
      const before = await roomPeople(db, room);
      if (!before.some((x) => x.id === me) && before.length >= MAX_ROOM) return fail(409, `W rozmowie może być najwyżej ${MAX_ROOM} osób`);
      await leaveAll(env, db, me, room);
      await db.prepare('INSERT INTO voice (room, user, joined, seen, muted) VALUES (?, ?, ?, ?, ?) ON CONFLICT(room, user) DO UPDATE SET seen = excluded.seen, muted = excluded.muted')
        .bind(room, me, now, now, b.muted ? 1 : 0).run();
      const starter = before.length === 0 && scope.ring ? await displayName(db, me) : null;
      const people = await announceRoom(env, db, room, scope, starter ? { started: starter, title: scope.title } : {});
      return json({ people, title: scope.title });
    }
    if (act === 'leave') {
      await db.prepare('DELETE FROM voice WHERE room = ? AND user = ?').bind(room, me).run();
      await announceRoom(env, db, room, scope);
      return json({ ok: true });
    }
    if (act === 'beat') {
      const b = await body(req);
      const cur = await db.prepare('SELECT muted FROM voice WHERE room = ? AND user = ?').bind(room, me).first();
      if (!cur) return fail(410, 'Nie jesteś już w tej rozmowie');
      const muted = b.muted ? 1 : 0;
      await db.prepare('UPDATE voice SET seen = ?, muted = ? WHERE room = ? AND user = ?').bind(now, muted, room, me).run();
      // ktoś zamknął aplikację bez wyjścia z rozmowy – usuń go i powiedz pozostałym
      const gone = await purgeRoom(db, room);
      if (cur.muted !== muted || gone || b.announce) await announceRoom(env, db, room, scope);
      return json({ people: await roomPeople(db, room) });
    }
    // signal
    const b = await body(req, 20_000);
    const to = String(b.to || '').toLowerCase();
    if (!['offer', 'answer', 'ice'].includes(b.kind)) return fail(400, 'Zły rodzaj sygnału');
    const both = await db.prepare('SELECT COUNT(*) AS n FROM voice WHERE room = ? AND user IN (?, ?)').bind(room, me, to).first();
    if (both.n < 2) return fail(409, 'Tej osoby nie ma w rozmowie');
    await push(env, to, { type: 'rsignal', room, from: me, kind: b.kind, data: b.data ?? null });
    return json({ ok: true });
  }

  // --- zaproszenia ---
  if ((mt = p.match(/^\/v1\/invite\/([a-z0-9]{4,16})$/)) && m === 'GET') {
    const s = await db.prepare('SELECT * FROM servers WHERE invite = ?').bind(mt[1]).first();
    if (!s) return fail(404, 'To zaproszenie jest nieważne');
    const n = (await db.prepare('SELECT COUNT(*) AS n FROM server_members WHERE sid = ?').bind(s.id).first()).n;
    return json({ server: { id: s.id, name: s.name, icon: s.icon || '', color: s.color, members: n, joined: !!(await roleIn(db, s.id, me)) } });
  }
  if (p === '/v1/join' && m === 'POST') {
    const b = await body(req);
    const code = String(b.code || '').trim().toLowerCase().replace(/^.*[/:]/, '');
    if (await limited(db, `join:${me}`, 20, 3600e3)) return fail(429, 'Za dużo prób – spróbuj za godzinę');
    const s = await db.prepare('SELECT * FROM servers WHERE invite = ?').bind(code).first();
    if (!s) return fail(404, 'To zaproszenie jest nieważne');
    if (!(await roleIn(db, s.id, me))) {
      const n = (await db.prepare('SELECT COUNT(*) AS n FROM server_members WHERE sid = ?').bind(s.id).first()).n;
      if (n >= MAX_SERVER_MEMBERS) return fail(409, 'Ten serwer jest pełny');
      if ((await db.prepare('SELECT COUNT(*) AS n FROM server_members WHERE user = ?').bind(me).first()).n >= 50) return fail(409, 'Możesz być najwyżej na 50 serwerach');
      await db.prepare('INSERT INTO server_members (sid, user, role, joined) VALUES (?, ?, ?, ?)').bind(s.id, me, 'member', Date.now()).run();
      await pushServer(env, db, s.id, { type: 'server', action: 'members', id: s.id, members: await serverMembers(db, s.id), joined: await displayName(db, me) }, me);
    }
    return json({ server: await serverOut(db, s, me, true) });
  }

  // --- serwery ---
  if (p === '/v1/servers' && m === 'GET') {
    const { results } = await db.prepare('SELECT s.* FROM servers s JOIN server_members m ON m.sid = s.id WHERE m.user = ? ORDER BY m.joined').bind(me).all();
    return json({ servers: await Promise.all(results.map((s) => serverOut(db, s, me))) });
  }
  if (p === '/v1/servers' && m === 'POST') {
    const b = await body(req);
    const name = cleanName(b.name, 40);
    if (!name) return fail(400, 'Podaj nazwę serwera');
    if (await limited(db, `server:${me}`, 5, 3600e3)) return fail(429, 'Za dużo nowych serwerów – spróbuj za godzinę');
    if ((await db.prepare('SELECT COUNT(*) AS n FROM servers WHERE owner = ?').bind(me).first()).n >= 10) return fail(409, 'Możesz mieć najwyżej 10 własnych serwerów');
    const id = rid();
    const now = Date.now();
    await db.batch([
      db.prepare('INSERT INTO servers (id, name, icon, color, owner, invite, created) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, name, cleanEmoji(b.icon), cleanColor(b.color), me, inviteCode(), now),
      db.prepare('INSERT INTO server_members (sid, user, role, joined) VALUES (?, ?, ?, ?)').bind(id, me, 'owner', now),
      db.prepare('INSERT INTO channels (id, sid, name, kind, topic, pos, created) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(rid(), id, 'ogólny', 'text', 'Rozmowy o wszystkim', 0, now),
      db.prepare('INSERT INTO channels (id, sid, name, kind, topic, pos, created) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(rid(), id, 'Pokój głosowy', 'voice', '', 1, now + 1),
    ]);
    const s = await db.prepare('SELECT * FROM servers WHERE id = ?').bind(id).first();
    return json({ server: await serverOut(db, s, me, true) });
  }

  // --- kanały (po id kanału) ---
  if ((mt = p.match(/^\/v1\/channels\/([a-z0-9]{16})(\/.*)?$/))) {
    const c = await db.prepare('SELECT * FROM channels WHERE id = ?').bind(mt[1]).first();
    const rest = mt[2] || '';
    const role = c && (await roleIn(db, c.sid, me));
    if (!c || !role) return fail(404, 'Nie ma takiego kanału');
    const announceChannels = async () => pushServer(env, db, c.sid, { type: 'server', action: 'channels', id: c.sid });

    if (rest === '' && m === 'PATCH') {
      if (!isAdmin(role)) return fail(403, 'Tylko admini mogą zmieniać kanały');
      const b = await body(req);
      const name = c.kind === 'text' ? channelName(b.name ?? c.name) : cleanName(b.name ?? c.name, 30);
      if (!name) return fail(400, 'Podaj nazwę kanału');
      await db.prepare('UPDATE channels SET name = ?, topic = ? WHERE id = ?').bind(name, cleanName(b.topic ?? c.topic, 120), c.id).run();
      await announceChannels();
      return json({ ok: true });
    }
    if (rest === '' && m === 'DELETE') {
      if (!isAdmin(role)) return fail(403, 'Tylko admini mogą usuwać kanały');
      await db.batch([db.prepare('DELETE FROM channels WHERE id = ?').bind(c.id), db.prepare('DELETE FROM messages WHERE conv = ?').bind(cconv(c.id)), db.prepare('DELETE FROM voice WHERE room = ?').bind('v:' + c.id)]);
      await announceChannels();
      return json({ ok: true });
    }
    if (c.kind !== 'text') return fail(400, 'To kanał głosowy');
    if (rest === '/messages' && m === 'GET') {
      const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      const { results } = await db.prepare('SELECT * FROM messages WHERE conv = ? AND id < ? ORDER BY id DESC LIMIT ?').bind(cconv(c.id), before, limit).all();
      return json({ messages: (await Promise.all(results.map((r) => messageOut(db, r)))).reverse() });
    }
    if (rest === '/messages' && m === 'POST') {
      const b = await body(req, 12_000);
      const text = String(b.text || '').replace(/\s+$/, '');
      if (!text.trim()) return fail(400, 'Pusta wiadomość');
      if (text.length > MAX_TEXT) return fail(413, `Wiadomość może mieć najwyżej ${MAX_TEXT} znaków`);
      if (await limited(db, `msg:${me}`, 20, 10_000)) return fail(429, 'Za szybko – zwolnij trochę');
      const r = await db.prepare('INSERT INTO messages (conv, sender, text, at) VALUES (?, ?, ?, ?) RETURNING *').bind(cconv(c.id), me, text, Date.now()).first();
      const msg = await messageOut(db, r);
      await pushServer(env, db, c.sid, { type: 'channel_message', server: c.sid, channel: c.id, message: msg });
      return json({ message: msg });
    }
    if ((mt = rest.match(/^\/messages\/(\d+)$/)) && m === 'DELETE') {
      const id = Number(mt[1]);
      const res = isAdmin(role)
        ? await db.prepare("UPDATE messages SET deleted = 1, text = '' WHERE id = ? AND conv = ?").bind(id, cconv(c.id)).run()
        : await db.prepare("UPDATE messages SET deleted = 1, text = '' WHERE id = ? AND conv = ? AND sender = ?").bind(id, cconv(c.id), me).run();
      if (!res.meta.changes) return fail(404, 'Nie ma takiej wiadomości');
      await pushServer(env, db, c.sid, { type: 'channel_deleted', server: c.sid, channel: c.id, id });
      return json({ ok: true });
    }
    if (rest === '/read' && m === 'POST') {
      const b = await body(req);
      await db.prepare('INSERT INTO reads (user, peer, last) VALUES (?, ?, ?) ON CONFLICT(user, peer) DO UPDATE SET last = MAX(last, excluded.last)').bind(me, cconv(c.id), Number(b.id) || 0).run();
      return json({ ok: true });
    }
    return fail(404, 'Nie ma takiego adresu');
  }

  if (!(mt = p.match(/^\/v1\/servers\/([a-z0-9]{16})(\/.*)?$/))) return null;
  const sid = mt[1];
  const rest = mt[2] || '';
  const s = await db.prepare('SELECT * FROM servers WHERE id = ?').bind(sid).first();
  const role = s && (await roleIn(db, sid, me));
  if (!s || !role) return fail(404, 'Nie ma takiego serwera');

  if (rest === '' && m === 'GET') return json({ server: await serverOut(db, s, me, true) });
  if (rest === '' && m === 'PATCH') {
    if (!isAdmin(role)) return fail(403, 'Tylko admini mogą zmieniać serwer');
    const b = await body(req);
    const name = cleanName(b.name ?? s.name, 40) || s.name;
    await db.prepare('UPDATE servers SET name = ?, icon = ?, color = ? WHERE id = ?').bind(name, 'icon' in b ? cleanEmoji(b.icon) : s.icon, 'color' in b ? cleanColor(b.color) : s.color, sid).run();
    await pushServer(env, db, sid, { type: 'server', action: 'updated', id: sid });
    return json({ ok: true });
  }
  if (rest === '' && m === 'DELETE') {
    if (role !== 'owner') return fail(403, 'Tylko właściciel może usunąć serwer');
    const ms = await serverMembers(db, sid);
    const { results: chs } = await db.prepare('SELECT id FROM channels WHERE sid = ?').bind(sid).all();
    await db.batch([
      db.prepare('DELETE FROM servers WHERE id = ?').bind(sid),
      db.prepare('DELETE FROM server_members WHERE sid = ?').bind(sid),
      db.prepare('DELETE FROM channels WHERE sid = ?').bind(sid),
      ...chs.map((c) => db.prepare('DELETE FROM messages WHERE conv = ?').bind(cconv(c.id))),
      ...chs.map((c) => db.prepare('DELETE FROM voice WHERE room = ?').bind('v:' + c.id)),
    ]);
    await Promise.all(ms.map((x) => push(env, x.id, { type: 'server', action: 'removed', id: sid })));
    return json({ ok: true });
  }
  if (rest === '/invite' && m === 'POST') {
    if (!isAdmin(role)) return fail(403, 'Tylko admini mogą zmieniać zaproszenie');
    const code = inviteCode();
    await db.prepare('UPDATE servers SET invite = ? WHERE id = ?').bind(code, sid).run();
    return json({ invite: code });
  }
  if (rest === '/channels' && m === 'POST') {
    if (!isAdmin(role)) return fail(403, 'Tylko admini mogą dodawać kanały');
    const b = await body(req);
    const kind = b.kind === 'voice' ? 'voice' : 'text';
    const name = kind === 'text' ? channelName(b.name) : cleanName(b.name, 30);
    if (!name) return fail(400, 'Podaj nazwę kanału');
    const n = (await db.prepare('SELECT COUNT(*) AS n, MAX(pos) AS p FROM channels WHERE sid = ?').bind(sid).first());
    if (n.n >= MAX_CHANNELS) return fail(409, `Serwer może mieć najwyżej ${MAX_CHANNELS} kanałów`);
    const id = rid();
    await db.prepare('INSERT INTO channels (id, sid, name, kind, topic, pos, created) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, sid, name, kind, cleanName(b.topic, 120), (n.p ?? -1) + 1, Date.now()).run();
    await pushServer(env, db, sid, { type: 'server', action: 'channels', id: sid });
    return json({ channel: { id, name, kind } });
  }
  if ((mt = rest.match(/^\/members\/([^/]+)$/))) {
    const u = decodeURIComponent(mt[1]).toLowerCase();
    const target = await roleIn(db, sid, u);
    if (!target) return fail(404, 'Tej osoby nie ma na serwerze');
    if (m === 'DELETE') {
      if (u === me) {
        if (role === 'owner') {
          const next = (await serverMembers(db, sid)).find((x) => x.id !== me && x.role === 'admin') || (await serverMembers(db, sid)).find((x) => x.id !== me);
          if (!next) return fail(409, 'Jesteś tu sam – usuń serwer zamiast z niego wychodzić');
          await db.batch([db.prepare('UPDATE servers SET owner = ? WHERE id = ?').bind(next.id, sid), db.prepare("UPDATE server_members SET role = 'owner' WHERE sid = ? AND user = ?").bind(sid, next.id)]);
        }
      } else if (!isAdmin(role) || target === 'owner' || (target === 'admin' && role !== 'owner')) return fail(403, 'Nie możesz wyrzucić tej osoby');
      await db.prepare('DELETE FROM server_members WHERE sid = ? AND user = ?').bind(sid, u).run();
      await push(env, u, { type: 'server', action: 'removed', id: sid, kicked: u !== me });
      await pushServer(env, db, sid, { type: 'server', action: 'members', id: sid, members: await serverMembers(db, sid) });
      return json({ ok: true });
    }
    if (m === 'PATCH') {
      if (role !== 'owner') return fail(403, 'Tylko właściciel może nadawać role');
      const b = await body(req);
      if (!['admin', 'member'].includes(b.role) || u === me) return fail(400, 'Złą rola');
      await db.prepare('UPDATE server_members SET role = ? WHERE sid = ? AND user = ?').bind(b.role, sid, u).run();
      await pushServer(env, db, sid, { type: 'server', action: 'members', id: sid, members: await serverMembers(db, sid) });
      return json({ ok: true });
    }
  }
  return fail(404, 'Nie ma takiego adresu');
}

/** Przy usuwaniu Konta Just: serwery przechodzą na kolejną osobę, puste znikają */
export async function forgetUser(env, me) {
  const db = env.DB;
  await db.prepare('DELETE FROM voice WHERE user = ?').bind(me).run();
  await db.prepare('DELETE FROM profiles WHERE user = ?').bind(me).run();
  const { results } = await db.prepare('SELECT sid, role FROM server_members WHERE user = ?').bind(me).all();
  for (const { sid, role } of results) {
    await db.prepare('DELETE FROM server_members WHERE sid = ? AND user = ?').bind(sid, me).run();
    const left = await serverMembers(db, sid);
    if (!left.length) {
      const { results: chs } = await db.prepare('SELECT id FROM channels WHERE sid = ?').bind(sid).all();
      await db.batch([db.prepare('DELETE FROM servers WHERE id = ?').bind(sid), db.prepare('DELETE FROM channels WHERE sid = ?').bind(sid),
        ...chs.map((c) => db.prepare('DELETE FROM messages WHERE conv = ?').bind(cconv(c.id)))]);
    } else if (role === 'owner') {
      const next = left.find((x) => x.role === 'admin') || left[0];
      await db.batch([db.prepare('UPDATE servers SET owner = ? WHERE id = ?').bind(next.id, sid), db.prepare("UPDATE server_members SET role = 'owner' WHERE sid = ? AND user = ?").bind(sid, next.id)]);
    }
  }
}
export { ROLES };
