// The few GitHub calls the app needs. The token stays in this page and goes only to api.github.com.
import nacl from 'tweetnacl';
import { blake2b } from 'blakejs';
import { asText, pool } from './files.js';

const API = 'https://api.github.com';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const toBase64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromBase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** libsodium crypto_box_seal, the way GitHub wants its secrets */
export function seal(text, publicKey) {
  const pk = fromBase64(publicKey);
  const pair = nacl.box.keyPair();
  const both = new Uint8Array(64);
  both.set(pair.publicKey);
  both.set(pk, 32);
  const box = nacl.box(new TextEncoder().encode(text), blake2b(both, undefined, 24), pk, pair.secretKey);
  const out = new Uint8Array(32 + box.length);
  out.set(pair.publicKey);
  out.set(box, 32);
  return toBase64(out);
}

export function parseRepo(link) {
  const m = link.trim().match(/^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:)?([A-Za-z0-9-]+)\/([\w.-]+?)(?:\.git)?\/?(?:[?#].*)?$/);
  return m ? { owner: m[1], repo: m[2], full: `${m[1]}/${m[2]}` } : null;
}

export class GitHub {
  constructor(token) {
    this.token = token.trim();
  }

  async call(method, path, body, { allow = [] } = {}) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(API + path, {
          method,
          cache: 'no-store',
          headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
          body: body && JSON.stringify(body),
        });
      } catch (e) {
        if (attempt < 4) { await sleep(1500 * (attempt + 1)); continue; }
        throw new Error('GitHub could not be reached. Check your internet connection.', { cause: e });
      }
      const data = res.status === 204 ? null : await res.json().catch(() => null);
      if (res.ok) return { status: res.status, data, headers: res.headers };
      if (allow.includes(res.status)) return { status: res.status, data: null, headers: res.headers };
      const message = data?.message ?? `HTTP ${res.status}`;
      const limited = res.status === 429 || (res.status === 403 && /rate limit|abuse/i.test(message));
      if ((limited || res.status >= 500) && attempt < 6) {
        const wait = Number(res.headers.get('retry-after')) * 1000 || (limited ? 20000 : 2000) * (attempt + 1);
        await sleep(Math.min(wait, 90000));
        continue;
      }
      if (res.status === 401) throw new Error('GitHub did not accept the token. It may be copied wrong or expired.');
      throw Object.assign(new Error(`GitHub: ${message}`), { status: res.status });
    }
  }

  async checkToken() {
    const { data, headers } = await this.call('GET', '/user');
    const scopes = headers.get('x-oauth-scopes');
    if (scopes) {
      const have = scopes.split(',').map((s) => s.trim());
      const missing = ['repo', 'workflow'].filter((s) => !have.includes(s));
      if (missing.length) throw new Error(`The token needs the permission "${missing.join('" and "')}". Make a new one with the link above.`);
    }
    return data.login;
  }

  /** { empty, ours, files } - "ours" means an earlier deploy of this app put the code there */
  async checkRepo(r) {
    const { status, data } = await this.call('GET', `/repos/${r.full}`, null, { allow: [404] });
    if (status === 404) throw new Error(`The repository ${r.full} was not found, or this token cannot open it.`);
    if (!data.permissions?.push) throw new Error(`This GitHub account cannot push to ${r.full}.`);
    if (data.archived) throw new Error(`The repository ${r.full} is archived.`);
    const head = await this.call('GET', `/repos/${r.full}/git/ref/heads/main`, null, { allow: [404, 409] });
    if (head.status !== 200) return { empty: true, isPrivate: data.private };
    const tree = await this.call('GET', `/repos/${r.full}/git/trees/main`);
    const names = tree.data.tree.map((t) => t.path);
    const ours = (await this.call('GET', `/repos/${r.full}/contents/.github/deploy/deploy.sh`, null, { allow: [404] })).status === 200;
    return { empty: names.every((n) => /^(README(\.md)?|LICENSE|\.gitignore)$/i.test(n)), ours, isPrivate: data.private };
  }

  async setSecrets(r, secrets) {
    const { data: key } = await this.call('GET', `/repos/${r.full}/actions/secrets/public-key`);
    await pool(Object.entries(secrets), 3, ([name, value]) =>
      value === ''
        ? this.call('DELETE', `/repos/${r.full}/actions/secrets/${name}`, null, { allow: [404] })
        : this.call('PUT', `/repos/${r.full}/actions/secrets/${name}`, { encrypted_value: seal(value, key.key), key_id: key.key_id }));
  }

  /** Makes main hold exactly these files (history is kept). Returns the commit id. */
  async push(r, files, message, onProgress, branch = 'main') {
    const base = `/repos/${r.full}`;
    let parent = await this.call('GET', `${base}/git/ref/heads/${branch}`, null, { allow: [404, 409] });
    let exists = parent.status === 200;
    let parentSha = parent.data?.object.sha;
    if (parent.status === 409) {
      // a new repository has no commits yet, and the fast way of pushing needs one
      const first = await this.call('PUT', `${base}/contents/README.md`, { message: 'First commit', content: btoa(`# ${r.repo}\n`) });
      parentSha = first.data.commit.sha;
      exists = (await this.call('GET', `${base}/git/ref/heads/${branch}`, null, { allow: [404, 409] })).status === 200;
    }

    let done = 0;
    const tick = () => onProgress?.(++done, files.length);
    const entries = [];
    const binary = [];
    await pool(files, 16, async (f) => {
      const bytes = f.bytes ?? new Uint8Array(await (await f.read()).arrayBuffer());
      const mode = f.executable ? '100755' : '100644';
      const text = asText(bytes);
      if (text === null) binary.push({ path: f.path, bytes, mode });
      else entries.push({ path: f.path, mode, type: 'blob', content: text });
    });
    await pool(binary, 5, async (b) => {
      const { data } = await this.call('POST', `${base}/git/blobs`, { content: toBase64(b.bytes), encoding: 'base64' });
      entries.push({ path: b.path, mode: b.mode, type: 'blob', sha: data.sha });
      tick();
    });

    let tree;
    for (const batch of batches(entries)) {
      const { data } = await this.call('POST', `${base}/git/trees`, { base_tree: tree, tree: batch });
      tree = data.sha;
      batch.forEach((e) => e.sha || tick());
    }
    const commit = await this.call('POST', `${base}/git/commits`, { message, tree, parents: parentSha ? [parentSha] : [] });
    if (exists) await this.call('PATCH', `${base}/git/refs/heads/${branch}`, { sha: commit.data.sha });
    else await this.call('POST', `${base}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.data.sha });
    return commit.data.sha;
  }

  async findRun(r, sha) {
    const { data } = await this.call('GET', `/repos/${r.full}/actions/runs?head_sha=${sha}&per_page=5`);
    return data.workflow_runs.find((w) => w.path?.startsWith('.github/workflows/deploy.yml')) ?? null;
  }

  async job(r, runId) {
    const { data } = await this.call('GET', `/repos/${r.full}/actions/runs/${runId}/jobs`);
    return data.jobs[0] ?? null;
  }

  async messages(r, jobId) {
    const { data } = await this.call('GET', `/repos/${r.full}/check-runs/${jobId}/annotations`, null, { allow: [403, 404] });
    return (data ?? []).filter((a) => a.title === 'cpanel-auto-deploy');
  }
}

/** Groups of at most 300 files and about 2 MB, so each request stays small */
export function* batches(entries, maxFiles = 300, maxSize = 2_000_000) {
  let batch = [], size = 0;
  for (const e of entries) {
    const s = e.content?.length ?? 0;
    if (batch.length && (batch.length >= maxFiles || size + s > maxSize)) {
      yield batch;
      batch = []; size = 0;
    }
    batch.push(e);
    size += s;
  }
  if (batch.length) yield batch;
}
