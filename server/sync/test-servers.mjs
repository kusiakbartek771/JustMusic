// Test serwerów, pokoi głosowych i profili JustTalk: node test-servers.mjs [adres]
const B = process.argv[2] || 'http://127.0.0.1:8799';
const key = (s) => [...new Uint8Array(32)].map((_, i) => ((s.charCodeAt(i % s.length) * 19 + i) % 256).toString(16).padStart(2, '0')).join('');
const call = async (method, path, body, token) => {
  const r = await fetch(B + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return [r.status, t ? JSON.parse(t) : null];
};
const ok = (c, m) => { console.log((c ? '✓ ' : '✗ ') + m); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const id = Date.now().toString(36);
const reg = async (n) => (await call('POST', '/v1/register', { name: n, key: key(n), device: 'test' }))[1].token;
const [A, Bn, C] = ['srv_a_' + id, 'srv_b_' + id, 'srv_c_' + id];
const ta = await reg(A), tb = await reg(Bn), tc = await reg(C);
const evB = [], evC = [];
const ws = (t, arr) => new Promise((res) => { const w = new WebSocket(B.replace(/^http/, 'ws') + '/v1/ws?token=' + t); w.onmessage = (e) => arr.push(JSON.parse(e.data)); w.onopen = () => res(w); });
const wb = await ws(tb, evB), wc = await ws(tc, evC);
try {
  let [s, r] = await call('POST', '/v1/servers', { name: 'Ekipa Minecraft', icon: '⛏️', color: '#4ade80' }, ta);
  ok(s === 200 && r.server.channels.length === 2 && r.server.role === 'owner' && r.server.invite, `serwer z 2 kanałami, kod ${r.server?.invite}`);
  const sid = r.server.id, invite = r.server.invite;
  const text = r.server.channels.find((c) => c.kind === 'text').id, voice = r.server.channels.find((c) => c.kind === 'voice').id;
  [s, r] = await call('GET', '/v1/invite/' + invite, null, tb);
  ok(s === 200 && r.server.name === 'Ekipa Minecraft' && r.server.members === 1, 'podgląd zaproszenia');
  [s, r] = await call('POST', '/v1/join', { code: 'https://justtalk/zaproszenie/' + invite }, tb);
  ok(s === 200 && r.server.members.length === 2 && r.server.role === 'member', 'B dołączył przez link');
  [s, r] = await call('POST', '/v1/join', { code: invite }, tc);
  [s, r] = await call('POST', `/v1/channels/${text}/messages`, { text: 'Cześć serwer!' }, ta);
  await sleep(400);
  ok(s === 200 && evB.some((e) => e.type === 'channel_message' && e.message.text === 'Cześć serwer!'), 'wiadomość na kanale dochodzi na żywo');
  [s, r] = await call('GET', '/v1/servers', null, tb);
  ok(r.servers[0].channels.find((c) => c.id === text).unread === 1 && r.servers[0].invite, 'nieprzeczytane na kanale, członek ma kod (domyślne prawo zapraszania)');
  [s] = await call('POST', `/v1/servers/${sid}/channels`, { name: 'Zrzuty Ekranu!', kind: 'text' }, tb);
  ok(s === 403, 'zwykły członek nie doda kanału');
  [s] = await call('PATCH', `/v1/servers/${sid}/members/${Bn}`, { role: 'admin' }, ta);
  [s, r] = await call('POST', `/v1/servers/${sid}/channels`, { name: 'Zrzuty Ekranu!', kind: 'text' }, tb);
  ok(s === 200 && r.channel.name === 'zrzuty-ekranu', `admin dodał kanał „${r.channel?.name}”`);
  [s] = await call('DELETE', `/v1/servers/${sid}/members/${A}`, null, tb);
  ok(s === 403, 'admin nie wyrzuci właściciela');
  [s] = await call('DELETE', `/v1/servers/${sid}/members/${C}`, null, tb);
  await sleep(300);
  ok(s === 200 && evC.some((e) => e.type === 'server' && e.action === 'removed' && e.kicked), 'admin wyrzucił C, C dostał informację');
  // pokój głosowy
  evB.length = 0;
  [s, r] = await call('POST', `/v1/rooms/v:${voice}/join`, {}, ta);
  ok(s === 200 && r.people.length === 1, 'A wszedł do kanału głosowego');
  await sleep(300);
  ok(evB.some((e) => e.type === 'room' && e.people.length === 1), 'B widzi, że A jest na kanale głosowym');
  [s, r] = await call('POST', `/v1/rooms/v:${voice}/join`, { muted: true }, tb);
  ok(s === 200 && r.people.length === 2 && r.people[1].muted, 'B dołączył (wyciszony)');
  [s] = await call('POST', `/v1/rooms/v:${voice}/signal`, { to: Bn, kind: 'offer', data: { sdp: 'x' } }, ta);
  await sleep(300);
  ok(s === 200 && evB.some((e) => e.type === 'rsignal' && e.kind === 'offer' && e.from === A.toLowerCase()), 'sygnał offer A→B');
  [s] = await call('POST', `/v1/rooms/v:${voice}/join`, {}, tc);
  ok(s === 404, 'C (wyrzucony) nie wejdzie');
  // grupa: rozmowa grupowa
  await call('POST', '/v1/friends', { name: Bn }, ta); await call('POST', '/v1/friends/accept', { name: A }, tb);
  [s, r] = await call('POST', '/v1/groups', { name: 'G', members: [Bn] }, ta);
  const gid = r.group.id;
  evB.length = 0;
  [s, r] = await call('POST', `/v1/rooms/g:${gid}/join`, {}, ta);
  await sleep(300);
  ok(s === 200 && evB.some((e) => e.type === 'room' && e.started === A && e.title === 'G'), 'rozmowa w grupie: B dostał „A rozpoczął rozmowę”');
  [s, r] = await call('GET', '/v1/groups', null, tb);
  ok(r.groups[0].voice.length === 1, 'lista grup pokazuje trwającą rozmowę');
  [s, r] = await call('GET', `/v1/servers/${sid}`, null, tb);
  ok(r.server.channels.find((c) => c.id === voice).voice.length === 1, 'wejście do grupy wyprowadziło A z kanału głosowego');
  [s] = await call('POST', `/v1/rooms/g:${gid}/leave`, null, ta);
  [s, r] = await call('POST', `/v1/rooms/g:${gid}/beat`, {}, ta);
  ok(s === 410, 'po wyjściu „jestem” zwraca 410');
  // profil
  [s, r] = await call('PUT', '/v1/profile', { color: '#ff4fd8', emoji: '🦊', bio: 'Gram w Minecrafta' }, ta);
  await sleep(300);
  ok(s === 200 && evB.some((e) => e.type === 'profile' && e.profile.emoji === '🦊'), 'profil dochodzi do znajomych');
  [s, r] = await call('GET', `/v1/profiles?u=${A},${Bn}`, null, tb);
  ok(r.profiles[A.toLowerCase()]?.bio === 'Gram w Minecrafta' && !r.profiles[Bn.toLowerCase()], 'pobieranie profili');
  [s] = await call('DELETE', `/v1/servers/${sid}`, null, tb);
  ok(s === 403, 'admin nie usunie serwera');
  [s] = await call('DELETE', `/v1/servers/${sid}`, null, ta);
  [s, r] = await call('GET', '/v1/servers', null, tb);
  ok(r.servers.length === 0, 'właściciel usunął serwer');
} finally {
  wb.close(); wc.close();
  for (const t of [ta, tb, tc]) await call('DELETE', '/v1/account', null, t);
  process.exit();
}
