// Shop details: read from a photo of a bill, and found in the code of a copied project.

/** Sri Lankan style numbers: 0112345678, 011-2345678, 077 123 4567, +94 77 123 4567 */
const PHONE = /(?<![\d+])(?:\+94|0)[\s-]?\d{2}[\s-]?\d{3}[\s-]?\d{4}(?!\d)/g;
const LABEL = /\b(?:tel|phone|mobile|mob|hotline|contact|fax)\b\.?|දුර(?:කථන)?|දු\s?\.?\s?ක|ජංගම|ඇමතුම්/gi;
const DATE = /\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b|\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/;
const letters = (s) => (s.match(/\p{L}/gu) ?? []).length;

export const phoneDigits = (p) => `0${p.replace(/\D/g, '').slice(-9)}`;

/** Phone numbers in the order they appear, each number once */
export function findPhones(text) {
  const seen = new Set();
  return (text.match(PHONE) ?? []).map((p) => p.trim()).filter((p) => !seen.has(phoneDigits(p)) && seen.add(phoneDigits(p)));
}

/** A line without its phone numbers and their labels ("Tel :", "දුර :") */
const withoutPhones = (line) => line.replace(PHONE, ' ').replace(LABEL, ' ').replace(/[:|,;/\-–.]+\s*$/g, '').replace(/\s*[:|]\s*$/, '').replace(/\s{2,}/g, ' ').trim();

/**
 * Shop name, address and phone numbers of a bill.
 * lines: [{ text, height }] from top to bottom; height (of the letters) helps to find the name.
 */
export function parseBill(lines) {
  const list = lines.map((l) => ({ text: String(l.text ?? '').replace(/\u200c/g, '').replace(/\s+/g, ' ').trim(), height: l.height ?? 0 })).filter((l) => letters(l.text) + (l.text.match(/\d/g) ?? []).length >= 2);
  const phones = findPhones(list.map((l) => l.text).join('\n'));
  const head = list.slice(0, 8).map((l, i) => ({ ...l, i, words: withoutPhones(l.text) })).filter((l) => letters(l.words) >= 3 && !DATE.test(l.text));
  const tallest = Math.max(0, ...head.map((l) => l.height));
  const name = (tallest > 0 ? head.find((l) => l.height >= tallest * 0.9) : head[0]) ?? null;
  const address = [];
  if (name) {
    for (const l of list.slice(name.i + 1, name.i + 5)) {
      const words = withoutPhones(l.text);
      if (DATE.test(l.text) || letters(words) < 4 || (l.text.match(/\d/g) ?? []).length > 12) break;
      address.push(words);
      if (address.length === 2) break;
    }
  }
  return { name: name?.words ?? '', address: address.join(', '), phones };
}

const quoted = (key) => new RegExp(`\\b\\w*${key}\\b["']?\\s*[:=]\\s*(?:\\w+\\(\\s*)?(['"\`])([^'"\`\\n]{2,150}?)\\1`, 'gi');
const NAME_VAR = quoted('(?:SHOP|STORE|COMPANY|BUSINESS|BRAND)_?NAME');
const ADDRESS_VAR = quoted('ADDRESS');
const ADDRESS_TAG = /class(?:Name)?=["'][^"']*address[^"']*["'][^>]*>\s*(?:\$\{\s*\w+\(\s*)?["'`]?([^<>{}$"'`\n]{5,150})/gi;
const PHONE_VAR = /\b\w*(?:PHONE|TEL|MOBILE|CONTACT|HOTLINE)\w*\b["']?\s*[:=]\s*(?:\w+\(\s*)?['"`]((?:\+94|0)[\d \-]{8,14})['"`]/gi;

/** Files worth changing: text code and settings, not lock files, builds or minified files */
export function editable(path) {
  const name = path.split('/').pop();
  if (/^(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|bun\.lockb?)$/.test(name)) return false;
  if (/\.(min\.(js|css)|map|png|jpe?g|gif|webp|ico|svg|woff2?|ttf|eot|otf|pdf|mp[34]|zip|gz|sql|lock)$/i.test(name)) return false;
  return !/^(dist|build|public\/build|storage|bootstrap\/cache|tests?)\//.test(path);
}

/**
 * The old shop details that the code holds, most likely first.
 * files: [{ path, text }]. Returns { names, addresses, phones }, each [{ value, count }].
 */
export function guessOld(files) {
  const found = { names: new Map(), addresses: new Map(), phones: new Map() };
  const add = (kind, value, weight = 1) => {
    const v = value.trim();
    if (v.length >= 2 && !/^(laravel|react|vite|app|my app)$/i.test(v)) found[kind].set(v, (found[kind].get(v) ?? 0) + weight);
  };
  for (const { path, text } of files) {
    if (!editable(path)) continue;
    for (const m of text.matchAll(NAME_VAR)) add('names', m[2], 10);
    for (const m of text.matchAll(ADDRESS_VAR)) add('addresses', m[2], 10);
    for (const m of text.matchAll(ADDRESS_TAG)) add('addresses', m[1]);
    for (const m of text.matchAll(PHONE_VAR)) add('phones', m[1], 10);
    for (const p of text.match(PHONE) ?? []) add('phones', p);
  }
  const sorted = (m) => [...m].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count);
  return { names: sorted(found.names), addresses: sorted(found.addresses), phones: sorted(found.phones) };
}

/** How many times each old text is in the files */
export function countIn(files, old) {
  if (!old || old.length < 3) return 0;
  return files.reduce((n, f) => n + (editable(f.path) ? f.text.split(old).length - 1 : 0), 0);
}

/** Changes every old text to its new text. pairs: [[old, new]]. Returns { text, changes }. */
export function applyChanges(text, pairs) {
  let changes = 0;
  for (const [from, to] of pairs) {
    if (!from || from.length < 3 || from === to) continue;
    const parts = text.split(from);
    changes += parts.length - 1;
    text = parts.join(to);
  }
  return { text, changes };
}
