// Ogłoszenie nowej wersji na Discordzie (webhook kanału) – wołane przez GitHub Actions po zbudowaniu wydania.
// Ten sam skrypt jest w JustMusic, JustMinecraft i JustInstall.
//
// Zmienne środowiskowe:
//   DISCORD_WEBHOOK   adres webhooka kanału (Discord: Ustawienia kanału → Integracje → Webhooki). Brak = nic nie wysyła.
//   DISCORD_PING      opcjonalnie: ID roli do oznaczenia (np. „Aktualizacje”) albo „everyone”
//   APP_NAME, APP_ICON, APP_COLOR, TAG (np. v1.9.1), GITHUB_REPOSITORY, GH_TOKEN
//   DRY=1             tylko wypisuje wiadomość (test bez wysyłania)
import { execFileSync } from 'child_process';

const env = process.env;
const app = env.APP_NAME || 'Just';
const tag = env.TAG || env.GITHUB_REF_NAME || '';
const repo = env.GITHUB_REPOSITORY || '';
const version = tag.replace(/^v/, '');
const releaseUrl = `https://github.com/${repo}/releases/tag/${tag}`;
const INSTALL = 'https://github.com/kusiakbartek771/JustInstall/releases/latest/download/JustInstall.exe';

const sh = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };

// ---- lista zmian: commity od poprzedniego tagu ----
function changes() {
  const prev = sh('git', ['describe', '--tags', '--abbrev=0', `${tag}^`]);
  const range = prev ? `${prev}..${tag}` : tag;
  const raw = sh('git', ['log', '--no-merges', '--format=%B%x1e', range]);
  const out = [];
  const msgs = raw.split('\x1e').map((m) => m.trim()).filter(Boolean);
  for (const msg of msgs) {
    const lines = msg.split('\n').filter((l) => !/^(Co-Authored-By|Signed-off-by):/i.test(l));
    const first = lines.shift() || '';
    // sam „podbij wersję” bez listy zmian – pomijamy, gdy w wydaniu są inne commity (powtarzałby ich treść)
    if (msgs.length > 1 && /^v?\d+\.\d+\.\d+\b/.test(first) && !lines.some((l) => /^\s*[-*•]\s+/.test(l))) continue;
    const subject = first.replace(/^v?\d+\.\d+\.\d+\s*[:–-]\s*/, '').trim();
    if (!subject || /^v?\d+\.\d+\.\d+$/.test(subject)) continue;
    // długie tematy (części po przecinku / średniku) dzielimy na punkty
    const parts = subject.length > 160 ? subject.split(/;\s+|,\s+(?=[a-ząćęłńóśźż])/i) : [subject];
    const head = parts.shift();
    out.push(`• **${clip(head, 200)}**`);
    for (const p of parts) out.push(`  – ${clip(p, 200)}`);
    for (const l of lines) {
      const m = /^\s*[-*•]\s+(.+)/.exec(l);
      if (m) out.push(`  – ${clip(m[1], 200)}`);
    }
  }
  return out;
}

function clip(s, n) { s = String(s).trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

// ---- pliki do pobrania ----
function downloads() {
  let assets = [];
  try { assets = JSON.parse(sh('gh', ['release', 'view', tag, '-R', repo, '--json', 'assets'])).assets || []; } catch {}
  const url = (a) => a.url || `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(a.name)}`;
  const find = (re) => assets.find((a) => re.test(a.name) && !/blockmap/.test(a.name));
  const rows = [];
  const win = find(/(Setup|Installer).*\.exe$|^JustInstall\.exe$/i) || find(/\.exe$/i);
  const portable = find(/portable\.exe$/i);
  if (win) rows.push(`🪟 **Windows:** [instalator](${url(win)})${portable && portable !== win ? ` · [wersja przenośna](${url(portable)})` : ''}`);
  const linux = [[/\.AppImage$/i, 'AppImage'], [/\.deb$/i, 'deb'], [/\.pacman$/i, 'Arch']].map(([re, n]) => { const a = find(re); return a ? `[${n}](${url(a)})` : null; }).filter(Boolean);
  if (linux.length) rows.push(`🐧 **Linux:** ${linux.join(' · ')}`);
  const mac = [[/arm64\.dmg$/i, 'Apple Silicon'], [/x64\.dmg$/i, 'Intel']].map(([re, n]) => { const a = find(re); return a ? `[${n}](${url(a)})` : null; }).filter(Boolean);
  if (mac.length) rows.push(`🍎 **macOS:** ${mac.join(' · ')}`);
  return rows;
}

const list = changes();
let description = list.join('\n');
if (description.length > 3500) description = description.slice(0, 3500).replace(/\n[^\n]*$/, '') + '\n…';
if (!description) description = 'Poprawki i ulepszenia.';

const fields = [];
const dl = downloads();
if (dl.length) fields.push({ name: 'Pobierz', value: dl.join('\n').slice(0, 1024) });
const hasUpdater = app !== 'JustInstall';
fields.push({
  name: hasUpdater ? 'Masz już aplikację?' : 'Co to jest?',
  value: hasUpdater
    ? `Zaktualizuje się sama przy następnym uruchomieniu. Nowa instalacja: [JustInstall](${INSTALL}) instaluje JustMusic i JustMinecraft jednym kliknięciem.`
    : 'Instalator JustMusic i JustMinecraft – jedno kliknięcie, bez szukania plików.',
});

const ping = (env.DISCORD_PING || '').trim();
const payload = {
  username: app,
  avatar_url: env.APP_ICON || undefined,
  content: ping === 'everyone' ? '@everyone' : /^\d+$/.test(ping) ? `<@&${ping}>` : undefined,
  allowed_mentions: ping === 'everyone' ? { parse: ['everyone'] } : /^\d+$/.test(ping) ? { roles: [ping] } : { parse: [] },
  embeds: [{
    title: `🎉 ${app} ${version} jest już dostępny!`,
    url: releaseUrl,
    description,
    color: parseInt(String(env.APP_COLOR || '8b5cf6').replace('#', ''), 16),
    thumbnail: env.APP_ICON ? { url: env.APP_ICON } : undefined,
    fields,
    footer: { text: `${app} · ${tag}` },
    timestamp: new Date().toISOString(),
  }],
};

if (env.DRY) {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(0);
}
if (!env.DISCORD_WEBHOOK) {
  console.log('Brak sekretu DISCORD_WEBHOOK – pomijam ogłoszenie na Discordzie.');
  process.exit(0);
}
const res = await fetch(env.DISCORD_WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
if (!res.ok) {
  console.error('Discord odrzucił wiadomość:', res.status, await res.text());
  process.exit(1);
}
console.log('Ogłoszono na Discordzie:', app, version);
