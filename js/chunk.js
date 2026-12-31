// Silence-aware chunk planning for long audio.
// Deterministic: the same PCM always produces the same chunks (this is what lets a
// resumed sync skip already-transcribed chunk indexes).
// Cut points are placed at the quietest 100 ms window in a ±15 s band around each
// ~4-minute target, so chunk boundaries land in pauses (no words cut in half).

export const CHUNK_MS = 240000; // ~4 minutes per chunk
export const SEARCH_MS = 15000; // ±15 s band to search for a quiet cut

export function planChunks(pcm, sampleRate = 16000, chunkMs = CHUNK_MS) {
  const durMs = (pcm.length / sampleRate) * 1000;
  const chunks = [];
  let startMs = 0;
  while (durMs - startMs > chunkMs + 30000) {
    const target = startMs + chunkMs;
    const cut = findQuietPoint(pcm, sampleRate, target - SEARCH_MS, target + SEARCH_MS, startMs + 30000, durMs - 10000);
    chunks.push({ startMs, endMs: cut });
    startMs = cut;
  }
  chunks.push({ startMs, endMs: durMs });
  return chunks;
}

export function findQuietPoint(pcm, sampleRate, loMs, hiMs, minMs, maxMs) {
  const durMs = (pcm.length / sampleRate) * 1000;
  const lo = Math.max(loMs, minMs, 0);
  const hi = Math.min(hiMs, maxMs, durMs);
  if (hi <= lo) {
    const c = Math.round((Math.max(loMs, minMs, 0) + Math.min(hiMs, maxMs, durMs)) / 2);
    return Math.max(0, Math.min(Math.round(durMs), c));
  }
  const win = Math.max(8, Math.floor(sampleRate * 0.1)); // 100 ms window
  const hop = Math.max(4, Math.floor(sampleRate * 0.05)); // 50 ms hop
  const loIdx = Math.floor((lo / 1000) * sampleRate);
  const hiIdx = Math.min(pcm.length - win, Math.floor((hi / 1000) * sampleRate));
  let bestIdx = loIdx;
  let best = Infinity;
  for (let i = loIdx; i <= hiIdx; i += hop) {
    let e = 0;
    for (let j = i; j < i + win; j++) e += Math.abs(pcm[j]);
    if (e < best) {
      best = e;
      bestIdx = i;
    }
  }
  const cut = Math.round(((bestIdx + win / 2) / sampleRate) * 1000);
  return Math.max(Math.ceil(lo), Math.min(Math.floor(hi), cut));
}
