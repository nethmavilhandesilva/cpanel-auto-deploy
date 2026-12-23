import '@fontsource-variable/bricolage-grotesque';
import './style.css';
import deploySh from './pipeline/deploy.sh?raw';
import laravelIndex from './pipeline/laravel-index.php?raw';
import pathsJs from './pipeline/paths.mjs?raw';
import serverPhp from './pipeline/server.php?raw';
import { pickFolder, projectRoots, subFolder, filesToPush, walk, asText, pool, neverPush } from './lib/files.js';
import { canChangeFolders, dirAt, askToWrite, writeFile, removeFile, isFree, copyInto, gitCommands } from './lib/local.js';
import { parseBill, guessOld, countIn, applyChanges, editable, phoneDigits } from './lib/bill.js';
import { detectFrontend, detectBackend, buildEnv, envText, parseEnv } from './lib/detect.js';
import { GitHub, parseRepo } from './lib/github.js';
import { makeWorkflow } from './lib/workflow.js';
import { newKey, finishFromBrowser } from './lib/server.js';

const KINDS = ['frontend', 'backend'];
const TITLE = { frontend: 'Frontend', backend: 'Backend' };
const SAVED = ['frontendRepo', 'backendRepo', 'domain', 'server', 'ftpUser', 'frontendFolder', 'backendFolder', 'frontendFolderFor', 'backendFolderFor', 'dbHost', 'dbName', 'dbUser'];   // never passwords
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const form = { dbHost: 'localhost', migrate: true, useEnv: true };
try {
  const old = JSON.parse(localStorage.getItem('cpd') ?? '{}');
  for (const k of SAVED) if (typeof old[k] === 'string' && old[k]) form[k] = old[k];
} catch { /* private window */ }
const projects = {};          // kind -> { name, files, skipped, info }
const repos = {};             // kind -> { owner, repo, full, empty, ours, isPrivate }
const replace = {};           // address in the code -> change it?
let github;
let buildText = null;         // build settings edited by hand
let deploying = false;
let version = 1;              // 1 = deploy these folders, 2 = copy them for a new shop first
const copy = { names: {}, place: null, done: false };   // version 2
let bill = null;              // version 2: { image, rows, text }

function save() {
  try { localStorage.setItem('cpd', JSON.stringify(Object.fromEntries(SAVED.map((k) => [k, form[k] ?? ''])))); } catch { /* private window */ }
}

// ---------- small DOM helpers (text is always set as text, never as HTML)
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false || v === null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c || c === 0));
  return el;
}
const note = (text, level = 'warn') => h('div', { className: `note ${level}`, role: level === 'bad' ? 'alert' : undefined }, text);
const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);

function field(key, label, { hint, type = 'text', placeholder, required = true, oninput, prefix } = {}) {
  const input = h('input', {
      type, placeholder, required, name: key, value: form[key] ?? '', autocomplete: type === 'password' ? 'new-password' : 'off', spellcheck: false, autocapitalize: 'off',
      oninput: (e) => { form[key] = type === 'password' ? e.target.value : e.target.value.trim(); oninput?.(); },
  });
  return h('label', { className: 'field' }, h('span', {}, label),
    prefix ? h('span', { className: 'prefixed' }, h('span', {}, prefix), input) : input,
    hint && h('span', { className: 'hint' }, hint));
}
const check = (checked, text, onchange) => h('label', { className: 'check' }, h('input', { type: 'checkbox', checked, onchange: (e) => onchange(e.target.checked) }), h('span', {}, text));

const app = document.getElementById('app');
const stepNames = () => (version === 2 ? ['Version', 'Folders', 'Copy', 'Bill', 'GitHub', 'cPanel', 'Deploy'] : ['Version', 'Folders', 'GitHub', 'cPanel', 'Deploy']);
function show(stepName, ...nodes) {
  const names = stepNames(), step = names.indexOf(stepName);
  const list = document.getElementById('steps');
  list.style.gridTemplateColumns = `repeat(${names.length}, 1fr)`;
  list.replaceChildren(...names.map((name, i) =>
    h('li', { className: i < step ? 'done' : i === step ? 'now' : '', 'aria-current': i === step ? 'step' : undefined }, name)));
  app.replaceChildren(h('div', { className: 'stack' }, nodes.flat().filter(Boolean)));
  window.scrollTo(0, 0);
}
const heading = (title, lead) => h('div', {}, h('h1', {}, title), h('p', { className: 'lead' }, lead));

// ---------- step 0: version
function versionStep() {
  const message = h('div');
  const option = (n, title, text) => h('label', { className: 'card choice' },
    h('input', { type: 'radio', name: 'version', checked: version === n, onchange: () => { version = n; } }),
    h('span', { className: 'stack tight' }, h('b', {}, title), h('span', { className: 'hint' }, text)));
  show('Version', heading('What do you want to do?', 'Version 1 is the normal one. Use version 2 to set up the same system for another shop.'),
    h('div', { className: 'stack' },
      option(1, 'Version 1: Deploy my project', 'Choose your frontend and backend folders, and put them on cPanel with a GitHub pipeline.'),
      option(2, 'Version 2: Copy my project for a new shop', 'Make a copy of both folders in a new place, put the new shop\'s name, address and phone numbers from a bill photo into the copy, then deploy the copy.')),
    message,
    h('div', { className: 'actions' }, h('span'), h('button', { type: 'button', onclick: () => {
      if (version === 2 && !canChangeFolders()) return message.replaceChildren(note('Version 2 makes folders on this computer, which only Chrome and Edge allow. Open this page in Chrome or Edge.', 'bad'));
      for (const k of KINDS) if (version === 2 || projects[k]?.copy) delete projects[k];
      copy.done = false; bill = null;
      foldersStep();
    } }, 'Next')));
}

// ---------- step 1: folders
function foldersStep() {
  const next = h('button', { type: 'button', onclick: () => (version === 2 ? copyStep() : githubStep()), disabled: !KINDS.every((k) => projects[k]) }, 'Next');
  const card = (kind) => {
    const box = h('div', { className: 'stack' });
    const button = h('button', { type: 'button', className: projects[kind] ? 'quiet' : '' }, projects[kind] ? 'Choose another folder' : 'Choose folder');
    const draw = (extra) => {
      const p = projects[kind];
      box.replaceChildren(...[
        p && h('div', { className: 'found' }, h('b', {}, p.info.label), `${p.name} · ${p.files.length} files`),
        p && h('div', { className: 'found' }, h('b', {}, 'Pipeline'), pipelineText(p.skipped['old pipelines'])),
        p && skippedText(p.skipped),
        ...(p ? p.info.notes.map((t) => note(t)) : []),
        extra,
      ].filter(Boolean));
    };
    button.onclick = async () => {
      try {
        const picked = await pickFolder();
        if (!picked) return;
        button.disabled = true;
        draw(h('p', { className: 'hint' }, 'Reading the code…'));
        delete projects[kind];
        copy.done = false;
        projects[kind] = await readProject(kind, picked);
        if (kind === 'frontend') { buildText = null; for (const u of projects.frontend.info.urls) replace[u.url] = u.change; }
        draw();
        button.className = 'quiet';
        button.textContent = 'Choose another folder';
      } catch (e) {
        draw(note(e.message, 'bad'));
      } finally {
        button.disabled = false;
        next.disabled = !KINDS.every((k) => projects[k]);
      }
    };
    draw();
    return h('section', { className: 'card folder' },
      h('div', {}, h('h2', {}, `${TITLE[kind]} folder`), h('p', { className: 'hint' }, kind === 'frontend' ? 'React, Vue, Angular, or plain HTML' : 'Laravel or PHP')), box, button);
  };
  show('Folders', version === 2
    ? heading('Choose the project to copy', 'Pick the frontend and backend folders of the system you already have. They are not changed: the next step makes a copy.')
    : heading('Choose your project folders', 'Pick the two folders on this computer. The code is read here in your browser, and nothing is sent yet.'),
  h('div', { className: 'two' }, KINDS.map(card)), h('div', { className: 'actions' }, h('button', { type: 'button', className: 'quiet', onclick: versionStep }, 'Back'), next));
}

const pipelineText = (old) => {
  if (!old?.length) return 'A new one will be created.';
  const names = old.map((p) => p.split('/').pop());
  return `Old one found (${names.slice(0, 3).join(', ')}${names.length > 3 ? ', …' : ''}). ${version === 2 ? 'It is not copied. The copy gets a new one.' : 'It will be removed, here and in the folder on this computer, and a new one created.'}`;
};

function skippedText(skipped) {
  const parts = Object.entries(skipped).filter(([why]) => why !== 'old pipelines').map(([why, list]) => `${why} (${list.slice(0, 3).map((p) => p.split('/').pop()).join(', ')}${list.length > 3 ? ', …' : ''})`);
  return parts.length ? h('p', { className: 'hint' }, `Not pushed to GitHub: ${parts.join('; ')}.`) : null;
}

async function readProject(kind, picked) {
  const roots = projectRoots(picked.files, kind);
  if (!roots.length) throw new Error(kind === 'frontend' ? 'No package.json or index.html was found in this folder.' : 'No Laravel or PHP project was found in this folder.');
  if (roots.length > 1) throw new Error(`This folder holds more than one project (${roots.map((r) => r.slice(0, -1)).join(', ')}). Choose the right one.`);
  const files = subFolder(picked.files, roots[0]);
  const info = await (kind === 'frontend' ? detectFrontend : detectBackend)(files);
  const push = await filesToPush(files);
  const name = roots[0] ? `${picked.name}/${roots[0].slice(0, -1)}` : picked.name;
  const dir = picked.dir && (await dirAt(picked.dir, roots[0]));
  return { name, folder: dir?.name ?? name.split('/').pop(), dir, all: files, info, files: push.files, skipped: push.skipped, copy: !!picked.copy };
}


// ---------- version 2: copy the folders
const goodName = (n) => /^[^\\/:*?"<>|]+$/.test(n) && !/^\.+$/.test(n) && n.trim() === n;
const source = (k) => (projects[k]?.copy ? copy.from[k] : projects[k]);

function copyStep() {
  copy.from ??= {};
  for (const k of KINDS) {
    if (!projects[k].copy) copy.from[k] = projects[k];
    copy.names[k] ||= `${source(k).folder}-new`;
  }
  const message = h('div', { className: 'stack' });
  const place = h('div', { className: 'found' });
  const bar = h('i');
  const barBox = h('div', { className: 'bar', hidden: true }, bar);
  const next = h('button', { type: 'button', disabled: !copy.done, onclick: billStep }, 'Next');
  const drawPlace = () => place.replaceChildren(h('b', {}, 'New location'), copy.place ? `${copy.place.name}/` : 'Not chosen yet');
  const inputs = KINDS.map((k) => h('label', { className: 'field' }, h('span', {}, `New ${k} folder name`),
    h('input', { value: copy.names[k], disabled: copy.done, spellcheck: false, autocomplete: 'off', oninput: (e) => { copy.names[k] = e.target.value; } }),
    h('span', { className: 'hint' }, `Copy of ${source(k).name}`)));
  const choose = h('button', { type: 'button', className: 'quiet', disabled: copy.done, onclick: async () => {
    try {
      copy.place = await window.showDirectoryPicker({ mode: 'readwrite', id: 'copy-place' });
      drawPlace();
      message.replaceChildren();
    } catch (e) {
      if (e.name !== 'AbortError') message.replaceChildren(note(e.message, 'bad'));
    }
  } }, 'Choose the new location');
  const make = h('button', { type: 'button', hidden: copy.done }, 'Make the copies');
  make.onclick = async () => {
    message.replaceChildren();
    const keep = (e) => e.preventDefault();
    try {
      if (!copy.place) throw new Error('Choose the new location first.');
      for (const k of KINDS) if (!goodName(copy.names[k] ?? '')) throw new Error(`Write a name for the new ${k} folder. It cannot have / \\ : * ? " < > | in it.`);
      if (copy.names.frontend.toLowerCase() === copy.names.backend.toLowerCase()) throw new Error('The two new folders need different names.');
      for (const k of KINDS) {
        if (await source(k).dir.resolve(copy.place)) throw new Error(`The new location is inside the ${k} folder. Choose a place outside the project, for example the folder that holds it.`);
        if (!(await isFree(copy.place, copy.names[k]))) throw new Error(`${copy.place.name}/${copy.names[k]} already exists. Choose another name or another location.`);
      }
      if (!(await askToWrite(copy.place))) throw new Error('This page needs leave to make folders in the new location.');
      make.disabled = choose.disabled = true;
      inputs.forEach((l) => { l.querySelector('input').disabled = true; });
      barBox.hidden = false;
      window.addEventListener('beforeunload', keep);
      // the old pipelines and junk (caches, logs, .DS_Store) are not copied
      const lists = Object.fromEntries(KINDS.map((k) => [k, source(k).all.filter((f) => !['', 'old pipelines'].includes(neverPush(f.path)))]));
      const total = lists.frontend.length + lists.backend.length;
      let done = 0;
      for (const k of KINDS) {
        make.textContent = `Copying the ${k}…`;
        const dir = await copyInto(copy.place, copy.names[k], lists[k], () => { bar.style.width = `${Math.round((++done / total) * 100)}%`; });
        projects[k] = await readProject(k, { name: `${copy.place.name}/${copy.names[k]}`, files: await walk(dir), dir, copy: true });
      }
      copy.done = true;
      bill = null;
      // the new shop gets its own repositories, folders and database
      for (const key of ['frontendRepo', 'backendRepo', 'frontendFolder', 'backendFolder', 'frontendFolderFor', 'backendFolderFor', 'dbName', 'dbUser']) delete form[key];
      for (const u of projects.frontend.info.urls) replace[u.url] = u.change;
      buildText = null;
      make.hidden = true;
      message.replaceChildren(h('div', { className: 'found' }, h('b', {}, 'The copies are ready'),
        ...KINDS.map((k) => h('div', {}, `${copy.place.name}/${copy.names[k]} · ${lists[k].length} files`))),
      note('node_modules, vendor and .git are not copied. To run a copy on this computer, run "npm install" (frontend) or "composer install" (backend) in it first.'));
      next.disabled = false;
    } catch (e) {
      message.replaceChildren(note(e.message, 'bad'));
      make.disabled = choose.disabled = false;
      make.textContent = 'Make the copies';
    } finally {
      window.removeEventListener('beforeunload', keep);
    }
  };
  drawPlace();
  show('Copy', heading('Make a copy for the new shop', 'Both folders are copied to a new place with new names. Your old project is not changed.'),
    h('section', { className: 'card' }, h('div', { className: 'two' }, inputs), place, h('div', {}, choose), barBox),
    message,
    copy.done && h('div', { className: 'found' }, h('b', {}, 'The copies are ready'), ...KINDS.map((k) => h('div', {}, projects[k].name))),
    h('div', { className: 'actions' }, h('button', { type: 'button', className: 'quiet', onclick: foldersStep }, 'Back'), h('span', { className: 'row' }, make, next)));
}

// ---------- version 2: the new shop's details from a bill
async function copyTexts() {
  const out = [];
  for (const k of KINDS) {
    const files = (await walk(projects[k].dir)).filter((f) => editable(f.path) && !['old pipelines', 'database copies', 'archives'].includes(neverPush(f.path)));
    await pool(files, 16, async (f) => {
      const file = await f.read();
      if (file.size > 2_000_000) return;
      const text = asText(new Uint8Array(await file.arrayBuffer()));
      if (text !== null) out.push({ kind: k, path: f.path, text });
    });
  }
  return out;
}

/** Reads the text of a bill photo in this browser. The language data comes from a public CDN; the photo is not uploaded. */
async function readBillImage(file, onProgress) {
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker(['sin', 'eng'], 1, { logger: (m) => typeof m.progress === 'number' && onProgress(m.status, m.progress) });
  try {
    const { data } = await worker.recognize(file, {}, { text: true, blocks: true });
    const lines = (data.blocks ?? []).flatMap((b) => b.paragraphs ?? []).flatMap((p) => p.lines ?? [])
      .sort((a, b) => a.bbox.y0 - b.bbox.y0)
      .map((l) => ({ text: l.text, height: l.rowAttributes?.rowHeight || l.bbox.y1 - l.bbox.y0 }));
    return { text: data.text ?? '', lines: lines.length ? lines : (data.text ?? '').split('\n').map((text) => ({ text })) };
  } finally {
    await worker.terminate();
  }
}

async function billStep() {
  show('Bill', heading('The new shop\'s bill details', 'Reading the copies…'));
  let texts;
  try {
    texts = await copyTexts();
  } catch (e) {
    show('Bill', heading('The new shop\'s bill details', ''), note(e.message, 'bad'), h('div', { className: 'actions' }, h('button', { type: 'button', className: 'quiet', onclick: copyStep }, 'Back')));
    return;
  }
  if (!bill) {
    const old = guessOld(texts);
    const opts = (list) => list.slice(0, 12).map((x) => x.value);
    const phones = old.phones.slice(0, 3);
    bill = {
      image: null, text: '',
      rows: [
        { label: 'Shop name', old: old.names[0]?.value ?? '', new: '', options: opts(old.names) },
        ...(old.addresses.length ? old.addresses.slice(0, 2) : [{ value: '' }]).map((x, i) => ({ label: i ? 'Address, written another way' : 'Address', old: x.value, new: '', options: opts(old.addresses) })),
        ...(phones.length ? phones : [{ value: '' }]).map((p, i) => ({ label: `Phone number ${i + 1}`, old: p.value, new: '', options: opts(old.phones) })),
      ],
    };
  }
  const message = h('div', { className: 'stack' });
  const status = h('p', { className: 'hint', role: 'status' });
  const preview = h('img', { className: 'bill-photo', alt: 'The bill', hidden: !bill.image });
  if (bill.image) preview.src = URL.createObjectURL(bill.image);
  const rawText = h('pre', { className: 'raw' }, bill.text);
  const raw = h('details', { hidden: !bill.text }, h('summary', {}, 'All the text read from the bill'), rawText);
  const table = h('div', { className: 'stack' });
  const read = h('button', { type: 'button', disabled: !bill.image }, 'Read the bill');
  const picker = h('input', { type: 'file', accept: 'image/*', onchange: (e) => {
    const f = e.target.files[0];
    if (!f) return;
    bill.image = f;
    preview.src = URL.createObjectURL(f);
    preview.hidden = false;
    read.disabled = false;
    read.click();
  } });

  const drawRows = () => table.replaceChildren(...bill.rows.map((r, i) => {
    const count = h('span', { className: 'hint' });
    const recount = () => {
      const n = countIn(texts, r.old);
      count.textContent = !r.old ? 'Nothing will change.' : r.old.length < 3 ? 'Write at least 3 letters.' : n ? `Found ${n} time${n > 1 ? 's' : ''} in the code.` : 'Not found in the code. Check the old text.';
      count.className = `hint${r.old && !n ? ' warn-text' : ''}`;
    };
    const listId = `old-${i}`;
    recount();
    return h('div', { className: 'change' },
      h('div', { className: 'row' }, h('b', {}, r.label), i > 0 && h('button', { type: 'button', className: 'link-button', onclick: () => { bill.rows.splice(i, 1); drawRows(); } }, 'Remove')),
      h('div', { className: 'two' },
        h('label', { className: 'field' }, h('span', {}, 'Old text in the code'),
          h('input', { value: r.old, list: listId, spellcheck: false, autocomplete: 'off', oninput: (e) => { r.old = e.target.value; recount(); } }),
          h('datalist', { id: listId }, ...(r.options ?? []).map((o) => h('option', { value: o }))), count),
        h('label', { className: 'field' }, h('span', {}, 'New text from the bill'),
          h('input', { value: r.new, spellcheck: false, autocomplete: 'off', oninput: (e) => { r.new = e.target.value; } }))));
  }));

  read.onclick = async () => {
    read.disabled = picker.disabled = true;
    message.replaceChildren();
    status.textContent = 'Getting the reader ready… (the first time takes a little while)';
    try {
      const result = await readBillImage(bill.image, (what, part) => {
        status.textContent = /recogniz/i.test(what) ? `Reading the bill… ${Math.round(part * 100)}%` : 'Getting the reader ready… (the first time takes a little while)';
      });
      const found = parseBill(result.lines);
      bill.text = result.text.trim();
      rawText.textContent = bill.text;
      raw.hidden = !bill.text;
      bill.rows[0].new = found.name;
      for (const r of bill.rows) if (/^Address/.test(r.label)) r.new = found.address;
      const phoneRows = bill.rows.filter((r) => /^Phone number/.test(r.label));
      found.phones.forEach((p, i) => {
        // the same way of writing as the old number in the code: 0112345678 stays without spaces
        if (phoneRows[i]) phoneRows[i].new = /^0\d{9}$/.test(phoneRows[i].old) ? phoneDigits(p) : p;
        else bill.rows.push({ label: 'Phone number', old: '', new: p, options: phoneRows[0]?.options ?? [] });
      });
      bill.rows.filter((r) => /^Phone number/.test(r.label)).forEach((r, i) => { r.label = `Phone number ${i + 1}`; });
      drawRows();
      status.textContent = found.name || found.phones.length
        ? 'Done. Check every value below, and correct what was read wrong.'
        : 'Little could be read. Try a sharper, straight photo, or type the details below.';
    } catch (e) {
      status.textContent = '';
      message.replaceChildren(note(`The bill could not be read: ${e.message}. You can type the details below.`, 'bad'));
    } finally {
      read.disabled = picker.disabled = false;
    }
  };

  const go = h('button', { type: 'button' }, 'Change the copies and continue');
  go.onclick = async () => {
    message.replaceChildren();
    const pairs = bill.rows.filter((r) => r.old.trim()).map((r) => [r.old, r.new.trim()]);
    const empty = bill.rows.find((r) => r.old.trim() && !r.new.trim());
    if (empty) return message.replaceChildren(note(`Write the new text for "${empty.label}", or clear its old text.`, 'bad'));
    const short = bill.rows.find((r) => r.old.trim() && r.old.length < 3);
    if (short) return message.replaceChildren(note(`The old text of "${short.label}" is too short to change safely.`, 'bad'));
    go.disabled = true;
    go.textContent = 'Changing the copies…';
    try {
      let changes = 0, files = 0;
      for (const f of texts) {
        const r = applyChanges(f.text, pairs);
        if (!r.changes) continue;
        await writeFile(projects[f.kind].dir, f.path, r.text);
        f.text = r.text;
        changes += r.changes;
        files++;
      }
      for (const k of KINDS) projects[k] = await readProject(k, { name: projects[k].name, files: await walk(projects[k].dir), dir: projects[k].dir, copy: true });
      bill.changed = { changes, files };
      githubStep();
    } catch (e) {
      message.replaceChildren(note(e.message, 'bad'));
      go.disabled = false;
      go.textContent = 'Change the copies and continue';
    }
  };

  drawRows();
  show('Bill', heading('The new shop\'s bill details', 'Add a photo of the new shop\'s bill. Its name, address and phone numbers are read and put into the copies in place of the old ones.'),
    h('section', { className: 'card' }, h('h2', {}, 'Bill photo'),
      h('label', { className: 'field' }, h('span', {}, 'Choose a photo or scan of the bill'), picker),
      preview, h('div', { className: 'row' }, status, read), raw),
    h('section', { className: 'card' }, h('h2', {}, 'Changes in the copies'),
      h('p', { className: 'hint' }, 'Each old text is changed to the new text in every file of both copies. The old project is not touched.'),
      table,
      h('div', {}, h('button', { type: 'button', className: 'quiet', onclick: () => { bill.rows.push({ label: 'Other text', old: '', new: '', options: [] }); drawRows(); } }, 'Add another change'))),
    message,
    h('div', { className: 'actions' }, h('button', { type: 'button', className: 'quiet', onclick: copyStep }, 'Back'), go));
}

// ---------- step 2: GitHub
function githubStep() {
  const message = h('div', { className: 'stack' });
  const button = h('button', { type: 'submit' }, 'Next');
  let agreed = false;
  const reset = () => { agreed = false; message.replaceChildren(); };
  const submit = async (e) => {
    e.preventDefault();
    button.disabled = true;
    button.textContent = 'Checking…';
    try {
      for (const k of KINDS) {
        const r = parseRepo(form[`${k}Repo`] ?? '');
        if (!r) throw new Error(`The ${k} repository link is not right. It looks like https://github.com/name/project`);
        repos[k] = r;
      }
      if (repos.frontend.full.toLowerCase() === repos.backend.full.toLowerCase()) throw new Error('The frontend and the backend need two different repositories.');
      github = new GitHub(form.token ?? '');
      await github.checkToken();
      await Promise.all(KINDS.map(async (k) => Object.assign(repos[k], await github.checkRepo(repos[k]))));
      for (const k of KINDS) {
        // a new project gets its own folder, named like its repository
        if (!form[`${k}Folder`] || form[`${k}FolderFor`] !== repos[k].full) form[`${k}Folder`] = repos[k].repo;
        form[`${k}FolderFor`] = repos[k].full;
      }
      save();
      const full = KINDS.filter((k) => !repos[k].empty && !repos[k].ours);
      const open = KINDS.filter((k) => !repos[k].isPrivate);
      if ((full.length || open.length) && !agreed) {
        message.replaceChildren(
          full.length ? note(`${full.map((k) => repos[k].full).join(' and ')} already ${full.length > 1 ? 'have' : 'has'} code. The files in main will be replaced by your folder. Older versions stay in the history.`) : '',
          open.length ? note(`${open.map((k) => repos[k].full).join(' and ')} ${open.length > 1 ? 'are' : 'is'} public, so everyone can see the code. You can make a repository private in its GitHub settings.`) : '');
        agreed = true;
        button.textContent = 'Continue anyway';
        return;
      }
      cpanelStep();
    } catch (err) {
      message.replaceChildren(note(err.message, 'bad'));
      button.textContent = 'Next';
    } finally {
      button.disabled = false;
    }
  };
  const changed = { oninput: () => { reset(); button.textContent = 'Next'; } };
  show('GitHub', heading('Your GitHub repositories', version === 2 ? 'Create two new, empty repositories for the new shop and paste their links here. Do not use the old shop\'s repositories.' : 'Create two empty repositories on GitHub and paste their links here.'),
    version === 2 && bill?.changed && h('div', { className: 'found' }, h('b', {}, 'The copies are ready'), `${bill.changed.changes} change${bill.changed.changes === 1 ? '' : 's'} in ${bill.changed.files} file${bill.changed.files === 1 ? '' : 's'}.`),
    h('form', { onsubmit: submit },
      h('section', { className: 'card' },
        field('frontendRepo', 'Frontend repository link', { placeholder: 'https://github.com/name/my-frontend', ...changed }),
        field('backendRepo', 'Backend repository link', { placeholder: 'https://github.com/name/my-backend', ...changed }),
        h('p', { className: 'hint' }, link('https://github.com/new', 'Create a new repository'))),
      h('section', { className: 'card' },
        field('token', 'GitHub token', { type: 'password', placeholder: 'ghp_…', hint: 'It lets this page push the code for you.', ...changed }),
        h('p', { className: 'hint' }, link('https://github.com/settings/tokens/new?scopes=repo,workflow&description=cPanel%20Auto%20Deploy', 'Make a token'),
          ': the right boxes are already ticked. Scroll down, press "Generate token", and copy it here.')),
      message,
      h('div', { className: 'actions' }, h('button', { type: 'button', className: 'quiet', onclick: version === 2 ? billStep : foldersStep }, 'Back'), button)));
}

// ---------- step 3: cPanel
const cleanFolder = (d) => (d ?? '').replace(/\\/g, '/').split('/').filter((p) => p && p !== '.').join('/').replace(/^public_html(\/|$)/, '');
const serverDir = (kind) => `public_html/${cleanFolder(form[`${kind}Folder`])}`;
const cleanDomain = (d) => (d ?? '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();

function siteUrl(kind) {
  if (form[`${kind}Url`]) return form[`${kind}Url`].replace(/\/+$/, '');
  const path = cleanFolder(form[`${kind}Folder`]);
  return `https://${cleanDomain(form.domain) || 'yourdomain.com'}${path ? `/${path.split('/').map(encodeURIComponent).join('/')}` : ''}`;
}

const defaultBuild = () => envText(buildEnv(projects.frontend.info.env, siteUrl('backend')));

function cpanelStep() {
  const front = projects.frontend.info, back = projects.backend.info;
  const message = h('div');
  const links = h('div', { className: 'found' });
  const build = h('textarea', { spellcheck: false, 'aria-label': 'Frontend build settings', oninput: (e) => { buildText = e.target.value; } });
  const draw = () => {
    links.replaceChildren(h('b', {}, 'Your links will be'), h('div', {}, siteUrl('frontend')), h('div', {}, siteUrl('backend')));
    if (buildText === null) build.value = defaultBuild();
  };
  const live = { oninput: draw };
  const submit = async (e) => {
    e.preventDefault();
    try {
      // first, while the click still counts: leave to put the new pipeline in the folders on this computer
      for (const k of KINDS) projects[k].canWrite = await askToWrite(projects[k].dir);
      for (const k of KINDS) {
        const name = cleanFolder(form[`${k}Folder`]);
        if (!name) throw new Error(`Write a folder name for the ${k}. It is made inside public_html.`);
        if (!/^[\w~-][\w.~-]*(\/[\w~-][\w.~-]*)*$/.test(name)) throw new Error(`The ${k} folder name can only have letters, numbers, "-", "_" and ".".`);
        form[`${k}Folder`] = name;
        const u = URL.parse?.(siteUrl(k)) ?? new URL(siteUrl(k));
        if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) throw new Error(`The ${k} link is not right: ${siteUrl(k)}`);
      }
      const [f, b] = KINDS.map((k) => `${form[`${k}Folder`].toLowerCase()}/`);
      if (f.startsWith(b) || b.startsWith(f)) throw new Error('The frontend and the backend need two separate folders, not the same one and not one inside the other.');
      for (const k of KINDS) makeFiles(k);       // stops here when something cannot be written
      save();
      deployStep();
    } catch (err) {
      message.replaceChildren(note(err.message, 'bad'));
    }
  };
  const urls = front.urls.slice(0, 8);
  show('cPanel', heading('Your cPanel details', 'Where the website goes, and the database it uses.'),
    h('form', { onsubmit: submit },
      h('section', { className: 'card' }, h('h2', {}, 'Server and FTP'),
        h('div', { className: 'two' },
          field('domain', 'Website domain', { placeholder: 'mywebsite.com', ...live }),
          field('server', 'cPanel server name', { placeholder: 'ftp.mywebsite.com', hint: 'Also called FTP server or host' }),
          field('ftpUser', 'FTP username', { placeholder: 'name@mywebsite.com' }),
          field('ftpPassword', 'FTP password', { type: 'password' }),
          field('frontendFolder', 'Frontend folder', { prefix: 'public_html/', ...live }),
          field('backendFolder', 'Backend folder', { prefix: 'public_html/', ...live })),
        links,
        h('p', { className: 'hint' }, 'The folders are made for you. If one already has a website, it is replaced, and on the first deploy the replaced files are kept in a cpd-backup folder inside it.')),
      h('section', { className: 'card' }, h('h2', {}, 'Database'),
        h('p', { className: 'hint' }, 'Create it first in cPanel > MySQL Databases, and add the user to it with All Privileges.'),
        h('div', { className: 'two' },
          field('dbName', 'Database name', { placeholder: 'account_shop' }),
          field('dbUser', 'Database username', { placeholder: 'account_user' }),
          field('dbPassword', 'Database password', { type: 'password', required: false })),
        back.migrations && check(form.migrate, 'Create the database tables (php artisan migrate)', (v) => { form.migrate = v; }),
        back.env && check(form.useEnv, 'Also use the other settings of my local .env file (mail, API keys). They are sent encrypted.', (v) => { form.useEnv = v; })),
      urls.length > 0 && h('section', { className: 'card' }, h('h2', {}, 'Addresses in your frontend code'),
        h('p', { className: 'hint' }, 'Ticked addresses are changed to your new backend link.'),
        urls.map((u) => check(replace[u.url], u.url, (v) => { replace[u.url] = v; }))),
      h('details', { className: 'card' }, h('summary', {}, 'More options'),
        h('div', { className: 'stack' },
          h('div', { className: 'two' },
            field('dbHost', 'Database host'),
            h('span'),
            field('frontendUrl', 'Frontend link, if different', { required: false, placeholder: 'https://', ...live }),
            field('backendUrl', 'Backend link, if different', { required: false, placeholder: 'https://', ...live })),
          front.build && h('label', { className: 'field' }, h('span', {}, 'Frontend build settings (.env)'), build, h('span', { className: 'hint' }, 'Everyone can read these values in the finished website.')))),
      message,
      h('div', { className: 'actions' }, h('button', { type: 'button', className: 'quiet', onclick: githubStep }, 'Back'), h('button', { type: 'submit' }, 'Deploy now'))));
  draw();
}

// ---------- step 4: deploy
function makeFiles(kind) {
  const { info, files } = projects[kind];
  const workflow = makeWorkflow(info, {
    siteUrl: siteUrl(kind), frontendUrl: siteUrl('frontend'), ftpDir: serverDir(kind), backendUrl: siteUrl('backend'), migrate: form.migrate && info.migrations,
    replace: kind === 'frontend' ? info.urls.filter((u) => replace[u.url]).map((u) => [u.url, siteUrl('backend')]) : [],
  });
  const own = (path, text) => ({ path, bytes: new TextEncoder().encode(text) });
  // deploy.sh is run with "bash", so it needs no executable bit, and the copy on this computer matches GitHub's
  const added = [...(info.addIndex ? [own('public/index.php', laravelIndex)] : []), own('.github/workflows/deploy.yml', workflow), own('.github/deploy/deploy.sh', deploySh), own('.github/deploy/server.php', serverPhp),
    ...(kind === 'frontend' ? [own('.github/deploy/paths.mjs', pathsJs)] : [])];
  return { workflow, added, files: [...files, ...added] };
}

function makeSecrets(kind, key) {
  const s = { FTP_SERVER: form.server, FTP_USERNAME: form.ftpUser, FTP_PASSWORD: form.ftpPassword, DEPLOY_KEY: key };
  if (kind === 'frontend') return { ...s, BUILD_ENV: projects.frontend.info.build ? buildText ?? defaultBuild() : '' };
  return { ...s, DB_HOST: form.dbHost || 'localhost', DB_DATABASE: form.dbName, DB_USERNAME: form.dbUser, DB_PASSWORD: form.dbPassword ?? '', APP_ENV_FILE: form.useEnv ? cleanEnv(projects.backend.info.env) : '' };
}

/** The local .env without the lines that belong to this computer */
function cleanEnv(text) {
  const all = parseEnv(text);
  return text.split(/\r?\n/).filter((l) => {
    const k = l.match(/^\s*([A-Za-z_]\w*)\s*=/)?.[1];
    return !k || !(/^DB_/.test(k) || /^(APP_URL|APP_ENV|APP_DEBUG)$/.test(k) || (/URL$/.test(k) && /localhost|127\.0\.0\.1/.test(all[k])));
  }).join('\n');
}

class Track {
  constructor(kind, names) {
    this.kind = kind;
    this.steps = names.map((name) => ({ name, state: '', part: 0 }));
    this.bar = h('i');
    this.percent = h('span', { className: 'num' }, '0%');
    this.list = h('ol', { className: 'jobs' });
    this.extra = h('div', { className: 'stack' });
    this.barBox = h('div', { className: 'bar' }, this.bar);
    this.node = h('section', { className: 'card' }, h('div', { className: 'row' }, h('h2', {}, TITLE[kind]), this.percent), this.barBox, this.extra, this.list);
    this.draw();
  }

  set(name, state, part = 0) {
    const s = this.steps.find((x) => x.name === name);
    if (!s || (s.state === state && s.part === part)) return;
    Object.assign(s, { state, part });
    this.draw();
  }

  get value() {
    const list = this.steps.filter((s) => s.state !== 'skip');
    return list.reduce((sum, s) => sum + (s.state === 'ok' ? 1 : s.part), 0) / list.length;
  }

  draw() {
    const percent = `${Math.round(this.value * 100)}%`;
    this.bar.style.width = percent;
    this.percent.textContent = percent;
    this.barBox.classList.toggle('bad', this.steps.some((s) => s.state === 'bad'));
    this.list.replaceChildren(...this.steps.filter((s) => s.state !== 'skip').map((s) =>
      h('li', { className: s.state }, h('span', {}, s.name), s.state === 'run' && s.part > 0 && h('span', { className: 'num' }, `${Math.round(s.part * 100)}%`))));
    this.onchange?.();
  }
}

const SETTINGS = 'Save the settings in GitHub', PUSH = 'Push the code to main', LOCAL = 'Update the folder on this computer', START = 'Start the pipeline', BROWSER = 'Finish from the browser';

/** The folder on this computer gets the same new pipeline as GitHub, and loses the old one */
async function updateLocal(kind, added) {
  const p = projects[kind];
  const old = p.skipped['old pipelines'] ?? [];
  if (!p.dir || !p.canWrite) return { ok: false, old };
  const mine = new Set(added.map((f) => f.path));
  for (const path of old) if (!mine.has(path)) await removeFile(p.dir, path);
  for (const f of added) await writeFile(p.dir, f.path, f.bytes);
  return { ok: true, old };
}

async function deployOne(kind, track) {
  const repo = repos[kind];
  const key = newKey();
  const { files, added } = makeFiles(kind);
  let current = SETTINGS;
  let local = null;
  const begin = (name) => { current = name; track.set(name, 'run'); };
  const warnings = [];
  try {
    begin(SETTINGS);
    await github.setSecrets(repo, makeSecrets(kind, key));
    track.set(SETTINGS, 'ok');

    begin(PUSH);
    const sha = await github.push(repo, files, 'Deploy with cPanel Auto Deploy', (n, all) => track.set(PUSH, 'run', (n / all) * 0.95));
    track.set(PUSH, 'ok');

    begin(LOCAL);
    try {
      local = await updateLocal(kind, added);
      track.set(LOCAL, local.ok ? 'ok' : 'skip');
    } catch (e) {
      local = { ok: false, old: projects[kind].skipped['old pipelines'] ?? [], error: e.message };
      track.set(LOCAL, 'skip');
    }

    begin(START);
    let run = null;
    for (let i = 0; !run; i++) {
      if (i > 40) throw new Error(`GitHub did not start the pipeline. Check that Actions are allowed in the settings of ${repo.full}.`);
      await sleep(i < 10 ? 1500 : 3000);
      run = await github.findRun(repo, sha);
    }
    track.extra.replaceChildren(h('p', { className: 'hint' }, link(run.html_url, 'See the full log on GitHub')));

    let finishing = null;
    for (;;) {
      const job = await github.job(repo, run.id);
      for (const s of job?.steps ?? []) {
        const state = s.status === 'in_progress' ? 'run' : s.status !== 'completed' ? '' : { success: 'ok', skipped: 'skip' }[s.conclusion] ?? 'bad';
        if (state) track.set(START, 'ok');
        if (state === 'run' && track.steps.some((x) => x.name === s.name)) current = s.name;
        if (s.name === BROWSER && state === 'run') {
          finishing ??= finishFromBrowser(siteUrl(kind), key, (part) => track.set(BROWSER, 'run', part * 0.8))
            .then((w) => warnings.push(...w), (e) => { warnings.push(e.message); });
          if (track.steps.find((x) => x.name === BROWSER).state !== 'run') track.set(BROWSER, 'run');
        } else if (state) track.set(s.name, state);
      }
      if (job?.status === 'completed') {
        const messages = await github.messages(repo, job.id);
        warnings.push(...messages.filter((m) => m.annotation_level === 'warning').map((m) => m.message));
        if (job.conclusion === 'success') break;
        const error = messages.find((m) => m.annotation_level === 'failure')?.message;
        throw new Error(error ?? (job.conclusion === 'cancelled' ? 'The pipeline was cancelled on GitHub.' : 'The pipeline stopped. Open the full log on GitHub to see why.'));
      }
      await sleep(3000);
    }
    for (const s of track.steps) if (s.state !== 'skip') track.set(s.name, 'ok');
    return { kind, ok: true, warnings, local };
  } catch (e) {
    for (const s of track.steps) if (s.state === 'run') track.set(s.name, 'bad');
    if (!track.steps.some((s) => s.state === 'bad')) track.set(current, 'bad');
    track.extra.prepend(note(e.message, 'bad'));
    return { kind, ok: false, warnings, local };
  }
}

async function deployStep() {
  if (deploying) return;
  deploying = true;
  const tracks = KINDS.map((kind) => {
    const inWorkflow = [...makeFiles(kind).workflow.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);
    const t = new Track(kind, [SETTINGS, PUSH, LOCAL, START, ...inWorkflow]);
    t.set(BROWSER, 'skip');
    return t;
  });
  const bar = h('i');
  const total = h('span', { className: 'num' }, '0%');
  const now = h('p', { className: 'lead', role: 'status' }, 'Starting…');
  const title = h('h1', {}, 'Deploying your project');
  const result = h('div', { className: 'stack' });
  const started = Date.now();
  let status = '';
  const draw = () => {
    const value = `${Math.round((tracks[0].value + tracks[1].value) * 50)}%`;
    bar.style.width = value;
    total.textContent = value;
    const text = tracks.map((t) => [t, t.steps.find((s) => s.state === 'run')]).filter(([, s]) => s).map(([t, s]) => `${TITLE[t.kind]}: ${s.name.toLowerCase()}`).join(' · ');
    if (text && text !== status) now.textContent = status = text;
  };
  tracks.forEach((t) => { t.onchange = draw; });
  const clock = h('span', { className: 'num' }, '0:00');
  const timer = setInterval(() => { const s = Math.floor((Date.now() - started) / 1000); clock.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }, 1000);
  const keep = (e) => e.preventDefault();
  window.addEventListener('beforeunload', keep);
  show('Deploy', h('div', {}, title, now), result,
    h('section', { className: 'card big' }, h('div', { className: 'row' }, total, clock), h('div', { className: 'bar' }, bar)),
    h('div', { className: 'two' }, tracks.map((t) => t.node)));

  const results = await Promise.all(tracks.map((t) => deployOne(t.kind, t)));
  clearInterval(timer);
  window.removeEventListener('beforeunload', keep);
  deploying = false;

  const good = results.filter((r) => r.ok);
  title.textContent = good.length === 2 ? 'Your website is live' : good.length ? `The ${good[0].kind} is live, the ${good[0].kind === 'frontend' ? 'backend' : 'frontend'} is not` : 'The deploy did not finish';
  now.textContent = good.length === 2 ? (results.some((r) => r.warnings.some((w) => /hosting firewall/.test(w))) ? 'Both parts are on your server.' : 'From now on, every push to main updates it automatically.') : 'The reason is shown below. Fix it and deploy again. Your details are still filled in.';
  result.replaceChildren(
    good.length ? h('div', { className: 'two' }, good.map((r) => h('section', { className: 'card' }, h('h2', {}, `${TITLE[r.kind]} link`),
      h('p', { className: 'link' }, link(siteUrl(r.kind), siteUrl(r.kind))), h('p', { className: 'hint' }, link(`https://github.com/${repos[r.kind].full}`, 'Open the repository'))))) : '',
    ...results.flatMap((r) => [...new Set(r.warnings)].map((w) => note(`${TITLE[r.kind]}: ${w}`))),
    results.some((r) => r.local) && localCard(results.filter((r) => r.local)),
    h('div', { className: 'actions' },
      good.length < 2 && h('button', { type: 'button', className: 'quiet', onclick: cpanelStep }, 'Change the details'),
      good.length < 2 ? h('button', { type: 'button', onclick: deployStep }, 'Try again') : h('button', { type: 'button', className: 'quiet', onclick: versionStep }, 'Start again')));
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/** What changed in the folders on this computer, and the one-time git commands */
function localCard(results) {
  const block = (r) => {
    const p = projects[r.kind];
    const commands = gitCommands(repos[r.kind].full);
    const box = h('textarea', { readOnly: true, rows: 7, spellcheck: false, 'aria-label': `Git commands for the ${r.kind}`, value: commands });
    const copyButton = h('button', { type: 'button', className: 'quiet', onclick: async () => {
      try { await navigator.clipboard.writeText(commands); copyButton.textContent = 'Copied'; } catch { box.select(); }
    } }, 'Copy');
    return h('div', { className: 'stack tight' },
      h('b', {}, `${TITLE[r.kind]}: ${p.name}`),
      r.local.ok
        ? h('p', {}, r.local.old.length ? `The old pipeline (${r.local.old.length} file${r.local.old.length > 1 ? 's' : ''}) was removed and the new one was added.` : 'The new pipeline was added.')
        : note(`This folder could not be changed${r.local.error ? ` (${r.local.error})` : ''}. ${r.local.old.length ? `Delete these old pipeline files from it yourself: ${r.local.old.join(', ')}. ` : ''}Then run the commands below.`),
      h('p', { className: 'hint' }, `Open a terminal in this folder and run these once. They connect it to ${repos[r.kind].full}:`),
      box, h('div', {}, copyButton));
  };
  return h('section', { className: 'card' }, h('h2', {}, 'Your folders on this computer'),
    h('p', { className: 'hint' }, 'After this, change the code as usual and run "git add .", "git commit -m ..." and "git push". Every push to main uses the new pipeline and updates the website.'),
    ...results.map(block));
}

versionStep();
