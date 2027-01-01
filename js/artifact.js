// .rabook artifact format + on-device storage.
//
// Artifact zip layout (no audio re-encoding — original files kept verbatim):
//   book.json          { id, title, author, language, kind:"synced", chapters:[{title, blocks}], sync:{...stats} }
//   sync.json          { version, duration_ms, audio_files:[{name, orig_name, start_ms, dur_ms, size}],
//                        chapters:[{idx, start_ms, end_ms}], words:[{w, s, e, c, b, o}] }
//   audio/<file>       original audio files, in discovered order
//   cover.<ext>        optional
//   annotations.json   optional — reader highlights + personal notes (see annotations.js)
//
// Storage: OPFS directory  rabooks/<id>/{meta.json, book.json, sync.json, cover.*, annotations.json, audio/*}
//          (falls back to an IndexedDB blob store when OPFS is unavailable).

import { ANNOTATIONS_FILE, emptyAnnotations, normalizeAnnotations } from './annotations.js';

const DB_NAME = 'rabook';
const STORE = 'artifacts';
const PROG_PREFIX = 'rabook.progress.';

// ---------------- IndexedDB helpers ----------------

function idbOpen() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      // createObjectStore is on the database, NOT on db.objectStoreNames (that only has contains())
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function idbTx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const store = tx.objectStore(STORE);
    let result;
    Promise.resolve(fn(store)).then((r) => { result = r; }).catch(reject);
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function idbPut(rec) {
  const db = await idbOpen();
  try { await idbTx(db, 'readwrite', (s) => reqP(s.put(rec))); } finally { db.close(); }
}
async function idbGet(id) {
  const db = await idbOpen();
  try { return await idbTx(db, 'readonly', (s) => reqP(s.get(id))); } finally { db.close(); }
}
async function idbDel(id) {
  const db = await idbOpen();
  try { await idbTx(db, 'readwrite', (s) => reqP(s.delete(id))); } finally { db.close(); }
}
async function idbAll() {
  const db = await idbOpen();
  try { return await idbTx(db, 'readonly', (s) => reqP(s.getAll())); } finally { db.close(); }
}
function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// ---------------- OPFS helpers ----------------

let opfsRootPromise = null;

async function opfsRoot() {
  if (!navigator.storage || !navigator.storage.getDirectory) return null;
  if (!opfsRootPromise) opfsRootPromise = navigator.storage.getDirectory().catch(() => null);
  return opfsRootPromise;
}

async function rabooksDir(create = false) {
  const root = await opfsRoot();
  if (!root) return null;
  try {
    return await root.getDirectoryHandle('rabooks', { create });
  } catch (e) {
    if (!create && e && e.name === 'NotFoundError') return null;
    throw e;
  }
}

async function writeOpfsFile(dir, name, data) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(data);
  await w.close();
}

async function readOpfsFile(dir, name) {
  const fh = await dir.getFileHandle(name);
  return await fh.getFile();
}

export async function storageMode() {
  return (await opfsRoot()) ? 'opfs' : 'idb';
}

// ---------------- metadata ----------------

export function newId() {
  try {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  } catch {
    return Math.random().toString(36).slice(2, 14);
  }
}

export function buildMeta(book, sync) {
  const words = sync.words || [];
  return {
    id: book.id,
    title: book.title,
    author: book.author || '',
    language: book.language || 'en',
    kind: book.kind || 'synced',
    chapter_count: (book.chapters || []).length,
    duration_ms: sync.duration_ms || 0,
    total_words: words.length,
    timed_words: words.filter((w) => w.s != null).length,
    match_ratio: book.sync && book.sync.match_ratio != null ? book.sync.match_ratio : null,
    ignored_files: (book.sync && book.sync.ignored_files) || [],
    audio_names: (sync.audio_files || []).map((a) => a.orig_name || a.name),
    created_at: (book.sync && book.sync.created_at) || Date.now(),
  };
}

// ---------------- zip (de)serialization ----------------

export async function buildArtifactZip({ book, sync, audioFiles, cover, annotations }) {
  if (typeof JSZip === 'undefined') throw new Error('JSZip not loaded');
  const zip = new JSZip();
  zip.file('book.json', JSON.stringify(book));
  zip.file('sync.json', JSON.stringify(sync));
  const ann = annotations && Array.isArray(annotations.highlights) ? annotations : null;
  if (ann && ann.highlights.length) zip.file(ANNOTATIONS_FILE, JSON.stringify(ann));
  if (cover && cover.bytes) zip.file(cover.name, cover.bytes);
  for (const af of audioFiles) zip.file(af.name, af.data, { compression: 'STORE' });
  return await zip.generateAsync({ type: 'blob' });
}

// Rewrite book.json / sync.json / annotations.json inside an existing artifact zip without
// touching the audio entries (JSZip reuses their stored bytes, so this stays cheap).
async function rebuildZipWith(blob, { book, sync, annotations }) {
  const zip = await JSZip.loadAsync(blob);
  if (book) zip.file('book.json', JSON.stringify(book));
  if (sync) zip.file('sync.json', JSON.stringify(sync));
  if (annotations) {
    if (annotations.highlights && annotations.highlights.length) zip.file(ANNOTATIONS_FILE, JSON.stringify(annotations));
    else zip.remove(ANNOTATIONS_FILE);
  }
  return await zip.generateAsync({ type: 'blob' });
}

export async function saveArtifact({ book, sync, audioFiles, cover }) {
  if (!book.id) book.id = newId();
  const meta = buildMeta(book, sync);
  const mode = await storageMode();
  if (mode === 'opfs') {
    const root = await rabooksDir(true);
    const dir = await root.getDirectoryHandle(meta.id, { create: true });
    const adir = await dir.getDirectoryHandle('audio', { create: true });
    for (const af of audioFiles) {
      const base = af.name.split('/').pop();
      await writeOpfsFile(adir, base, af.data);
    }
    if (cover && cover.bytes) {
      meta.cover_name = cover.name;
      await writeOpfsFile(dir, cover.name, cover.bytes);
    }
    await writeOpfsFile(dir, 'book.json', JSON.stringify(book));
    await writeOpfsFile(dir, 'sync.json', JSON.stringify(sync));
    meta.size = (audioFiles.reduce((a, f) => a + (f.data.size || 0), 0));
    await writeOpfsFile(dir, 'meta.json', JSON.stringify(meta));
  } else {
    const zip = await buildArtifactZip({ book, sync, audioFiles, cover });
    meta.size = zip.size;
    await idbPut({ id: meta.id, meta, zip });
  }
  return meta;
}

export async function listLibrary() {
  const mode = await storageMode();
  const out = [];
  if (mode === 'opfs') {
    const root = await rabooksDir(false);
    if (!root) return out;
    for await (const [name, handle] of root.entries()) {
      if (handle.kind !== 'directory') continue;
      try {
        const f = await readOpfsFile(handle, 'meta.json');
        const meta = JSON.parse(await f.text());
        meta.id = name;
        out.push(meta);
      } catch { /* skip incomplete dirs */ }
    }
  } else {
    for (const rec of await idbAll()) out.push(rec.meta);
  }
  out.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
  return out;
}

export async function loadArtifact(id) {
  const mode = await storageMode();
  if (mode === 'opfs') {
    const root = await rabooksDir(false);
    const dir = await root.getDirectoryHandle(id);
    const meta = JSON.parse(await (await readOpfsFile(dir, 'meta.json')).text());
    const book = JSON.parse(await (await readOpfsFile(dir, 'book.json')).text());
    const sync = JSON.parse(await (await readOpfsFile(dir, 'sync.json')).text());
    book.id = id;
    let coverBlob = null;
    if (meta.cover_name) {
      try { coverBlob = await readOpfsFile(dir, meta.cover_name); } catch { /* ignore */ }
    }
    let annotations = emptyAnnotations();
    try {
      annotations = normalizeAnnotations(JSON.parse(await (await readOpfsFile(dir, ANNOTATIONS_FILE)).text()));
    } catch { /* no highlights yet (or older artifact) */ }
    const adir = await dir.getDirectoryHandle('audio');
    const audioFiles = [];
    for (const af of sync.audio_files || []) {
      const base = af.name.split('/').pop();
      const file = await readOpfsFile(adir, base);
      audioFiles.push({ name: af.name, file });
    }
    return { id, meta, book, sync, annotations, coverBlob, audioFiles, mode };
  }
  const rec = await idbGet(id);
  if (!rec) throw new Error('Artifact not found');
  const parsed = await parseArtifactZip(rec.zip, rec.meta);
  return { ...parsed, mode };
}

export async function parseArtifactZip(zipSource, knownMeta) {
  const zip = await JSZip.loadAsync(zipSource);
  const bookF = zip.file('book.json');
  const syncF = zip.file('sync.json');
  if (!bookF || !syncF) throw new Error('Not a valid .rabook artifact (missing book.json / sync.json)');
  const book = JSON.parse(await bookF.async('string'));
  const sync = JSON.parse(await syncF.async('string'));
  let annotations = emptyAnnotations();
  const annF = zip.file(ANNOTATIONS_FILE);
  if (annF) {
    try { annotations = normalizeAnnotations(JSON.parse(await annF.async('string'))); } catch { /* ignore corrupt */ }
  }
  let coverBlob = null;
  let coverName = null;
  for (const n of Object.keys(zip.files)) {
    if (/^cover\.[A-Za-z0-9]{1,5}$/.test(n)) {
      coverBlob = new Blob([await zip.file(n).async('uint8array')]);
      coverName = n;
      break;
    }
  }
  const audioFiles = [];
  for (const af of sync.audio_files || []) {
    const f = zip.file(af.name);
    if (!f) throw new Error('Artifact is missing audio file: ' + af.name);
    audioFiles.push({ name: af.name, file: new Blob([await f.async('uint8array')]) });
  }
  const meta = knownMeta || buildMeta(book, sync);
  return { id: meta.id, meta, book, sync, annotations, coverBlob, audioFiles };
}

export async function importArtifactBlob(blob, opts = {}) {
  const zip = await JSZip.loadAsync(blob);
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
  if (!names.includes('book.json') || !names.includes('sync.json')) {
    throw new Error('Not a valid .rabook artifact (missing book.json / sync.json)');
  }
  for (const n of names) {
    if (n.includes('..') || n.startsWith('/') || /\\/.test(n)) throw new Error('Unsafe path in artifact: ' + n);
  }
  const book = JSON.parse(await zip.file('book.json').async('string'));
  const sync = JSON.parse(await zip.file('sync.json').async('string'));
  if (!book.chapters || !book.chapters.length) throw new Error('Artifact has no chapters');
  for (const af of sync.audio_files || []) {
    if (!zip.file(af.name)) throw new Error('Artifact is missing audio file: ' + af.name);
  }
  // reader highlights & notes travel inside the artifact
  let annotations = emptyAnnotations();
  const annF = zip.file(ANNOTATIONS_FILE);
  if (annF) {
    try { annotations = normalizeAnnotations(JSON.parse(await annF.async('string'))); } catch { annotations = emptyAnnotations(); }
  }
  // import as a new id by default (avoids clobbering an existing library entry);
  // opts.keepId keeps the artifact's own id when it is free (pulling from the PC library)
  const wantId = String(book.id || '');
  let keep = false;
  if (opts && opts.keepId && /^[A-Za-z0-9_-]{4,64}$/.test(wantId)) {
    try {
      const existing = await listLibrary();
      keep = !existing.some((m) => m.id === wantId);
    } catch { keep = false; }
  }
  book.id = keep ? wantId : newId();
  if (!book.kind) book.kind = 'synced';
  const meta = buildMeta(book, sync);
  meta.highlights_count = annotations.highlights.length;
  if (annotations.updated_at) meta.annotations_updated_at = annotations.updated_at;
  const mode = await storageMode();
  if (mode === 'opfs') {
    const root = await rabooksDir(true);
    const dir = await root.getDirectoryHandle(meta.id, { create: true });
    const adir = await dir.getDirectoryHandle('audio', { create: true });
    let coverName = null;
    let audioSize = 0;
    for (const n of names) {
      if (n === 'book.json' || n === 'sync.json' || n === ANNOTATIONS_FILE) continue;
      const u8 = await zip.file(n).async('uint8array');
      if (n.startsWith('audio/')) {
        await writeOpfsFile(adir, n.split('/').pop(), u8);
        audioSize += u8.length;
      } else if (/^cover\./.test(n)) {
        coverName = n;
        await writeOpfsFile(dir, n, u8);
      }
    }
    if (coverName) meta.cover_name = coverName;
    meta.size = audioSize;
    await writeOpfsFile(dir, 'book.json', JSON.stringify(book));
    await writeOpfsFile(dir, 'sync.json', JSON.stringify(sync));
    if (annotations.highlights.length) await writeOpfsFile(dir, ANNOTATIONS_FILE, JSON.stringify(annotations));
    await writeOpfsFile(dir, 'meta.json', JSON.stringify(meta));
  } else {
    // IndexedDB keeps one zip blob per artifact: rewrite the JSON members inside the
    // original zip (new id in book.json + annotations.json) and store that.
    const zip2 = await rebuildZipWith(blob, { book, annotations });
    meta.size = zip2.size;
    await idbPut({ id: meta.id, meta, zip: zip2 });
  }
  return meta;
}

/** Persist the reader's highlights & notes into the stored artifact (OPFS file or IDB zip). */
export async function saveAnnotations(id, annotations) {
  const ann = normalizeAnnotations(annotations);
  ann.updated_at = Date.now();
  const mode = await storageMode();
  if (mode === 'opfs') {
    const root = await rabooksDir(false);
    if (!root) throw new Error('book storage not found');
    const dir = await root.getDirectoryHandle(id);
    await writeOpfsFile(dir, ANNOTATIONS_FILE, JSON.stringify(ann));
    let meta = null;
    try { meta = JSON.parse(await (await readOpfsFile(dir, 'meta.json')).text()); } catch { meta = { id }; }
    meta.highlights_count = ann.highlights.length;
    meta.annotations_updated_at = ann.updated_at;
    await writeOpfsFile(dir, 'meta.json', JSON.stringify(meta));
    return meta;
  }
  const rec = await idbGet(id);
  if (!rec) throw new Error('Artifact not found');
  const zip = await rebuildZipWith(rec.zip, { annotations: ann });
  const meta = { ...rec.meta, highlights_count: ann.highlights.length, annotations_updated_at: ann.updated_at, size: zip.size };
  await idbPut({ id, meta, zip });
  return meta;
}

export async function exportArtifact(id) {
  const art = await loadArtifact(id);
  return await buildArtifactZip({
    book: art.book,
    sync: art.sync,
    audioFiles: art.audioFiles.map((f) => ({ name: f.name, data: f.file })),
    cover: art.coverBlob ? { name: art.meta.cover_name || 'cover.jpg', bytes: new Uint8Array(await art.coverBlob.arrayBuffer()) } : null,
    annotations: art.annotations,
  });
}

export async function deleteArtifact(id) {
  const mode = await storageMode();
  if (mode === 'opfs') {
    const root = await rabooksDir(false);
    if (root) {
      try { await root.removeEntry(id, { recursive: true }); } catch { /* already gone */ }
    }
  } else {
    await idbDel(id);
  }
  try { localStorage.removeItem(PROG_PREFIX + id); } catch { /* ignore */ }
}

// ---------------- playback progress (per device) ----------------

export function loadProgress(id) {
  try {
    const raw = localStorage.getItem(PROG_PREFIX + id);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (typeof p.t === 'number' && isFinite(p.t)) return p;
    return null;
  } catch {
    return null;
  }
}

export function saveProgress(id, tMs, chapterIdx) {
  try {
    localStorage.setItem(PROG_PREFIX + id, JSON.stringify({ t: Math.round(tMs), chapter: chapterIdx, at: Date.now() }));
  } catch { /* ignore */ }
}


// ---------------- unfinished-job state (resume after reload) ----------------
// Layout (OPFS): jobs/<key>/meta.json  +  jobs/<key>/f<idx>.json = { durMs, chunks: {ci: [{t,s,e}...]} }

async function jobsDir(create = false) {
  const root = await opfsRoot();
  if (!root) return null;
  try {
    return await root.getDirectoryHandle('jobs', { create });
  } catch (e) {
    if (!create && e && e.name === 'NotFoundError') return null;
    throw e;
  }
}

async function jobDir(key, create = false) {
  const jd = await jobsDir(create);
  if (!jd) return null;
  try {
    return await jd.getDirectoryHandle(key, { create });
  } catch (e) {
    if (!create && e && e.name === 'NotFoundError') return null;
    throw e;
  }
}

export async function listJobMetas() {
  const out = [];
  try {
    const jd = await jobsDir(false);
    if (!jd) return out;
    for await (const [key, handle] of jd.entries()) {
      if (handle.kind !== 'directory') continue;
      try {
        const meta = JSON.parse(await (await readOpfsFile(handle, 'meta.json')).text());
        meta.key = key;
        out.push(meta);
      } catch { /* skip incomplete */ }
    }
  } catch { /* ignore */ }
  out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return out;
}

export async function loadJobMeta(key) {
  try {
    const d = await jobDir(key, false);
    if (!d) return null;
    return JSON.parse(await (await readOpfsFile(d, 'meta.json')).text());
  } catch {
    return null;
  }
}

export async function saveJobMetaText(key, json) {
  const d = await jobDir(key, true);
  if (!d) return;
  await writeOpfsFile(d, 'meta.json', json);
}

export async function loadJobFile(key, idx) {
  try {
    const d = await jobDir(key, false);
    if (!d) return null;
    return JSON.parse(await (await readOpfsFile(d, `f${idx}.json`)).text());
  } catch {
    return null;
  }
}

export async function saveJobFileText(key, idx, json) {
  const d = await jobDir(key, true);
  if (!d) return;
  await writeOpfsFile(d, `f${idx}.json`, json);
}

export async function deleteJob(key) {
  try {
    const jd = await jobsDir(false);
    if (jd) await jd.removeEntry(key, { recursive: true });
  } catch { /* ignore */ }
}
