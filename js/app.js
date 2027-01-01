// rabook — client-side EPUB + audiobook sync app. No backend: everything runs in this tab.

import { parseEpub } from './epub.js';
import {
  tokenize, normTok, buildNgramIndex, filePosition, alignMapping, timesFromMapping,
} from './align.js';
import { decodeAudioTo16k, fmtTime } from './audio.js';
import {
  MODELS, MAX_WORKERS, pickDevice, getPool, releasePool, autoPoolSize, ServerPool, checkServerHealth,
} from './whisper.js';
import { planChunks } from './chunk.js';
import {
  newId, saveArtifact, listLibrary, loadArtifact, importArtifactBlob, exportArtifact, deleteArtifact, loadProgress, storageMode,
  saveAnnotations, loadJobMeta, loadJobFile, saveJobMetaText, saveJobFileText, listJobMetas, deleteJob,
} from './artifact.js';
import { createPlayer } from './player.js';
import { initDownloadView } from './download.js';

const AUDIO_EXT = ['mp3', 'm4a', 'm4b', 'wav', 'flac', 'ogg', 'oga', 'opus', 'aac', 'webm', 'mp4'];

const state = {
  epubFile: null,
  audioFiles: [],
  running: false,
  player: null,
  library: [],
  serverBooks: [], // books in the PC server's shared library, not yet on this device
  device: null, // 'webgpu' | 'wasm' — client-mode probe result
};

const PREF_MODE = 'rabook.mode'; // 'client' | 'server'
const PREF_TIER = 'rabook.tier'; // 'auto' | '1' | '2' | '4' | '6' | '8'
let serverInfo = null; // /api/health payload when this host can transcribe
let serverCaps = null; // raw /api/health payload of the rabook server (null on static hosts)
let serverOrigin = false; // true when this page is served by serve.py (any API available)
let serverPool = null;
let localJobs = []; // sync jobs started in this tab (mirrored to the server when available)
let serverJobs = []; // jobs reported to /api/jobs by any device
let myJobReport = null; // report object of the currently running sync job

const $ = (id) => document.getElementById(id);

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function initials(title) {
  const ws = String(title).replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  if (!ws.length) return '?';
  return ((ws[0][0] || '') + (ws[1] ? ws[1][0] : '')).toUpperCase();
}
function safeFileName(name) {
  return String(name).replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80) || 'audio';
}
function extOf(name) {
  return (String(name).split('.').pop() || '').toLowerCase();
}

// ---------------- create panel ----------------

function renderFileChips() {
  const el = $('file-chips');
  const parts = [];
  if (state.epubFile) {
    parts.push(`<span class="chip file-chip epub"><b>EPUB</b> ${escapeHtml(state.epubFile.name)} <button data-rm="epub" aria-label="Remove">✕</button></span>`);
  }
  state.audioFiles.forEach((f, i) => {
    parts.push(`<span class="chip file-chip"><b>♪</b> ${escapeHtml(f.name)} <em>${(f.size / 1048576).toFixed(1)} MB</em> <button data-rm="audio" data-i="${i}" aria-label="Remove">✕</button></span>`);
  });
  el.innerHTML = parts.join('');
  $('start-btn').disabled = state.running || !state.epubFile || !state.audioFiles.length;
  const rb = $('reader-btn');
  if (rb) rb.disabled = state.running || !state.epubFile;
}

function classifyFiles(fileList) {
  const files = Array.from(fileList || []);
  let changed = false;
  for (const f of files) {
    const ext = extOf(f.name);
    if (ext === 'epub') {
      if (state.epubFile && state.epubFile.name !== f.name) setSummary(`Replaced EPUB: ${state.epubFile.name} → ${f.name}`, true);
      state.epubFile = f;
      changed = true;
    } else if (ext === 'rabook') {
      importArtifactFlow(f);
    } else if (AUDIO_EXT.includes(ext)) {
      if (!state.audioFiles.some((x) => x.name === f.name && x.size === f.size)) state.audioFiles.push(f);
      changed = true;
    } else {
      setError(`Ignored unsupported file: ${f.name}`);
    }
  }
  if (changed) renderFileChips();
}

function clearFiles() {
  state.epubFile = null;
  state.audioFiles = [];
  renderFileChips();
}

function setStage(text) {
  $('sync-stage').textContent = text;
}
function setBar(pct) {
  const bar = $('sync-bar');
  const fill = $('sync-bar-fill');
  if (pct == null) {
    bar.classList.add('indet');
    fill.style.width = '100%';
  } else {
    bar.classList.remove('indet');
    fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
  }
}
function setError(msg) {
  const el = $('sync-error');
  if (!msg) {
    el.hidden = true;
    el.textContent = '';
  } else {
    el.hidden = false;
    el.textContent = msg;
  }
}
// ---------------- processing mode + parallelism tier ----------------

function isLocalHost() {
  const h = location.hostname;
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function isMobileUA() {
  try { return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || ''); } catch { return false; }
}

function urlWorkersOverride() {
  try {
    const q = parseInt(new URLSearchParams(location.search).get('workers') || '', 10);
    if (q >= 1 && q <= MAX_WORKERS) return q;
  } catch { /* ignore */ }
  return 0;
}

function currentMode() {
  const sel = $('mode-select');
  return sel && sel.value === 'server' && serverInfo && serverInfo.transcribe ? 'server' : 'client';
}

function tierValue() {
  const sel = $('tier-select');
  return sel ? sel.value : 'auto';
}

function desiredClientSize() {
  const q = urlWorkersOverride(); // ?workers=N wins (benchmarks/tests)
  if (q) return q;
  const t = parseInt(tierValue(), 10);
  if (t >= 1 && t <= MAX_WORKERS) return t;
  return autoPoolSize();
}

function desiredServerSize() {
  const t = parseInt(tierValue(), 10);
  if (t >= 1 && t <= MAX_WORKERS) return t;
  const w = serverInfo && serverInfo.workers ? serverInfo.workers : 2;
  return Math.max(1, Math.min(16, w));
}

/** The pool for the next job: local Web Workers (this device) or the PC's server. */
function activePool() {
  if (currentMode() === 'server') {
    if (!serverPool) serverPool = new ServerPool(desiredServerSize());
    serverPool.setSize(desiredServerSize());
    return serverPool;
  }
  const pool = getPool();
  pool.setSize(desiredClientSize());
  return pool;
}

function updateDeviceNote(device) {
  const el = $('device-note');
  if (!el) return;
  if (device === 'webgpu' || device === 'wasm') state.device = device;
  if (currentMode() === 'server') {
    const w = (serverInfo && serverInfo.workers) || 1;
    const n = desiredServerSize();
    el.textContent = `Acceleration: server (${location.host}) — Whisper runs on this PC (${w} server worker${w === 1 ? '' : 's'}); ${n} chunk${n === 1 ? '' : 's'} in flight. This device only parses and plays.`;
    return;
  }
  const dev = state.device || 'wasm';
  const n = desiredClientSize();
  const t = parseInt(tierValue(), 10);
  const how = t >= 1
    ? `${n} parallel worker${n === 1 ? '' : 's'} (tier ${t})`
    : (urlWorkersOverride() ? `${n} parallel workers (URL override)` : `${n} parallel workers (auto)`);
  el.textContent = dev === 'webgpu'
    ? `Acceleration: WebGPU — ${how}, page stays responsive.`
    : `Acceleration: CPU (WASM) — slower; ${how}, page stays responsive. Use tiny.en / base.en.`;
}

function applyServerHealth() {
  const modeSel = $('mode-select');
  if (!modeSel) return;
  const srvOpt = modeSel.querySelector('option[value="server"]');
  const ok = !!(serverInfo && serverInfo.transcribe);
  if (srvOpt) {
    srvOpt.disabled = !ok;
    if (ok) {
      const w = serverInfo.workers || 1;
      srvOpt.textContent = `Server (${location.host}) — ${w} worker${w === 1 ? '' : 's'}`;
    } else if (serverInfo) {
      srvOpt.textContent = `Server — unavailable (${serverInfo.reason || 'no transcription backend'})`;
    } else {
      srvOpt.textContent = 'Server — not detected on this host';
    }
  }
  let saved = null;
  try { saved = localStorage.getItem(PREF_MODE); } catch { /* ignore */ }
  if (!ok) {
    if (modeSel.value === 'server') modeSel.value = 'client';
  } else if (saved === 'server') {
    modeSel.value = 'server'; // restore the user's saved choice once the server is confirmed
  } else if (!saved && !isLocalHost()) {
    // opened from a phone / another device via LAN or Tailscale: use this PC's server
    modeSel.value = 'server';
  }
  updateDeviceNote();
}
function setSummary(msg, warn) {
  const el = $('last-summary');
  el.hidden = !msg;
  el.textContent = msg || '';
  el.classList.toggle('warn', !!warn);
}

// Whisper word timestamps land LATE relative to the actual spoken onset by an
// engine+model specific constant (measured against the Kokoro ground-truth set via
// test_e2e.py "file offset adj"): client tiny.en +420 ms, client base.en +210 ms,
// server tiny.en +175 ms, server base.en ~0 ms. Subtracting the lead keeps the
// highlight on the syllable being spoken instead of trailing it. Unmeasured
// combos fall back to the nearest measured size for the same engine.
const TIMESTAMP_LEAD_MS = {
  client: { 'tiny.en': 420, tiny: 420, 'base.en': 210, base: 210, 'small.en': 150, small: 150 },
  server: { 'tiny.en': 175, tiny: 175, 'base.en': 0, base: 0, 'small.en': 0, small: 0 },
};
function timestampLeadMs(mode, mk) {
  const table = TIMESTAMP_LEAD_MS[mode] || {};
  const v = table[mk];
  return typeof v === 'number' ? v : 0;
}

function hashStr(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
// ETA for a running job from its chunk rate so far (empty until it has done some work)
function etaText(done, total, elapsedMs) {
  if (!(done > 0) || !(total > done) || !(elapsedMs > 0)) return '';
  return `ETA ${fmtDuration((elapsedMs / done) * (total - done))}`;
}

function fmtSize(n) {
  let v = Number(n) || 0;
  for (const u of ['B', 'KB', 'MB', 'GB']) {
    if (v < 1024 || u === 'GB') return u === 'B' ? `${Math.round(v)} B` : `${v.toFixed(1)} ${u}`;
    v /= 1024;
  }
  return `${n} B`;
}

function fileDurationMs(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const a = new Audio();
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { a.removeAttribute('src'); a.load(); } catch { /* ignore */ }
      URL.revokeObjectURL(url);
      resolve(v);
    };
    a.preload = 'metadata';
    a.onloadedmetadata = () => finish(isFinite(a.duration) ? a.duration * 1000 : 0);
    a.onerror = () => finish(0);
    setTimeout(() => finish(0), 8000);
    a.src = url;
  });
}

// ---------------- the sync pipeline ----------------

async function runSync() {
  if (state.running) return;
  setError('');
  if (!state.epubFile) return setError('Add one EPUB file');
  if (!state.audioFiles.length) return setError('Add at least one audio file');
  const modelKey = $('model-select').value;
  state.running = true;
  const wasRunning = true;
  $('start-btn').disabled = true;
  ['model-select', 'mode-select', 'tier-select'].forEach((id) => { const el = $(id); if (el) el.disabled = true; });
  $('sync-progress').hidden = false;
  $('elapsed').textContent = '0s';
  setBar(null);
  const t0 = Date.now();
  const timer = setInterval(() => { $('elapsed').textContent = Math.max(0, Math.round((Date.now() - t0) / 1000)) + 's'; }, 500);

  try {
    setStage('Reading EPUB');
    const parsed = await parseEpub(await state.epubFile.arrayBuffer());

    const src = [];
    const srcNorm = [];
    parsed.chapters.forEach((ch, ci) => {
      ch.blocks.forEach((blk, bi) => {
        for (const t of tokenize(blk.text)) {
          src.push({ w: t.w, c: ci, b: bi, o: t.o });
          srcNorm.push(normTok(t.w));
        }
      });
    });
    if (!src.length) throw new Error('EPUB has no readable text');

    const lang = (parsed.language || 'en').split(/[-_]/)[0].toLowerCase();
    let mk = modelKey;
    if (lang !== 'en' && mk.endsWith('.en')) mk = mk.replace('.en', '');
    if (lang === 'en' && !mk.endsWith('.en') && MODELS[mk + '.en']) mk = mk + '.en';

    // ---- transcribe: chunk at pauses, spread across a worker pool, resumable ----
    const pool = activePool();
    const mode = currentMode();
    const CHUNK = 240000;
    const jobKey = hashStr(`${state.epubFile.name}|${state.epubFile.size}|${mk}|${lang}|` +
      state.audioFiles.map((f) => `${f.name}:${f.size}`).sort().join(','));
    const estDurs = await Promise.all(state.audioFiles.map(fileDurationMs));
    const totalChunksEst = Math.max(1, estDurs.reduce((a, d) => a + Math.max(1, Math.ceil((d || CHUNK) / CHUNK)), 0));
    const savedMeta = await loadJobMeta(jobKey);
    const savedFiles = [];
    for (let i = 0; i < state.audioFiles.length; i++) savedFiles.push(savedMeta ? await loadJobFile(jobKey, i) : null);
    const jobMeta = {
      createdAt: (savedMeta && savedMeta.createdAt) || Date.now(),
      epubName: state.epubFile.name,
      audioNames: state.audioFiles.map((f) => f.name),
      model: mk,
      lang,
      total: totalChunksEst,
      done: 0,
    };
    // cross-device job tracking: report to serve.py (/api/jobs) + local UI mirror
    myJobReport = {
      id: jobKey, state: 'running', device: deviceLabel(), deviceId: deviceId(), mode,
      epubName: state.epubFile.name, audioCount: state.audioFiles.length,
      model: mk, lang, title: parsed.title, total: totalChunksEst, done: 0,
      stage: 'Transcribing', startedAt: Date.now(),
    };
    reportJob({});
    let completedChunks = 0;
    let resumedChunks = 0;
    let abortErr = null;
    let outstanding = 0;
    // keep only a small in-flight buffer above the pool size: each queued chunk is a
    // ~15 MB PCM slice (4 min @ 16 kHz float32), so large tiers (12-16+) would otherwise
    // hold hundreds of MB of slices on big pools.
    const limitQueued = pool.size + 2;
    const waiters = [];
    const notify = () => {
      while (waiters.length && outstanding < limitQueued) waiters.shift()();
    };
    const waitDrain = () => (outstanding < limitQueued ? Promise.resolve() : new Promise((r) => waiters.push(r)));
    const saveChains = state.audioFiles.map(() => Promise.resolve());
    let metaChain = Promise.resolve();
    let lastMetaSave = 0;
    const saveMeta = (force) => {
      jobMeta.done = completedChunks;
      if (!force && Date.now() - lastMetaSave < 1500) return metaChain;
      lastMetaSave = Date.now();
      const json = JSON.stringify(jobMeta);
      metaChain = metaChain.then(() => saveJobMetaText(jobKey, json)).catch(() => {});
      return metaChain;
    };
    const transcribeStart = performance.now();
    let modelPhase = 'idle'; // 'idle' | 'loading' | 'ready' (client mode: model download / init)
    let lastStagePost = 0;
    const progressUI = () => {
      const elapsed = performance.now() - transcribeStart;
      const pct = Math.min(99, Math.round((completedChunks / totalChunksEst) * 100));
      let eta = '';
      if (completedChunks > 0 && completedChunks < totalChunksEst) {
        const per = elapsed / completedChunks;
        eta = ` · ETA ${fmtDuration(per * (totalChunksEst - completedChunks))}`;
      }
      let note = '';
      if (completedChunks === 0) {
        if (modelPhase === 'loading') return; // the model-loading progress owns the stage text
        if (modelPhase === 'ready') note = ' · model loaded — transcribing first chunk…';
        else note = mode === 'server' ? ' · waiting for the server (first chunk loads the model on the PC)…' : ' · first chunk in progress…';
      }
      setStage(`Transcribing — ${pct}% (${completedChunks}/${totalChunksEst} chunks)${eta}${note}`);
      setBar(pct);
      reportJob({ state: 'running', done: completedChunks, total: totalChunksEst, stage: 'Transcribing' });
    };
    const onModelProgress = (info) => {
      if (!info) return;
      if (info.status === 'ready') {
        // worker finished loading/compiling the model and is now transcribing
        modelPhase = 'ready';
        progressUI();
        return;
      }
      if (info.status === 'progress' && info.total) {
        modelPhase = 'loading';
        const pct = Math.min(100, Math.round((100 * info.loaded) / info.total));
        setStage(`Loading model ${mk} — ${pct}% (${info.file || ''})${pct >= 100 ? ' · preparing (compiling on GPU/CPU)…' : ''}`);
        if (Date.now() - lastStagePost > 800) {
          lastStagePost = Date.now();
          reportJob({ state: 'running', stage: `Loading model ${mk} — ${pct}%` });
        }
      } else if ((info.status === 'initiate' || info.status === 'download') && info.file) {
        modelPhase = 'loading';
        setStage(`Loading model ${mk} — ${info.status === 'initiate' ? 'fetching' : 'downloading'} ${info.file}…`);
      }
    };
    saveMeta(true);

    const fileStates = [];
    const chunkPromises = [];
    for (let i = 0; i < state.audioFiles.length; i++) {
      if (abortErr) break;
      const f = state.audioFiles[i];
      setStage(`Decoding audio ${i + 1}/${state.audioFiles.length}: ${f.name}`);
      setBar(Math.round((i / state.audioFiles.length) * 100));
      const { pcm, durationMs } = await decodeAudioTo16k(await f.arrayBuffer());
      const plan = planChunks(pcm);
      const saved = savedFiles[i];
      const fileState = { durMs: durationMs, chunks: { ...((saved && saved.chunks) || {}) } };
      fileStates.push(fileState);
      let got = 0;
      for (let ci = 0; ci < plan.length; ci++) {
        if (fileState.chunks[ci]) {
          completedChunks++;
          resumedChunks++;
          got++;
        }
      }
      if (got > 0) saveMeta(true);
      progressUI();
      for (let ci = 0; ci < plan.length; ci++) {
        if (fileState.chunks[ci]) continue;
        await waitDrain();
        if (abortErr) break;
        const c = plan[ci];
        const slice = pcm.slice(Math.floor((c.startMs / 1000) * 16000), Math.floor((c.endMs / 1000) * 16000));
        outstanding++;
        const p = pool.submit(slice, mk, lang, {
          onProgress: onModelProgress,
          onDevice: (device) => {
            if (device !== 'server') state.device = device;
            updateDeviceNote();
          },
        }).then(async (words) => {
          outstanding--;
          const norm = words
            .map((w) => ({ t: normTok(w.raw), s: w.s + c.startMs, e: w.e + c.startMs }))
            .filter((x) => x.t);
          fileState.chunks[ci] = norm;
          completedChunks++;
          const json = JSON.stringify(fileState);
          saveChains[i] = saveChains[i].then(() => saveJobFileText(jobKey, i, json)).catch(() => {});
          // Persist BEFORE showing the new chunk count: a reload right after seeing
          // progress must never lose the finished chunk.
          await saveChains[i];
          await saveMeta(true);
          notify();
          progressUI();
        }).catch((err) => {
          outstanding--;
          if (!abortErr) abortErr = err || new Error('Transcription failed');
          notify();
          throw err;
        });
        p.catch(() => {});
        chunkPromises.push(p);
      }
    }
    await Promise.allSettled(chunkPromises);
    await Promise.all(saveChains);
    saveMeta(true);
    await metaChain;
    if (abortErr) throw abortErr;

    // assemble per-file transcripts from chunk results (timeline order)
    const infos = [];
    for (let i = 0; i < state.audioFiles.length; i++) {
      const f = state.audioFiles[i];
      const st = fileStates[i];
      if (!st) continue;
      const asr = [];
      const keys = Object.keys(st.chunks).map(Number).sort((a, b) => a - b);
      for (const ci of keys) for (const w of st.chunks[ci]) asr.push(w);
      infos.push({ file: f, origName: f.name, durMs: st.durMs, asr, size: f.size });
    }
    window.__lastRunInfo = {
      jobKey, resumedChunks, totalChunks: completedChunks,
      elapsedMs: Math.round(performance.now() - transcribeStart),
      mode, workers: pool.size,
    };

    // ---- figure out the order of the audio files by their content ----
    reportJob({ state: 'running', stage: 'Ordering' });
    setStage('Ordering audio files by content');
    setBar(null);
    const index = buildNgramIndex(srcNorm, 4, 12);
    const matched = [];
    const ignored = [];
    for (const inf of infos) {
      const pos = filePosition(inf.asr.map((x) => x.t), srcNorm, index, { n: 4 });
      if (pos && pos.matched >= 8) {
        inf.position = pos.medianSrc;
        inf.matched = pos.matched;
        matched.push(inf);
      } else {
        ignored.push(inf);
      }
    }
    if (!matched.length) throw new Error('None of the audio files matched the EPUB text — wrong book or language?');
    matched.sort((a, b) => a.position - b.position);

    // ---- global transcript stream with time offsets ----
    let offset = 0;
    const asrAll = [];
    const audioEntries = [];
    const pad = (n) => String(n).padStart(2, '0');
    matched.forEach((inf, k) => {
      audioEntries.push({
        name: `audio/${pad(k)}_${safeFileName(inf.origName)}`,
        orig_name: inf.origName,
        start_ms: Math.round(offset),
        dur_ms: Math.round(inf.durMs),
        size: inf.size,
      });
      for (const t of inf.asr) asrAll.push({ t: t.t, s: t.s + offset, e: t.e + offset });
      offset += inf.durMs;
    });
    const totalMs = offset;

    // ---- align ASR tokens to the EPUB text ----
    reportJob({ state: 'running', stage: 'Aligning' });
    setStage('Aligning words to the text');
    await new Promise((r) => setTimeout(r, 20));
    const mapping = alignMapping(asrAll.map((x) => x.t), srcNorm);
    const times = timesFromMapping(mapping, asrAll, src);
    const lead = timestampLeadMs(mode, mk);
    if (lead > 0) {
      for (const t of times) {
        t[0] = Math.max(0, t[0] - lead);
        t[1] = Math.max(t[0], t[1] - lead);
      }
    }

    const nCh = parsed.chapters.length;
    const chMatched = new Array(nCh).fill(0);
    const chFirst = new Array(nCh).fill(null);
    for (let i = 0; i < src.length; i++) {
      if (mapping[i] >= 0) {
        const c = src[i].c;
        chMatched[c]++;
        const s = times[i][0];
        if (chFirst[c] === null || s < chFirst[c]) chFirst[c] = s;
      }
    }
    const matchedIdx = [];
    for (let ci = 0; ci < nCh; ci++) if (chMatched[ci] > 0) matchedIdx.push(ci);
    if (!matchedIdx.length) throw new Error('Transcript found in audio, but nothing aligned to the EPUB text');
    const LEAD = 350;
    const ranges = new Map();
    matchedIdx.forEach((ci, k) => {
      let start = Math.max(0, chFirst[ci] - LEAD);
      if (k > 0) start = Math.max(start, ranges.get(matchedIdx[k - 1]).start_ms + 1);
      ranges.set(ci, { idx: ci, start_ms: Math.round(start), end_ms: 0 });
    });
    matchedIdx.forEach((ci, k) => {
      const r = ranges.get(ci);
      r.end_ms = k + 1 < matchedIdx.length ? ranges.get(matchedIdx[k + 1]).start_ms : Math.round(Math.max(totalMs, r.start_ms + 1));
    });

    const words = src.map((s, i) => {
      const timed = chMatched[s.c] > 0;
      return {
        w: s.w,
        s: timed ? Math.round(times[i][0]) : null,
        e: timed ? Math.round(times[i][1]) : null,
        c: s.c,
        b: s.b,
        o: s.o,
      };
    });
    const totalMatched = chMatched.reduce((a, b) => a + b, 0);
    const matchRatio = +(totalMatched / Math.max(1, src.length)).toFixed(4);

    const bookId = newId();
    const sync = {
      version: 1,
      duration_ms: Math.round(totalMs),
      audio_files: audioEntries,
      chapters: parsed.chapters.map((_, ci) => {
        const r = ranges.get(ci);
        return r ? { idx: ci, start_ms: r.start_ms, end_ms: r.end_ms } : { idx: ci, start_ms: null, end_ms: null };
      }),
      words,
    };
    const book = {
      id: bookId,
      title: parsed.title,
      author: parsed.author,
      language: parsed.language,
      kind: 'synced',
      chapters: parsed.chapters,
      toc: parsed.toc || [], // EPUB's own TOC (hierarchy + labels) for the reader's chapter tab
      sync: {
        created_at: Date.now(),
        model: mk,
        timestamp_lead_ms: lead,
        epub_name: state.epubFile.name,
        audio_order: matched.map((m) => m.origName),
        original_order: state.audioFiles.map((f) => f.name),
        ignored_files: ignored.map((g) => g.origName),
        matched_words: totalMatched,
        total_words: src.length,
        match_ratio: matchRatio,
      },
    };

    reportJob({ state: 'running', stage: 'Saving' });
    setStage('Saving artifact on this device');
    setBar(90);
    const audioForArtifact = matched.map((inf, k) => ({ name: audioEntries[k].name, data: inf.file }));
    const meta = await saveArtifact({ book, sync, audioFiles: audioForArtifact, cover: parsed.cover });
    window.__lastBuild = { book, sync, meta };
    reportJob({
      state: 'done', stage: 'Done', done: totalChunksEst, title: book.title, bookId: meta.id,
      elapsedMs: Math.round(performance.now() - transcribeStart),
    });
    await deleteJob(jobKey).catch(() => {});

    // publish to the shared PC library (only when this page is served by serve.py);
    // on the PC itself (loopback) wait for it so the summary can report it; from other
    // devices (phone over Tailscale) upload in the background without delaying the UI.
    const pub = publishToServer(meta);
    let published = false;
    if (isLocalHost()) published = await pub;
    else pub.catch(() => {});
    if (window.__lastRunInfo) window.__lastRunInfo.published = published;

    const parts = [];
    parts.push(`“${book.title}” synced — ${Math.round(matchRatio * 100)}% of words aligned`);
    if (published) parts.push('saved to PC library');
    if (window.__lastRunInfo && window.__lastRunInfo.resumedChunks) parts.push(`resumed ${window.__lastRunInfo.resumedChunks} saved chunk(s)`);
    if (state.audioFiles.length > 1) {
      const reordered = matched.map((m) => m.origName).join(' → ');
      parts.push(`audio order (by content, not filename): ${reordered}`);
    }
    if (ignored.length) parts.push(`ignored (no match): ${ignored.map((g) => g.origName).join(', ')}`);
    setSummary(parts.join(' · '));
    setStage('Done');
    setBar(100);
    clearFiles();
    await refreshLibrary();
    await openBook(meta.id);
  } catch (e) {
    console.error(e);
    setError(e && e.message ? e.message : String(e));
    setStage('Failed');
    reportJob({ state: 'error', stage: 'Failed', error: e && e.message ? e.message : String(e) });
  } finally {
    clearInterval(timer);
    state.running = false;
    // Free the worker pool's model copies / WebGPU buffers as soon as the job ends
    // (success or failure) — idle workers otherwise pin ~1-1.5 GB VRAM each.
    releasePool();
    myJobReport = null;
    ['model-select', 'mode-select', 'tier-select'].forEach((id) => { const el = $(id); if (el) el.disabled = false; });
    renderFileChips();
  }
}

// ---------------- library ----------------

async function refreshLibrary() {
  let items = [];
  try {
    items = await listLibrary();
  } catch (e) {
    console.error(e);
  }
  state.library = items;
  const list = $('library-list');
  $('library-empty').hidden = items.length > 0;
  list.innerHTML = items.map((m) => {
    const prog = loadProgress(m.id);
    const dur = fmtTime(m.duration_ms || 0);
    const pos = prog && prog.t ? fmtTime(prog.t) : null;
    const isText = m.kind === 'text';
    const sub = [m.author || 'Unknown author', `${m.chapter_count} ch`];
    if (!isText) sub.push(dur);
    const metaBits = [];
    if (isText) {
      metaBits.push('Text edition — no audio');
    } else {
      if (m.match_ratio != null) metaBits.push(`${Math.round(m.match_ratio * 100)}% aligned`);
      metaBits.push(`${m.audio_names.length} audio file${m.audio_names.length > 1 ? 's' : ''}`);
    }
    if (m.highlights_count) metaBits.push(`${m.highlights_count} highlight${m.highlights_count === 1 ? '' : 's'}`);
    if (m.ignored_files && m.ignored_files.length) metaBits.push(`${m.ignored_files.length} ignored`);
    const metaTitle = isText ? 'Text-only reader made from an EPUB (no narration)' : `Audio order (by content): ${m.audio_names.join(' → ')}`;
    return `<div class="book-card" data-id="${escapeHtml(m.id)}">
      <div class="book-cover ph">${escapeHtml(initials(m.title))}</div>
      <div class="book-info">
        <div class="book-title">${escapeHtml(m.title)}</div>
        <div class="book-author">${escapeHtml(sub.join(' · '))}${pos ? ` · at ${pos}` : ''}</div>
        <div class="book-meta" title="${escapeHtml(metaTitle)}">${escapeHtml(metaBits.join(' · '))}</div>
      </div>
      <div class="card-actions">
        <button class="mini-btn" data-act="publish" title="Publish to the PC library (share with your other devices)" aria-label="Publish to PC library">⇧</button>
        <button class="mini-btn" data-act="export" title="Export .rabook artifact" aria-label="Export artifact">⤓</button>
        <button class="mini-btn" data-act="delete" title="Delete from device" aria-label="Delete">✕</button>
      </div>
    </div>`;
  }).join('');
  await refreshServerBooks(items);
  await refreshResumeList();
  renderFileChips();
  refreshJobs();
}

// ---------------- shared PC library (serve.py /api/books) ----------------

/** Upload this device's synced artifact to the PC server's shared library. */
async function publishToServer(meta) {
  try {
    const blob = await exportArtifact(meta.id);
    const r = await fetch('/api/books', {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: blob,
    });
    if (!r.ok) return false;
    const j = await r.json().catch(() => null);
    return !!(j && j.ok);
  } catch {
    return false;
  }
}

/** Publish an existing local book to the PC library (⇧ button on local cards). */
async function publishBook(id) {
  try {
    setError('');
    const meta = state.library.find((m) => m.id === id);
    setSummary(`Publishing “${meta ? meta.title : id}” to the PC library…`, false);
    const ok = await publishToServer({ id });
    if (!ok) throw new Error('the PC server did not accept it (is this page served by serve.py?)');
    setSummary(`Published “${meta ? meta.title : id}” to the PC library — your other devices can now see it.`);
  } catch (e) {
    console.error(e);
    setError('Could not publish: ' + (e && e.message ? e.message : e));
    setSummary('');
  }
  await refreshLibrary();
}

/** Books synced on this PC (stored on the server) but not yet downloaded to this device. */
async function refreshServerBooks(localItems) {
  const sec = $('server-section');
  const list = $('server-list');
  if (!sec || !list) return;
  let books = [];
  try {
    const r = await fetch('/api/books', { cache: 'no-store' });
    if (r.ok) {
      const j = await r.json();
      if (j && j.ok && Array.isArray(j.books)) books = j.books;
    }
  } catch { books = []; }
  const have = new Set((localItems || []).map((m) => m.id));
  state.serverBooks = books.filter((b) => b && b.id && !have.has(b.id));
  if (!state.serverBooks.length) {
    sec.hidden = true;
    list.innerHTML = '';
    return;
  }
  sec.hidden = false;
  list.innerHTML = state.serverBooks.map((b) => {
    const isText = b.kind === 'text';
    const dur = fmtTime(b.duration_ms || 0);
    const subParts = [b.author || 'Unknown author', `${b.chapter_count || 0} ch`];
    if (!isText) subParts.push(dur);
    subParts.push(fmtSize(b.size || 0));
    const sub = subParts.join(' · ');
    const bits = [];
    if (isText) {
      bits.push('text edition (EPUB only)');
    } else {
      if (b.match_ratio != null) bits.push(`${Math.round(b.match_ratio * 100)}% aligned`);
      if (b.model) bits.push(b.model);
    }
    if (b.highlights_count) bits.push(`${b.highlights_count} highlight${b.highlights_count === 1 ? '' : 's'}`);
    bits.push('on this PC');
    const fname = (safeFileName(b.title || b.id)).slice(0, 60) + '.rabook';
    return `<div class="book-card srv-card" data-id="${escapeHtml(b.id)}">
      <div class="book-cover ph">${escapeHtml(initials(b.title || '?'))}</div>
      <div class="book-info">
        <div class="book-title">${escapeHtml(b.title || 'Untitled')}</div>
        <div class="book-author">${escapeHtml(sub)}</div>
        <div class="book-meta">${escapeHtml(bits.join(' · '))}</div>
      </div>
      <div class="card-actions">
        <button class="mini-btn" data-act="pull" title="Download to this device" aria-label="Download to this device">⇩</button>
        <a class="mini-btn" data-act="file" href="/api/books/${encodeURIComponent(b.id)}/rabook?download=1" download="${escapeHtml(fname)}" title="Download .rabook file" aria-label="Download .rabook file">⤓</a>
        <button class="mini-btn" data-act="srv-del" title="Remove from the PC library" aria-label="Remove from the PC library">✕</button>
      </div>
    </div>`;
  }).join('');
}

async function pullServerBook(id) {
  try {
    setError('');
    const b = state.serverBooks.find((x) => x.id === id);
    setSummary(`Downloading “${b ? b.title : id}” from your PC…`, false);
    const r = await fetch(`/api/books/${encodeURIComponent(id)}/rabook`);
    if (!r.ok) {
      let msg = `HTTP ${r.status}`;
      try { const j = await r.json(); if (j && j.error) msg = j.error; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const blob = await r.blob();
    const meta = await importArtifactBlob(blob, { keepId: true });
    setSummary(`Saved “${meta.title}” to this device.`);
    await refreshLibrary();
    await openBook(meta.id);
  } catch (e) {
    console.error(e);
    setError('Could not download from PC: ' + (e && e.message ? e.message : e));
    setSummary('');
  }
}

async function deleteServerBook(id) {
  const b = state.serverBooks.find((x) => x.id === id);
  if (!confirm(`Remove “${b ? b.title : id}” from the PC library? Copies already downloaded to devices are kept.`)) return;
  try {
    setError('');
    const r = await fetch(`/api/books/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || `HTTP ${r.status}`);
    setSummary(`Removed “${b ? b.title : id}” from the PC library.`);
  } catch (e) {
    console.error(e);
    setError('Could not remove from PC library: ' + (e && e.message ? e.message : e));
  }
  await refreshLibrary();
}

// ---------------- sync job tracker (all devices, survives app close/reopen) ----------------

function deviceId() {
  try {
    let id = localStorage.getItem('rabook.deviceId');
    if (!id) {
      id = 'd' + Math.random().toString(16).slice(2, 10);
      localStorage.setItem('rabook.deviceId', id);
    }
    return id;
  } catch {
    return 'd0';
  }
}

function deviceLabel() {
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  let os = 'PC';
  if (/Android/i.test(ua)) os = 'Android device';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iPhone/iPad';
  else if (/Windows/i.test(ua)) os = 'Windows PC';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'Mac';
  else if (/Linux/i.test(ua)) os = 'Linux PC';
  let br = '';
  if (/Edg\//i.test(ua)) br = 'Edge';
  else if (/OPR\//i.test(ua)) br = 'Opera';
  else if (/Chrome\//i.test(ua)) br = 'Chrome';
  else if (/Firefox\//i.test(ua)) br = 'Firefox';
  else if (/Safari\//i.test(ua)) br = 'Safari';
  return br ? `${os} · ${br}` : os;
}

/** Local job list persisted in localStorage — shown even on static hosts / after reopening the app. */
function loadLocalJobs() {
  try {
    const raw = localStorage.getItem('rabook.localJobs');
    const arr = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(arr)) return [];
    const out = arr
      .filter((j) => j && j.id)
      .map((j) => (j.state === 'running'
        ? { ...j, state: 'stopped', stage: 'Stopped', finishedAt: j.finishedAt || j.updatedAt || Date.now() }
        : j));
    return out.slice(-20);
  } catch {
    return [];
  }
}

function persistLocalJobs() {
  try { localStorage.setItem('rabook.localJobs', JSON.stringify(localJobs.slice(-20))); } catch { /* ignore */ }
}

/** Publish the running job's state to the UI and (when served by serve.py) to /api/jobs. */
function reportJob(patch) {
  if (!myJobReport) return;
  if (patch) Object.assign(myJobReport, patch);
  myJobReport.updatedAt = Date.now();
  const copy = { ...myJobReport };
  const idx = localJobs.findIndex((j) => j.id === copy.id);
  if (idx >= 0) localJobs[idx] = copy;
  else localJobs.push(copy);
  if (localJobs.length > 20) localJobs = localJobs.slice(-20);
  persistLocalJobs();
  renderJobs();
  if (serverOrigin) {
    fetch('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(copy),
    }).catch(() => {});
  }
}

async function refreshJobs() {
  if (serverOrigin) {
    try {
      const r = await fetch('/api/jobs', { cache: 'no-store' });
      if (r.ok) {
        const j = await r.json();
        if (j && j.ok && Array.isArray(j.jobs)) serverJobs = j.jobs;
      }
    } catch { /* ignore */ }
  }
  renderJobs();
}

function fmtAgo(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 3) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function renderJobs() {
  const sec = $('jobs-section');
  const list = $('jobs-list');
  const note = $('jobs-note');
  if (!sec || !list) return;
  const map = new Map();
  for (const j of localJobs) if (j && j.id) map.set(j.id, j);
  // merge server copies; for the same job keep whichever report is newer (local "done" must not
  // be overwritten by a slightly older "running" snapshot from the last poll)
  for (const j of serverJobs) {
    if (!j || !j.id) continue;
    const cur = map.get(j.id);
    map.set(j.id, !cur || (j.updatedAt || 0) > (cur.updatedAt || 0) ? j : cur);
  }
  const jobs = [...map.values()];
  jobs.sort((a, b) => {
    const ra = a.state === 'running' ? 0 : 1;
    const rb = b.state === 'running' ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return (b.finishedAt || b.startedAt || 0) - (a.finishedAt || a.startedAt || 0);
  });
  const shown = jobs.slice(0, 12);
  if (!shown.length) {
    sec.hidden = true;
    list.innerHTML = '';
    return;
  }
  sec.hidden = false;
  if (note) {
    note.textContent = serverOrigin
      ? 'all devices using this server · kept after closing the app'
      : 'this device only (static reader) · kept after closing the app';
  }
  const now = Date.now();
  const me = deviceId();
  list.innerHTML = shown.map((j) => {
    const total = j.total || 0;
    const done = j.done || 0;
    const running = j.state === 'running';
    const pct = j.state === 'done' ? 100 : (total ? Math.min(99, Math.round((done / total) * 100)) : 0);
    const kind = j.state === 'error' ? 'error'
      : (j.state === 'done' || j.state === 'stale' || j.state === 'stopped') ? j.state : 'running';
    const badgeTxt = kind === 'error' ? 'failed' : kind;
    const title = j.title || j.epubName || j.id;
    const own = !!(j.deviceId && j.deviceId === me);
    const bits = [j.mode === 'tts' ? 'TTS narration (PC)' : (j.mode === 'server' ? 'Server (this PC)' : 'This device')];
    if (j.model) bits.push(j.model);
    if (j.epubName) bits.push(`${j.epubName}${j.audioCount ? ` + ${j.audioCount} audio file${j.audioCount === 1 ? '' : 's'}` : ''}`);
    let sub;
    if (running) {
      const elapsed = j.startedAt ? Math.max(0, now - j.startedAt) : 0;
      const since = j.startedAt ? fmtDuration(elapsed) : '';
      const eta = total ? etaText(done, total, elapsed) : '';
      sub = `${j.stage || 'Running'} — ${total ? `${pct}% (${done}/${total} chunks)` : 'starting…'}${eta ? ` · ${eta}` : ''}${since ? ` · running ${since}` : ''}`;
    } else if (kind === 'done') {
      sub = `Done — ${total || done} chunk${(total || done) === 1 ? '' : 's'}${j.elapsedMs ? ` in ${fmtDuration(j.elapsedMs)}` : ''}`;
    } else if (kind === 'error') {
      sub = `Failed: ${j.error || 'unknown error'}`;
    } else if (kind === 'stopped') {
      sub = `Stopped when the app closed — ${done}/${total || '?'} chunks done. Drop the same EPUB + audio files and press Start sync to resume.`;
    } else {
      sub = `No update for a while — device likely closed — ${done}/${total || '?'} chunks done. Drop the same files and press Start sync to resume.`;
    }
    const ago = fmtAgo(now - (j.finishedAt || j.updatedAt || j.startedAt || now));
    return `<div class="job-card ${running ? 'running' : kind}${own ? ' own' : ''}" data-jid="${escapeHtml(j.id)}">
      <div class="job-head">
        <span class="job-badge ${kind}">${badgeTxt}</span>
        <span class="job-title">${escapeHtml(title)}</span>
        <span class="job-device">${escapeHtml(j.device || 'unknown device')}${own ? ' · this device' : ''}</span>
        ${running ? '' : '<button class="mini-btn" data-job-x title="Dismiss" aria-label="Dismiss">✕</button>'}
      </div>
      <div class="job-meta">${escapeHtml(bits.join(' · '))}</div>
      <div class="bar${running && !total ? ' indet' : ''}"><i style="width:${pct}%"></i></div>
      <div class="job-sub"><span>${escapeHtml(sub)}</span><span class="job-ago">${escapeHtml(ago)}</span></div>
    </div>`;
  }).join('');
}

async function dismissJob(id) {
  localJobs = localJobs.filter((j) => j.id !== id);
  persistLocalJobs();
  if (serverOrigin) {
    try { await fetch(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }); } catch { /* ignore */ }
  }
  await refreshJobs();
}

async function refreshResumeList() {
  const el = $('resume-list');
  if (!el) return;
  let jobs = [];
  try { jobs = await listJobMetas(); } catch { jobs = []; }
  if (!jobs.length) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.hidden = false;
  el.innerHTML = jobs.map((j) => {
    const pct = j.total ? Math.round((j.done / j.total) * 100) : 0;
    const n = (j.audioNames || []).length;
    return `<div class="resume-card" data-key="${escapeHtml(j.key || '')}">
      <div class="resume-text"><b>Unfinished sync:</b> ${escapeHtml(j.epubName || 'EPUB')} + ${n} audio file${n === 1 ? '' : 's'} — ${pct}% transcribed (${j.done || 0}/${j.total || 0} chunks).
      <span class="resume-hint">Drop the same EPUB + audio files above and press Start sync — finished chunks are kept and skipped.</span></div>
      <button class="mini-btn" data-dismiss title="Discard saved progress">✕</button>
    </div>`;
  }).join('');
}

function showView(view) {
  $('library-view').hidden = view !== 'library';
  $('download-view').hidden = view !== 'download';
  $('player-root').hidden = view !== 'player';
  document.body.dataset.view = view;
}

// Highlights & notes are saved into the book's artifact (annotations.json inside the
// .rabook). Writes are serialised through one promise chain so rapid note edits can't race.
let annotSaveChain = Promise.resolve();

function persistAnnotations(id, ann) {
  annotSaveChain = annotSaveChain.then(async () => {
    try {
      await saveAnnotations(id, ann);
    } catch (e) {
      console.error(e);
      setError('Could not save highlights/notes into the .rabook: ' + (e && e.message ? e.message : e));
    }
  });
  return annotSaveChain;
}

async function openBook(id) {
  try {
    const art = await loadArtifact(id);
    showView('player');
    state.player = createPlayer($('player-root'), art, {
      onBack: async () => {
        state.player = null;
        showView('library');
        await annotSaveChain;
        await refreshLibrary();
      },
      onAnnotationsChange: (ann) => persistAnnotations(id, ann),
    });
  } catch (e) {
    console.error(e);
    setError('Could not open artifact: ' + (e && e.message ? e.message : e));
    showView('library');
  }
}

async function exportBook(id) {
  try {
    setError('');
    const meta = state.library.find((m) => m.id === id);
    const blob = await exportArtifact(id);
    const a = document.createElement('a');
    const name = ((meta && meta.title) || 'book').replace(/[^A-Za-z0-9._ -]+/g, '').trim().slice(0, 60) || 'book';
    a.href = URL.createObjectURL(blob);
    a.download = name + '.rabook';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    if (meta) setSummary(`Exported ${name}.rabook (${(blob.size / 1048576).toFixed(1)} MB) — load it on any device via “Import .rabook”.`);
  } catch (e) {
    console.error(e);
    setError('Export failed: ' + (e && e.message ? e.message : e));
  }
}

async function deleteBook(id) {
  const meta = state.library.find((m) => m.id === id);
  if (!confirm(`Delete “${(meta && meta.title) || 'this book'}” and its audio from this device?`)) return;
  await deleteArtifact(id);
  await refreshLibrary();
}

async function importArtifactFlow(file) {
  try {
    setError('');
    setSummary(`Importing ${file.name}…`, false);
    const meta = await importArtifactBlob(file);
    await refreshLibrary();
    setSummary(`Imported “${meta.title}” (${meta.chapter_count} chapters, ${fmtTime(meta.duration_ms)}).`);
    await openBook(meta.id);
  } catch (e) {
    console.error(e);
    setError('Import failed: ' + (e && e.message ? e.message : e));
    setSummary('');
  }
}

// ---------------- EPUB-only reader (server feature): EPUB -> text-only .rabook ----------------
// Hands just the EPUB to serve.py (/api/epub-to-rabook): the PC parses it (epub_reader.py),
// stores a text-only .rabook (no audio) in the PC library and returns the zip, which is
// imported on this device and opened in the reader.

async function runEpubReader() {
  if (state.running) return;
  const file = state.epubFile;
  if (!file) return;
  setError('');
  setSummary(`Turning “${file.name}” into a text-only reader on your PC…`, false);
  state.running = true;
  renderFileChips();
  try {
    const r = await fetch('/api/epub-to-rabook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/epub+zip' },
      body: file,
    });
    if (!r.ok) {
      let msg = `HTTP ${r.status}`;
      try { const j = await r.json(); if (j && j.error) msg = j.error; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const blob = await r.blob();
    const meta = await importArtifactBlob(blob, { keepId: true });
    window.__lastReaderInfo = { id: meta.id, title: meta.title, chapters: meta.chapter_count, size: blob.size };
    setSummary(`Reader ready: “${meta.title}” — ${meta.chapter_count} chapters, text-only .rabook saved on this device and in the PC library.`);
    clearFiles();
    await refreshLibrary();
    await openBook(meta.id);
  } catch (e) {
    console.error(e);
    setError('Could not build the reader: ' + (e && e.message ? e.message : e));
    setSummary('');
  } finally {
    state.running = false;
    renderFileChips();
  }
}

// ---------------- EPUB → narrated book (server TTS): EPUB -> Kokoro narration -> .rabook ----------------
// Hands just the EPUB to serve.py (/api/tts-rabook?voice=…): the PC narrates every chapter with
// Kokoro TTS (native word timings), builds a synced .rabook with audio, stores it in the PC
// library and the app downloads/imports it when the job finishes. The job keeps running on the
// PC if this page is closed (visible in Sync jobs and under "On your PC" when done).

function runReaderButton() {
  const caps = serverCaps || {};
  const ttsOn = !!(caps.tts && Array.isArray(caps.tts_voices) && caps.tts_voices.length);
  if (ttsOn) return runTtsNarration();
  return runEpubReader(); // text-only fallback when TTS libs aren't installed on the server
}

async function runTtsNarration() {
  if (state.running) return;
  const file = state.epubFile;
  if (!file) return;
  const vSel = $('tts-voice');
  const voice = (vSel && vSel.value) || 'af_heart';
  setError('');
  state.running = true;
  renderFileChips();
  const t0 = performance.now();
  const timer = setInterval(() => {
    const el = $('elapsed');
    if (el) el.textContent = Math.round((performance.now() - t0) / 1000) + 's';
  }, 250);
  $('sync-progress').hidden = false;
  setStage('Uploading EPUB to your PC');
  setBar(null);
  setSummary(`Uploading “${file.name}” for narration (Kokoro voice: ${voice})…`, false);
  try {
    const r = await fetch(`/api/tts-rabook?voice=${encodeURIComponent(voice)}&name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/epub+zip' },
      body: file,
    });
    let j = null;
    try { j = await r.json(); } catch { /* ignore */ }
    if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || `HTTP ${r.status}`);
    const info = {
      jobId: j.jobId, title: j.title, chapters: j.chapters, voice: j.voice || voice,
      state: 'running', done: 0, total: 0,
    };
    window.__lastTtsInfo = info;
    setSummary(`Narrating “${j.title}” on your PC with Kokoro (${voice}) — ${j.chapters} chapters. This keeps running on the PC even if you leave this page: watch it in Sync jobs, or find it under “On your PC” when it’s done.`, false);
    refreshJobs();
    let fails = 0;
    let lastDone = -1;
    for (;;) {
      await new Promise((res) => setTimeout(res, 1200));
      let job = null;
      try {
        const pr = await fetch(`/api/tts-rabook/${encodeURIComponent(j.jobId)}`, { cache: 'no-store' });
        let pj = null;
        try { pj = await pr.json(); } catch { /* ignore */ }
        if (!pr.ok || !pj || !pj.ok) throw new Error((pj && pj.error) || `HTTP ${pr.status}`);
        job = pj.job || {};
        fails = 0;
      } catch (e) {
        fails += 1;
        if (fails >= 6) throw new Error('lost contact with the PC server (' + (e && e.message ? e.message : e) + ')');
        continue;
      }
      info.state = job.state;
      info.done = job.done || 0;
      info.total = job.total || 0;
      if (job.bookId) info.bookId = job.bookId;
      if (job.state === 'done') break;
      if (job.state === 'error') throw new Error(job.error || 'narration failed on the PC');
      const total = job.total || 0;
      const done = job.done || 0;
      if (job.state === 'queued' || !total) {
        setStage(`${job.stage || 'Preparing'}${job.message ? ' — ' + job.message : ''}`.trim());
        setBar(null);
      } else {
        const pct = Math.min(99, Math.round((done / total) * 100));
        setBar(pct);
        const elapsed = job.elapsedMs || (job.startedAt ? Date.now() - job.startedAt : 0);
        const eta = etaText(done, total, elapsed);
        setStage(`${job.stage || 'Narrating'} — ${job.message || 'working'} (${done}/${total} chunks, ${pct}%${eta ? ', ' + eta : ''})`.replace(/\s+/g, ' '));
      }
      if (done !== lastDone) { lastDone = done; refreshJobs(); }
    }
    info.state = 'done';
    setStage('Saving narrated book');
    setBar(100);
    if (!info.bookId) throw new Error('the narration finished but no book was stored on the PC');
    const br = await fetch(`/api/books/${encodeURIComponent(info.bookId)}/rabook`);
    if (!br.ok) throw new Error(`could not download the narrated book from the PC (HTTP ${br.status})`);
    const blob = await br.blob();
    const meta = await importArtifactBlob(blob, { keepId: true });
    info.id = meta.id;
    info.audioCount = (meta.audio_names || []).length;
    info.durationMs = meta.duration_ms;
    setSummary(`Narration ready: “${meta.title}” — ${meta.chapter_count} chapters narrated by Kokoro (${voice}), ${fmtTime(meta.duration_ms || 0)} of audio. Narrated .rabook saved on this device and in the PC library.`);
    clearFiles();
    await refreshLibrary();
    await openBook(meta.id);
  } catch (e) {
    console.error(e);
    setError('Could not narrate the EPUB: ' + (e && e.message ? e.message : e));
    setStage('Failed');
    setSummary('');
  } finally {
    clearInterval(timer);
    const el = $('elapsed');
    if (el) el.textContent = '';
    state.running = false;
    renderFileChips();
  }
}

// ---------------- wiring ----------------

function init() {
  // file inputs
  $('epub-input').addEventListener('change', (e) => { classifyFiles(e.target.files); e.target.value = ''; });
  $('audio-input').addEventListener('change', (e) => { classifyFiles(e.target.files); e.target.value = ''; });
  $('import-rabook-input').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; e.target.value = ''; if (f) importArtifactFlow(f); });
  // Pick buttons are <label for=...> elements, so the browser opens the picker
  // natively (programmatic clicks on hidden inputs are unreliable on Android/iOS).
  // Add keyboard activation for the role="button" labels.
  for (const [btnId, inputId] of [['pick-epub', 'epub-input'], ['pick-audio', 'audio-input'], ['pick-rabook', 'import-rabook-input']]) {
    const b = $(btnId);
    if (!b) continue;
    b.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $(inputId).click(); }
    });
  }
  // Android's document picker greys out EPUB / M4B files when accept= lists extensions
  // it doesn't map to MIME types. Drop accept on mobile; classifyFiles validates by extension.
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) {
    ['epub-input', 'audio-input', 'import-rabook-input'].forEach((id) => {
      const el = $(id);
      if (el) el.removeAttribute('accept');
    });
  }
  $('start-btn').onclick = runSync;
  $('reader-btn').onclick = runReaderButton;
  const ttsVoiceSel = $('tts-voice');
  if (ttsVoiceSel) ttsVoiceSel.addEventListener('change', () => { try { localStorage.setItem('rabook.ttsVoice', ttsVoiceSel.value); } catch { /* ignore */ } });

  $('file-chips').addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-rm]') : null;
    if (!btn) return;
    const kind = btn.getAttribute('data-rm');
    if (kind === 'epub') state.epubFile = null;
    else state.audioFiles.splice(parseInt(btn.getAttribute('data-i'), 10), 1);
    renderFileChips();
  });

  // drag & drop (single zone: any mix of one EPUB + audio files, any order)
  const dz = $('drop-zone');
  const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { stop(e); dz.classList.add('over'); }));
  ['dragleave', 'dragend'].forEach((ev) => dz.addEventListener(ev, (e) => { stop(e); dz.classList.remove('over'); }));
  dz.addEventListener('drop', (e) => { stop(e); dz.classList.remove('over'); if (e.dataTransfer && e.dataTransfer.files) classifyFiles(e.dataTransfer.files); });
  // prevent the browser from navigating when files are dropped outside the zone
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  // library list actions
  $('library-list').addEventListener('click', (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    const card = t.closest('.book-card');
    if (!card) return;
    const id = card.getAttribute('data-id');
    const act = t.closest('[data-act]');
    if (act) {
      const a = act.getAttribute('data-act');
      if (a === 'export') exportBook(id);
      else if (a === 'publish') publishBook(id);
      else if (a === 'delete') deleteBook(id);
      return;
    }
    openBook(id);
  });

  // shared PC library cards: ⇩ download to this device · ⤓ .rabook file (plain link) · ✕ remove on PC
  $('server-list').addEventListener('click', (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    const card = t.closest('.srv-card');
    if (!card) return;
    const id = card.getAttribute('data-id');
    const act = t.closest('[data-act]');
    if (act) {
      const a = act.getAttribute('data-act');
      if (a === 'pull') pullServerBook(id);
      else if (a === 'srv-del') deleteServerBook(id);
      return; // 'file' anchor: let the browser download it
    }
    pullServerBook(id);
  });

  $('resume-list').addEventListener('click', async (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-dismiss]') : null;
    if (!btn) return;
    const card = btn.closest('.resume-card');
    if (!card) return;
    const key = card.getAttribute('data-key');
    if (key) await deleteJob(key);
    await refreshResumeList();
  });

  // ---------- processing mode + parallelism tier ----------
  const modeSel = $('mode-select');
  const tierSel = $('tier-select');
  try {
    const st = localStorage.getItem(PREF_TIER);
    if (st && tierSel && [...tierSel.options].some((o) => o.value === st)) tierSel.value = st;
    const sm = localStorage.getItem(PREF_MODE);
    if (sm && modeSel) modeSel.value = sm;
  } catch { /* ignore */ }
  if (tierSel) {
    tierSel.addEventListener('change', () => {
      try { localStorage.setItem(PREF_TIER, tierSel.value); } catch { /* ignore */ }
      updateDeviceNote();
    });
  }
  if (modeSel) {
    modeSel.addEventListener('change', () => {
      try { localStorage.setItem(PREF_MODE, modeSel.value); } catch { /* ignore */ }
      updateDeviceNote();
    });
    applyServerHealth();
    checkServerHealth().then((info) => {
      serverCaps = info || null;
      serverOrigin = !!(info && (info.app === 'rabook-serve' || info.transcribe || info.download || info.books || info.epub_reader));
      serverInfo = info && info.transcribe ? info : null;
      applyServerHealth();
      // "EPUB → narrated book" (Kokoro TTS on the PC: /api/tts-rabook) with "EPUB → reader" as the
      // text-only fallback (/api/epub-to-rabook) when TTS libs aren't installed — hidden on static hosts
      const ttsVoices = (serverCaps && serverCaps.tts && Array.isArray(serverCaps.tts_voices)) ? serverCaps.tts_voices : [];
      const ttsOn = ttsVoices.length > 0;
      const ttsRow = $('tts-row');
      if (ttsRow) ttsRow.hidden = !ttsOn;
      const vSel = $('tts-voice');
      if (vSel && ttsOn) {
        const cur = vSel.value;
        vSel.innerHTML = ttsVoices.map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.label || v.id)}</option>`).join('');
        let savedV = '';
        try { savedV = localStorage.getItem('rabook.ttsVoice') || ''; } catch { /* ignore */ }
        if (savedV && ttsVoices.some((v) => v.id === savedV)) vSel.value = savedV;
        else if (cur && ttsVoices.some((v) => v.id === cur)) vSel.value = cur;
      }
      const rb = $('reader-btn');
      if (rb) {
        rb.hidden = !(serverCaps && (serverCaps.epub_reader || ttsOn));
        rb.textContent = ttsOn ? 'EPUB → narrated book' : 'EPUB → reader';
        rb.title = ttsOn
          ? 'No audio needed: your PC narrates just the EPUB with Kokoro TTS and builds a synced .rabook with audio + word highlighting — saved on this device and in the PC library'
          : 'No audio needed: your PC turns just the EPUB into a text-only .rabook reader (saved on this device and in the PC library) — server feature';
      }
      renderFileChips();
      // static host (e.g. GitHub Pages reader): offer to jump to the PC server for its features
      const pc = $('pc-connect');
      if (pc) {
        pc.hidden = serverOrigin;
        if (!serverOrigin) {
          try { const saved = localStorage.getItem('rabook.pcUrl'); if (saved && !$('pc-url').value) $('pc-url').value = saved; } catch { /* ignore */ }
        }
      }
      // "Start server on this PC" only on desktop browsers (phones/tablets can't start the PC's server)
      const sb = $('pc-start-btn');
      if (sb) sb.hidden = serverOrigin || isMobileUA();
      refreshJobs();
    });
  }

  // sync jobs panel: dismiss finished jobs + poll /api/jobs while the library is visible
  localJobs = loadLocalJobs();
  $('jobs-list').addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-job-x]') : null;
    if (!btn) return;
    const card = btn.closest('.job-card');
    if (card) dismissJob(card.getAttribute('data-jid'));
  });
  refreshJobs();
  setInterval(() => {
    if (document.visibilityState === 'visible' && document.body.dataset.view === 'library') refreshJobs();
  }, 2500);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshJobs(); });
  window.addEventListener('pagehide', () => {
    if (myJobReport && myJobReport.state === 'running') {
      const stopped = { ...myJobReport, state: 'stopped', stage: 'Stopped', updatedAt: Date.now() };
      if (serverOrigin) {
        try { navigator.sendBeacon('/api/jobs', new Blob([JSON.stringify(stopped)], { type: 'application/json' })); } catch { /* ignore */ }
      }
    }
  });

  // "Start server on this PC" (desktop static reader): opens rabook://start, handled by the
  // per-user launcher installed with sync-web\install-pc-launcher.ps1 — it finds the local
  // repo, starts sync-web\serve.py hidden on port 48137 and opens http://localhost:48137/.
  $('pc-start-btn').onclick = () => {
    const st = $('pc-start-status');
    st.hidden = false;
    st.textContent = 'Starting the rabook server on this PC… If the browser asks to open “rabook”, click Open — http://localhost:48137/ opens when the server is ready.';
    const a = document.createElement('a');
    a.href = 'rabook://start';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  // "Connect to PC server" (shown on static hosts): navigate to the PC's rabook server so
  // /api/* is same-origin and the server features (transcription, PC library, downloader) work.
  const pcConnect = () => {
    const raw = ($('pc-url').value || '').trim();
    if (!raw) return;
    let u;
    try {
      u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'http://' + raw);
    } catch {
      setError('Not a valid server address: ' + raw);
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') { setError('Server address must be http:// or https://'); return; }
    if (u.protocol === 'http:' && !u.port) u.port = '48137'; // rabook's default port
    try { localStorage.setItem('rabook.pcUrl', raw); } catch { /* ignore */ }
    location.href = u.href;
  };
  $('pc-connect-btn').onclick = pcConnect;
  $('pc-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); pcConnect(); } });

  // "Download from link" view (audio_downloader.py via serve.py)
  const dlView = initDownloadView({ onBack: () => showView('library') });
  $('open-dl').onclick = () => { showView('download'); dlView.onOpen(); };

  pickDevice().then((d) => updateDeviceNote(d));
  storageMode().then((m) => {
    $('storage-note').textContent = m === 'opfs' ? 'Artifacts are stored on this device (origin-private file system).' : 'Artifacts are stored in this browser (IndexedDB).';
  });
  refreshLibrary();
  setBar(null);
  $('sync-progress').hidden = true;
}

init();

// service worker (PWA shell) when served over https/localhost
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
