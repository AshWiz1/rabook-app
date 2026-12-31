// Audio decoding in the browser: any file the browser can decode (mp3, m4a, wav, flac, ogg…)
// -> 16 kHz mono Float32Array for Whisper.

export async function decodeAudioTo16k(arrayBuffer) {
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Ctx) throw new Error('Web Audio API not available in this browser');
  let ctx;
  try {
    ctx = new Ctx(1, 1, 16000);
  } catch (e) {
    ctx = new Ctx(1, 1, 44100); // some browsers reject 16k contexts
  }
  let buf;
  try {
    buf = await ctx.decodeAudioData(arrayBuffer);
  } catch (e) {
    throw new Error('Could not decode this audio file (unsupported codec?): ' + (e && e.message ? e.message : e));
  }
  const sr = buf.sampleRate;
  const ch = buf.numberOfChannels;
  const len = buf.length;
  const out = new Float32Array(len);
  for (let c = 0; c < ch; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) out[i] += d[i];
  }
  if (ch > 1) {
    for (let i = 0; i < len; i++) out[i] /= ch;
  }
  return { pcm: out, sampleRate: sr, durationMs: (len / sr) * 1000 };
}

export function mimeForExt(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  const map = {
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    m4b: 'audio/mp4',
    mp4: 'audio/mp4',
    wav: 'audio/wav',
    flac: 'audio/flac',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    opus: 'audio/ogg',
    aac: 'audio/aac',
    webm: 'audio/webm',
  };
  return map[ext] || 'audio/mpeg';
}

export function fmtTime(ms) {
  if (!isFinite(ms) || ms < 0) ms = 0;
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}
