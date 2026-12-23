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

// ---------- uprawnienia ----------
// Bity uprawnień (jak w Discordzie: rola @wszyscy + własne role, a kanały mogą je nadpisywać)
export const P = {
  VIEW: 1, SEND: 2, CONNECT: 4, SPEAK: 8, INVITE: 16, MANAGE_MESSAGES: 32, MANAGE_CHANNELS: 64, MANAGE_SERVER: 128,
  MANAGE_ROLES: 256, KICK: 512, MENTION_ALL: 1024, ADMIN: 2048, NICK: 4096, MANAGE_NICKS: 8192,
};
export const ALL = Object.values(P).reduce((a, b) => a | b, 0);
export const DEFAULT_EVERYONE = P.VIEW | P.SEND | P.CONNECT | P.SPEAK | P.INVITE | P.MENTION_ALL | P.NICK;
const CHANNEL_BITS = P.VIEW | P.SEND | P.CONNECT | P.SPEAK | P.MANAGE_MESSAGES | P.MENTION_ALL;
const MAX_ROLES = 50;
const OWNER_RANK = 1e12, ADMIN_RANK = 1e9;

/** Wszystko, czego trzeba do liczenia uprawnień na serwerze – kilka zapytań naraz */
async function permCtx(db, sid) {
  const [srv, meta, roles, members, mr, ov, nicks] = (await db.batch([
    db.prepare('SELECT * FROM servers WHERE id = ?').bind(sid),
    db.prepare('SELECT * FROM server_meta WHERE sid = ?').bind(sid),
    db.prepare('SELECT * FROM roles WHERE sid = ? ORDER BY pos DESC, created').bind(sid),
    db.prepare('SELECT m.user AS id, u.name, m.role FROM server_members m JOIN users u ON u.id = m.user WHERE m.sid = ? ORDER BY m.joined').bind(sid),
    db.prepare('SELECT user, rid FROM member_roles WHERE sid = ?').bind(sid),
    db.prepare('SELECT cp.* FROM channel_perms cp JOIN channels c ON c.id = cp.cid WHERE c.sid = ?').bind(sid),
    db.prepare('SELECT user, nick FROM member_meta WHERE sid = ?').bind(sid),
  ])).map((r) => r.results || []);
  const s = srv[0];
  if (!s) return null;
  const m0 = meta[0] || {};
  const everyone = m0.everyone ?? DEFAULT_EVERYONE;
  const roleMap = new Map(roles.map((r) => [r.id, r]));
  const mrole = new Map();
  for (const r of mr) if (roleMap.has(r.rid)) (mrole.get(r.user) || mrole.set(r.user, []).get(r.user)).push(r.rid);
  const nickMap = new Map(nicks.filter((n) => n.nick).map((n) => [n.user, n.nick]));
  const memMap = new Map(members.map((m) => [m.id, m]));
  const ovMap = new Map();
  for (const o of ov) (ovMap.get(o.cid) || ovMap.set(o.cid, []).get(o.cid)).push(o);
  const rolesOf = (u) => (mrole.get(u) || []).slice().sort((a, b) => roleMap.get(b).pos - roleMap.get(a).pos);
  const base = (u) => {
    const m = memMap.get(u);
    if (!m) return 0;
    if (m.role === 'owner' || m.role === 'admin') return ALL;
    let p = everyone;
    for (const rid of mrole.get(u) || []) p |= roleMap.get(rid).perms;
    return p & P.ADMIN ? ALL : p;
  };
  const chan = (u, cid) => {
    let p = base(u);
    if (!p || p === ALL) return p;
    const o = ovMap.get(cid) || [];
    const ev = o.find((x) => x.target === 'everyone');
    if (ev) p = (p & ~ev.deny) | ev.allow;
    const mine = new Set(mrole.get(u) || []);
    let a = 0, d = 0;
    for (const x of o) if (mine.has(x.target)) { a |= x.allow; d |= x.deny; }
    p = (p & ~d) | a;
    return p & P.VIEW ? p : 0;
  };
  const rank = (u) => {
    const m = memMap.get(u);
    if (!m) return -1;
    if (m.role === 'owner') return OWNER_RANK;
    if (m.role === 'admin') return ADMIN_RANK;
    return Math.max(0, ...(mrole.get(u) || []).map((r) => roleMap.get(r).pos));
  };
  return {
    s, meta: m0, everyone, roles, roleMap, memMap, ovMap, base, chan, rank, rolesOf,
    isMember: (u) => memMap.has(u),
    can: (u, bit, cid = null) => !!((cid ? chan(u, cid) : base(u)) & bit),
    members: () => members.map((m) => ({ id: m.id, name: m.name, role: m.role, roles: rolesOf(m.id), nick: nickMap.get(m.id) || '' })),
    rolesOut: () => roles.map((r) => ({ id: r.id, name: r.name, color: r.color || null, perms: r.perms, pos: r.pos, hoist: !!r.hoist, mention: !!r.mention, icon: r.icon || '' })),
    viewers: (cid) => members.filter((m) => chan(m.id, cid) & P.VIEW).map((m) => m.id),
  };
}

// ---------- pomocnicze ----------
async function serverMembers(db, sid) {
  return (await permCtx(db, sid))?.members() || [];
}
async function roleIn(db, sid, user) {
  return (await db.prepare('SELECT role FROM server_members WHERE sid = ? AND user = ?').bind(sid, user).first())?.role || null;
}
async function pushServer(env, db, sid, event, except = null, cid = null) {
  const ctx = await permCtx(db, sid);
  if (!ctx) return;
  const who = cid ? ctx.viewers(cid) : [...ctx.memMap.keys()];
  await Promise.all(who.filter((u) => u !== except).map((u) => push(env, u, event)));
}
const pushUpdated = (env, db, sid) => pushServer(env, db, sid, { type: 'server', action: 'updated', id: sid });
async function channelsOf(db, ctx, me) {
  const { results } = await db.prepare('SELECT c.*, m.emoji, m.category, m.slow FROM channels c LEFT JOIN channel_meta m ON m.cid = c.id WHERE c.sid = ? ORDER BY c.pos, c.created').bind(ctx.s.id).all();
  const manage = ctx.can(me, P.MANAGE_CHANNELS);
  const out = [];
  for (const c of results) {
    const perms = ctx.chan(me, c.id);
    if (!(perms & P.VIEW)) continue;
    const ch = { id: c.id, name: c.name, kind: c.kind, topic: c.topic || '', emoji: c.emoji || '', category: c.category || '', slow: c.slow || 0, perms };
    if (manage) ch.overrides = (ctx.ovMap.get(c.id) || []).map((o) => ({ target: o.target, allow: o.allow, deny: o.deny }));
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
  const ctx = await permCtx(db, s.id);
  const role = ctx.memMap.get(me)?.role || null;
  const perms = ctx.base(me);
  const out = {
    id: s.id, name: s.name, icon: s.icon || '', color: s.color || null, owner: s.owner, role, perms, rank: ctx.rank(me),
    description: ctx.meta.description || '', banner: ctx.meta.banner || '', everyone: ctx.everyone,
    roles: ctx.rolesOut(), channels: await channelsOf(db, ctx, me),
  };
  if (perms & (P.INVITE | P.MANAGE_SERVER)) out.invite = s.invite;
  if (full) out.members = ctx.members();
  else out.memberCount = ctx.memMap.size;
  return out;
}
/** Kogo wspomina wiadomość: @nazwa, @pseudonim, @rola, @wszyscy */
function mentionsIn(ctx, me, cid, text) {
  const low = text.toLowerCase();
  const has = (w) => { for (let i = low.indexOf(w); i >= 0; i = low.indexOf(w, i + 1)) if (!/[\p{L}\p{N}_.-]/u.test(low[i + w.length] || '')) return true; return false; };
  const out = new Set();
  const canAll = !!(ctx.chan(me, cid) & P.MENTION_ALL);
  const all = canAll && /@(wszyscy|everyone|here|tutaj)\b/u.test(low);
  for (const m of ctx.members()) {
    if (has('@' + m.id) || (m.nick && has('@' + m.nick.toLowerCase()))) out.add(m.id);
  }
  for (const r of ctx.roles) {
    if (!(r.mention || canAll) || !has('@' + r.name.toLowerCase())) continue;
    for (const [u, list] of ctx.memMap) if (ctx.rolesOf(u).includes(r.id)) out.add(u);
  }
  out.delete(me);
  return { all, users: [...out] };
}
async function wipeChannel(db, cid) {
  return [db.prepare('DELETE FROM channels WHERE id = ?').bind(cid), db.prepare('DELETE FROM messages WHERE conv = ?').bind(cconv(cid)), db.prepare('DELETE FROM voice WHERE room = ?').bind('v:' + cid),
    db.prepare('DELETE FROM channel_meta WHERE cid = ?').bind(cid), db.prepare('DELETE FROM channel_perms WHERE cid = ?').bind(cid)];
}
async function wipeServer(db, sid) {
  const { results: chs } = await db.prepare('SELECT id FROM channels WHERE sid = ?').bind(sid).all();
  const parts = [];
  for (const c of chs) parts.push(...(await wipeChannel(db, c.id)));
  await db.batch([
    db.prepare('DELETE FROM servers WHERE id = ?').bind(sid), db.prepare('DELETE FROM server_members WHERE sid = ?').bind(sid),
    db.prepare('DELETE FROM server_meta WHERE sid = ?').bind(sid), db.prepare('DELETE FROM roles WHERE sid = ?').bind(sid),
    db.prepare('DELETE FROM member_roles WHERE sid = ?').bind(sid), db.prepare('DELETE FROM member_meta WHERE sid = ?').bind(sid), ...parts]);
}
const cleanBanner = (s) => (/^#[0-9a-f]{6}$/i.test(String(s || '')) || /^[a-z]{2,16}$/.test(String(s || '')) ? String(s).toLowerCase() : '');
const cleanPerms = (x) => (Number(x) | 0) & ALL;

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
    return { audience: results.map((r) => r.user), title: g?.name || 'Grupa', ring: true, canJoin: true, speak: true };
  }
  if (room.startsWith('v:')) {
    const c = await db.prepare('SELECT * FROM channels WHERE id = ? AND kind = ?').bind(room.slice(2), 'voice').first();
    const ctx = c && (await permCtx(db, c.sid));
    if (!ctx?.isMember(me)) return null;
    const p = ctx.chan(me, c.id);
    return { audience: ctx.viewers(c.id), title: c.name, server: c.sid, ring: false, canJoin: !!(p & P.VIEW) && !!(p & P.CONNECT), speak: !!(p & P.SPEAK) };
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
      if (!scope.canJoin) return fail(403, 'Nie masz uprawnień, żeby wejść na ten kanał');
      const before = await roomPeople(db, room);
      if (!before.some((x) => x.id === me) && before.length >= MAX_ROOM) return fail(409, `W rozmowie może być najwyżej ${MAX_ROOM} osób`);
      await leaveAll(env, db, me, room);
      await db.prepare('INSERT INTO voice (room, user, joined, seen, muted) VALUES (?, ?, ?, ?, ?) ON CONFLICT(room, user) DO UPDATE SET seen = excluded.seen, muted = excluded.muted')
        .bind(room, me, now, now, b.muted || !scope.speak ? 1 : 0).run();
      const starter = before.length === 0 && scope.ring ? await displayName(db, me) : null;
      const people = await announceRoom(env, db, room, scope, starter ? { started: starter, title: scope.title } : {});
      return json({ people, title: scope.title, forceMuted: !scope.speak });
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
      const muted = b.muted || !scope.speak ? 1 : 0;
      await db.prepare('UPDATE voice SET seen = ?, muted = ? WHERE room = ? AND user = ?').bind(now, muted, room, me).run();
      // ktoś zamknął aplikację bez wyjścia z rozmowy – usuń go i powiedz pozostałym
      const gone = await purgeRoom(db, room);
      if (cur.muted !== muted || gone || b.announce) await announceRoom(env, db, room, scope);
      return json({ people: await roomPeople(db, room), forceMuted: !scope.speak });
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
    const meta = await db.prepare('SELECT description, banner FROM server_meta WHERE sid = ?').bind(s.id).first();
    return json({ server: { id: s.id, name: s.name, icon: s.icon || '', color: s.color, description: meta?.description || '', banner: meta?.banner || '', members: n, joined: !!(await roleIn(db, s.id, me)) } });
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
    const c = await db.prepare('SELECT c.*, m.slow FROM channels c LEFT JOIN channel_meta m ON m.cid = c.id WHERE c.id = ?').bind(mt[1]).first();
    const rest = mt[2] || '';
    const ctx = c && (await permCtx(db, c.sid));
    const cp = ctx ? ctx.chan(me, c.id) : 0;
    if (!c || !ctx.isMember(me) || !(cp & P.VIEW)) return fail(404, 'Nie ma takiego kanału');

    if (rest === '' && m === 'PATCH') {
      if (!ctx.can(me, P.MANAGE_CHANNELS)) return fail(403, 'Nie masz uprawnień do zmiany kanałów');
      const b = await body(req, 20_000);
      const name = c.kind === 'text' ? channelName(b.name ?? c.name) : cleanName(b.name ?? c.name, 30);
      if (!name) return fail(400, 'Podaj nazwę kanału');
      const meta = await db.prepare('SELECT * FROM channel_meta WHERE cid = ?').bind(c.id).first() || {};
      const ops = [
        db.prepare('UPDATE channels SET name = ?, topic = ? WHERE id = ?').bind(name, cleanName(b.topic ?? c.topic, 120), c.id),
        db.prepare('INSERT INTO channel_meta (cid, emoji, category, slow) VALUES (?, ?, ?, ?) ON CONFLICT(cid) DO UPDATE SET emoji = excluded.emoji, category = excluded.category, slow = excluded.slow')
          .bind(c.id, 'emoji' in b ? cleanEmoji(b.emoji) : meta.emoji || '', 'category' in b ? cleanName(b.category, 30) : meta.category || '', 'slow' in b ? Math.max(0, Math.min(600, Number(b.slow) | 0)) : meta.slow || 0),
      ];
      if (Array.isArray(b.overrides)) {
        // nadpisania uprawnień: tylko dla ról niżej od Ciebie (i @wszyscy) i tylko bity, które sam masz
        const mine = ctx.base(me);
        const myRank = ctx.rank(me);
        const old = new Map((ctx.ovMap.get(c.id) || []).map((o) => [o.target, o]));
        const next = new Map();
        for (const o of b.overrides.slice(0, MAX_ROLES + 1)) {
          const t = String(o?.target || '');
          if (t !== 'everyone' && !ctx.roleMap.has(t)) continue;
          if (t !== 'everyone' && ctx.roleMap.get(t).pos >= myRank) continue;
          const was = old.get(t) || { allow: 0, deny: 0 };
          const bits = CHANNEL_BITS & mine;
          const allow = (was.allow & ~bits) | (cleanPerms(o.allow) & bits);
          const deny = (was.deny & ~bits) | (cleanPerms(o.deny) & bits & ~allow);
          next.set(t, { allow, deny });
        }
        // role, których nie wolno Ci ruszać, zostają jak były
        for (const [t, o] of old) if (!next.has(t) && t !== 'everyone' && ctx.roleMap.get(t)?.pos >= myRank) next.set(t, o);
        ops.push(db.prepare('DELETE FROM channel_perms WHERE cid = ?').bind(c.id));
        for (const [t, o] of next) if (o.allow || o.deny) ops.push(db.prepare('INSERT INTO channel_perms (cid, target, allow, deny) VALUES (?, ?, ?, ?)').bind(c.id, t, o.allow, o.deny));
      }
      await db.batch(ops);
      await pushUpdated(env, db, c.sid);
      return json({ ok: true });
    }
    if (rest === '' && m === 'DELETE') {
      if (!ctx.can(me, P.MANAGE_CHANNELS)) return fail(403, 'Nie masz uprawnień do usuwania kanałów');
      await db.batch(await wipeChannel(db, c.id));
      await pushUpdated(env, db, c.sid);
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
      if (!(cp & P.SEND)) return fail(403, 'Nie możesz pisać na tym kanale');
      const b = await body(req, 12_000);
      const text = String(b.text || '').replace(/\s+$/, '');
      if (!text.trim()) return fail(400, 'Pusta wiadomość');
      if (text.length > MAX_TEXT) return fail(413, `Wiadomość może mieć najwyżej ${MAX_TEXT} znaków`);
      if (await limited(db, `msg:${me}`, 20, 10_000)) return fail(429, 'Za szybko – zwolnij trochę');
      if (c.slow && !(cp & P.MANAGE_MESSAGES) && (await limited(db, `slow:${c.id}:${me}`, 1, c.slow * 1000))) return fail(429, `Tryb powolny: na tym kanale można pisać co ${c.slow} s`);
      const r = await db.prepare('INSERT INTO messages (conv, sender, text, at) VALUES (?, ?, ?, ?) RETURNING *').bind(cconv(c.id), me, text, Date.now()).first();
      const msg = await messageOut(db, r);
      const men = mentionsIn(ctx, me, c.id, text);
      await Promise.all(ctx.viewers(c.id).map((u) => push(env, u, { type: 'channel_message', server: c.sid, channel: c.id, message: msg, mentioned: u !== me && (men.all || men.users.includes(u)) })));
      return json({ message: msg });
    }
    if ((mt = rest.match(/^\/messages\/(\d+)$/)) && m === 'DELETE') {
      const id = Number(mt[1]);
      const res = cp & P.MANAGE_MESSAGES
        ? await db.prepare("UPDATE messages SET deleted = 1, text = '' WHERE id = ? AND conv = ?").bind(id, cconv(c.id)).run()
        : await db.prepare("UPDATE messages SET deleted = 1, text = '' WHERE id = ? AND conv = ? AND sender = ?").bind(id, cconv(c.id), me).run();
      if (!res.meta.changes) return fail(404, 'Nie ma takiej wiadomości');
      await pushServer(env, db, c.sid, { type: 'channel_deleted', server: c.sid, channel: c.id, id }, null, c.id);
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
  const ctx = await permCtx(db, sid);
  if (!ctx?.isMember(me)) return fail(404, 'Nie ma takiego serwera');
  const s = ctx.s;
  const role = ctx.memMap.get(me).role;
  const can = (bit) => ctx.can(me, bit);
  const myRank = ctx.rank(me);
  const myPerms = ctx.base(me);

  if (rest === '' && m === 'GET') return json({ server: await serverOut(db, s, me, true) });
  if (rest === '' && m === 'PATCH') {
    if (!can(P.MANAGE_SERVER)) return fail(403, 'Nie masz uprawnień do zmiany serwera');
    const b = await body(req);
    const name = cleanName(b.name ?? s.name, 40) || s.name;
    await db.batch([
      db.prepare('UPDATE servers SET name = ?, icon = ?, color = ? WHERE id = ?').bind(name, 'icon' in b ? cleanEmoji(b.icon) : s.icon, 'color' in b ? cleanColor(b.color) : s.color, sid),
      db.prepare('INSERT INTO server_meta (sid, description, banner, everyone) VALUES (?, ?, ?, ?) ON CONFLICT(sid) DO UPDATE SET description = excluded.description, banner = excluded.banner')
        .bind(sid, 'description' in b ? cleanName(b.description, 200) : ctx.meta.description || '', 'banner' in b ? cleanBanner(b.banner) : ctx.meta.banner || '', ctx.meta.everyone ?? null),
    ]);
    await pushUpdated(env, db, sid);
    return json({ ok: true });
  }
  if (rest === '' && m === 'DELETE') {
    if (role !== 'owner') return fail(403, 'Tylko właściciel może usunąć serwer');
    const ms = [...ctx.memMap.keys()];
    await wipeServer(db, sid);
    await Promise.all(ms.map((u) => push(env, u, { type: 'server', action: 'removed', id: sid })));
    return json({ ok: true });
  }
  if (rest === '/invite' && m === 'POST') {
    if (!can(P.MANAGE_SERVER)) return fail(403, 'Nie masz uprawnień do zmiany zaproszenia');
    const code = inviteCode();
    await db.prepare('UPDATE servers SET invite = ? WHERE id = ?').bind(code, sid).run();
    return json({ invite: code });
  }
  if (rest === '/channels' && m === 'POST') {
    if (!can(P.MANAGE_CHANNELS)) return fail(403, 'Nie masz uprawnień do dodawania kanałów');
    const b = await body(req);
    const kind = b.kind === 'voice' ? 'voice' : 'text';
    const name = kind === 'text' ? channelName(b.name) : cleanName(b.name, 30);
    if (!name) return fail(400, 'Podaj nazwę kanału');
    const n = (await db.prepare('SELECT COUNT(*) AS n, MAX(pos) AS p FROM channels WHERE sid = ?').bind(sid).first());
    if (n.n >= MAX_CHANNELS) return fail(409, `Serwer może mieć najwyżej ${MAX_CHANNELS} kanałów`);
    const id = rid();
    await db.batch([
      db.prepare('INSERT INTO channels (id, sid, name, kind, topic, pos, created) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, sid, name, kind, cleanName(b.topic, 120), (n.p ?? -1) + 1, Date.now()),
      db.prepare('INSERT INTO channel_meta (cid, emoji, category, slow) VALUES (?, ?, ?, ?)').bind(id, cleanEmoji(b.emoji), cleanName(b.category, 30), Math.max(0, Math.min(600, Number(b.slow) | 0))),
    ]);
    await pushUpdated(env, db, sid);
    return json({ channel: { id, name, kind } });
  }
  if (rest === '/channels' && m === 'PUT') {
    // kolejność kanałów: { order: [id, id, …] }
    if (!can(P.MANAGE_CHANNELS)) return fail(403, 'Nie masz uprawnień do zmiany kanałów');
    const b = await body(req);
    const { results } = await db.prepare('SELECT id FROM channels WHERE sid = ?').bind(sid).all();
    const ids = new Set(results.map((r) => r.id));
    const order = [...new Set((Array.isArray(b.order) ? b.order : []).filter((x) => ids.has(x)))];
    for (const x of ids) if (!order.includes(x)) order.push(x);
    await db.batch(order.map((x, i) => db.prepare('UPDATE channels SET pos = ? WHERE id = ?').bind(i, x)));
    await pushUpdated(env, db, sid);
    return json({ ok: true });
  }

  // --- role ---
  if (rest === '/roles' && m === 'POST') {
    if (!can(P.MANAGE_ROLES)) return fail(403, 'Nie masz uprawnień do zarządzania rolami');
    if (ctx.roles.length >= MAX_ROLES) return fail(409, `Serwer może mieć najwyżej ${MAX_ROLES} ról`);
    const b = await body(req);
    const name = cleanName(b.name, 30).replace(/^@+/, '');
    if (!name) return fail(400, 'Podaj nazwę roli');
    const id = rid();
    // nowa rola trafia na dół listy, żeby jej twórca mógł nią zarządzać
    await db.batch([
      db.prepare('UPDATE roles SET pos = pos + 1 WHERE sid = ?').bind(sid),
      db.prepare('INSERT INTO roles (id, sid, name, color, perms, pos, hoist, mention, icon, created) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)')
        .bind(id, sid, name, cleanColor(b.color), cleanPerms(b.perms) & myPerms, b.hoist ? 1 : 0, b.mention ? 1 : 0, cleanEmoji(b.icon), Date.now()),
    ]);
    await pushUpdated(env, db, sid);
    return json({ role: { id, name } });
  }
  if (rest === '/roles' && m === 'PUT') {
    // kolejność ról od najważniejszej: { order: [id, …] } – tylko właściciel i admini
    if (myRank < ADMIN_RANK) return fail(403, 'Kolejność ról zmienia właściciel albo admin');
    const b = await body(req);
    const order = [...new Set((Array.isArray(b.order) ? b.order : []).filter((x) => ctx.roleMap.has(x)))];
    for (const r of ctx.roles) if (!order.includes(r.id)) order.push(r.id);
    await db.batch(order.map((x, i) => db.prepare('UPDATE roles SET pos = ? WHERE id = ?').bind(order.length - i, x)));
    await pushUpdated(env, db, sid);
    return json({ ok: true });
  }
  if ((mt = rest.match(/^\/roles\/(everyone|[a-z0-9]{16})$/))) {
    if (!can(P.MANAGE_ROLES)) return fail(403, 'Nie masz uprawnień do zarządzania rolami');
    const rId = mt[1];
    const r = rId === 'everyone' ? null : ctx.roleMap.get(rId);
    if (rId !== 'everyone' && !r) return fail(404, 'Nie ma takiej roli');
    if (r && r.pos >= myRank) return fail(403, 'Ta rola jest wyżej albo na równi z Twoją najwyższą');
    if (m === 'DELETE') {
      if (!r) return fail(400, 'Roli @wszyscy nie da się usunąć');
      await db.batch([db.prepare('DELETE FROM roles WHERE id = ?').bind(rId), db.prepare('DELETE FROM member_roles WHERE rid = ?').bind(rId), db.prepare('DELETE FROM channel_perms WHERE target = ?').bind(rId)]);
      await pushUpdated(env, db, sid);
      return json({ ok: true });
    }
    if (m === 'PATCH') {
      const b = await body(req);
      // zmieniać wolno tylko te uprawnienia, które ma się samemu
      const old = r ? r.perms : ctx.everyone;
      const perms = 'perms' in b ? (old & ~myPerms) | (cleanPerms(b.perms) & myPerms) : old;
      if (!r) {
        await db.prepare('INSERT INTO server_meta (sid, everyone) VALUES (?, ?) ON CONFLICT(sid) DO UPDATE SET everyone = excluded.everyone').bind(sid, perms).run();
      } else {
        const name = 'name' in b ? cleanName(b.name, 30).replace(/^@+/, '') : r.name;
        if (!name) return fail(400, 'Podaj nazwę roli');
        await db.prepare('UPDATE roles SET name = ?, color = ?, perms = ?, hoist = ?, mention = ?, icon = ? WHERE id = ?')
          .bind(name, 'color' in b ? cleanColor(b.color) : r.color, perms, 'hoist' in b ? (b.hoist ? 1 : 0) : r.hoist, 'mention' in b ? (b.mention ? 1 : 0) : r.mention, 'icon' in b ? cleanEmoji(b.icon) : r.icon, rId).run();
      }
      await pushUpdated(env, db, sid);
      return json({ ok: true });
    }
  }

  // --- członkowie ---
  if ((mt = rest.match(/^\/members\/([^/]+)$/))) {
    const u = decodeURIComponent(mt[1]).toLowerCase();
    const target = ctx.memMap.get(u)?.role;
    if (!target) return fail(404, 'Tej osoby nie ma na serwerze');
    const above = u === me || myRank > ctx.rank(u);
    const announce = () => pushServer(env, db, sid, { type: 'server', action: 'members', id: sid, members: ctx.members() });
    if (m === 'DELETE') {
      if (u === me) {
        if (role === 'owner') {
          const left = ctx.members().filter((x) => x.id !== me).sort((a, b) => ctx.rank(b.id) - ctx.rank(a.id));
          if (!left.length) return fail(409, 'Jesteś tu sam – usuń serwer zamiast z niego wychodzić');
          await db.batch([db.prepare('UPDATE servers SET owner = ? WHERE id = ?').bind(left[0].id, sid), db.prepare("UPDATE server_members SET role = 'owner' WHERE sid = ? AND user = ?").bind(sid, left[0].id)]);
        }
      } else if (!can(P.KICK) || !above || target === 'owner') return fail(403, 'Nie możesz wyrzucić tej osoby');
      await db.batch([db.prepare('DELETE FROM server_members WHERE sid = ? AND user = ?').bind(sid, u), db.prepare('DELETE FROM member_roles WHERE sid = ? AND user = ?').bind(sid, u),
        db.prepare('DELETE FROM member_meta WHERE sid = ? AND user = ?').bind(sid, u)]);
      await leaveServerRooms(env, db, sid, u);
      await push(env, u, { type: 'server', action: 'removed', id: sid, kicked: u !== me });
      await pushServer(env, db, sid, { type: 'server', action: 'members', id: sid, members: await serverMembers(db, sid) });
      return json({ ok: true });
    }
    if (m === 'PATCH') {
      const b = await body(req);
      const ops = [];
      let full = false;
      if ('role' in b) {
        // wbudowane: administrator (wszystko) i przekazanie własności – tylko właściciel
        if (role !== 'owner' || u === me) return fail(403, 'Tylko właściciel może nadawać administratora');
        if (b.role === 'owner') {
          ops.push(db.prepare('UPDATE servers SET owner = ? WHERE id = ?').bind(u, sid), db.prepare("UPDATE server_members SET role = 'admin' WHERE sid = ? AND user = ?").bind(sid, me),
            db.prepare("UPDATE server_members SET role = 'owner' WHERE sid = ? AND user = ?").bind(sid, u));
        } else if (['admin', 'member'].includes(b.role)) ops.push(db.prepare('UPDATE server_members SET role = ? WHERE sid = ? AND user = ?').bind(b.role, sid, u));
        else return fail(400, 'Zła rola');
        full = true;
      }
      if (Array.isArray(b.roles)) {
        if (!can(P.MANAGE_ROLES) || !above) return fail(403, 'Nie możesz zmieniać ról tej osoby');
        const want = new Set(b.roles.filter((x) => ctx.roleMap.has(x)));
        const had = new Set(ctx.rolesOf(u));
        for (const x of new Set([...want, ...had])) {
          if (want.has(x) === had.has(x)) continue;
          if (ctx.roleMap.get(x).pos >= myRank) return fail(403, `Rola „${ctx.roleMap.get(x).name}” jest wyżej niż Twoja`);
          ops.push(want.has(x) ? db.prepare('INSERT OR IGNORE INTO member_roles (sid, user, rid) VALUES (?, ?, ?)').bind(sid, u, x)
            : db.prepare('DELETE FROM member_roles WHERE sid = ? AND user = ? AND rid = ?').bind(sid, u, x));
        }
        full = true;
      }
      if ('nick' in b) {
        if (u === me ? !can(P.NICK) && !can(P.MANAGE_NICKS) : !can(P.MANAGE_NICKS) || !above) return fail(403, 'Nie możesz zmienić tego pseudonimu');
        ops.push(db.prepare('INSERT INTO member_meta (sid, user, nick) VALUES (?, ?, ?) ON CONFLICT(sid, user) DO UPDATE SET nick = excluded.nick').bind(sid, u, cleanName(b.nick, 32)));
      }
      if (ops.length) await db.batch(ops);
      if (full) await pushUpdated(env, db, sid);
      else await pushServer(env, db, sid, { type: 'server', action: 'members', id: sid, members: await serverMembers(db, sid) });
      return json({ ok: true });
    }
  }
  return fail(404, 'Nie ma takiego adresu');
}

/** Wyrzucona osoba wychodzi z kanałów głosowych serwera */
async function leaveServerRooms(env, db, sid, u) {
  const { results } = await db.prepare("SELECT v.room FROM voice v JOIN channels c ON 'v:' || c.id = v.room WHERE c.sid = ? AND v.user = ?").bind(sid, u).all();
  for (const { room } of results) {
    await db.prepare('DELETE FROM voice WHERE room = ? AND user = ?').bind(room, u).run();
    const ctx = await permCtx(db, sid);
    const people = await roomPeople(db, room);
    await Promise.all([...ctx.memMap.keys(), u].map((x) => push(env, x, { type: 'room', room, server: sid, people })));
  }
}

/** Przy usuwaniu Konta Just: serwery przechodzą na kolejną osobę, puste znikają */
export async function forgetUser(env, me) {
  const db = env.DB;
  await db.batch([db.prepare('DELETE FROM voice WHERE user = ?').bind(me), db.prepare('DELETE FROM profiles WHERE user = ?').bind(me),
    db.prepare('DELETE FROM member_roles WHERE user = ?').bind(me), db.prepare('DELETE FROM member_meta WHERE user = ?').bind(me)]);
  const { results } = await db.prepare('SELECT sid, role FROM server_members WHERE user = ?').bind(me).all();
  for (const { sid, role } of results) {
    await db.prepare('DELETE FROM server_members WHERE sid = ? AND user = ?').bind(sid, me).run();
    const ctx = await permCtx(db, sid);
    const left = ctx ? ctx.members() : [];
    if (!left.length) await wipeServer(db, sid);
    else if (role === 'owner') {
      const next = left.sort((a, b) => ctx.rank(b.id) - ctx.rank(a.id))[0];
      await db.batch([db.prepare('UPDATE servers SET owner = ? WHERE id = ?').bind(next.id, sid), db.prepare("UPDATE server_members SET role = 'owner' WHERE sid = ? AND user = ?").bind(sid, next.id)]);
    }
  }
}
export { ROLES };
