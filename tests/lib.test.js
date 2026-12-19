import test from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import { blake2b } from 'blakejs';
import { filesToPush, projectRoots, subFolder, asText } from '../src/lib/files.js';
import { detectFrontend, detectBackend, buildEnv, phpAllows, backendPart } from '../src/lib/detect.js';
import { seal, parseRepo, batches } from '../src/lib/github.js';
import { makeWorkflow, buildCommand } from '../src/lib/workflow.js';
import { scriptName } from '../src/lib/server.js';

const folder = (o) => Object.entries(o).map(([path, text]) => ({ path, read: async () => new Blob([typeof text === 'string' ? text : JSON.stringify(text)]) }));

test('only safe files are pushed', async () => {
  const { files, skipped } = await filesToPush(folder({
    '.gitignore': '/dist\n*.local\n', '.env': 'A=1', '.env.production': 'A=1', '.env.example': 'A=', 'src/a.js': '', 'dist/x.js': '', 'x.local': '',
    'sub/.gitignore': 'secret.txt', 'sub/secret.txt': '', 'sub/ok.txt': '', 'db.sql': '', 'a.zip': '', 'id_rsa': '', '.github/workflows/old.yml': '', '.github/scripts/deploy.sh': '', '.gitlab-ci.yml': '', '.cpanel.yml': '', '.github/CODEOWNERS': '',
    'storage/framework/views/.gitignore': '*\n!.gitignore', 'storage/framework/views/abc.php': '', 'public/storage/pic.jpg': '',
  }));
  assert.deepEqual(files.map((f) => f.path), ['.env.example', '.github/CODEOWNERS', '.gitignore', 'src/a.js', 'storage/framework/views/.gitignore', 'sub/.gitignore', 'sub/ok.txt']);
  assert.deepEqual(skipped.passwords.sort(), ['.env', '.env.production', 'id_rsa']);
  assert.equal(skipped['old pipelines'].length, 4);
});

test('finds the project inside the chosen folder', () => {
  const f = folder({ 'readme.txt': '', 'my-app/package.json': '{}', 'my-app/packages/x/package.json': '{}' });
  assert.deepEqual(projectRoots(f, 'frontend'), ['my-app/']);
  assert.equal(subFolder(f, 'my-app/')[0].path, 'package.json');
  assert.deepEqual(projectRoots(folder({ 'a/artisan': '', 'b/artisan': '' }), 'backend'), ['a/', 'b/']);
  assert.deepEqual(projectRoots(folder({ 'package.json': '', 'artisan': '' }), 'backend'), ['']);
});

test('vite project with api address', async () => {
  const p = await detectFrontend(folder({
    'package.json': { scripts: { build: 'tsc -b && vite build' }, dependencies: { react: '19' }, devDependencies: { vite: '^7' } },
    'package-lock.json': '{}', '.env': 'VITE_API_URL="http://localhost:8000/api"\nSECRET=x\nVITE_NAME=Shop # c',
    'src/a.jsx': "fetch('http://127.0.0.1:8000/api/x'); fetch('http://127.0.0.1:8787/print'); import.meta.env.VITE_BACKEND_URL; import.meta.env.VITE_API_KEY; const u = 'https://old.example.com/shop/api/items'",
  }));
  assert.equal(p.label, 'React (Vite)');
  assert.deepEqual(p.env, { VITE_API_URL: 'http://localhost:8000/api', VITE_NAME: 'Shop', VITE_BACKEND_URL: '' });
  assert.deepEqual(buildEnv(p.env, 'https://a.lk/backend'), { VITE_API_URL: 'https://a.lk/backend/api', VITE_NAME: 'Shop', VITE_BACKEND_URL: 'https://a.lk/backend' });
  assert.deepEqual(p.urls.map((u) => [u.url, u.change]), [['http://127.0.0.1:8000', true], ['http://127.0.0.1:8787', false], ['https://old.example.com/shop', true], ['http://localhost:8000', true]]);
  assert.equal(buildCommand(p, 'https://a.lk/shop'), 'npm run build -- --base=/shop/');
  assert.equal(buildCommand(p, 'https://a.lk'), 'npm run build');
  assert.equal(backendPart('https://a.lk/back/public'), 'https://a.lk/back/public');
  assert.equal(backendPart('https://a.lk/back/public/storage/x.png'), 'https://a.lk/back/public');
  assert.equal(backendPart('http://localhost:8000/login'), 'http://localhost:8000');
  assert.equal(backendPart('http://localhost/x/public/api'), 'http://localhost/x/public');
});

test('other frontends', async () => {
  await assert.rejects(detectFrontend(folder({ 'package.json': { scripts: { build: 'next build' }, dependencies: { next: '15' } } })), /Node\.js server/);
  await assert.rejects(detectFrontend(folder({ 'a.txt': '' })), /No package.json/);
  assert.equal((await detectFrontend(folder({ 'index.html': '' }))).build, false);
  assert.equal((await detectFrontend(folder({ 'package.json': { scripts: { build: 'x' }, dependencies: { 'react-scripts': '4.0.3' } } }))).node, '16');
});

test('laravel backend', async () => {
  const p = await detectBackend(folder({
    artisan: '', 'public/index.php': '', 'composer.json': { require: { php: '^8.1', 'laravel/framework': '^12.0' } },
    'composer.lock': { packages: [{ require: { php: '>=8.2' } }, { require: { php: '^7.2 || ^8.0' } }] }, 'database/migrations/1.php': '',
  }));
  assert.deepEqual([p.type, p.label, p.phpMin, p.phpDefault, p.migrations, p.npmBuild], ['laravel', 'Laravel 12', '8.2', '8.3', true, false]);
  assert.equal((await detectBackend(folder({ artisan: '', 'composer.json': { require: { 'laravel/framework': '^10.0' } } }))).addIndex, true);
  await assert.rejects(detectBackend(folder({ 'package.json': {}, 'index.js': '' })), /not a PHP backend/);
});

test('php versions', () => {
  for (const [c, v, ok] of [['^8.1', '8.4', true], ['^8.1', '8.0', false], ['~8.2.0', '8.3', false], ['~8.2.0 || ~8.3.0', '8.3', true], ['>=7.4 <8.3', '8.2', true], ['>= 8.0', '7.4', false], ['8.*', '8.1', true], ['^7.4|^8.0', '8.5', true], ['>=8.1,<8.4', '8.4', false], ['8.1 - 8.6', '8.5', true], ['8.2 - 8.6', '8.1', false]]) {
    assert.equal(phpAllows(c, v), ok, `${c} ${v}`);
  }
});

test('secrets open again with the private key', () => {
  const pair = nacl.box.keyPair();
  const sealed = Buffer.from(seal('p@ss ✓', Buffer.from(pair.publicKey).toString('base64')), 'base64');
  const epk = sealed.subarray(0, 32);
  const nonce = blake2b(Buffer.concat([epk, pair.publicKey]), undefined, 24);
  assert.equal(new TextDecoder().decode(nacl.box.open(new Uint8Array(sealed.subarray(32)), nonce, new Uint8Array(epk), pair.secretKey)), 'p@ss ✓');
});

test('small things', async () => {
  for (const l of ['https://github.com/me/my.app.git', 'github.com/me/my.app/', 'git@github.com:me/my.app.git', 'me/my.app']) assert.equal(parseRepo(l)?.full, 'me/my.app', l);
  assert.equal(parseRepo('https://gitlab.com/a/b'), null);
  assert.equal([...batches(Array.from({ length: 700 }, () => ({ content: 'x' })))].length, 3);
  assert.equal(asText(new Uint8Array([0xff, 0xd8])), null);
  assert.equal(asText(new TextEncoder().encode('\uFEFFhi')), '\uFEFFhi');
  assert.match(await scriptName('abc'), /^cpd-ba7816bf8f01cfea$/);
});

test('a value cannot inject into the workflow', () => {
  const p = { kind: 'backend', type: 'php', phpMin: '', phpDefault: '8.3' };
  assert.throws(() => makeWorkflow(p, { siteUrl: 'https://a.lk', frontendUrl: '', ftpDir: '${{ secrets.X }}' }));
  assert.match(makeWorkflow(p, { siteUrl: 'https://a.lk', frontendUrl: '', ftpDir: 'a"b\nc: d' }), /FTP_DIR: "a\\"b\\nc: d"/);
});

test('a frontend made for another folder moves to the new one', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), { execFileSync } = await import('node:child_process');
  const src = {
    'package.json': JSON.stringify({ homepage: '/old_app', scripts: { build: 'vite build' }, dependencies: { vite: '7', react: '19' } }),
    'vite.config.js': "export default { base: mode === 'production' ? '/old_app/' : '/' }",
    'src/A.jsx': `import { BrowserRouter as Router, createBrowserRouter } from 'react-router-dom';
const a = <Router><a href="/grn">x</a><img src={'/old_app/l.png'} /><Link to="/stay" /></Router>;
window.location.href = "/login"; location.replace('/'); fetch('/api/x'); if (location.pathname === '/sales') {}
const r = createBrowserRouter(routes);`,
    'src/B.jsx': `import { BrowserRouter } from 'react-router-dom'; const b = <BrowserRouter basename={x}>; axios.get('https://old.lk/back/api/x'); u = "https://old.lk/back/app/public/storage/"; w = "https://old.lk/old_app/login"; location.hostname === 'old.lk' ? '/old_app' : ''; q = 'https://api.sms.com/api/send'`,
  };
  const p = await detectFrontend(folder(src));
  assert.deepEqual([p.oldBase, p.sites, p.hosts], ['/old_app', ['https://old.lk/old_app'], ['old.lk']]);
  assert.deepEqual(p.urls.filter((u) => u.change).map((u) => u.url).sort(), ['https://old.lk/back', 'https://old.lk/back/app/public']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpd-'));
  for (const [f, t] of Object.entries(src)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t); }
  const wf = makeWorkflow(p, { siteUrl: 'https://new.lk/shop', ftpDir: 'public_html/shop', backendUrl: 'https://new.lk/shop-api', replace: p.urls.filter((u) => u.change).map((u) => [u.url, 'https://new.lk/shop-api']) });
  const env = { ...process.env, PATHS: JSON.parse(wf.match(/PATHS: (".*")/)[1]) };
  const run = (...a) => execFileSync('node', [path.resolve('src/pipeline/paths.mjs'), ...a], { cwd: dir, env });
  run('before'); for (const f of ['A', 'B']) fs.renameSync(path.join(dir, `src/${f}.jsx`), path.join(dir, `src/${f}.js`)); run('after', 'src');
  const a = fs.readFileSync(path.join(dir, 'src/A.js'), 'utf8'), b = fs.readFileSync(path.join(dir, 'src/B.js'), 'utf8');
  for (const t of ['<Router basename={import.meta.env.BASE_URL', 'href="/shop/grn"', "src={'/shop/l.png'}", 'to="/stay"', '= "/shop/login"', "replace('/shop/')", "fetch('https://new.lk/shop-api/api/x')", "=== '/sales'", 'createBrowserRouter as cpdCreateRouter', 'function createBrowserRouter(routes, options)']) assert.ok(a.includes(t), `${t}\n${a}`);
  for (const t of ['<BrowserRouter basename={x}>', "'https://new.lk/shop-api/api/x'", '"https://new.lk/shop-api/storage/"', '"https://new.lk/shop/login"', "=== 'new.lk' ? '/shop'", 'https://api.sms.com/api/send']) assert.ok(b.includes(t), `${t}\n${b}`);
  fs.rmSync(dir, { recursive: true });
});
