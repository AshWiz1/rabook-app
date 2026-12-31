// rabook — "Download from link" utility.
// Browser front-end for audio_downloader.py (shipped next to serve.py): paste a page URL,
// scan it for <audio>/<source> files (optionally following same-site links), then save
// them into a new folder named after the page.
//   • Desktop Chromium: real folder "Downloads/<Name>/" via the File System Access API
//   • Android / other browsers: a ZIP containing "<Name>/…" (or individual files), since
//     mobile browsers cannot create subfolders in Downloads directly.
// All network access goes through serve.py (/api/dl/*) so there are no CORS limits and the
// phone can use this too.

const $ = (id) => document.getElementById(id);

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function dlSanitize(name) {
  let n = String(name || '').normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '');
  if (!n) return '';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(n)) n = '_' + n;
  return n.slice(0, 60).replace(/[. ]+$/g, '');
}

function guessName(u) {
  try {
    const p = new URL(u);
    let seg = p.pathname.replace(/\/+$/, '').split('/').pop() || '';
    try { seg = decodeURIComponent(seg); } catch { /* keep raw */ }
    return seg || p.hostname || 'audio';
  } catch {
    return 'audio';
  }
}

function uniqueName(name, used) {
  if (!used.has(name)) { used.add(name); return name; }
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let n = 2;
  while (used.has(`${stem} (${n})${ext}`)) n++;
  const out = `${stem} (${n})${ext}`;
  used.add(out);
  return out;
}

function fmtBytes(n) {
  if (n == null || Number.isNaN(Number(n))) return '';
  let v = Number(n);
  for (const u of ['B', 'KB', 'MB', 'GB']) {
    if (v < 1024 || u === 'GB') return u === 'B' ? `${Math.round(v)} B` : `${v.toFixed(1)} ${u}`;
    v /= 1024;
  }
  return `${n} B`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// -------- remembered destination folder (File System Access API handle in IndexedDB) --------
function idbOpen() {
  return new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open('rabook-dl', 1);
      req.onupgradeneeded = () => { try { req.result.createObjectStore('kv'); } catch { /* ignore */ } };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB unavailable'));
    } catch (e) { reject(e); }
  });
}
async function idbGet(key) {
  const db = await idbOpen();
  try {
    return await new Promise((resolve, reject) => {
      const rq = db.transaction('kv', 'readonly').objectStore('kv').get(key);
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    });
  } finally { try { db.close(); } catch { /* ignore */ } }
}
async function idbSet(key, val) {
  const db = await idbOpen();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally { try { db.close(); } catch { /* ignore */ } }
}

export function initDownloadView({ onBack } = {}) {
  let running = false;
  let avail = null; // null = unknown, true = serve.py API present, false = unavailable
  let items = []; // [{url, mime, page, name, checked, state, detail, i}]
  let destMode = ''; // 'folder' | 'zip' | 'files'
  let pages = [];

  const hasFSADir = () => typeof window.showDirectoryPicker === 'function' && window.isSecureContext !== false;

  // -------- availability --------
  async function checkAvail() {
    const el = $('dl-avail');
    try {
      const r = await fetch('/api/health', { cache: 'no-store' });
      const j = r.ok ? await r.json() : null;
      avail = !!(j && j.ok && j.download);
    } catch {
      avail = false;
    }
    if (el) {
      el.textContent = avail
        ? 'Ready — scanning and downloads run through your rabook server (serve.py).'
        : 'Not available here: this page is not served by serve.py. Start rabook with run-rabook.bat and open http://localhost:48137 (or the PC’s address from your phone).';
    }
    const scanBtn = $('dl-scan');
    if (scanBtn && !running) scanBtn.disabled = avail === false;
  }

  function setError(msg) {
    const el = $('dl-error');
    el.hidden = !msg;
    el.textContent = msg || '';
  }

  function setProgress({ stage, count, pct }) {
    $('dl-progress').hidden = false;
    $('dl-stage').textContent = stage || '';
    $('dl-count').textContent = count || '';
    const bar = $('dl-bar');
    const fill = $('dl-bar-fill');
    if (pct == null) {
      bar.classList.add('indet');
      fill.style.width = '100%';
    } else {
      bar.classList.remove('indet');
      fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
    }
  }

  function hideProgress() {
    $('dl-progress').hidden = true;
  }

  function setDone(msg) {
    const el = $('dl-done');
    el.hidden = !msg;
    el.textContent = msg || '';
  }

  // -------- rendering --------
  function updateStartLabel() {
    const n = items.filter((it) => it.checked).length;
    const btn = $('dl-start');
    btn.textContent = n ? `Download ${n} file${n === 1 ? '' : 's'}` : 'Download';
    btn.disabled = running || n === 0 || avail === false;
  }

  function renderList() {
    $('dl-list').innerHTML = items.map((it, i) => `<label class="dl-item" data-i="${i}">
      <input type="checkbox" data-ci="${i}" ${it.checked ? 'checked' : ''} />
      <span class="dl-item-main"><span class="dl-item-name">${escapeHtml(it.name)}</span><span class="dl-item-url">${escapeHtml(it.url)}</span></span>
      <span class="dl-item-state"></span>
    </label>`).join('');
    items.forEach((it, i) => { if (it.state && it.state !== 'pending') setItemState(i, it.state, it.detail || ''); });
    updateStartLabel();
  }

  function renderPages() {
    const okPages = pages.filter((p) => !p.error);
    const badPages = pages.filter((p) => p.error);
    const total = items.length;
    const head = `<div class="dl-summary"><b>${total}</b> audio file${total === 1 ? '' : 's'} found on ${okPages.length} page${okPages.length === 1 ? '' : 's'}</div>`;
    const rows = pages.map((p) => {
      if (p.error) {
        return `<div class="dl-page err"><span class="dl-page-tag">✕</span><span class="dl-page-main"><span class="dl-page-title">${escapeHtml(p.url)}</span><span class="dl-page-sub">${escapeHtml(p.error)}</span></span></div>`;
      }
      const title = p.title ? escapeHtml(p.title) : escapeHtml(p.finalUrl || p.url);
      return `<div class="dl-page"><span class="dl-page-tag">✓</span><span class="dl-page-main"><span class="dl-page-title">${title}</span><span class="dl-page-sub">${escapeHtml(p.url)} · ${p.found} new audio file${p.found === 1 ? '' : 's'}</span></span></div>`;
    }).join('');
    $('dl-pages').innerHTML = head + rows + (badPages.length ? '' : '');
  }

  function renderDest() {
    const folder = dlSanitize($('dl-folder').value) || 'audio';
    const fsa = hasFSADir();
    const opts = [];
    if (fsa) opts.push(['folder', 'Folder on this device', `creates “${folder}/” inside the folder you pick (the picker opens at Downloads)`]);
    opts.push(['zip', 'ZIP with the folder inside', `one download “${folder}.zip” containing ${folder}/ — extract it in Files`]);
    opts.push(['files', 'Individual files', 'each file saved straight into your browser’s Downloads folder']);
    if (!opts.some((o) => o[0] === destMode)) destMode = fsa ? 'folder' : 'zip';
    $('dl-dest').innerHTML = `<div class="sheet-group dl-dest-head">Save to</div>` + opts.map(([id, label, sub]) => `<label class="dl-dest-opt${destMode === id ? ' cur' : ''}">
        <input type="radio" name="dl-dest" value="${id}" ${destMode === id ? 'checked' : ''} />
        <span class="dl-dest-text"><b>${escapeHtml(label)}</b><span>${escapeHtml(sub)}</span></span>
      </label>`).join('') + `<div class="hint dl-dest-hint">${fsa
        ? 'The folder picker opens at your Downloads folder; rabook creates the new subfolder inside it and remembers the location next time.'
        : `This browser can’t write into a Downloads subfolder directly (Android / non-Chromium), so the ZIP keeps everything inside one “${escapeHtml(folder)}/” folder for you to extract.`}</div>`;
  }

  function setItemState(i, state, detail) {
    const it = items[i];
    if (it) { it.state = state; it.detail = detail || ''; }
    const row = document.querySelector(`#dl-list .dl-item[data-i="${i}"]`);
    if (!row) return;
    row.classList.toggle('done', state === 'done');
    row.classList.toggle('failed', state === 'failed');
    row.classList.toggle('working', state === 'downloading');
    const st = row.querySelector('.dl-item-state');
    if (st) {
      st.textContent = detail || ({ pending: '', downloading: 'downloading…', done: '✓ saved', failed: '✕ failed' }[state] || '');
    }
  }

  function setBusy(b) {
    running = b;
    ['dl-scan', 'dl-clear', 'dl-url', 'dl-follow', 'dl-maxpages', 'dl-folder'].forEach((id) => { const el = $(id); if (el) el.disabled = b; });
    if (!b) {
      const scan = $('dl-scan');
      if (scan) scan.disabled = avail === false;
    }
    updateStartLabel();
    const destInputs = document.querySelectorAll('#dl-dest input');
    destInputs.forEach((el) => { el.disabled = b; });
  }

  // -------- scan --------
  async function scan() {
    if (running) return;
    setError('');
    setDone('');
    const raw = $('dl-url').value.trim();
    if (!raw) return setError('Paste a page link first.');
    let url = raw;
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    let follow = $('dl-follow').checked;
    let maxPages = Math.max(1, Math.min(50, parseInt($('dl-maxpages').value, 10) || 25));
    setBusy(true);
    setProgress({ stage: follow ? `Scanning ${url} and linked pages…` : `Scanning ${url}…`, count: '', pct: null });
    try {
      const q = new URLSearchParams({ url, follow: follow ? '1' : '0', maxPages: String(maxPages) });
      const r = await fetch('/api/dl/scan?' + q.toString());
      let j = null;
      try { j = await r.json(); } catch { /* not JSON (no serve.py) */ }
      if (!r.ok || !j || !j.ok) {
        if (r.status === 404 && !j) throw new Error('This utility needs the rabook server (serve.py). Open the app from http://localhost:48137 or the PC’s address.');
        throw new Error((j && j.error) || `Scan failed (HTTP ${r.status})`);
      }
      pages = j.pages || [];
      items = (j.sources || []).map((s, i) => ({
        url: s.url, mime: s.mime || '', page: s.page || '', name: guessName(s.url),
        checked: true, state: 'pending', detail: '', i,
      }));
      $('dl-scanned').hidden = false;
      setDone('');
      hideProgress();
      renderPages();
      $('dl-folder').value = dlSanitize(j.suggestedFolder || '') || dlSanitize(guessName((pages[0] && (pages[0].finalUrl || pages[0].url)) || url)) || 'audio';
      renderList();
      renderDest();
      if (!items.length) {
        setError('No <audio> elements were found on that page. (' + (pages[0] && pages[0].error ? pages[0].error + '.)' : 'Audio loaded by JavaScript or only in blob:/HLS form can’t be found — try the page that has the player, or enable “Follow links”.)'));
      }
    } catch (e) {
      console.error(e);
      setError((e && e.message) || String(e));
      hideProgress();
    } finally {
      setBusy(false);
    }
  }

  function clearAll() {
    items = [];
    pages = [];
    $('dl-scanned').hidden = true;
    hideProgress();
    setDone('');
    setError('');
    $('dl-list').innerHTML = '';
    $('dl-pages').innerHTML = '';
  }

  // -------- destination: folder (File System Access API) --------
  async function pickOrGetDir() {
    let saved = null;
    try { saved = await idbGet('dlDir'); } catch { /* ignore */ }
    if (saved && typeof saved.queryPermission === 'function') {
      try {
        let perm = await saved.queryPermission({ mode: 'readwrite' });
        if (perm === 'prompt') perm = await saved.requestPermission({ mode: 'readwrite' });
        if (perm === 'granted') return saved;
      } catch { /* stale handle — fall through to picker */ }
    }
    const dir = await window.showDirectoryPicker({ id: 'rabook-dl', mode: 'readwrite', startIn: 'downloads' });
    try { await idbSet('dlDir', dir); } catch { /* clone may fail on stubs/older builds */ }
    return dir;
  }

  async function downloadToFolder(chosen, folderName) {
    let root;
    try {
      root = await pickOrGetDir();
    } catch (e) {
      if (e && e.name === 'AbortError') return 'aborted';
      throw e;
    }
    const target = await root.getDirectoryHandle(folderName, { create: true });
    const used = new Set();
    const total = chosen.length;
    let ok = 0;
    let failed = 0;
    let bytes = 0;
    for (let k = 0; k < total; k++) {
      const it = chosen[k];
      setItemState(it.i, 'downloading', 'downloading…');
      setProgress({ stage: `Downloading ${k + 1}/${total}: ${it.name}`, count: fmtBytes(bytes), pct: (k / total) * 100 });
      try {
        const q = new URLSearchParams({ url: it.url, page: it.page || '', mime: it.mime || '' });
        const res = await fetch('/api/dl/file?' + q.toString());
        if (!res.ok) {
          let msg = `HTTP ${res.status}`;
          try { const j = await res.json(); if (j && j.error) msg = j.error; } catch { /* ignore */ }
          throw new Error(msg);
        }
        const hdrName = decodeURIComponent(res.headers.get('X-Audio-Filename') || '');
        const fname = uniqueName(hdrName || dlSanitize(it.name) || 'audio', used);
        const totalLen = parseInt(res.headers.get('Content-Length') || '0', 10) || 0;
        const fh = await target.getFileHandle(fname, { create: true });
        const w = await fh.createWritable();
        let got = 0;
        try {
          const reader = res.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            await w.write(value);
            got += value.byteLength;
            const frac = totalLen ? Math.min(1, got / totalLen) : 0.5;
            setProgress({
              stage: `Downloading ${k + 1}/${total}: ${fname}`,
              count: fmtBytes(bytes + got) + (totalLen ? ` / ${fmtBytes(totalLen)}` : ''),
              pct: ((k + frac) / total) * 100,
            });
          }
          if (got === 0) throw new Error('the server returned an empty file');
          await w.close();
        } catch (e) {
          try { await w.abort(); } catch { /* ignore */ }
          throw e;
        }
        bytes += got;
        ok++;
        setItemState(it.i, 'done', `${fmtBytes(got)} → ${folderName}/${fname}`);
      } catch (e) {
        failed++;
        setItemState(it.i, 'failed', (e && e.message) || String(e));
      }
    }
    setProgress({ stage: 'Done', count: '', pct: 100 });
    return `Saved ${ok} file${ok === 1 ? '' : 's'} (${fmtBytes(bytes)}) into “${folderName}/” in the folder you picked${failed ? ` · ${failed} failed` : ''}.`;
  }

  // -------- destination: ZIP built by serve.py --------
  async function downloadZip(chosen, folderName) {
    const body = { folder: folderName, items: chosen.map((it) => ({ url: it.url, page: it.page || '', mime: it.mime || '' })) };
    const res = await fetch('/api/dl/zip', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let j = null;
    try { j = await res.json(); } catch { /* ignore */ }
    if (!res.ok || !j || !j.ok) throw new Error((j && j.error) || `Server refused the job (HTTP ${res.status})`);
    const id = j.id;
    chosen.forEach((it) => setItemState(it.i, 'downloading', 'adding to ZIP…'));
    let st = null;
    for (;;) {
      await sleep(700);
      const r = await fetch(`/api/dl/zip/${id}`, { cache: 'no-store' });
      st = await r.json();
      if (!st.ok) throw new Error(st.error || 'Download job lost');
      if (st.state === 'preparing') {
        setProgress({
          stage: `Preparing ZIP: file ${Math.min(st.done + 1, st.total)}/${st.total}${st.current ? ' — ' + st.current.split('/').pop() : ''}`,
          count: `${fmtBytes(st.bytes)}${st.failed ? ` · ${st.failed} failed` : ''}`,
          pct: (st.done / Math.max(1, st.total)) * 100,
        });
      } else if (st.state === 'done') {
        break;
      } else {
        throw new Error(st.error || 'ZIP job failed');
      }
    }
    setProgress({ stage: 'Starting ZIP download…', count: fmtBytes(st.zipSize), pct: 100 });
    const failedNames = (st.errors || []).map((e) => String(e).split(':')[0]);
    chosen.forEach((it) => {
      if (failedNames.includes(it.name) || failedNames.includes(it.url)) setItemState(it.i, 'failed', 'skipped (failed)');
      else setItemState(it.i, 'done', `in ${folderName}.zip`);
    });
    const a = document.createElement('a');
    a.href = `/api/dl/zip/${id}/file`;
    a.download = `${folderName}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    const errNote = st.errors && st.errors.length ? ` · ${st.failed} file(s) failed: ${st.errors.slice(0, 3).join('; ')}` : '';
    return `ZIP ready: “${folderName}.zip” (${fmtBytes(st.zipSize)}) is downloading to your Downloads folder. Extract it to get the “${folderName}/” folder${errNote}.`;
  }

  // -------- destination: individual files (flat Downloads) --------
  async function downloadIndividual(chosen) {
    const total = chosen.length;
    for (let k = 0; k < total; k++) {
      const it = chosen[k];
      setProgress({ stage: `Saving ${k + 1}/${total}: ${it.name}`, count: '', pct: (k / total) * 100 });
      const q = new URLSearchParams({ url: it.url, page: it.page || '', mime: it.mime || '' });
      const a = document.createElement('a');
      a.href = '/api/dl/file?' + q.toString();
      a.download = ''; // let the server's Content-Disposition choose the filename
      document.body.appendChild(a);
      a.click();
      a.remove();
      setItemState(it.i, 'done', 'sent to Downloads');
      await sleep(450);
    }
    setProgress({ stage: 'Done', count: '', pct: 100 });
    return `Started ${total} download${total === 1 ? '' : 's'} — files are saved directly into your browser’s Downloads folder (flat, no subfolder). If the browser asks whether to allow multiple downloads, choose Allow.`;
  }

  async function startDownload() {
    if (running) return;
    setError('');
    setDone('');
    const chosen = items.filter((it) => it.checked);
    if (!chosen.length) return setError('Select at least one audio file.');
    const folderName = dlSanitize($('dl-folder').value) || 'audio';
    $('dl-folder').value = folderName;
    items.forEach((it) => { if (it.checked) setItemState(it.i, 'pending', ''); else setItemState(it.i, 'pending', 'skipped'); });
    setBusy(true);
    setProgress({ stage: 'Starting…', count: '', pct: null });
    try {
      let summary;
      if (destMode === 'folder' && hasFSADir()) summary = await downloadToFolder(chosen, folderName);
      else if (destMode === 'files') summary = await downloadIndividual(chosen);
      else summary = await downloadZip(chosen, folderName);
      if (summary === 'aborted') {
        hideProgress();
        items.forEach((it) => { if (it.checked && it.state !== 'done') setItemState(it.i, 'pending', ''); });
        return;
      }
      setDone(summary);
    } catch (e) {
      console.error(e);
      setError((e && e.message) || String(e));
      hideProgress();
    } finally {
      setBusy(false);
    }
  }

  // -------- wiring (once) --------
  $('dl-back').onclick = () => { if (onBack) onBack(); };
  $('dl-scan').onclick = scan;
  $('dl-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); scan(); } });
  $('dl-clear').onclick = () => { if (!running) clearAll(); };
  $('dl-start').onclick = startDownload;
  $('dl-folder').addEventListener('input', () => { if (!running) renderDest(); });
  $('dl-list').addEventListener('change', (e) => {
    const cb = e.target instanceof Element ? e.target.closest('input[data-ci]') : null;
    if (!cb) return;
    const i = parseInt(cb.getAttribute('data-ci'), 10);
    if (items[i]) items[i].checked = cb.checked;
    updateStartLabel();
  });
  $('dl-dest').addEventListener('change', (e) => {
    const r = e.target instanceof Element ? e.target.closest('input[name="dl-dest"]') : null;
    if (!r) return;
    destMode = r.value;
    renderDest();
  });
  checkAvail();
  return { onOpen: checkAvail };
}
