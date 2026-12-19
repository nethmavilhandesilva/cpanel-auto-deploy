// cPanel Auto Deploy - makes a frontend work in its folder on the server.
//   before         changes the code just before the build (only in the pipeline, never in the repository)
//   after <dir>    changes addresses of an earlier server in the finished files
import fs from 'node:fs';
import path from 'node:path';

const { framework, base, oldBase = '', backend = '', replace = [], hosts = [], host = '', build = true } = JSON.parse(process.env.PATHS);
const [mode, dir = '.'] = process.argv.slice(2);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const SKIP = new Set(['node_modules', '.git', '.github', 'dist', 'build', 'out']);

function* walk(folder, skip) {
  for (const e of fs.readdirSync(folder, { withFileTypes: true })) {
    const p = path.join(folder, e.name);
    if (e.isDirectory()) { if (!skip.has(e.name)) yield* walk(p, skip); } else if (e.isFile()) yield p;
  }
}
function edit(file, change) {
  const old = fs.readFileSync(file, 'utf8');
  const text = change(old);
  if (text !== old) { fs.writeFileSync(file, text); console.log(`Paths changed in ${file}`); }
}

/** "/login" -> "/my-folder/login"; addresses that already have a folder, and the backend's, stay */
const inFolder = (p) => (!base || [base, oldBase].some((b) => b && (p === b || p.startsWith(`${b}/`))) || /^\/(api|storage)(\/|$)/.test(p) ? p : base + p);

function before() {
  const here = framework === 'cra' ? 'process.env.PUBLIC_URL' : 'import.meta.env.BASE_URL';
  const files = [...walk('.', SKIP)].filter((f) => /\.(jsx?|tsx?|mjs|vue|svelte)$/.test(f) && !/\.config\.|\.d\.ts$/.test(f));
  for (const file of files) {
    edit(file, (text) => {
      // calls to "/api/..." only work with the dev server's proxy
      if (backend) text = text.replace(/(\bfetch\(\s*|\baxios(?:\.\w+)?\(\s*|\bbaseURL\s*:\s*)(["'`])\/api(?=[/"'`?])/g, (_, a, q) => `${a}${q}${backend}/api`);
      if (!base || !['vite', 'cra'].includes(framework)) return text;
      const any = /\.tsx?$/.test(file) ? ': any' : '';
      const hadBasename = /\bbasename\b/.test(text);
      if (/from\s*['"]react-router(-dom)?['"]/.test(text)) {
        const name = text.match(/\bBrowserRouter\s+as\s+(\w+)/)?.[1] ?? (/\bBrowserRouter\b/.test(text) ? 'BrowserRouter' : '');
        if (name) text = text.replace(new RegExp(`<${name}(?=[\\s>])(?![^>]*\\bbasename)`, 'g'), `<${name} basename={${here}.replace(/\\/+$/, '')}`);
        if (/\bcreateBrowserRouter\s*\(/.test(text) && !hadBasename) {
          text = text.replace(/(import\s*\{[^}]*)\bcreateBrowserRouter\b/, '$1createBrowserRouter as cpdCreateRouter')
            + `\nfunction createBrowserRouter(routes${any}, options${any ? '?: any' : ''}) { return cpdCreateRouter(routes, { basename: ${here}.replace(/\\/+$/, ''), ...options }); }\n`;
        }
      }
      text = text.replace(/\bcreateWebHistory\(\s*\)/g, `createWebHistory(${here})`);
      text = text.replace(/(\blocation(?:\.href)?\s*=\s*|\blocation\.(?:assign|replace)\(\s*)(["'`])(\/(?!\/)[^"'`$]*)/g, (_, a, q, p) => a + q + inFolder(p));
      if (/\.[jt]sx?$/.test(file)) text = text.replace(/(\s(?:href|src)=\{?)(["'])(\/(?!\/)[^"']*)/g, (_, a, q, p) => a + q + inFolder(p));
      return text;
    });
  }
  if (framework === 'vue-cli' && base) {
    const file = 'vue.config.js';
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 'module.exports = {};';
    fs.writeFileSync(file, `${old}\n;{ const c = module.exports; module.exports = { ...(typeof c === 'function' ? c() : c), publicPath: ${JSON.stringify(`${base}/`)} }; }\n`);
  }
}

function after() {
  const map = new Map(replace);
  if (oldBase && oldBase !== base) map.set(oldBase, base);
  // one pass, longest first, so a new address is never changed a second time
  const list = [...map.keys()].sort((a, b) => b.length - a.length);
  const re = list.length && new RegExp(`(?<![\\w.}/-])(?:${list.map(esc).join('|')})(?![\\w.-])`, 'g');
  const hostRe = hosts.length && new RegExp(`(["'\`])(?:${hosts.map(esc).join('|')})\\1`, 'g');
  for (const file of walk(dir, new Set(['node_modules', '.git', '.github']))) {
    if (!/\.(m?js|html|css|json|webmanifest)$|(^|\/)\.htaccess$/.test(file)) continue;
    edit(file, (text) => {
      if (re) text = text.replace(re, (m) => map.get(m));
      if (hostRe) text = text.replace(hostRe, (_, q) => q + host + q);
      // plain websites, and builds that do not know their folder
      if (base && /\.html$/.test(file) && (!build || ['vue-cli', 'other'].includes(framework))) {
        text = text.replace(/(\s(?:href|src|action)=)(["'])(\/(?!\/)[^"']*)/g, (_, a, q, p) => a + q + inFolder(p));
      }
      return text;
    });
  }
}

if (mode === 'before') before();
else after();
