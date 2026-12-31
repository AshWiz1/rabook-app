// Pure-JS text <-> transcript alignment.
// - alignMapping: patience-style n-gram anchors + LIS chain + gap LCS refinement
// - timesFromMapping: project ASR word times onto source tokens (interpolate gaps)
// - buildNgramIndex / filePosition: locate a transcript file's position in the book text
//   (used to automatically order audio files dropped in any order)

export const WORD_RE = /[\p{L}\p{N}]+(?:['\u2019\-][\p{L}\p{N}]+)*/gu;

export function normTok(t) {
  return String(t).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export function tokenize(text) {
  WORD_RE.lastIndex = 0;
  const out = [];
  let m;
  while ((m = WORD_RE.exec(text))) out.push({ w: m[0], o: m.index });
  return out;
}

const SEP = '\u0001';

export function buildNgramIndex(srcNorm, n = 4, maxOcc = 12) {
  const index = new Map();
  for (let i = 0; i + n <= srcNorm.length; i++) {
    const key = srcNorm.slice(i, i + n).join(SEP);
    let lst = index.get(key);
    if (!lst) {
      lst = [];
      index.set(key, lst);
    }
    if (lst.length <= maxOcc) lst.push(i);
  }
  return index;
}

// LIS over pairs sorted by (i asc, j asc): returns chain of [i, j]
function longestChain(pairs) {
  pairs.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const tailsJ = [];
  const tailsIdx = [];
  const prev = new Int32Array(pairs.length).fill(-1);
  for (let idx = 0; idx < pairs.length; idx++) {
    const j = pairs[idx][1];
    let lo = 0;
    let hi = tailsJ.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tailsJ[mid] < j) lo = mid + 1;
      else hi = mid;
    }
    prev[idx] = lo > 0 ? tailsIdx[lo - 1] : -1;
    if (lo === tailsJ.length) {
      tailsJ.push(j);
      tailsIdx.push(idx);
    } else {
      tailsJ[lo] = j;
      tailsIdx[lo] = idx;
    }
  }
  const chain = [];
  let cur = tailsIdx.length ? tailsIdx[tailsIdx.length - 1] : -1;
  while (cur !== -1) {
    chain.push(pairs[cur]);
    cur = prev[cur];
  }
  chain.reverse();
  return chain;
}

function anchorPairs(asrTok, index, n) {
  const pairs = [];
  for (let j = 0; j + n <= asrTok.length; j++) {
    let key = asrTok[j];
    for (let k = 1; k < n; k++) key += SEP + asrTok[j + k];
    const srcPos = index.get(key);
    if (srcPos) {
      for (const i of srcPos) pairs.push([i, j]);
    }
  }
  return pairs;
}

function enforceMonotonic(mapping) {
  let last = -1;
  for (let i = 0; i < mapping.length; i++) {
    const v = mapping[i];
    if (v === -1) continue;
    if (v > last) last = v;
    else mapping[i] = -1;
  }
}

// Longest common subsequence pairs for small windows (used to refine gaps)
function lcsPairs(a, b) {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return [];
  const dp = new Uint16Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const idx = i * (m + 1) + j;
      if (a[i] === b[j]) dp[idx] = dp[(i + 1) * (m + 1) + (j + 1)] + 1;
      else {
        const x = dp[(i + 1) * (m + 1) + j];
        const y = dp[i * (m + 1) + (j + 1)];
        dp[idx] = x >= y ? x : y;
      }
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push([i, j]);
      i++;
      j++;
    } else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + (j + 1)]) {
      i++;
    } else {
      j++;
    }
  }
  return out;
}

/**
 * Map every source token index to an ASR token index, or -1.
 * @param {string[]} asrTok normalized ASR tokens in time order
 * @param {string[]} srcNorm normalized source tokens
 * @returns {Int32Array}
 */
export function alignMapping(asrTok, srcNorm, { n = 4, maxOcc = 12 } = {}) {
  const nSrc = srcNorm.length;
  const nAsr = asrTok.length;
  const mapping = new Int32Array(nSrc).fill(-1);
  if (!nSrc || !nAsr) return mapping;
  const index = buildNgramIndex(srcNorm, n, maxOcc);
  const pairs = anchorPairs(asrTok, index, n);
  if (!pairs.length) return mapping;
  const chain = longestChain(pairs);
  for (const [i, j] of chain) {
    for (let k = 0; k < n; k++) {
      const si = i + k;
      const aj = j + k;
      if (si < nSrc && aj < nAsr && mapping[si] === -1) mapping[si] = aj;
    }
  }
  enforceMonotonic(mapping);

  // local refinement inside gaps (including leading/trailing runs)
  const mapped = [];
  for (let i = 0; i < nSrc; i++) if (mapping[i] !== -1) mapped.push(i);
  const pts = [[-1, -1], ...mapped.map((i) => [i, mapping[i]]), [nSrc, nAsr]];
  const extra = [];
  for (let k = 0; k < pts.length - 1; k++) {
    const [s1, a1] = pts[k];
    const [s2, a2] = pts[k + 1];
    const ds = s2 - s1 - 1;
    const da = a2 - a1 - 1;
    if (ds > 0 && da > 0 && ds <= 120 && da <= 160) {
      const matches = lcsPairs(srcNorm.slice(s1 + 1, s2), asrTok.slice(a1 + 1, a2));
      for (const [x, y] of matches) extra.push([s1 + 1 + x, a1 + 1 + y]);
    }
  }
  if (extra.length) {
    for (const [si, aj] of extra) {
      if (mapping[si] === -1) mapping[si] = aj;
    }
    enforceMonotonic(mapping);
  }
  return mapping;
}

/**
 * Locate where a single audio file's transcript sits in the book text.
 * Returns { matched, anchors, medianSrc } or null when nothing meaningful matched.
 */
export function filePosition(asrTok, srcNorm, index, { n = 4 } = {}) {
  if (!asrTok.length) return null;
  const pairs = anchorPairs(asrTok, index, n);
  if (!pairs.length) return null;
  const chain = longestChain(pairs);
  if (!chain.length) return null;
  const srcPositions = [];
  for (const [i, j] of chain) {
    for (let k = 0; k < n; k++) {
      if (i + k < srcNorm.length && j + k < asrTok.length && srcNorm[i + k] === asrTok[j + k]) srcPositions.push(i + k);
    }
  }
  if (!srcPositions.length) return null;
  srcPositions.sort((a, b) => a - b);
  const mid = srcPositions[Math.floor(srcPositions.length / 2)];
  return { matched: srcPositions.length, anchors: chain.length, medianSrc: mid };
}

/**
 * Project ASR token times onto every source token (interpolating unmatched runs).
 * asr: [{ t, s, e }] normalized tokens with ms times; src: [{ w, ... }]
 * Returns [[s, e], ...] per source token.
 */
export function timesFromMapping(mapping, asr, src) {
  const n = src.length;
  const times = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const a = mapping[i];
    if (a >= 0) times[i] = [asr[a].s, asr[a].e];
  }
  let i = 0;
  while (i < n) {
    if (times[i] === null) {
      let j = i;
      while (j < n && times[j] === null) j++;
      if (i === 0) {
        const first = j < n ? times[j][0] : 0;
        for (let k = i; k < j; k++) times[k] = [first, first];
      } else if (j === n) {
        const last = times[i - 1][1];
        for (let k = i; k < n; k++) times[k] = [last, last];
      } else {
        const left = times[i - 1][1];
        let right = times[j][0];
        if (right < left) right = left;
        const weights = [];
        let tot = 0;
        for (let k = i; k < j; k++) {
          const w = Math.max(1, src[k].w.length);
          weights.push(w);
          tot += w;
        }
        let t = left;
        for (let k = i; k < j; k++) {
          const d = ((right - left) * weights[k - i]) / tot;
          times[k] = [t, t + d];
          t += d;
        }
      }
      i = j;
    } else {
      i++;
    }
  }
  const out = new Array(n);
  let prev = 0;
  for (let k = 0; k < n; k++) {
    let [s, e] = times[k];
    if (s < prev) s = prev;
    if (e < s) e = s;
    out[k] = [s, e];
    prev = s;
  }
  return out;
}
