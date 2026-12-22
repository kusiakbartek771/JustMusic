// Składa mobile/www z interfejsu wersji na komputer (src/renderer) + most na Androida (src/bridge.js)
// i ustawia wersję aplikacji Android na wersję JustMusic z package.json.
import fs from 'fs';
import path from 'path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const app = path.resolve(root, '..');
const www = path.join(root, 'www');
const pkg = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));

fs.rmSync(www, { recursive: true, force: true });
fs.cpSync(path.join(app, 'src/renderer'), www, { recursive: true, filter: (p) => !/mini\.(html|css)$|mini-window\.js$/.test(p) });

// pluginy, które działają na telefonie (bez Discorda, okien, nakładek i skrótów globalnych)
const MOBILE_PLUGINS = ['bouncy', 'visualizer', 'lyrics', 'evenmorecolors'];
const pluginManifests = [];
for (const id of MOBILE_PLUGINS) {
  const src = path.join(app, 'store', id);
  fs.cpSync(src, path.join(www, 'jm-plugins', id), { recursive: true });
  const m = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'));
  pluginManifests.push({
    id, name: m.name || id, version: m.version || '0.0.0', short: m.short || '', description: m.description || m.short || '',
    author: m.author || '', icon: m.icon || 'puzzle', tags: m.tags || [], main: m.main || 'index.js', style: m.style || null,
    permissions: m.permissions || [],
  });
}

let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(app, 'src/main/build-config.json'), 'utf8')); } catch {}
const BUILD = {
  repo: pkg.justmusic?.repo || '',
  feedbackUrl: pkg.justmusic?.feedbackUrl || '',
  syncUrl: pkg.justmusic?.syncUrl || '',
  feedbackWebhook: process.env.JM_FEEDBACK_WEBHOOK || cfg.feedbackWebhook || '',
  plugins: pluginManifests,
};

const shims = path.join(root, 'src/shims');
await build({
  entryPoints: [path.join(root, 'src/bridge.js')],
  outfile: path.join(www, 'mobile/bridge.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome110',
  minify: true,
  define: { __JM_BUILD__: JSON.stringify(BUILD) },
  alias: { electron: path.join(shims, 'electron.js'), path: path.join(shims, 'path.js'), crypto: path.join(shims, 'crypto.js') },
  logLevel: 'warning',
});
fs.copyFileSync(path.join(root, 'src/mobile.css'), path.join(www, 'mobile/mobile.css'));
fs.copyFileSync(path.join(root, 'src/ui.js'), path.join(www, 'mobile/ui.js'));

const indexPath = path.join(www, 'index.html');
let html = fs.readFileSync(indexPath, 'utf8');
html = html
  .replace('content="width=device-width, initial-scale=1"', 'content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content"')
  .replace(/default-src 'self' jm:;/, "default-src 'self' jm: http://127.0.0.1:*;")
  .replace('<link rel="stylesheet" href="css/app.css" />', '<link rel="stylesheet" href="css/app.css" />\n  <link rel="stylesheet" href="mobile/mobile.css" />')
  .replace('<html lang="pl">', '<html lang="pl" class="mobile">')
  .replace('<script type="module" src="js/main.js"></script>', '<script type="module" src="mobile/bridge.js"></script>\n  <script type="module" src="js/main.js"></script>\n  <script type="module" src="mobile/ui.js"></script>');
if (!html.includes('mobile/bridge.js')) throw new Error('index.html: nie wstawiono mostu');
fs.writeFileSync(indexPath, html);

// wersja aplikacji Android = wersja JustMusic
const vars = path.join(root, 'android/variables.gradle');
if (fs.existsSync(vars)) {
  const [a, b, c] = pkg.version.split('.').map(Number);
  let g = fs.readFileSync(vars, 'utf8');
  g = g.replace(/jmVersionName = '.*?'/, `jmVersionName = '${pkg.version}'`).replace(/jmVersionCode = \d+/, `jmVersionCode = ${a * 10000 + b * 100 + c}`);
  fs.writeFileSync(vars, g);
}
console.log(`www gotowe (JustMusic ${pkg.version})`);
