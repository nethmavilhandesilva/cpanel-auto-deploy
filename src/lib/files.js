// Reads a project folder in the browser. Nothing is uploaded here.
import ignore from 'ignore';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', '.idea', '.vscode', '.next', '.nuxt', '.output', '.angular', '.svelte-kit', '.cache', '__MACOSX']);
const MAX_FILE = 50 * 1024 * 1024;

/** Pipelines of an earlier setup: GitHub, GitLab, Bitbucket, Azure, CircleCI, Travis, Jenkins, AWS, cPanel Git */
const OLD_PIPELINE = /^(\.github\/(workflows|deploy|scripts|actions)\/.*|\.circleci\/.*|\.gitlab-ci\.yml|bitbucket-pipelines\.yml|azure-pipelines\.yml|\.travis\.yml|Jenkinsfile|buildspec\.yml|\.cpanel\.yml|\.ftp-deploy-sync-state\.json|\.ftpquota)$/;

/** Never pushed, whatever .gitignore says. Returns the reason, '' = silent, null = keep. */
export function neverPush(path) {
  const name = path.split('/').pop();
  if (/^\.env(\.|$)/.test(name) && !/\.(example|sample|dist)$/.test(name)) return 'passwords';
  if (/\.(pem|key|p12|pfx|ppk)$|^id_(rsa|ed25519|ecdsa)$|^auth\.json$/i.test(name)) return 'passwords';
  if (/\.(sql|sql\.gz|dump)$/i.test(name)) return 'database copies';
  if (/\.(zip|rar|7z|tar|tar\.gz|tgz)$/i.test(name)) return 'archives';
  if (/^(\.DS_Store|Thumbs\.db|desktop\.ini)$|\.log$/i.test(name)) return '';
  if (OLD_PIPELINE.test(path)) return 'old pipelines';
  if (/^public\/(storage\/|hot$)/.test(path) || /^storage\/framework\/(cache|sessions|views)\/.*[^.][^/]*$/.test(path) && name !== '.gitignore') return '';
  return null;
}

/** Folder picker. Gives a list of { path, size, read() } or null when cancelled. */
export async function pickFolder() {
  if (!window.showDirectoryPicker) return pickWithInput();
  let dir;
  try {
    dir = await window.showDirectoryPicker({ mode: 'read', id: 'project' });
  } catch (e) {
    if (e.name === 'AbortError') return null;
    throw e;
  }
  return { name: dir.name, files: await walk(dir), dir };
}

export async function walk(root) {
  const files = [];
  const visit = async (dir, prefix) => {
    const jobs = [];
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'directory') {
        if (!SKIP_DIRS.has(name)) jobs.push(visit(handle, `${prefix}${name}/`));
      } else {
        files.push({ path: prefix + name, read: () => handle.getFile() });
      }
    }
    await Promise.all(jobs);
  };
  await visit(root, '');
  return files;
}

function pickWithInput() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.webkitdirectory = true;
    input.onchange = () => resolve(input.files.length ? fromFileList([...input.files]) : null);
    input.oncancel = () => resolve(null);
    input.click();
  });
}

function fromFileList(list) {
  const name = list[0].webkitRelativePath.split('/')[0];
  const files = list
    .map((f) => ({ path: f.webkitRelativePath.split('/').slice(1).join('/'), read: async () => f }))
    .filter((f) => !f.path.split('/').slice(0, -1).some((d) => SKIP_DIRS.has(d)));
  return { name, files };
}

/** Finds the folder that holds the project when the user picked a folder above it */
export function projectRoots(files, kind) {
  const markers = kind === 'backend' ? ['artisan', 'composer.json', 'index.php'] : ['package.json', 'index.html'];
  for (const marker of markers) {
    const dirs = files
      .filter((f) => f.path.split('/').pop() === marker && f.path.split('/').length <= 5)
      .map((f) => f.path.slice(0, -marker.length));
    if (!dirs.length) continue;
    const depth = Math.min(...dirs.map((d) => d.split('/').length));
    return [...new Set(dirs.filter((d) => d.split('/').length === depth))];
  }
  return [];
}

export function subFolder(files, root) {
  return files.filter((f) => f.path.startsWith(root)).map((f) => ({ ...f, path: f.path.slice(root.length) }));
}

/** Applies every .gitignore and our own safety list */
export async function filesToPush(files) {
  const rules = [];
  for (const f of files.filter((x) => x.path.split('/').pop() === '.gitignore')) {
    rules.push({ dir: f.path.slice(0, -'.gitignore'.length), ig: ignore().add(await (await f.read()).text()) });
  }
  const ignored = (path) => rules.some(({ dir, ig }) => path.startsWith(dir) && path.length > dir.length && ig.ignores(path.slice(dir.length)));
  const keep = [];
  const skipped = {};
  const skip = (why, path) => why && (skipped[why] ??= []).push(path);
  for (const f of files) {
    const why = neverPush(f.path);
    if (why !== null) skip(why, f.path);
    else if (!ignored(f.path)) keep.push(f);
  }
  const ready = [];
  await pool(keep, 24, async (f) => {
    const blob = await f.read();
    if (blob.size > MAX_FILE) skip('files over 50 MB', f.path);
    else ready.push({ path: f.path, size: blob.size, read: f.read });
  });
  ready.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { files: ready, skipped };
}

export async function pool(items, size, work) {
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      await work(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, run));
}

/** Text of the file, or null when it is binary */
export function asText(bytes) {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}
