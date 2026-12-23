// Changes folders on this computer (Chrome and Edge only). Nothing here goes over the internet.
import { pool } from './files.js';

export const canChangeFolders = () => typeof window !== 'undefined' && !!window.showDirectoryPicker;

/** The folder at "a/b/" inside root */
export async function dirAt(root, path, create = false) {
  let dir = root;
  for (const part of path.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(part, { create });
  return dir;
}

/** Asks once for leave to change the folder. Must run right after a click. */
export async function askToWrite(dir) {
  if (!dir?.requestPermission) return false;
  const o = { mode: 'readwrite' };
  try {
    return (await dir.queryPermission(o)) === 'granted' || (await dir.requestPermission(o)) === 'granted';
  } catch {
    return false;
  }
}

export async function writeFile(root, path, data) {
  const parts = path.split('/');
  const dir = await dirAt(root, parts.slice(0, -1).join('/'), true);
  const out = await (await dir.getFileHandle(parts.at(-1), { create: true })).createWritable();
  await out.write(data);
  await out.close();
}

/** Deletes a file, then its folders when they are left empty */
export async function removeFile(root, path) {
  const parts = path.split('/');
  try {
    await (await dirAt(root, parts.slice(0, -1).join('/'))).removeEntry(parts.at(-1));
  } catch (e) {
    if (e.name !== 'NotFoundError') throw e;
  }
  for (let i = parts.length - 1; i > 0; i--) {
    const parent = await dirAt(root, parts.slice(0, i - 1).join('/')).catch(() => null);
    const dir = await parent?.getDirectoryHandle(parts[i - 1]).catch(() => null);
    if (!dir) continue;
    if (!(await dir.keys().next()).done) break;
    await parent.removeEntry(parts[i - 1]).catch(() => {});
  }
}

/** True when the folder has nothing named like this yet */
export async function isFree(parent, name) {
  try {
    await parent.getDirectoryHandle(name);
    return false;
  } catch (e) {
    if (e.name === 'NotFoundError') return true;
    if (e.name === 'TypeMismatchError') return false;   // a file has the name
    throw e;
  }
}

/** Copies the files ({ path, read() }) into a new folder inside parent */
export async function copyInto(parent, name, files, onProgress) {
  const dir = await parent.getDirectoryHandle(name, { create: true });
  let done = 0;
  await pool(files, 8, async (f) => {
    await writeFile(dir, f.path, await f.read());
    onProgress?.(++done, files.length);
  });
  return dir;
}

/** Git commands that point the folder at the new repository, so a normal push deploys */
export function gitCommands(repoFull) {
  return [
    'git init',
    `git config remote.origin.url https://github.com/${repoFull}.git`,
    'git config remote.origin.fetch "+refs/heads/*:refs/remotes/origin/*"',
    'git fetch origin',
    'git reset origin/main',
    'git branch -M main',
    'git branch -u origin/main',
  ].join('\n');
}
