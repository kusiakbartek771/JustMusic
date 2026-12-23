// Test ról, uprawnień i personalizacji serwerów JustTalk: node test-roles.mjs [adres]
const B = process.argv[2] || 'http://127.0.0.1:8799';
const key = (s) => [...new Uint8Array(32)].map((_, i) => ((s.charCodeAt(i % s.length) * 19 + i) % 256).toString(16).padStart(2, '0')).join('');
const call = async (method, path, body, token) => {
  const r = await fetch(B + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return [r.status, t ? JSON.parse(t) : null];
};
const ok = (c, m) => { console.log((c ? '✓ ' : '✗ ') + m); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const P = { VIEW: 1, SEND: 2, CONNECT: 4, SPEAK: 8, INVITE: 16, MANAGE_MESSAGES: 32, MANAGE_CHANNELS: 64, MANAGE_SERVER: 128, MANAGE_ROLES: 256, KICK: 512, MENTION_ALL: 1024, ADMIN: 2048, NICK: 4096, MANAGE_NICKS: 8192 };
const id = Date.now().toString(36);
const reg = async (n) => (await call('POST', '/v1/register', { name: n, key: key(n), device: 'test' }))[1].token;
const [A, Bn, C] = ['rol_a_' + id, 'rol_b_' + id, 'rol_c_' + id];
const ta = await reg(A), tb = await reg(Bn), tc = await reg(C);
const evB = [], evC = [];
const ws = (t, arr) => new Promise((res) => { const w = new WebSocket(B.replace(/^http/, 'ws') + '/v1/ws?token=' + t); w.onmessage = (e) => arr.push(JSON.parse(e.data)); w.onopen = () => res(w); });
const wb = await ws(tb, evB), wc = await ws(tc, evC);
const srv = async (t) => (await call('GET', `/v1/servers/${sid}`, null, t))[1].server;
let sid;
try {
  let [s, r] = await call('POST', '/v1/servers', { name: 'Role test' }, ta);
  sid = r.server.id;
  const text = r.server.channels.find((c) => c.kind === 'text').id, voice = r.server.channels.find((c) => c.kind === 'voice').id;
  await call('POST', '/v1/join', { code: r.server.invite }, tb);
  await call('POST', '/v1/join', { code: r.server.invite }, tc);
  ok(r.server.perms > 0 && r.server.everyone > 0 && Array.isArray(r.server.roles), 'serwer zwraca uprawnienia i role');

  // personalizacja serwera
  [s] = await call('PATCH', `/v1/servers/${sid}`, { description: 'Najlepsza ekipa', banner: 'aurora' }, ta);
  [, r] = await call('GET', '/v1/invite/' + (await srv(ta)).invite, null, tc);
  ok(s === 200 && r.server.description === 'Najlepsza ekipa' && r.server.banner === 'aurora', 'opis i baner serwera (widać w zaproszeniu)');

  // role
  [s] = await call('POST', `/v1/servers/${sid}/roles`, { name: 'Hacker', perms: P.ADMIN }, tc);
  ok(s === 403, 'zwykły członek nie tworzy ról');
  [s, r] = await call('POST', `/v1/servers/${sid}/roles`, { name: '@Moderator', color: '#ff3d5e', perms: P.KICK | P.MANAGE_MESSAGES, hoist: true }, ta);
  const mod = r.role.id;
  ok(s === 200 && r.role.name === 'Moderator', 'właściciel tworzy rolę Moderator');
  [s] = await call('PATCH', `/v1/servers/${sid}/members/${Bn}`, { roles: [mod] }, ta);
  let sv = await srv(tb);
  ok(s === 200 && sv.members.find((m) => m.id === Bn).roles.includes(mod) && sv.roles[0].color === '#ff3d5e' && sv.roles[0].hoist, 'B dostał rolę z kolorem');
  ok((sv.perms & P.KICK) && !(sv.perms & P.MANAGE_ROLES), 'B ma prawo wyrzucania, ale nie zarządzania rolami');
  [s] = await call('PATCH', `/v1/servers/${sid}/members/${C}`, { roles: [mod] }, tb);
  ok(s === 403, 'B nie nada roli bez uprawnienia');
  [, r] = await call('POST', `/v1/channels/${text}/messages`, { text: 'spam' }, tc);
  [s] = await call('DELETE', `/v1/channels/${text}/messages/${r.message.id}`, null, tb);
  ok(s === 200, 'moderator usuwa cudzą wiadomość');
  [s] = await call('DELETE', `/v1/servers/${sid}/members/${A}`, null, tb);
  ok(s === 403, 'moderator nie wyrzuci właściciela');

  // hierarchia
  [, r] = await call('POST', `/v1/servers/${sid}/roles`, { name: 'Pomocnik', perms: P.MANAGE_ROLES }, ta);
  const helper = r.role.id;
  await call('PATCH', `/v1/servers/${sid}/members/${Bn}`, { roles: [mod, helper] }, ta);
  [s] = await call('PATCH', `/v1/servers/${sid}/members/${C}`, { roles: [mod] }, tb);
  ok(s === 403, 'B nie nada roli równej swojej najwyższej');
  [s, r] = await call('POST', `/v1/servers/${sid}/roles`, { name: 'Gracz', color: '#4ade80', perms: P.ADMIN | P.MENTION_ALL, mention: true }, tb);
  const gracz = r.role.id;
  sv = await srv(ta);
  const g = sv.roles.find((x) => x.id === gracz);
  ok(s === 200 && !(g.perms & P.ADMIN) && sv.roles[sv.roles.length - 1].id === gracz, 'nowa rola na dole, bez uprawnień, których twórca nie ma');
  [s] = await call('PATCH', `/v1/servers/${sid}/members/${C}`, { roles: [gracz] }, tb);
  ok(s === 200, 'B nadał C niższą rolę Gracz');
  [s] = await call('PATCH', `/v1/servers/${sid}/roles/${mod}`, { perms: P.ADMIN }, tb);
  ok(s === 403, 'B nie zmieni roli wyżej od siebie');
  [s] = await call('PUT', `/v1/servers/${sid}/roles`, { order: [gracz, mod, helper] }, tb);
  ok(s === 403, 'kolejność ról zmienia tylko właściciel/admin');
  [s] = await call('PUT', `/v1/servers/${sid}/roles`, { order: [mod, helper, gracz] }, ta);
  sv = await srv(ta);
  ok(s === 200 && sv.roles.map((x) => x.id).join() === [mod, helper, gracz].join(), 'właściciel ustawił kolejność ról');

  // uprawnienia na kanałach
  [, r] = await call('POST', `/v1/servers/${sid}/channels`, { name: 'tajny', kind: 'text', emoji: '🔒', category: 'Moderacja' }, ta);
  const secret = r.channel.id;
  [s] = await call('PATCH', `/v1/channels/${secret}`, { overrides: [{ target: 'everyone', deny: P.VIEW }, { target: mod, allow: P.VIEW }] }, ta);
  const cCh = (await srv(tc)).channels.map((c) => c.id);
  const bCh = (await srv(tb)).channels.find((c) => c.id === secret);
  ok(s === 200 && !cCh.includes(secret) && bCh && bCh.emoji === '🔒' && bCh.category === 'Moderacja', 'kanał ukryty dla wszystkich poza Moderatorem (z emoji i kategorią)');
  [s] = await call('GET', `/v1/channels/${secret}/messages`, null, tc);
  ok(s === 404, 'C nie czyta ukrytego kanału');
  evC.length = 0;
  await call('POST', `/v1/channels/${secret}/messages`, { text: 'tylko dla modów' }, ta);
  await sleep(300);
  ok(!evC.some((e) => e.type === 'channel_message'), 'C nie dostaje wiadomości z ukrytego kanału');
  [s] = await call('PATCH', `/v1/channels/${text}`, { overrides: [{ target: 'everyone', deny: P.SEND }] }, ta);
  [s] = await call('POST', `/v1/channels/${text}/messages`, { text: 'hej' }, tc);
  const [s2] = await call('POST', `/v1/channels/${text}/messages`, { text: 'ogłoszenie' }, ta);
  ok(s === 403 && s2 === 200, 'kanał tylko do czytania');
  await call('PATCH', `/v1/channels/${text}`, { overrides: [], slow: 30 }, ta);
  [s] = await call('POST', `/v1/channels/${text}/messages`, { text: 'raz' }, tc);
  const [s3] = await call('POST', `/v1/channels/${text}/messages`, { text: 'dwa' }, tc);
  const [s4] = await call('POST', `/v1/channels/${text}/messages`, { text: 'mod pisze' }, tb);
  const [s5] = await call('POST', `/v1/channels/${text}/messages`, { text: 'mod drugi raz' }, tb);
  ok(s === 200 && s3 === 429 && s4 === 200 && s5 === 200, 'tryb powolny (moderator go omija)');
  await call('PATCH', `/v1/channels/${text}`, { slow: 0 }, ta);

  // głos
  await call('PATCH', `/v1/channels/${voice}`, { overrides: [{ target: 'everyone', deny: P.SPEAK }] }, ta);
  [s, r] = await call('POST', `/v1/rooms/v:${voice}/join`, {}, tc);
  ok(s === 200 && r.forceMuted && r.people[0].muted, 'bez prawa mówienia: wejście wyciszone');
  await call('POST', `/v1/rooms/v:${voice}/leave`, {}, tc);
  await call('PATCH', `/v1/channels/${voice}`, { overrides: [{ target: 'everyone', deny: P.CONNECT }] }, ta);
  [s] = await call('POST', `/v1/rooms/v:${voice}/join`, {}, tc);
  ok(s === 403, 'bez prawa łączenia: nie wejdzie');

  // wzmianki
  await call('PATCH', `/v1/servers/${sid}/roles/everyone`, { perms: P.VIEW | P.SEND | P.CONNECT | P.SPEAK | P.NICK }, ta);
  await call('PATCH', `/v1/servers/${sid}/roles/${gracz}`, { perms: 0 }, ta);
  evB.length = 0;
  await call('POST', `/v1/channels/${text}/messages`, { text: '@wszyscy hej' }, tc);
  await call('POST', `/v1/channels/${text}/messages`, { text: '@wszyscy zbiórka' }, ta);
  await sleep(400);
  const ms = evB.filter((e) => e.type === 'channel_message');
  ok(ms.length === 2 && !ms[0].mentioned && ms[1].mentioned, '@wszyscy działa tylko z uprawnieniem');
  evC.length = 0;
  await call('POST', `/v1/channels/${text}/messages`, { text: 'grają @gracz?' }, tb);
  await call('POST', `/v1/channels/${text}/messages`, { text: `@${C.toUpperCase()} cześć` }, tb);
  await sleep(400);
  const mc = evC.filter((e) => e.type === 'channel_message');
  ok(mc.length === 2 && mc[0].mentioned && mc[1].mentioned, 'wzmianka roli (@gracz) i osoby');

  // pseudonimy
  [s] = await call('PATCH', `/v1/servers/${sid}/members/${C}`, { nick: 'Cezary 🎮' }, tc);
  sv = await srv(ta);
  ok(s === 200 && sv.members.find((m) => m.id === C).nick === 'Cezary 🎮', 'własny pseudonim na serwerze');
  [s] = await call('PATCH', `/v1/servers/${sid}/members/${A}`, { nick: 'Szef' }, tc);
  ok(s === 403, 'nie zmienisz cudzego pseudonimu');
  await call('PATCH', `/v1/servers/${sid}/roles/everyone`, { perms: P.VIEW | P.SEND }, ta);
  [s] = await call('PATCH', `/v1/servers/${sid}/members/${C}`, { nick: 'X' }, tc);
  ok(s === 403, 'bez uprawnienia nie zmienisz pseudonimu');

  // usuwanie roli, przekazanie własności
  [s] = await call('DELETE', `/v1/servers/${sid}/roles/${gracz}`, null, ta);
  sv = await srv(ta);
  ok(s === 200 && !sv.members.find((m) => m.id === C).roles.length && !sv.roles.some((x) => x.id === gracz), 'usunięta rola znika u członków');
  [s] = await call('DELETE', `/v1/servers/${sid}/members/${C}`, null, tb);
  ok(s === 200, 'moderator wyrzucił C');
  [s] = await call('PATCH', `/v1/servers/${sid}/members/${Bn}`, { role: 'owner' }, ta);
  sv = await srv(tb);
  ok(s === 200 && sv.role === 'owner' && sv.members.find((m) => m.id === A).role === 'admin', 'przekazanie własności serwera');
} finally {
  wb.close(); wc.close();
  if (sid) await call('DELETE', `/v1/servers/${sid}`, null, tb);
  if (sid) await call('DELETE', `/v1/servers/${sid}`, null, ta);
  for (const t of [ta, tb, tc]) await call('DELETE', '/v1/account', null, t);
}
