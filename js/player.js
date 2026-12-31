// Synced-book player: plays the artifact's original audio files and highlights
// words using sync.json's global timeline (word -> ms), all client-side.

import { fmtTime } from './audio.js';
import { loadProgress, saveProgress } from './artifact.js';

const TAG_MAP = { p: 'p', h1: 'h1', h2: 'h2', h3: 'h3', h4: 'h4', quote: 'blockquote', li: 'li', pre: 'pre' };
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const WIDTHS = [
  { id: 'narrow', label: 'Narrow', sub: '560 px', css: '560px' },
  { id: 'standard', label: 'Standard', sub: '700 px', css: '700px' },
  { id: 'wide', label: 'Wide', sub: '960 px', css: '960px' },
  { id: 'half', label: '50% of screen', sub: '50%', css: '50%' },
  { id: 'threequarter', label: '75% of screen', sub: '75%', css: '75%' },
  { id: 'fit', label: 'Fit to screen', sub: '100%', css: '100%' },
];
const LAYOUTS = [
  { id: 'bottom', label: 'Bottom bar', sub: 'controls docked at the bottom' },
  { id: 'left', label: 'Menu on left', sub: 'hamburger drawer — more reading space' },
  { id: 'right', label: 'Menu on right', sub: 'hamburger drawer — more reading space' },
];

const ICON = {
  play: '<svg viewBox="0 0 24 24" width="30" height="30" fill="currentColor"><path d="M7 4.5v15a1 1 0 0 0 1.52.85l12-7.5a1 1 0 0 0 0-1.7l-12-7.5A1 1 0 0 0 7 4.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" width="30" height="30" fill="currentColor"><rect x="6" y="4" width="4.2" height="16" rx="1.2"/><rect x="13.8" y="4" width="4.2" height="16" rx="1.2"/></svg>',
  back: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>',
  list: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>',
  prev: '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M6 5a1 1 0 0 1 1 1v12a1 1 0 1 1-2 0V6a1 1 0 0 1 1-1zm13.4.4a1 1 0 0 1 .6.92v11.36a1 1 0 0 1-1.6.8l-7.6-5.68a1 1 0 0 1 0-1.6l7.6-5.68a1 1 0 0 1 1-.12z"/></svg>',
  next: '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M18 5a1 1 0 0 1 1 1v12a1 1 0 1 1-2 0V6a1 1 0 0 1 1-1zM4.6 5.4a1 1 0 0 0-1 .92v11.36a1 1 0 0 0 1.6.8l7.6-5.68a1 1 0 0 0 0-1.6L5.2 5.52a1 1 0 0 0-.6-.12z"/></svg>',
  rw: '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><text x="12" y="15.5" font-size="7.5" font-weight="700" text-anchor="middle" fill="currentColor" stroke="none">15</text></svg>',
  fw: '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/><text x="12" y="15.5" font-size="7.5" font-weight="700" text-anchor="middle" fill="currentColor" stroke="none">15</text></svg>',
  width: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h18"/><path d="M7 8l-4 4 4 4"/><path d="M17 8l4 4-4 4"/></svg>',
  menu: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
};

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

export function createPlayer(root, art, { onBack }) {
  const { id, book, sync, audioFiles, coverBlob } = art;
  const chapters = book.chapters;
  const words = sync.words || [];
  const files = sync.audio_files || [];
  const totalMs = Math.max(1, sync.duration_ms || 0);
  const urls = audioFiles.map((f) => URL.createObjectURL(f.file));
  let coverUrl = null;
  if (coverBlob) coverUrl = URL.createObjectURL(coverBlob);

  // -------- derived indexes --------
  const blockWords = new Map(); // "c:b" -> [{i,w,o,s,e}]
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const key = w.c + ':' + w.b;
    let lst = blockWords.get(key);
    if (!lst) {
      lst = [];
      blockWords.set(key, lst);
    }
    lst.push({ i, w: w.w, o: w.o, s: w.s, e: w.e });
  }
  const timed = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.s != null) timed.push({ i, s: w.s, e: w.e, c: w.c });
  }
  const rangeByChapter = new Map();
  const matchedChapters = [];
  for (const r of sync.chapters || []) {
    if (r.start_ms != null && r.end_ms != null) {
      rangeByChapter.set(r.idx, r);
      matchedChapters.push(r);
    }
  }
  matchedChapters.sort((a, b) => a.start_ms - b.start_ms);
  const matchRatio = book.sync && book.sync.match_ratio != null ? book.sync.match_ratio : null;

  function findTimed(t) {
    let lo = 0;
    let hi = timed.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (timed[mid].s <= t) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans >= 0 ? timed[ans] : null;
  }

  function chapterForT(t) {
    let ans = matchedChapters.length ? matchedChapters[0].idx : 0;
    for (const r of matchedChapters) {
      if (r.start_ms <= t) ans = r.idx;
      else break;
    }
    return ans;
  }

  // -------- template --------
  root.innerHTML = `
  <div class="player">
    <header class="topbar">
      <button class="icon-btn" id="pl-back" aria-label="Back to library">${ICON.back}</button>
      <div class="topbar-title"><div class="ttl" id="pl-title"></div><div class="sub" id="pl-sub"></div></div>
      <button class="icon-btn" id="pl-width" aria-label="Reader width" title="Reader width">${ICON.width}</button>
      <button class="icon-btn" id="pl-listbtn" aria-label="Contents" title="Contents">${ICON.list}</button>
    </header>
    <main class="reader" id="pl-reader"><article class="chapter" id="pl-chapter"></article></main>
    <div class="drawer-backdrop" id="pl-drawer-bd" hidden></div>
    <button class="pl-fab" id="pl-menu-btn" aria-label="Controls" title="Controls">${ICON.menu}</button>
    <footer class="playerbar" id="pl-bar">
      <div class="drawer-head"><span>Controls</span><button class="mini-btn" id="pl-drawer-x" aria-label="Close controls">✕</button></div>
      <div class="scrub-row">
        <span class="time" id="pl-cur">0:00</span>
        <input type="range" class="scrub" id="pl-scrub" min="0" max="${Math.round(totalMs)}" step="50" value="0" aria-label="Seek">
        <span class="time" id="pl-dur">${fmtTime(totalMs)}</span>
      </div>
      <div class="controls-row">
        <button class="ctl" id="pl-prev" aria-label="Previous chapter">${ICON.prev}</button>
        <button class="ctl" id="pl-rw" aria-label="Back 15 seconds">${ICON.rw}</button>
        <button class="play-btn" id="pl-play" aria-label="Play">${ICON.play}</button>
        <button class="ctl" id="pl-fw" aria-label="Forward 15 seconds">${ICON.fw}</button>
        <button class="ctl" id="pl-next" aria-label="Next chapter">${ICON.next}</button>
      </div>
      <div class="meta-row">
        <button class="chip" id="pl-chchip">Ch 1</button>
        <span class="status-text" id="pl-status"></span>
        <button class="chip" id="pl-speed">1×</button>
      </div>
    </footer>
    <div class="sheet-backdrop" id="pl-sheet" hidden>
      <div class="sheet">
        <div class="sheet-head"><h3>Contents</h3><button class="icon-btn" id="pl-sheet-x" aria-label="Close">✕</button></div>
        <div class="sheet-body chapter-list" id="pl-sheet-body"></div>
      </div>
    </div>
    <div class="sheet-backdrop" id="pl-speed-sheet" hidden>
      <div class="sheet sheet-small">
        <div class="sheet-head"><h3>Playback speed</h3><button class="icon-btn" id="pl-speed-x" aria-label="Close">✕</button></div>
        <div class="sheet-body" id="pl-speed-body"></div>
      </div>
    </div>
    <div class="sheet-backdrop" id="pl-width-sheet" hidden>
      <div class="sheet sheet-small">
        <div class="sheet-head"><h3>Reader layout</h3><button class="icon-btn" id="pl-width-x" aria-label="Close">✕</button></div>
        <div class="sheet-body" id="pl-width-body"></div>
      </div>
    </div>
    <div class="toast" id="pl-toast" hidden></div>
  </div>`;

  const $ = (sel) => root.querySelector(sel);
  const reader = $('#pl-reader');
  const article = $('#pl-chapter');
  const curEl = $('#pl-cur');
  const scrub = $('#pl-scrub');
  const playBtn = $('#pl-play');
  const titleEl = $('#pl-title');
  const subEl = $('#pl-sub');
  const statusEl = $('#pl-status');
  const chChip = $('#pl-chchip');
  const speedBtn = $('#pl-speed');
  const widthBtn = $('#pl-width');
  const sheet = $('#pl-sheet');
  const sheetBody = $('#pl-sheet-body');
  const speedSheet = $('#pl-speed-sheet');
  const speedBody = $('#pl-speed-body');
  const widthSheet = $('#pl-width-sheet');
  const widthBody = $('#pl-width-body');
  const toastEl = $('#pl-toast');
  const playerEl = root.querySelector('.player');
  const playerbar = $('#pl-bar');
  const drawerBd = $('#pl-drawer-bd');
  const menuBtn = $('#pl-menu-btn');

  // -------- audio engine --------
  const audio = new Audio();
  audio.preload = 'auto';
  let fi = 0;
  let pending = null; // { localMs, play }
  let curT = 0;
  let viewChapter = 0;
  let activeWord = -1;
  let raf = 0;
  let scrubbing = false;
  let lastSave = 0;
  let lastPos = 0;
  let lastUserScroll = 0;
  let progScrollUntil = 0;
  let toastTimer = null;

  function loadSpeed() {
    try {
      const v = parseFloat(localStorage.getItem('rabook.speed') || '1');
      return SPEEDS.includes(v) ? v : 1;
    } catch {
      return 1;
    }
  }
  let speed = loadSpeed();
  audio.playbackRate = speed;
  audio.defaultPlaybackRate = speed;
  speedBtn.textContent = speed + '×';

  function ensureRate() {
    // some mobile browsers reset playbackRate when a new source loads or play starts
    try { if (audio.defaultPlaybackRate !== speed) audio.defaultPlaybackRate = speed; } catch { /* ignore */ }
    try { if (audio.playbackRate !== speed) audio.playbackRate = speed; } catch { /* ignore */ }
  }

  function loadWidth() {
    try {
      const v = localStorage.getItem('rabook.width') || 'standard';
      return WIDTHS.some((w) => w.id === v) ? v : 'standard';
    } catch {
      return 'standard';
    }
  }
  let widthId = loadWidth();
  function applyWidth() {
    const w = WIDTHS.find((x) => x.id === widthId) || WIDTHS[1];
    article.style.maxWidth = w.css;
  }
  applyWidth();

  // -------- layout: bottom bar (default) vs hamburger drawer on the left/right --------
  function loadLayout() {
    try {
      const v = localStorage.getItem('rabook.layout') || 'bottom';
      return LAYOUTS.some((l) => l.id === v) ? v : 'bottom';
    } catch {
      return 'bottom';
    }
  }
  let layoutId = loadLayout();

  function closeDrawer() {
    playerbar.classList.remove('open');
    if (drawerBd) drawerBd.hidden = true;
  }
  function toggleDrawer() {
    if (layoutId === 'bottom') return;
    const open = !playerbar.classList.contains('open');
    playerbar.classList.toggle('open', open);
    drawerBd.hidden = !open;
  }
  function applyLayout() {
    playerEl.classList.toggle('drawer-mode', layoutId !== 'bottom');
    playerEl.classList.toggle('drawer-left', layoutId === 'left');
    playerEl.classList.toggle('drawer-right', layoutId === 'right');
    if (layoutId === 'bottom') closeDrawer();
  }
  applyLayout();
  menuBtn.onclick = toggleDrawer;
  drawerBd.addEventListener('click', closeDrawer);
  $('#pl-drawer-x').onclick = closeDrawer;

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3500);
  }

  function audioErr(e) {
    return e && e.name === 'NotAllowedError' ? 'Tap play to start' : 'Could not start playback';
  }

  function saveProg() {
    saveProgress(id, curT, viewChapter);
  }

  function globalT() {
    return files.length ? files[fi].start_ms + audio.currentTime * 1000 : 0;
  }

  function fileIdxForT(t) {
    let idx = 0;
    for (let i = 0; i < files.length; i++) {
      if (t >= files[i].start_ms - 1) idx = i;
    }
    return Math.min(idx, Math.max(0, files.length - 1));
  }

  function loadFileAt(idx, localMs, play) {
    fi = idx;
    pending = { localMs: Math.max(0, localMs), play: !!play };
    audio.src = urls[idx];
    audio.load();
  }

  function stopRaf() {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  }

  function startRaf() {
    if (!raf) raf = requestAnimationFrame(tick);
  }

  // -------- rendering --------
  function renderChapter(ci) {
    const ch = chapters[ci];
    if (!ch) return;
    const parts = [];
    if (!rangeByChapter.has(ci)) {
      parts.push('<div class="noaudio-banner"><span class="noaudio-pill">no audio</span> This chapter has no narration — you can still read it here.</div>');
    }
    ch.blocks.forEach((blk, bi) => {
      const ws = blockWords.get(ci + ':' + bi) || [];
      const text = blk.text;
      let pos = 0;
      const inner = [];
      for (const w of ws) {
        if (w.o > pos) inner.push(escapeHtml(text.slice(pos, w.o)));
        const t = text.slice(w.o, w.o + w.w.length);
        inner.push(`<span class="w${w.s == null ? ' un' : ''}" data-wi="${w.i}">${escapeHtml(t)}</span>`);
        pos = w.o + w.w.length;
      }
      if (pos < text.length) inner.push(escapeHtml(text.slice(pos)));
      const tag = TAG_MAP[blk.type] || 'p';
      parts.push(`<${tag} class="blk blk-${blk.type}">${inner.join('')}</${tag}>`);
    });
    parts.push('<div class="chapter-end">· · ·</div>');
    parts.push(`<div class="chapter-endnav">
      <button class="nav-btn" data-nav="-1"${ci <= 0 ? ' disabled' : ''}>← Previous</button>
      <button class="nav-btn" data-nav="1"${ci >= chapters.length - 1 ? ' disabled' : ''}>Next chapter →</button>
    </div>`);
    article.innerHTML = parts.join('');
    applyWidth();
    viewChapter = ci;
    activeWord = -1;
    reader.scrollTop = 0;
    updateHeader();
  }

  function updateHeader() {
    const ch = chapters[viewChapter];
    titleEl.textContent = ch ? ch.title : book.title;
    subEl.textContent = `${book.title}${book.author ? ' · ' + book.author : ''}`;
    chChip.textContent = `Ch ${viewChapter + 1}/${chapters.length}`;
    const hasAudio = rangeByChapter.has(viewChapter);
    statusEl.textContent = !hasAudio
      ? 'No audio for this chapter — text only'
      : `Synced audiobook${matchRatio != null ? ' · ' + Math.round(matchRatio * 100) + '% aligned' : ''}`;
    statusEl.classList.toggle('noaudio', !hasAudio);
    setMediaMeta();
  }

  function ensureVisible(el) {
    if (Date.now() - lastUserScroll < 3500) return;
    const cr = reader.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const topBand = cr.top + cr.height * 0.16;
    const botBand = cr.top + cr.height * 0.68;
    if (r.top < topBand || r.bottom > botBand) {
      progScrollUntil = Date.now() + 900;
      reader.scrollTo({ top: reader.scrollTop + (r.top - cr.top) - cr.height * 0.34, behavior: 'smooth' });
    }
  }

  function setActive(wi) {
    if (wi === activeWord) return;
    const prev = article.querySelector('.w.active');
    if (prev) prev.classList.remove('active');
    activeWord = wi;
    if (wi >= 0) {
      const el = article.querySelector(`[data-wi="${wi}"]`);
      if (el) {
        el.classList.add('active');
        ensureVisible(el);
      }
    }
  }

  // -------- time updates --------
  function onTime(t) {
    curT = t;
    if (!scrubbing) {
      scrub.value = String(Math.round(Math.min(t, totalMs)));
      curEl.textContent = fmtTime(t);
    }
    const tw = timed.length ? findTimed(t) : null;
    if (tw) {
      if (!audio.paused && words[tw.i].c !== viewChapter) renderChapter(words[tw.i].c);
      if (words[tw.i].c === viewChapter) setActive(tw.i);
    } else if (activeWord !== -1) {
      setActive(-1);
    }
    const now = Date.now();
    if (now - lastSave > 3000 && !audio.paused) {
      lastSave = now;
      saveProg();
    }
    if ('mediaSession' in navigator && now - lastPos > 1000 && totalMs > 0) {
      lastPos = now;
      try {
        navigator.mediaSession.setPositionState({
          duration: totalMs / 1000,
          playbackRate: audio.playbackRate,
          position: Math.min(Math.max(t / 1000, 0), totalMs / 1000),
        });
      } catch { /* ignore */ }
    }
  }

  function tick() {
    if (audio.paused || audio.ended) {
      raf = 0;
      return;
    }
    onTime(globalT());
    raf = requestAnimationFrame(tick);
  }

  // -------- seeking --------
  function seekTo(t, opts = {}) {
    if (!files.length) return;
    t = Math.max(0, Math.min(t, totalMs - 50));
    const wantPlay = opts.play != null ? opts.play : !audio.paused;
    const idx = fileIdxForT(t);
    const local = t - files[idx].start_ms;
    const targetChapter = opts.follow === false ? null : chapterForT(t);
    if (targetChapter != null && targetChapter !== viewChapter) renderChapter(targetChapter);
    if (idx !== fi || !audio.src) {
      loadFileAt(idx, local, wantPlay);
    } else {
      audio.currentTime = Math.max(0, local / 1000);
      curT = t;
      onTime(t);
      if (wantPlay && audio.paused) { ensureRate(); audio.play().catch((e) => showToast(audioErr(e))); }
      if (!wantPlay && !audio.paused) audio.pause();
      if (audio.paused) startRafOnce();
    }
  }

  // run one onTime pass for paused seek highlight
  function startRafOnce() {
    onTime(curT);
  }

  function seekBy(ms) {
    seekTo(curT + ms);
  }

  function playPause() {
    if (!audio.paused) {
      audio.pause();
      return;
    }
    const r = rangeByChapter.get(viewChapter);
    if (!r) {
      // viewing a chapter without audio -> start the next chapter that has narration
      const next = matchedChapters.find((x) => x.idx > viewChapter) || matchedChapters[0];
      if (!next) {
        showToast('This book has no narration mapped');
        return;
      }
      showToast(`No audio for this chapter — playing “${chapters[next.idx] ? chapters[next.idx].title : 'next chapter'}”`);
      jumpChapter(next.idx, true);
      return;
    }
    if (curT < r.start_ms - 1 || curT >= r.end_ms - 1) {
      seekTo(r.start_ms, { play: true });
      return;
    }
    if (!audio.src) {
      seekTo(curT, { play: true });
      return;
    }
    ensureRate();
    audio.play().catch((e) => showToast(audioErr(e)));
  }

  // time of the first narrated word at/after block `blockIdx` in chapter `ci` (TOC #fragment targets)
  function blockStartTime(ci, blockIdx) {
    const r = rangeByChapter.get(ci);
    if (!r) return null;
    let lo = 0;
    let hi = timed.length - 1;
    let first = timed.length;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (timed[mid].s >= r.start_ms) { first = mid; hi = mid - 1; } else { lo = mid + 1; }
    }
    for (let k = first; k < timed.length; k++) {
      const tw = timed[k];
      if (tw.s > r.end_ms || tw.c > ci) break;
      if (tw.c === ci && words[tw.i].b >= blockIdx) return tw.s;
    }
    return null;
  }

  function jumpChapter(ci, play, blockIdx = null) {
    if (!chapters[ci]) return;
    const r = rangeByChapter.get(ci);
    if (!r) {
      // chapter/section with no audio: still readable — stop the audio, show the text + marker
      audio.pause();
      renderChapter(ci);
      return;
    }
    const wantPlay = play != null ? play : !audio.paused;
    renderChapter(ci);
    const at = blockIdx != null ? blockStartTime(ci, blockIdx) : null;
    seekTo(at != null ? at : r.start_ms, { play: wantPlay });
  }

  // prev/next step through the EPUB's reading order — including chapters without audio
  function stepChapter(dir) {
    const np = viewChapter + dir;
    if (np < 0 || np >= chapters.length) return;
    jumpChapter(np, !audio.paused);
  }

  function setSpeed(v) {
    speed = SPEEDS.includes(v) ? v : 1;
    ensureRate();
    speedBtn.textContent = speed + '×';
    try { localStorage.setItem('rabook.speed', String(speed)); } catch { /* ignore */ }
  }

  // -------- audio element events --------
  audio.addEventListener('loadedmetadata', () => {
    if (pending) {
      const p = pending;
      pending = null;
      try { audio.currentTime = Math.max(0, p.localMs / 1000); } catch { /* ignore */ }
      ensureRate();
      curT = files[fi].start_ms + p.localMs;
      onTime(curT);
      if (p.play) audio.play().catch((e) => showToast(audioErr(e)));
    }
  });
  audio.addEventListener('play', () => {
    ensureRate(); // some mobile browsers reset rate on play/load
    playBtn.innerHTML = ICON.pause;
    startRaf();
  });
  audio.addEventListener('pause', () => {
    playBtn.innerHTML = ICON.play;
    stopRaf();
    saveProg();
  });
  audio.addEventListener('ended', () => {
    if (fi + 1 < files.length) {
      loadFileAt(fi + 1, 0, true);
    } else {
      curT = totalMs;
      onTime(curT);
      saveProg();
    }
  });
  audio.addEventListener('error', () => {
    if (audio.getAttribute('src')) showToast('Could not load audio file');
  });

  // -------- media session --------
  function setMediaMeta() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: (chapters[viewChapter] && chapters[viewChapter].title) || book.title,
        artist: book.author || 'Synced audiobook',
        album: book.title || '',
        artwork: coverUrl ? [{ src: coverUrl, sizes: '512x512' }] : [],
      });
    } catch { /* ignore */ }
  }
  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.setActionHandler('play', () => playPause());
      navigator.mediaSession.setActionHandler('pause', () => audio.pause());
      navigator.mediaSession.setActionHandler('seekbackward', () => seekBy(-15000));
      navigator.mediaSession.setActionHandler('seekforward', () => seekBy(15000));
      navigator.mediaSession.setActionHandler('nexttrack', () => stepChapter(1));
      navigator.mediaSession.setActionHandler('previoustrack', () => stepChapter(-1));
    } catch { /* ignore */ }
  }

  // -------- UI wiring --------
  $('#pl-back').onclick = () => {
    saveProg();
    destroy();
    onBack();
  };
  playBtn.onclick = playPause;
  $('#pl-rw').onclick = () => seekBy(-15000);
  $('#pl-fw').onclick = () => seekBy(15000);
  $('#pl-prev').onclick = () => stepChapter(-1);
  $('#pl-next').onclick = () => stepChapter(1);

  // -------- playback speed sheet --------
  function openSpeedSheet() {
    speedBody.innerHTML = `<div class="speed-grid">${SPEEDS.map((s) => `<button class="speed-opt${s === speed ? ' cur' : ''}" data-speed="${s}">${s}×</button>`).join('')}</div>
      <div class="hint sheet-hint">Word highlighting stays locked to the audio at every speed.</div>`;
    speedSheet.hidden = false;
  }
  speedBtn.onclick = openSpeedSheet;
  $('#pl-speed-x').onclick = () => { speedSheet.hidden = true; };
  speedSheet.addEventListener('click', (e) => {
    if (e.target === speedSheet) { speedSheet.hidden = true; return; }
    const b = e.target instanceof Element ? e.target.closest('[data-speed]') : null;
    if (!b) return;
    setSpeed(parseFloat(b.getAttribute('data-speed')));
    speedSheet.hidden = true;
    showToast(`Speed ${speed}×`);
  });

  // -------- reader layout sheet: text width + where the controls live --------
  function openWidthSheet() {
    const widthRows = WIDTHS.map((w) => `<button class="chapter-row option-row${w.id === widthId ? ' cur' : ''}" data-width="${w.id}">
        <span class="ch-title">${w.label}</span><span class="ch-state">${w.sub}</span></button>`).join('');
    const layoutRows = LAYOUTS.map((l) => `<button class="chapter-row option-row${l.id === layoutId ? ' cur' : ''}" data-layout="${l.id}">
        <span class="ch-title">${l.label}</span><span class="ch-state">${l.sub}</span></button>`).join('');
    widthBody.innerHTML = `<div class="sheet-group">Text width</div>${widthRows}<div class="sheet-group">Player controls</div>${layoutRows}`;
    widthSheet.hidden = false;
  }
  widthBtn.onclick = openWidthSheet;
  $('#pl-width-x').onclick = () => { widthSheet.hidden = true; };
  widthSheet.addEventListener('click', (e) => {
    if (e.target === widthSheet) { widthSheet.hidden = true; return; }
    if (!(e.target instanceof Element)) return;
    const wb = e.target.closest('[data-width]');
    if (wb) {
      const id = wb.getAttribute('data-width');
      if (WIDTHS.some((w) => w.id === id)) {
        widthId = id;
        try { localStorage.setItem('rabook.width', id); } catch { /* ignore */ }
        applyWidth();
      }
      widthSheet.hidden = true;
      return;
    }
    const lb = e.target.closest('[data-layout]');
    if (lb) {
      const id = lb.getAttribute('data-layout');
      if (LAYOUTS.some((l) => l.id === id)) {
        layoutId = id;
        try { localStorage.setItem('rabook.layout', id); } catch { /* ignore */ }
        applyLayout();
        showToast(id === 'bottom' ? 'Controls: bottom bar' : `Controls: hamburger menu on the ${id}`);
      }
      widthSheet.hidden = true;
    }
  });

  scrub.addEventListener('pointerdown', () => { scrubbing = true; });
  scrub.addEventListener('input', () => {
    const t = Number(scrub.value);
    curEl.textContent = fmtTime(t);
    seekTo(t, { play: !audio.paused, follow: true });
  });
  const endScrub = () => {
    if (!scrubbing) return;
    scrubbing = false;
    seekTo(Number(scrub.value), { play: !audio.paused });
  };
  scrub.addEventListener('pointerup', endScrub);
  scrub.addEventListener('change', endScrub);

  reader.addEventListener('scroll', () => {
    if (Date.now() > progScrollUntil) lastUserScroll = Date.now();
  });
  reader.addEventListener('wheel', () => { lastUserScroll = Date.now(); }, { passive: true });
  reader.addEventListener('touchmove', () => { lastUserScroll = Date.now(); }, { passive: true });
  article.addEventListener('click', (e) => {
    if (!(e.target instanceof Element)) return;
    const nav = e.target.closest('[data-nav]');
    if (nav) {
      stepChapter(parseInt(nav.getAttribute('data-nav'), 10));
      return;
    }
    const t = e.target.closest('[data-wi]');
    if (!t) return;
    const wi = parseInt(t.getAttribute('data-wi'), 10);
    const w = words[wi];
    if (!w || w.s == null) return;
    seekTo(w.s, { play: true });
  });

  // -------- contents sheet: the EPUB's own TOC (hierarchy + labels); every chapter is selectable --------
  function openSheet() {
    const toc = Array.isArray(book.toc) ? book.toc : null;
    let rows;
    if (toc && toc.length) {
      const seen = new Set();
      rows = toc.map((e) => {
        const ci = e.chapter;
        const hasCh = ci != null && ci >= 0 && !!chapters[ci];
        const indent = 10 + Math.max(0, Math.min(6, e.depth || 0)) * 16;
        if (e.heading && e.label) {
          return `<div class="toc-heading" style="padding-left:${indent}px">${escapeHtml(e.label)}</div>`;
        }
        if (!hasCh) {
          return `<div class="toc-heading toc-missing" style="padding-left:${indent}px">${escapeHtml(e.label)} <span class="noaudio-pill">not in book</span></div>`;
        }
        const r = rangeByChapter.get(ci);
        const cur = ci === viewChapter ? ' cur' : '';
        if (cur) seen.add(ci);
        const state = r ? fmtTime(r.end_ms - r.start_ms) : '<span class="noaudio-pill">no audio</span>';
        return `<button class="chapter-row toc-row${cur}${r ? '' : ' noaudio'}" data-ci="${ci}" data-block="${e.block != null ? e.block : ''}" style="padding-left:${indent}px" title="${escapeHtml(e.label)}">
          <span class="ch-title">${escapeHtml(e.label || chapters[ci].title)}</span><span class="ch-state">${state}</span>
        </button>`;
      }).join('');
    } else {
      // older artifacts (no TOC saved): flat list in EPUB reading order
      rows = chapters.map((c, ci) => {
        const r = rangeByChapter.get(ci);
        const state = r ? fmtTime(r.end_ms - r.start_ms) : '<span class="noaudio-pill">no audio</span>';
        return `<button class="chapter-row${ci === viewChapter ? ' cur' : ''}${r ? '' : ' noaudio'}" data-ci="${ci}" data-block="">
          <span class="ch-num">${ci + 1}</span><span class="ch-title">${escapeHtml(c.title)}</span><span class="ch-state">${state}</span>
        </button>`;
      }).join('');
    }
    sheetBody.innerHTML = rows;
    sheet.hidden = false;
    const cur = sheetBody.querySelector('.cur');
    if (cur) cur.scrollIntoView({ block: 'center' });
  }
  $('#pl-listbtn').onclick = openSheet;
  $('#pl-sheet-x').onclick = () => { sheet.hidden = true; };
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) { sheet.hidden = true; return; }
    const row = e.target instanceof Element ? e.target.closest('.chapter-row') : null;
    if (!row || row.disabled) return;
    const ci = parseInt(row.getAttribute('data-ci'), 10);
    if (!(ci >= 0)) return;
    const blkRaw = row.getAttribute('data-block');
    const blockIdx = blkRaw === '' || blkRaw == null ? null : parseInt(blkRaw, 10);
    sheet.hidden = true;
    jumpChapter(ci, !audio.paused, blockIdx);
  });

  // -------- lifecycle --------
  const onPageHide = () => saveProg();
  const onVis = () => { if (document.visibilityState === 'hidden') saveProg(); };
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVis);

  // initial position: resume saved time (or start of first playable chapter)
  const saved = loadProgress(id);
  let t0 = 0;
  if (saved && saved.t > 0 && saved.t < totalMs - 1000) t0 = saved.t;
  else if (matchedChapters.length) t0 = matchedChapters[0].start_ms;
  t0 = Math.max(0, Math.min(t0, totalMs - 100));
  renderChapter(chapterForT(t0));
  seekTo(t0, { play: false, follow: false });

  function destroy() {
    stopRaf();
    try { audio.pause(); } catch { /* ignore */ }
    audio.removeAttribute('src');
    audio.load();
    window.removeEventListener('pagehide', onPageHide);
    document.removeEventListener('visibilitychange', onVis);
    for (const u of urls) URL.revokeObjectURL(u);
    if (coverUrl) URL.revokeObjectURL(coverUrl);
    root.innerHTML = '';
  }

  return { destroy };
}
