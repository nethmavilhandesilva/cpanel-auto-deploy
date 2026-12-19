// Works out what kind of project a folder holds and how it must be built.
const reader = (files) => {
  const map = new Map(files.map((f) => [f.path, f]));
  return {
    has: (p) => map.has(p),
    text: async (p) => (map.has(p) ? (await (await map.get(p).read()).text()).replace(/^\uFEFF/, '') : ''),
    any: (re) => files.find((f) => re.test(f.path))?.path,
  };
};

const json = (text, name) => {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${name} has a mistake in it and cannot be read.`);
  }
};

export function parseEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const quoted = m[2].match(/^(["'])(.*?)\1/);
    out[m[1]] = quoted ? quoted[2] : m[2].replace(/\s+#.*$/, '');
  }
  return out;
}

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(?=[:/]|$)/;
export const isLocalUrl = (u) => LOCAL.test(u);

/** Ports where a local PHP backend usually runs. Others can be a program on the user's own computer (a printer or scale agent). */
export const isLocalBackend = (u) => isLocalUrl(u) && /^(80|8000|8001|8080|8888)?$/.test(new URL(u).port);

/** "http://localhost:8000/api/login" -> "http://localhost:8000" (the part that is the backend; "/public" belongs to it) */
export function backendPart(url) {
  const m = url.match(/^(https?:\/\/[^/]+)(\/.*)?$/);
  if (!m) return url;
  const at = (m[2] ?? '').search(/\/(api|storage)(\/|$)/);
  if (at >= 0) return m[1] + m[2].slice(0, at);
  return m[1] + ((m[2] ?? '').match(/^.*?\/public(?=\/|$)/)?.[0] ?? '');
}

export async function detectFrontend(files) {
  const r = reader(files);
  const notes = [];
  if (!r.has('package.json')) {
    if (!r.has('index.html')) throw new Error('No package.json or index.html was found in this folder.');
    return { kind: 'frontend', type: 'static', label: 'HTML website', build: false, outputs: ['.'], env: {}, urls: await findUrls(files), notes };
  }
  const pkg = json(await r.text('package.json'), 'package.json');
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const script = pkg.scripts?.build ?? '';
  const any = ['dist', 'build', 'out', 'dist/*/browser', 'dist/*', 'www', 'public'];
  let label = 'JavaScript app', outputs = any, prefix = '', framework = 'other';
  if (deps.next) {
    const config = await r.text(r.any(/^next\.config\.\w+$/) ?? '');
    if (!/output\s*:\s*['"]export['"]/.test(config)) {
      throw new Error("This Next.js project needs a Node.js server, which normal cPanel hosting does not run. Add output: 'export' to next.config, then choose the folder again.");
    }
    [label, outputs, prefix, framework] = ['Next.js', ['out'], 'NEXT_PUBLIC_', 'next'];
  } else if (deps.nuxt) [label, outputs, prefix, framework] = ['Nuxt', ['.output/public', 'dist'], 'NUXT_PUBLIC_', 'nuxt'];
  else if (deps['@angular/core']) [label, outputs, framework] = ['Angular', ['dist/*/browser', 'dist/*', 'dist'], 'angular'];
  else if (deps['react-scripts']) [label, outputs, prefix, framework] = ['React (Create React App)', ['build'], 'REACT_APP_', 'cra'];
  else if (deps['@vue/cli-service']) [label, outputs, prefix, framework] = ['Vue CLI', ['dist'], 'VUE_APP_', 'vue-cli'];
  else if (deps.vite) {
    const config = await r.text(r.any(/^vite\.config\.\w+$/) ?? '');
    const out = config.match(/outDir\s*:\s*['"]\.?\/?([\w./-]+)['"]/)?.[1];
    if (out?.includes('..')) throw new Error('vite.config writes the build outside the project folder (outDir). Remove that line, then choose the folder again.');
    label = deps.react ? 'React (Vite)' : deps.vue ? 'Vue (Vite)' : deps.svelte ? 'Svelte (Vite)' : 'Vite app';
    [outputs, prefix, framework] = [[out, 'dist', 'build'].filter(Boolean), 'VITE_', 'vite'];
  }
  if (!script && framework !== 'nuxt') {
    if (r.has('index.html') && framework === 'other') {
      return { kind: 'frontend', type: 'static', label: 'HTML website', build: false, outputs: ['.'], env: {}, urls: await findUrls(files), notes };
    }
    throw new Error('package.json has no "build" script, so the project cannot be built.');
  }
  const lock = ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json'].find(r.has) ?? null;
  const oldTools = (framework === 'cra' && /(^|\D)[1-4]\.\d/.test(deps['react-scripts'])) || (framework === 'vue-cli' && /(^|\D)[34]\.\d/.test(deps['@vue/cli-service']));
  const wanted = (pkg.engines?.node ?? '') + ' ' + (await r.text('.nvmrc'));
  const node = oldTools ? '16' : /(^|\D)(18|20|24)(\D|$)/.exec(wanted)?.[2] === '24' ? '24' : '22';

  const env = {};
  if (prefix) {
    for (const f of ['.env', '.env.local', '.env.production', '.env.production.local']) {
      for (const [k, v] of Object.entries(parseEnv(await r.text(f)))) if (k.startsWith(prefix)) env[k] = v;
    }
  }
  const urls = await findUrls(files, env);
  const viteConfig = await r.text(r.any(/^(vite|vue)\.config\.\w+$/) ?? '');
  const old = await findOldFolder(files, [
    [viteConfig, /\b(?:base|publicPath)\s*:\s*[^,\n]*?['"`](\/[\w./-]+)['"`]/],
    [pkg.homepage ?? '', /^(?:https?:\/\/[^/]+)?\/?([\w./-]+)$/],
  ]);
  if (framework === 'next') notes.push('Next.js needs its folder in next.config, for example basePath: "/my-folder". Use the same folder name in step 3.');
  if (prefix) await addUsedVariables(files, prefix, env);
  return { kind: 'frontend', type: 'static', framework, label, build: true, script, lock, node, outputs, env, urls, ...old, notes };
}

const SOURCE = /\.(jsx?|tsx?|mjs|vue|svelte|html)$/;
const sources = (files) => files.filter((f) => SOURCE.test(f.path) && !/(^|\/)(dist|build|out|public\/build|coverage)\//.test(f.path) && !/\.min\.js$|\.config\.\w+$|\.(test|spec)\./.test(f.path));

/** Addresses of a backend that are written in the code. "change" = most likely this project's own backend. */
async function findUrls(files, env = {}) {
  const found = new Map();
  const look = (text) => {
    for (const [url] of text.matchAll(/https?:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[\w./-]*)?/g)) {
      if (!isLocalUrl(url) && !/\/(api|public|storage)(\/|$)/.test(url)) continue;
      const base = backendPart(url).replace(/\/+$/, '');
      found.set(base, (found.get(base) ?? 0) + 1);
    }
  };
  for (const f of sources(files)) look(await (await f.read()).text());
  Object.values(env).forEach(look);
  return [...found]
    .map(([url, count]) => ({ url, count, change: isLocalUrl(url) ? isLocalBackend(url) : /^https?:\/\/[^/]+\/./.test(url) }))
    .sort((a, b) => b.count - a.count);
}

/** The folder the project was made for before ("/old-app"), its old addresses and host names */
async function findOldFolder(files, configs) {
  let oldBase = '';
  for (const [text, re] of configs) oldBase ||= (text.match(re)?.[1] ?? '').replace(/^\.?\/*|\/+$/g, '');
  if (oldBase) oldBase = `/${oldBase}`;
  const sites = new Set(), hosts = new Set();
  for (const f of sources(files)) {
    const text = await (await f.read()).text();
    for (const [, h] of text.matchAll(/hostname\s*={2,3}\s*['"`]([\w.-]+\.[a-z]{2,})['"`]/gi)) hosts.add(h);
    if (oldBase) for (const [url, site] of text.matchAll(/(https?:\/\/[A-Za-z0-9.:-]+)(\/[\w./-]*)/g)) if (`${url.slice(site.length)}/`.startsWith(`${oldBase}/`)) sites.add(site + oldBase);
  }
  return { oldBase, sites: [...sites], hosts: [...hosts] };
}

/** Address settings that the code uses but no .env file sets */
async function addUsedVariables(files, prefix, env) {
  const re = new RegExp(`(?:import\\.meta\\.env|process\\.env)\\.(${prefix}\\w+)(?:\\s*(?:\\|\\||\\?\\?)\\s*['"\`](https?:[^'"\`]+)['"\`])?`, 'g');
  for (const f of sources(files)) {
    for (const [, name, fallback] of (await (await f.read()).text()).matchAll(re)) {
      if (!/API|BACKEND|SERVER|BASE_?URL|HOST/.test(name) || /KEY|TOKEN|SECRET/.test(name) || env[name]) continue;
      env[name] = fallback ?? env[name] ?? '';
    }
  }
}

/** Build settings with local addresses changed to the real backend */
export function buildEnv(env, backendUrl) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (isLocalUrl(v)) out[k] = backendUrl + v.slice(backendPart(v).length);
    else if (v === '' && /API|BACKEND|SERVER|BASE_?URL/.test(k) && !/KEY|TOKEN|SECRET/.test(k)) out[k] = /API/.test(k) ? `${backendUrl}/api` : backendUrl;
    else out[k] = v;
  }
  return out;
}

/** Text for a .env file */
export const envText = (env) => Object.entries(env).map(([k, v]) => {
  const value = v.replace(/\r?\n/g, ' ').replace(/\$/g, '\\$');
  if (!/[\s#"'`]/.test(value)) return `${k}=${value}`;
  const quote = ["'", '"', '`'].find((c) => !value.includes(c)) ?? '"';
  return `${k}=${quote}${value}${quote}`;
}).join('\n');

const PHP = ['7.4', '8.0', '8.1', '8.2', '8.3', '8.4', '8.5'];
const num = (v) => { const [a, b = 0] = v.split('.').map(Number); return a * 100 + b; };

export function phpAllows(constraint, version) {
  const v = num(version);
  return constraint.split(/\|\|?/).some((alt) => alt.trim().replace(/v?([\d.]+)\s+-\s+v?([\d.]+)/, '>=$1 <=$2').replace(/([<>=^~!]+)\s+/g, '$1').split(/[\s,]+/).filter(Boolean).every((c) => {
    const m = c.match(/^([<>=^~!]*)v?(\d+(?:\.\d+)?)(\.\d+)?/);
    if (!m) return true;
    const n = num(m[2]);
    switch (m[1]) {
      case '>=': return v >= n;
      case '>': return m[3] || !m[2].includes('.') ? v >= n : v > n;
      case '<': return v < n || (v === n && !!m[3] && m[3] !== '.0');
      case '<=': return v <= n;
      case '^': return v >= n && Math.floor(v / 100) === Math.floor(n / 100);
      case '~': return m[3] ? v === n : v >= n && Math.floor(v / 100) === Math.floor(n / 100);
      case '!=': return true;
      default: return m[2].includes('.') ? v === n : Math.floor(v / 100) === Math.floor(n / 100);
    }
  }));
}

export async function detectBackend(files) {
  const r = reader(files);
  const notes = [];
  const composer = json(await r.text('composer.json'), 'composer.json');
  const laravel = r.has('artisan') && !!composer.require?.['laravel/framework'];
  if (!laravel && !files.some((f) => /\.php$/.test(f.path))) {
    if (r.has('package.json') || r.any(/(^|\/)(manage\.py|pom\.xml|requirements\.txt)$/)) {
      throw new Error('This is not a PHP backend. Normal cPanel hosting runs PHP, so only Laravel and PHP backends can be deployed.');
    }
    throw new Error('No Laravel or PHP project was found in this folder.');
  }
  const lock = json(await r.text('composer.lock'), 'composer.lock');
  const limits = [composer.require?.php, ...(lock.packages ?? []).map((p) => p.require?.php)].filter(Boolean);
  const fits = PHP.filter((v) => limits.every((c) => phpAllows(c, v)));
  const env = await r.text('.env');
  let npmBuild = false;
  if (laravel && r.has('package.json') && json(await r.text('package.json'), 'package.json').scripts?.build) {
    for (const f of files.filter((x) => /^resources\/views\/.*\.blade\.php$/.test(x.path))) {
      if (/@vite\b|\bmix\(/.test(await (await f.read()).text())) { npmBuild = true; break; }
    }
  }
  const addIndex = laravel && !r.has('public/index.php');
  if (addIndex) notes.push('This project has no public/index.php, so the standard Laravel one is added. Files outside this folder are not deployed.');
  return {
    kind: 'backend',
    type: laravel ? 'laravel' : 'php',
    label: laravel ? `Laravel ${(composer.require['laravel/framework'].match(/\d+/) ?? [''])[0]}`.trim() : 'PHP',
    composer: r.has('composer.json'),
    lock: ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json'].find(r.has) ?? null,
    npmBuild,
    addIndex,
    migrations: laravel && files.some((f) => /^database\/migrations\/.+\.php$/.test(f.path)),
    phpMin: fits[0] ?? '',
    phpDefault: fits.includes('8.3') ? '8.3' : fits[0] ?? '8.3',
    env,
    notes,
  };
}
