// Main-thread client for a small pool of transcription Web Workers
// (js/transcribe-worker.js). Each worker holds its own Whisper pipeline, so chunks
// from one or many audio files are transcribed in parallel, off the main thread.
// The first job runs alone so the model gets cached once (Cache API / model files),
// then the remaining workers spin up and share the load.

export { MODELS } from './models.js';

export const MAX_WORKERS = 32; // hard cap (UI tiers go up to 16; ?workers=N up to 32)

/** Device-aware default number of parallel workers ("Auto" tier). */
export function autoPoolSize() {
  const hc = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
  let n = Math.floor((hc * 2) / 3); // 12 threads -> 8 workers
  // keep memory in check on small devices
  const mem = (typeof navigator !== 'undefined' && navigator.deviceMemory) || 8;
  if (mem <= 2) n = Math.min(n, 2);
  else if (mem <= 4) n = Math.min(n, 4);
  return Math.min(8, Math.max(1, n));
}

/** ?workers=N URL override (used by benchmarks/tests), else Auto. */
export function defaultPoolSize() {
  try {
    const q = parseInt(new URLSearchParams(location.search).get('workers') || '', 10);
    if (q >= 1 && q <= MAX_WORKERS) return q;
  } catch { /* ignore */ }
  return autoPoolSize();
}

class TranscribePool {
  constructor(size) {
    this.size = Math.max(1, Math.min(MAX_WORKERS, parseInt(size, 10) || 1));
    this.slots = [];
    this.queue = [];
    this.jobs = new Map();
    this.nextId = 1;
    this.warm = false; // spin up extra workers only after the first job finished (model cached)
    let threads = 1;
    try {
      const hc = navigator.hardwareConcurrency || 4;
      threads = self.crossOriginIsolated ? Math.max(1, Math.min(4, Math.floor(hc / this.size))) : 1;
    } catch { /* ignore */ }
    this.threads = threads;
  }

  /** Change the number of workers at runtime (tier selector). */
  setSize(n) {
    const v = Math.max(1, Math.min(MAX_WORKERS, parseInt(n, 10) || 1));
    if (v === this.size) return;
    this.size = v;
    try {
      const hc = navigator.hardwareConcurrency || 4;
      this.threads = self.crossOriginIsolated ? Math.max(1, Math.min(4, Math.floor(hc / this.size))) : 1;
    } catch { /* ignore */ }
    this._pump();
  }

  _createSlot() {
    const worker = new Worker(new URL('./transcribe-worker.js', import.meta.url), { type: 'module' });
    const slot = { worker, busy: false, dead: false };
    worker.onmessage = (e) => {
      const m = e.data || {};
      const job = this.jobs.get(m.id);
      if (!job) return;
      if (m.type === 'progress') {
        if (job.onProgress) job.onProgress(m.info);
      } else if (m.type === 'device') {
        if (job.onDevice) job.onDevice(m.device);
      } else if (m.type === 'ready') {
        // model is loaded/cached: let the rest of the pool spin up while job 1 transcribes
        if (!this.warm) {
          this.warm = true;
          this._pump();
        }
        if (job.onProgress) job.onProgress({ status: 'ready', model: job.modelKey });
      } else if (m.type === 'result') {
        this.jobs.delete(m.id);
        slot.busy = false;
        this.warm = true;
        job.resolve(m.words);
        this._pump();
      } else if (m.type === 'error') {
        this.jobs.delete(m.id);
        slot.busy = false;
        job.reject(new Error(m.message || 'Transcription failed'));
        this._pump();
      }
    };
    worker.onerror = (e) => {
      const msg = e && e.message ? e.message : 'unknown worker error';
      slot.dead = true;
      slot.busy = false;
      for (const [id, job] of [...this.jobs]) {
        if (job.slot === slot) {
          this.jobs.delete(id);
          job.reject(new Error('Transcription worker crashed: ' + msg));
        }
      }
      try { worker.terminate(); } catch { /* ignore */ }
      this._pump();
    };
    return slot;
  }

  /** Queue one audio chunk for transcription. pcm is transferred (detached) to the worker. */
  submit(pcm, modelKey, lang, handlers = {}) {
    return new Promise((resolve, reject) => {
      this.queue.push({
        pcm,
        modelKey,
        lang,
        onProgress: handlers.onProgress,
        onDevice: handlers.onDevice,
        resolve,
        reject,
      });
      this._pump();
    });
  }

  _pump() {
    while (this.queue.length) {
      // Respect the current size even if more idle workers exist from before a tier change.
      const busyNow = this.slots.filter((s) => !s.dead && s.busy).length;
      if (busyNow >= this.size) break;
      let slot = null;
      for (const s of this.slots) {
        if (!s.dead && !s.busy) {
          slot = s;
          break;
        }
      }
      if (!slot) {
        const liveNow = this.slots.filter((s) => !s.dead).length;
        if (liveNow >= this.size) break;
        if (!this.warm && liveNow >= 1) break; // let the first job finish so the model is cached
        slot = this._createSlot();
        this.slots.push(slot);
      }
      const job = this.queue.shift();
      const id = this.nextId++;
      job.slot = slot;
      slot.busy = true;
      this.jobs.set(id, job);
      try {
        slot.worker.postMessage({ id, type: 'transcribe', pcm: job.pcm, modelKey: job.modelKey, lang: job.lang, threads: this.threads }, [job.pcm.buffer]);
      } catch (e) {
        this.jobs.delete(id);
        slot.busy = false;
        job.reject(e);
      }
    }
  }
}

let pool = null;

export function getPool() {
  if (!pool) pool = new TranscribePool(defaultPoolSize());
  return pool;
}

/**
 * Terminate every local worker and drop their Whisper pipelines/models, freeing the
 * VRAM/RAM they hold (a WebGPU worker keeps ~1-1.5 GB of dedicated GPU memory alive).
 * Called when a sync job ends; the next getPool() starts a fresh pool (models reload
 * from the browser Cache API in a few seconds).
 */
export function releasePool() {
  if (!pool) return;
  const p = pool;
  pool = null;
  for (const slot of p.slots) {
    slot.dead = true;
    slot.busy = false;
    try { slot.worker.terminate(); } catch { /* ignore */ }
  }
  p.slots = [];
  for (const [id, job] of [...p.jobs]) {
    p.jobs.delete(id);
    try { job.reject(new Error('Transcription pool released')); } catch { /* ignore */ }
  }
  p.queue = [];
}

// ---------------- server mode ----------------
// Same submit() contract as TranscribePool, but each chunk is POSTed as raw
// 16 kHz int16 PCM to serve.py's /api/transcribe, where faster-whisper runs it
// on the PC (useful from phones / low-power devices over LAN or Tailscale).

export class ServerPool {
  constructor(size) {
    this.size = Math.max(1, Math.min(MAX_WORKERS, parseInt(size, 10) || 4));
    this.kind = 'server';
    this.active = 0;
    this.queue = [];
    this.jobs = new Map();
    this.nextId = 1;
  }

  setSize(n) {
    const v = Math.max(1, Math.min(MAX_WORKERS, parseInt(n, 10) || 1));
    if (v === this.size) return;
    this.size = v;
    this._pump();
  }

  submit(pcm, modelKey, lang, handlers = {}) {
    return new Promise((resolve, reject) => {
      this.queue.push({ pcm, modelKey, lang, onDevice: handlers.onDevice, resolve, reject });
      this._pump();
    });
  }

  _pump() {
    while (this.queue.length && this.active < this.size) {
      const job = this.queue.shift();
      const id = this.nextId++;
      this.active++;
      this.jobs.set(id, job);
      const finish = (fn, value) => {
        if (!this.jobs.has(id)) return;
        this.jobs.delete(id);
        this.active--;
        fn(value);
        this._pump();
      };
      try {
        const pcm = job.pcm;
        const pcm16 = new Int16Array(pcm.length);
        for (let i = 0; i < pcm.length; i++) {
          const v = Math.max(-1, Math.min(1, pcm[i]));
          pcm16[i] = v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
        }
        if (job.onDevice) job.onDevice('server');
        const url = `/api/transcribe?model=${encodeURIComponent(job.modelKey)}&lang=${encodeURIComponent(job.lang || '')}`;
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: pcm16.buffer,
        })
          .then(async (r) => {
            let data = null;
            try { data = await r.json(); } catch { /* not json */ }
            if (!r.ok || !data || !data.ok) {
              throw new Error((data && data.error) || `Server transcription failed (HTTP ${r.status})`);
            }
            finish(job.resolve, data.words || []);
          })
          .catch((err) => finish(job.reject, err instanceof Error ? err : new Error(String(err))));
      } catch (e) {
        finish(job.reject, e);
      }
    }
  }
}

/** Ask the server whether /api/transcribe is available. Returns health JSON or null. */
export async function checkServerHealth(timeoutMs = 2500) {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const r = await fetch('/api/health', { signal: ctl.signal, cache: 'no-store' });
    clearTimeout(timer);
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.ok ? j : null;
  } catch {
    return null;
  }
}

/** Quick main-thread probe for the accelerator note shown before syncing. */
export async function pickDevice() {
  try {
    if (!navigator.gpu) return 'wasm';
    const adapter = await Promise.race([
      navigator.gpu.requestAdapter(),
      new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);
    return adapter ? 'webgpu' : 'wasm';
  } catch {
    return 'wasm';
  }
}
