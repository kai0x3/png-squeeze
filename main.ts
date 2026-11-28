// png-squeeze-01-run-20261127: smallest lossless PNG re-encoder, pure Node (no deps).
// Reads /input/<id>/image.png (1280x720 RGBA8), writes /output/<id>/image.png.
// Strategy: colour-type reduction (palette / grey / RGB / RGBA / tRNS key), per-row
// adaptive filter choice screened by zlib, then a strong optimal-parsing DEFLATE
// (zopfli-style: hash-chain longest match, shortest-path parse, dynamic Huffman
// with length limit 15, per-block trees, fixed-vs-dynamic choice) written here
// from the DEFLATE spec. Deterministic: no clock, no randomness, fixed work budgets.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
// Decode any 8-bit non-interlaced PNG of colour type 0/2/3/4/6 to RGBA.
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null, palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// ---------------------------------------------------------------- analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
// Palette entry orderings. 'greedy' walks nearest-neighbour in RGB space from the
// most frequent colour, so neighbouring palette indices hold similar colours and
// Sub-filtered index deltas stay small.
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const base = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  if (order !== 'greedy') return base;
  const transparent = base.filter((c) => c.rgba[3] !== 255);
  const opaque = base.filter((c) => c.rgba[3] === 255);
  const out = [...transparent];
  const used = new Uint8Array(opaque.length);
  let cur = null;
  for (let k = 0; k < opaque.length; k++) {
    let best = -1, bestD = Infinity;
    for (let i = 0; i < opaque.length; i++) {
      if (used[i]) continue;
      let d;
      if (cur === null) d = -opaque[i].count; // start at the most frequent
      else {
        const dr = opaque[i].rgba[0] - cur.rgba[0];
        const dg = opaque[i].rgba[1] - cur.rgba[1];
        const db = opaque[i].rgba[2] - cur.rgba[2];
        d = 299 * dr * dr + 587 * dg * dg + 114 * db * db;
      }
      if (d < bestD || (d === bestD && best >= 0 && opaque[i].word < opaque[best].word)) { bestD = d; best = i; }
    }
    used[best] = 1;
    out.push(opaque[best]);
    cur = opaque[best];
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'greedy']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, name: 'pal-' + order });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, name: 'ct' + ct });
  return forms;
}

// ---------------------------------------------------------------- filtering
// Build every candidate filtered form in ONE pass over the rows: the five filter
// variants of a row are computed once and shared by the fixed, minsum, pairs and
// brute choices that need them.
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
const SCREEN = { level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY };
function buildCandidates(form, width, height, choices) {
  const stride = width * form.bpp;
  const raws = choices.map(() => new Uint8Array(height * (stride + 1)));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const needBrute = choices.includes('brute');
  for (let y = 0; y < height; y++) {
    const cur = form.samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : form.samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, form.bpp, trial[t]);
    let minsumType = 0, minsumBest = Infinity;
    let pairsType = 0, pairsBest = Infinity;
    let bruteType = 0, bruteBest = Infinity;
    let bruteCtx = null;
    for (let t = 0; t < 5; t++) {
      const s = signedSum(trial[t]);
      if (s < minsumBest) { minsumBest = s; minsumType = t; }
      const p = pairsOf(trial[t], seen, ++stamp);
      if (p < pairsBest) { pairsBest = p; pairsType = t; }
    }
    if (needBrute) {
      bruteCtx = raws[choices.indexOf('brute')].subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      for (let t = 0; t < 5; t++) {
        const cost = deflateSync(trial[t], bruteCtx.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: bruteCtx }).length;
        if (cost < bruteBest) { bruteBest = cost; bruteType = t; }
      }
    }
    for (let c = 0; c < choices.length; c++) {
      const ch = choices[c];
      const raw = raws[c];
      let type;
      if (typeof ch === 'number') type = ch;
      else if (ch === 'minsum') type = minsumType;
      else if (ch === 'pairs') type = pairsType;
      else type = bruteType;
      raw[at] = type;
      raw.set(trial[type], at + 1);
    }
  }
  return raws;
}
const FILTER_CHOICES = {
  palette: [0, 'minsum'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------------------------------------------------------------- DEFLATE
// DEFLATE length / distance tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Uint8Array(259);
const LEN_SYM_EXTRA = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  const count = 1 << LEN_EXTRA[s];
  for (let k = 0; k < count; k++) { LEN_SYM[LEN_BASE[s] + k] = s; LEN_SYM_EXTRA[LEN_BASE[s] + k] = LEN_EXTRA[s]; }
}
const DIST_SYM = new Uint8Array(32769);
const DIST_SYM_EXTRA = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const count = 1 << DIST_EXTRA[s];
  for (let k = 0; k < count; k++) { DIST_SYM[DIST_BASE[s] + k] = s; DIST_SYM_EXTRA[DIST_BASE[s] + k] = DIST_EXTRA[s]; }
}
// Fixed Huffman code lengths (RFC 1951 3.2.6).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// Length-limited Huffman code lengths from symbol frequencies. Builds the
// optimal Huffman tree (heap) and takes each symbol's depth as its length.
// If the tree is deeper than maxBits, rebuilds with flattened frequencies
// (all frequencies divided by a growing power of two, minimum 1) until it
// fits: flattening only shortens the rarest symbols' codes, keeps the code
// valid (a full binary tree, Kraft sum 1), and always terminates (flat
// frequencies give a balanced tree of depth ceil(log2(symbols))).
function codeLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let used = 0, oneSym = -1;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { used++; oneSym = i; }
  if (used === 0) return lengths;
  if (used === 1) { lengths[oneSym] = 1; return lengths; }
  let scale = 1;
  for (;;) {
    let f = freq;
    if (scale > 1) {
      f = new Uint32Array(n);
      for (let i = 0; i < n; i++) f[i] = freq[i] === 0 ? 0 : Math.max(1, Math.ceil(freq[i] / scale));
    }
    const lens = huffmanDepths(f);
    let maxLen = 0;
    for (let i = 0; i < n; i++) if (lens[i] > maxLen) maxLen = lens[i];
    if (maxLen <= maxBits) return lens;
    scale *= 2;
  }
}
// Optimal Huffman tree depths for frequencies `freq` (all depths >= 1).
function huffmanDepths(freq) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const heapSize = 2 * n;
  const heapFreq = new Float64Array(heapSize);
  const heapSym = new Int32Array(heapSize);
  const left = new Int32Array(heapSize).fill(-1);
  const right = new Int32Array(heapSize).fill(-1);
  const heap = new Int32Array(heapSize + 1);
  let hn = 0;
  const push = (id) => {
    let i = ++hn;
    heap[i] = id;
    while (i > 1) {
      const p = i >> 1;
      if (heapFreq[heap[p]] <= heapFreq[heap[i]]) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[1];
    heap[1] = heap[hn--];
    let i = 1;
    for (;;) {
      const l = i << 1, r = l + 1;
      let m = i;
      if (l <= hn && heapFreq[heap[l]] < heapFreq[heap[m]]) m = l;
      if (r <= hn && heapFreq[heap[r]] < heapFreq[heap[m]]) m = r;
      if (m === i) break;
      const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
      i = m;
    }
    return top;
  };
  let nodes = 0;
  for (let i = 0; i < n; i++) {
    if (freq[i] > 0) { heapFreq[nodes] = freq[i]; heapSym[nodes] = i; push(nodes++); }
  }
  while (hn > 1) {
    const a = pop(), b = pop();
    heapFreq[nodes] = heapFreq[a] + heapFreq[b];
    heapSym[nodes] = -1;
    left[nodes] = a; right[nodes] = b;
    push(nodes++);
  }
  const root = heap[1];
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [node, d] = stack.pop();
    if (heapSym[node] >= 0) lengths[heapSym[node]] = d;
    else {
      stack.push([left[node], d + 1]);
      stack.push([right[node], d + 1]);
    }
  }
  return lengths;
}
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Uint16Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) { code = (code + blCount[bits - 1]) << 1; nextCode[bits] = code; }
  const codes = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) codes[i] = nextCode[lengths[i]]++;
  return { codes, maxLen };
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}
// Bit writer: DEFLATE packs bits LSB-first; Huffman codes are emitted MSB-first,
// so each code is bit-reversed once and written LSB-first.
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  ensure(extra) {
    if (this.pos + extra + 8 > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + extra + 1024));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  write(bits, len) {
    this.bitbuf |= bits << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  writeCode(revCode, len) { this.write(revCode, len); }
  align() {
    if (this.bitcnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0; this.bitcnt = 0;
    }
  }
}

// Hash chains over one block; reused scratch buffers.
const BLOCK = 1048576;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const scratch = {
  head: new Int32Array(HASH_SIZE),
  prev: new Int32Array(BLOCK),
  costs: new Float64Array(BLOCK + 1),
  clen: new Uint16Array(BLOCK + 1),
  cdist: new Uint16Array(BLOCK + 1),
  lits: new Uint16Array(BLOCK + 1),
  dists: new Uint16Array(BLOCK + 1),
  freqLit: new Uint32Array(288),
  freqDist: new Uint32Array(30),
  isMatch: new Uint8Array(BLOCK + 1),
  matchLen: new Uint16Array(BLOCK),
  matchDist: new Uint16Array(BLOCK),
};
function hash3(d, i) {
  return ((((d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2]) * 2654435761) >>> 17) & (HASH_SIZE - 1);
}
// 512 chain steps: at 768 the whole 8-instance set overran the sandbox's
// single 60 s wall on one CPU (the dev grade run timed out); 512 keeps the
// output within a quarter percent of the 768 output at ~2x wall headroom.
const CHAIN_LIMIT = 512;
const NICE_LEN = 64;
const GOOD_LEN = 16;
// Unaligned 32-bit read of d at byte offset p, via the aligned word view d32
// (d32 index = byte index >> 2 within the block; the block's byte offset in
// its buffer is a multiple of 4, so the view lines up with d).
function fold32(d32, p) {
  const w = p >> 2, sh = (p & 3) << 3;
  if (sh === 0) return d32[w];
  const hi = w + 1 < d32.length ? d32[w + 1] : 0;
  // >>> 0: the assembled word must compare equal to a Uint32Array read,
  // which is unsigned; the bare | result is signed when the top bit is set.
  return ((d32[w] >>> sh) | (hi << (32 - sh))) >>> 0;
}
// Longest match of data[i..] against earlier positions in the same block,
// recorded into scratch.matchLen[i]/matchDist[i] (no per-call allocation:
// this runs once per input byte). Match lengths are measured four bytes at
// a time (fold32 equality is exact), with a byte-wise scan only for the
// final partial word, so the result is exactly the byte-wise length.
function longestMatch(d, d32, i, n, head, prev) {
  const maxLen = Math.min(258, n - i);
  if (maxLen < 3) return;
  let cand = head[hash3(d, i)];
  let bestLen = 0, bestDist = 0;
  let limit = CHAIN_LIMIT;
  let steps = 0;
  while (cand >= 0 && steps < limit) {
    const dist = i - cand;
    if (dist > 32768) break;
    if (d[cand + bestLen] === d[i + bestLen]) {
      // Measure the match four bytes at a time: fold32 equality is exact,
      // so the scan advances word by word over the equal region and only
      // the final partial word (or the word that differs) is scanned byte
      // by byte. The result is exactly the byte-wise match length.
      let len = 0;
      while (len + 4 <= maxLen && fold32(d32, cand + len) === fold32(d32, i + len)) len += 4;
      while (len < maxLen && d[cand + len] === d[i + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = dist;
        if (len >= NICE_LEN) break;
        if (len >= GOOD_LEN) limit = CHAIN_LIMIT >> 2;
      }
    }
    cand = prev[cand];
    steps++;
  }
  scratch.matchLen[i] = bestLen;
  scratch.matchDist[i] = bestDist;
}
// Find every position's longest match in the block once, into
// scratch.matchLen/matchDist. The match at a position does not depend on
// the cost model, so both parse passes share this single search instead of
// walking the hash chains twice.
function findMatches(d, n) {
  const { head, prev, matchLen, matchDist } = scratch;
  head.fill(-1);
  matchLen.fill(0, 0, n);
  matchDist.fill(0, 0, n);
  const d32 = new Uint32Array(d.buffer, d.byteOffset, d.byteLength >>> 2);
  for (let i = 0; i < n; i++) {
    if (i <= n - 3) {
      longestMatch(d, d32, i, n, head, prev);
      const h = hash3(d, i);
      prev[i] = head[h];
      head[h] = i;
    }
  }
}
// Shortest-path parse of one block with the given per-symbol bit costs,
// over the matches findMatches found. Returns { nSym, freqLit, freqDist }
// and fills scratch.lits/dists (symbols in order).
function parseBlock(d, n, litCost, lenCost, distCost) {
  const { costs, clen, cdist, matchLen, matchDist } = scratch;
  costs.fill(Infinity, 0, n + 1);
  costs[0] = 0;
  clen.fill(0, 0, n + 1);
  for (let i = 0; i < n; i++) {
    const ci = costs[i];
    if (ci === Infinity) continue; // unreachable (a literal edge always reaches)
    // Literal.
    const lc = ci + litCost[d[i]];
    if (lc < costs[i + 1]) { costs[i + 1] = lc; clen[i + 1] = 0; }
    // Match.
    if (i + 3 <= n) {
      const L = matchLen[i], D = matchDist[i];
      if (L >= 3) {
        const dc = distCost[D];
        if (L <= 32) {
          for (let l = 3; l <= L; l++) {
            const nc = ci + lenCost[l] + dc;
            if (nc < costs[i + l]) { costs[i + l] = nc; clen[i + l] = l; cdist[i + l] = D; }
          }
        } else {
          // Only the longest length of each length symbol (plus 3 and L).
          let last = 2;
          for (let s = 0; s < 29; s++) {
            const ml = Math.min(LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1, L);
            if (ml <= last) continue;
            const nc = ci + lenCost[ml] + dc;
            if (nc < costs[i + ml]) { costs[i + ml] = nc; clen[i + ml] = ml; cdist[i + ml] = D; }
            last = ml;
          }
          const nc3 = ci + lenCost[3] + dc;
          if (nc3 < costs[i + 3]) { costs[i + 3] = nc3; clen[i + 3] = 3; cdist[i + 3] = D; }
        }
      }
    }
  }
  // Reconstruct: count symbols walking back, then fill arrays backwards.
  const { lits, dists, freqLit, freqDist, isMatch } = scratch;
  freqLit.fill(0);
  freqDist.fill(0);
  let nSym = 0;
  let pos = n;
  while (pos > 0) { const l = clen[pos]; pos -= l === 0 ? 1 : l; nSym++; }
  pos = n;
  let k = nSym - 1;
  while (pos > 0) {
    const l = clen[pos];
    if (l === 0) {
      lits[k] = d[pos - 1]; isMatch[k] = 0; dists[k] = 0;
      freqLit[d[pos - 1]]++;
      pos -= 1;
    } else {
      const dist = cdist[pos];
      lits[k] = l; isMatch[k] = 1; dists[k] = dist;
      freqLit[257 + LEN_SYM[l]]++;
      freqDist[DIST_SYM[dist]]++;
      pos -= l;
    }
    k--;
  }
  freqLit[256]++; // end of block
  return { nSym, totalCost: costs[n] };
}
// Cost arrays (bits, as floats) from code lengths.
function costsFromLengths(litLen, distLen) {
  const litCost = new Float64Array(288);
  const lenCost = new Float64Array(259);
  const distCost = new Float64Array(32769);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i];
  for (let l = 3; l <= 258; l++) lenCost[l] = litLen[257 + LEN_SYM[l]] + LEN_SYM_EXTRA[l];
  for (let d = 1; d <= 32768; d++) distCost[d] = distLen[DIST_SYM[d]] + DIST_SYM_EXTRA[d];
  return { litCost, lenCost, distCost };
}
function fixedCosts() {
  return costsFromLengths(FIXED_LIT_LEN, FIXED_DIST_LEN);
}
// RLE-encode the 318 code lengths (lit 288 + dist 30) with symbols 0-18.
// Returns { seq: [{sym, extra, extraBits}], freqCl: Uint32Array(19) }.
function rleLengths(litLen, distLen, hlit, hdist) {
  const all = new Uint8Array(288 + 30);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const total = hlit + hdist;
  const seq = [];
  const freqCl = new Uint32Array(19);
  let i = 0;
  while (i < total) {
    const v = all[i];
    let run = 1;
    while (i + run < total && all[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        seq.push({ sym: 18, extra: take - 11, bits: 7 }); freqCl[18]++;
        left -= take;
      }
      if (left >= 3) { seq.push({ sym: 17, extra: left - 3, bits: 3 }); freqCl[17]++; left = 0; }
      while (left-- > 0) { seq.push({ sym: 0, extra: 0, bits: 0 }); freqCl[0]++; }
    } else {
      seq.push({ sym: v, extra: 0, bits: 0 }); freqCl[v]++;
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        seq.push({ sym: 16, extra: take - 3, bits: 2 }); freqCl[16]++;
        left -= take;
      }
      while (left-- > 0) { seq.push({ sym: v, extra: 0, bits: 0 }); freqCl[v]++; }
    }
    i += run;
  }
  return { seq, freqCl };
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
// Fixed-Huffman canonical codes (precomputed once).
const FIXED_CODES = (() => {
  const lit = canonicalCodes(FIXED_LIT_LEN);
  const dist = canonicalCodes(FIXED_DIST_LEN);
  const litRev = new Uint16Array(288);
  for (let i = 0; i < 288; i++) litRev[i] = reverseBits(lit.codes[i], FIXED_LIT_LEN[i]);
  const distRev = new Uint16Array(30);
  for (let i = 0; i < 30; i++) distRev[i] = reverseBits(dist.codes[i], 5);
  return { litRev, distRev };
})();
// Emit one block's symbols with dynamic Huffman. `litLen`/`distLen` are the code
// lengths; the caller has already chosen dynamic over fixed by bit estimate.
function emitSymbolsDynamic(bw, nSym, lits, isMatch, dists, litLen, distLen) {
  const { codes: litCodes } = canonicalCodes(litLen);
  const { codes: distCodes } = canonicalCodes(distLen);
  const litRev = new Uint16Array(288);
  for (let i = 0; i < 288; i++) if (litLen[i]) litRev[i] = reverseBits(litCodes[i], litLen[i]);
  const distRev = new Uint16Array(30);
  for (let i = 0; i < 30; i++) if (distLen[i]) distRev[i] = reverseBits(distCodes[i], distLen[i]);
  for (let k = 0; k < nSym; k++) {
    if (!isMatch[k]) {
      const lit = lits[k];
      bw.writeCode(litRev[lit], litLen[lit]);
    } else {
      const len = lits[k], dist = dists[k];
      const ls = LEN_SYM[len], ds = DIST_SYM[dist];
      bw.writeCode(litRev[257 + ls], litLen[257 + ls]);
      if (LEN_EXTRA[ls]) bw.write(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      bw.writeCode(distRev[ds], distLen[ds]);
      if (DIST_EXTRA[ds]) bw.write(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeCode(litRev[256], litLen[256]);
}
function emitSymbolsFixed(bw, nSym, lits, isMatch, dists) {
  const { litRev, distRev } = FIXED_CODES;
  for (let k = 0; k < nSym; k++) {
    if (!isMatch[k]) {
      const lit = lits[k];
      bw.writeCode(litRev[lit], FIXED_LIT_LEN[lit]);
    } else {
      const len = lits[k], dist = dists[k];
      const ls = LEN_SYM[len], ds = DIST_SYM[dist];
      bw.writeCode(litRev[257 + ls], FIXED_LIT_LEN[257 + ls]);
      if (LEN_EXTRA[ls]) bw.write(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      bw.writeCode(distRev[ds], 5);
      if (DIST_EXTRA[ds]) bw.write(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeCode(litRev[256], FIXED_LIT_LEN[256]);
}
// Emit one DEFLATE block: dynamic Huffman if it beats fixed, else fixed; stored
// if both are larger than the raw bytes.
function emitBlock(bw, last, raw, start, end, nSym, lits, isMatch, dists, litLen, distLen) {
  const n = end - start;
  const { freqLit, freqDist } = scratch;
  // Fixed-Huffman bit estimate.
  let bitsFixed = 3 + FIXED_LIT_LEN[256];
  for (let k = 0; k < nSym; k++) {
    if (!isMatch[k]) bitsFixed += FIXED_LIT_LEN[lits[k]];
    else {
      const ls = LEN_SYM[lits[k]], ds = DIST_SYM[dists[k]];
      bitsFixed += FIXED_LIT_LEN[257 + ls] + LEN_EXTRA[ls] + 5 + DIST_EXTRA[ds];
    }
  }
  // Dynamic-Huffman bit estimate (header + data).
  let hlit = 288;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // A dynamic block needs at least one distance code length sent; force one.
  const distLen2 = distLen;
  let distUsed = 0;
  for (let j = 0; j < 30; j++) if (freqDist[j] > 0) distUsed++;
  if (distUsed === 0) { distLen2[0] = 1; if (hdist < 1) hdist = 1; }
  const { seq, freqCl } = rleLengths(litLen, distLen2, hlit, hdist);
  const clLen = codeLengths(freqCl, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bitsDynamic = 3 + 5 + 5 + 4 + hclen * 3;
  for (const s of seq) bitsDynamic += clLen[s.sym] + s.bits;
  for (let i = 0; i < 288; i++) bitsDynamic += freqLit[i] * litLen[i];
  for (let i = 257; i < 286; i++) bitsDynamic += freqLit[i] * LEN_EXTRA[i - 257];
  for (let j = 0; j < 30; j++) bitsDynamic += freqDist[j] * distLen2[j];
  for (let j = 0; j < 30; j++) bitsDynamic += freqDist[j] * DIST_EXTRA[j];
  const bitsStored = 3 + 32 + n * 8 + 7; // header + align + LEN/NLEN + bytes
  if (bitsStored <= bitsFixed && bitsStored <= bitsDynamic) {
    bw.write(last ? 1 : 0, 1);
    bw.write(0, 2); // stored
    bw.align();
    bw.ensure(4 + n);
    bw.buf[bw.pos++] = n & 0xff;
    bw.buf[bw.pos++] = (n >>> 8) & 0xff;
    bw.buf[bw.pos++] = (~n) & 0xff;
    bw.buf[bw.pos++] = ((~n) >>> 8) & 0xff;
    bw.buf.set(raw.subarray(start, end), bw.pos);
    bw.pos += n;
    return;
  }
  bw.write(last ? 1 : 0, 1);
  if (bitsDynamic <= bitsFixed) {
    bw.write(2, 2); // dynamic
    bw.write(hlit - 257, 5);
    bw.write(hdist - 1, 5);
    bw.write(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) bw.write(clLen[CL_ORDER[k]], 3);
    const { codes: clCodes } = canonicalCodes(clLen);
    const clRev = new Uint16Array(19);
    for (let i = 0; i < 19; i++) if (clLen[i]) clRev[i] = reverseBits(clCodes[i], clLen[i]);
    for (const s of seq) {
      bw.writeCode(clRev[s.sym], clLen[s.sym]);
      if (s.bits) bw.write(s.extra, s.bits);
    }
    emitSymbolsDynamic(bw, nSym, lits, isMatch, dists, litLen, distLen2);
  } else {
    bw.write(1, 2); // fixed
    emitSymbolsFixed(bw, nSym, lits, isMatch, dists);
  }
}
// The strong compressor: zlib stream of `raw` via optimal-parsing DEFLATE.
function compressStrong(raw) {
  const bw = new BitWriter(raw.length + 65536);
  bw.buf[bw.pos++] = 0x78;
  bw.buf[bw.pos++] = 0x9c;
  const nBlocks = Math.max(1, Math.ceil(raw.length / BLOCK));
  const fixed = fixedCosts();
  for (let b = 0; b < nBlocks; b++) {
    const start = b * BLOCK;
    const end = Math.min(raw.length, start + BLOCK);
    const d = raw.subarray(start, end);
    const n = d.length;
    const last = b === nBlocks - 1;
    // One match search per block; both parse passes reuse it.
    findMatches(d, n);
    // Pass 1: parse with fixed-Huffman costs.
    let res = parseBlock(d, n, fixed.litCost, fixed.lenCost, fixed.distCost);
    let litLen = codeLengths(scratch.freqLit, 15);
    let distLen = codeLengths(scratch.freqDist, 15);
    // Pass 2: parse with dynamic costs.
    let c = costsFromLengths(litLen, distLen);
    res = parseBlock(d, n, c.litCost, c.lenCost, c.distCost);
    litLen = codeLengths(scratch.freqLit, 15);
    distLen = codeLengths(scratch.freqDist, 15);
    emitBlock(bw, last, raw, start, end, res.nSym, scratch.lits, scratch.isMatch, scratch.dists, litLen, distLen);
  }
  bw.align();
  const adler = adler32(raw);
  bw.ensure(4);
  bw.buf[bw.pos++] = (adler >>> 24) & 0xff;
  bw.buf[bw.pos++] = (adler >>> 16) & 0xff;
  bw.buf[bw.pos++] = (adler >>> 8) & 0xff;
  bw.buf[bw.pos++] = adler & 0xff;
  return bw.buf.subarray(0, bw.pos);
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function encode(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const choices = form.colourType === 3 ? FILTER_CHOICES.palette : FILTER_CHOICES.channels;
    const chunks = chunkBytes(form);
    const raws = buildCandidates(form, width, height, choices);
    for (let c = 0; c < choices.length; c++) {
      const zlib = deflateSync(raws[c], SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, data: raws[c], bytes };
    }
  }
  const idat = compressStrong(best.data);
  return pngOfForm(width, height, best.form, idat);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(image.rgba, image.width, image.height));
}
