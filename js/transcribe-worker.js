// Dedicated Web Worker: runs Whisper (transformers.js ONNX, WebGPU or WASM) off the main
// thread so the page stays responsive during long transcriptions.
// Protocol: main -> worker { id, type:'transcribe', pcm:Float32Array, modelKey, lang }
//           worker -> main { id, type:'device', device } | { id, type:'progress', info }
//                          { id, type:'result', words:[{raw,s,e}] } | { id, type:'error', message }

import { pipeline, env } from '../vendor/transformers/transformers.web.js';
import { MODELS } from './models.js';

const WASM_BASE = new URL('../vendor/transformers/', import.meta.url).href;
let envConfigured = false;
let webgpuProbe = null;
const pipes = new Map();

function configureEnv(threads) {
  if (envConfigured) return;
  envConfigured = true;
  try {
    env.allowLocalModels = false;
    env.useBrowserCache = true;
    const wasm = env.backends && env.backends.onnx && env.backends.onnx.wasm;
    if (wasm) {
      wasm.wasmPaths = WASM_BASE;
      const isolated = typeof self !== 'undefined' && self.crossOriginIsolated === true;
      const fallback = isolated ? Math.min(4, navigator.hardwareConcurrency || 4) : 1;
      wasm.numThreads = isolated && threads >= 1 ? Math.min(4, Math.floor(threads)) : fallback;
    }
  } catch (e) {
    console.warn('transformers env setup:', e);
  }
}

async function hasWebGPU() {
  if (webgpuProbe === null) {
    webgpuProbe = (async () => {
      try {
        if (!navigator.gpu) return false;
        const adapter = await Promise.race([
          navigator.gpu.requestAdapter(),
          new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
        ]);
        return !!adapter;
      } catch {
        return false;
      }
    })();
  }
  return webgpuProbe;
}

async function getTranscriber(modelKey, id, threads) {
  if (pipes.has(modelKey)) return pipes.get(modelKey);
  configureEnv(threads);
  const cfg = MODELS[modelKey];
  if (!cfg) throw new Error('Unknown model: ' + modelKey);
  const device = (await hasWebGPU()) ? 'webgpu' : 'wasm';
  self.postMessage({ id, type: 'device', device });
  const progress_callback = (info) => self.postMessage({ id, type: 'progress', info });
  const p = (async () => {
    const dtype = device === 'webgpu'
      ? { encoder_model: 'fp32', decoder_model_merged: 'q4f16' }
      : { encoder_model: 'q8', decoder_model_merged: 'q8' };
    try {
      return await pipeline('automatic-speech-recognition', cfg.repo, { device, dtype, progress_callback });
    } catch (e) {
      console.warn('pipeline failed with preferred dtype/device, retrying default:', e);
      return await pipeline('automatic-speech-recognition', cfg.repo, { device, progress_callback });
    }
  })();
  pipes.set(modelKey, p);
  try {
    return await p;
  } catch (e) {
    pipes.delete(modelKey);
    throw e;
  }
}

function splitPieces(chunks) {
  // Merge sub-word chunks that don't start with whitespace, then split multi-word pieces.
  const pieces = [];
  for (const ch of chunks || []) {
    const text = ch && ch.text ? ch.text : '';
    const ts = ch && ch.timestamp ? ch.timestamp : [null, null];
    if (ts[0] == null) continue;
    if (pieces.length && text && !/^\s/.test(text)) {
      const last = pieces[pieces.length - 1];
      last.text += text;
      if (ts[1] != null) last.end = ts[1];
    } else if (text.trim()) {
      pieces.push({ text, start: ts[0], end: ts[1] != null ? ts[1] : ts[0] });
    }
  }
  const words = [];
  for (const p of pieces) {
    const parts = p.text.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    const s0 = p.start * 1000;
    const e0 = Math.max(s0, p.end * 1000);
    if (parts.length === 1) {
      words.push({ raw: parts[0], s: s0, e: e0 });
    } else {
      const tot = parts.reduce((a, x) => a + x.length, 0);
      let t = s0;
      for (const x of parts) {
        const d = ((e0 - s0) * x.length) / tot;
        words.push({ raw: x, s: t, e: t + d });
        t += d;
      }
    }
  }
  return words;
}

self.onmessage = async (e) => {
  const { id, type, pcm, modelKey, lang, threads } = (e && e.data) || {};
  if (type !== 'transcribe') return;
  try {
    const transcriber = await getTranscriber(modelKey, id, threads);
    self.postMessage({ id, type: 'ready' });
    const opts = {
      return_timestamps: 'word',
      chunk_length_s: 30,
      stride_length_s: 5,
    };
    // English-only models reject the language/task options in transformers.js v4
    if (!String(modelKey).endsWith('.en')) {
      opts.task = 'transcribe';
      if (lang) opts.language = String(lang).split(/[-_]/)[0].toLowerCase();
    }
    const out = await transcriber(pcm, opts);
    const words = splitPieces(out && out.chunks);
    self.postMessage({ id, type: 'result', words });
  } catch (err) {
    self.postMessage({ id, type: 'error', message: (err && err.message) || String(err) });
  }
};
