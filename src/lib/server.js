// Finishes a deployment from this browser when the host's firewall blocks GitHub.
export async function scriptName(key) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  return `cpd-${[...hash].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16)}`;
}

export function newKey() {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function finishFromBrowser(siteUrl, key, onProgress) {
  const url = `${siteUrl.replace(/\/+$/, '')}/${await scriptName(key)}.php`;
  const call = async (action, extra = {}) => {
    let data;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, { method: 'POST', credentials: 'omit', body: new URLSearchParams({ key, action, ...extra }) });
        data = await res.json();
        break;
      } catch (e) {
        if (attempt >= 3) throw new Error(`Your browser could not open ${siteUrl}. Check that the website and its SSL certificate work.`, { cause: e });
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    if (!data.ok) throw new Error(data.message);
    return data;
  };
  for (let from = 0, total = 1; from < total;) {
    const a = await call('unpack', { from });
    from = a.next;
    total = a.total;
    onProgress?.(total ? from / total : 1);
  }
  const warnings = [];
  for (const action of ['configure', 'database', 'finish']) {
    const a = await call(action);
    if (a.warning) warnings.push(a.warning);
  }
  return warnings;
}
