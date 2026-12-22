export function basename(p, ext) {
  let b = String(p).split(/[\\/]/).pop();
  if (ext && b.endsWith(ext)) b = b.slice(0, -ext.length);
  return b;
}
export function dirname(p) { const s = String(p).split(/[\\/]/); s.pop(); return s.join('/'); }
export function resolve(...parts) { return parts.join('/').replace(/\/+/g, '/'); }
export function join(...parts) { return parts.join('/').replace(/\/+/g, '/'); }
export default { basename, dirname, resolve, join };
