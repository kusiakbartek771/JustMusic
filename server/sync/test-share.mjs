// Test udostępniania playlist kodem: node test-share.mjs [adres]
const B = process.argv[2] || 'http://127.0.0.1:8799';
const call = async (method, path, body) => {
  const r = await fetch(B + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return [r.status, await r.json().catch(() => null)];
};
const ok = (c, m) => { console.log((c ? '✓ ' : '✗ ') + m); if (!c) process.exitCode = 1; };
const playlist = { name: 'Na drogę 🚗', desc: 'Do auta', color: '#ff7a45', tracks: [
  { y: 'dQw4w9WgXcQ', t: 'Never Gonna Give You Up', a: 'Rick Astley', s: 213 },
  { p: '4uLU6hMCjMI75M1A2tKUQC', m: 'dQw4w9WgXcQ', t: 'Utwór ze Spotify', a: 'Ktoś', l: 'Album', s: 200 },
  { p: 'q_0123456789abcdef', t: 'Z pliku CSV', a: 'Ktoś inny' },
  { y: 'zły', t: 'Odrzucony' }, { t: 'Bez źródła' },
] };
let [s, r] = await call('POST', '/v1/share', { playlist });
ok(s === 200 && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(r.code) && r.tracks === 3, `kod ${r?.code}, 3 poprawne utwory z 5`);
const code = r.code;
[s, r] = await call('GET', '/v1/share/' + code.toLowerCase().replace('-', ' '));
ok(s === 200 && r.playlist.name === 'Na drogę 🚗' && r.playlist.tracks.length === 3 && r.playlist.tracks[1].m === 'dQw4w9WgXcQ', 'odczyt kodu (małe litery, spacja zamiast myślnika)');
[s] = await call('GET', '/v1/share/' + encodeURIComponent('JMP-' + code));
ok(s === 200, 'kod z przedrostkiem JMP-');
[s] = await call('GET', '/v1/share/AAAA-AAAA');
ok(s === 404, 'nieznany kod → 404');
[s] = await call('POST', '/v1/share', { playlist: { name: 'x', tracks: [{ t: 'nic' }] } });
ok(s === 400, 'pusta playlista → 400');
